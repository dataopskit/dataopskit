import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { detectPaste, isIpv6, MAX_PASTE_CHARS, PASTE_SOURCE, type PasteDetection } from './detect-text.ts';
import { sendHandoff, takeHandoff } from './handoff.ts';

const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.synthetic_placeholder_signature';

/** The candidate tool IDs, best first, or the detection's kind when nothing matched. */
function ids(d: PasteDetection): string[] | string {
  return d.kind === 'match' ? d.candidates.map((c) => c.id) : d.kind;
}

function match(text: string) {
  const d = detectPaste(text);
  if (d.kind !== 'match') throw new Error(`expected a match for ${JSON.stringify(text)}, got ${d.kind}`);
  return d;
}

describe('detectPaste', () => {
  it('ignores empty and whitespace-only pastes', () => {
    expect(detectPaste('')).toEqual({ kind: 'empty' });
    expect(detectPaste(' \n\t\r\n ')).toEqual({ kind: 'empty' });
  });

  it('says nothing about text it does not recognise', () => {
    for (const text of ['hello world', 'Just some notes about the deploy.', '12345', 'foo.bar', '<html></html>']) {
      expect(ids(detectPaste(text)), text).toBe('unknown');
    }
  });

  describe('JWT', () => {
    it('offers the JWT Inspector for a token, trimmed', () => {
      const d = match(`  ${JWT}\n`);
      expect(d.snippet).toBe('jwt');
      expect(d.candidates).toEqual([
        expect.objectContaining({ id: 'IDN-01', likely: true, tooLarge: false, handoff: { input: { token: JWT }, what: 'the pasted JWT' } }),
      ]);
    });

    it('strips "Bearer" and "Authorization: Bearer", in any case', () => {
      for (const prefix of ['Bearer ', 'bearer  ', 'Authorization: Bearer ', 'authorization:bearer\t']) {
        const d = match(prefix + JWT);
        expect(d.candidates[0]!.handoff.input, prefix).toEqual({ token: JWT });
        expect(d.candidates[0]!.reason).toMatch(/bearer/i);
      }
    });

    it('needs three parts and a JSON-object header', () => {
      expect(ids(detectPaste('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0'))).toBe('unknown');
      expect(ids(detectPaste('abc.def.ghi'))).toBe('unknown');
      expect(ids(detectPaste(`${JWT}.extra`))).toBe('unknown');
      expect(ids(detectPaste(`Bearer not-a-jwt`))).toBe('unknown');
    });
  });

  describe('cron', () => {
    it('offers Cron Lab, then the Airflow explainer, for 5 fields', () => {
      const d = match('*/5 * * * *');
      expect(d.snippet).toBe('cron');
      expect(ids(d)).toEqual(['ORC-01', 'ORC-02']);
      expect(d.candidates[0]!.handoff).toEqual({ input: { expression: '*/5 * * * *' }, options: { profile: 'unix' }, what: 'the pasted cron expression' });
      expect(d.candidates[1]!.handoff).toEqual({ input: { schedule: '*/5 * * * *' }, what: 'the pasted schedule' });
    });

    it('never reads "*/5 * * * *" as SQL', () => {
      expect(match('*/5 * * * *').candidates.some((c) => c.id === 'SQL-04')).toBe(false);
    });

    it('reads 6 and 7 fields as Quartz, in Cron Lab only', () => {
      const six = match('0 0/15 9-17 ? * MON-FRI');
      expect(ids(six)).toEqual(['ORC-01']);
      expect(six.candidates[0]!.handoff.options).toEqual({ profile: 'quartz' });
      expect(six.label).toBe('Cron expression (6 fields)');
      const seven = match('0 0 12 L * ? 2027');
      expect(ids(seven)).toEqual(['ORC-01']);
      expect(seven.candidates[0]!.reason).toMatch(/year/);
    });

    it('accepts month and weekday names, lists, ranges, steps and Quartz suffixes', () => {
      for (const text of ['0 9 * * MON-FRI', '30 2 1,15 JAN,JUL *', '0 0 * * 5L', '0 12 ? * 2#1 *', '15 10 LW * ?', '0 0 1-31/2 * *']) {
        expect(match(text).snippet, text).toBe('cron');
      }
    });

    it('offers presets to both tools, lower-cased', () => {
      const d = match('@DAILY');
      expect(ids(d)).toEqual(['ORC-01', 'ORC-02']);
      expect(d.candidates[0]!.handoff.input).toEqual({ expression: '@daily' });
      expect(d.candidates[0]!.handoff.options).toEqual({ profile: 'airflow' });
      expect(ids(detectPaste('@reboot'))).toBe('unknown');
    });

    it('marks a plain list of numbers as only maybe cron', () => {
      expect(match('1 2 3 4 5').candidates.every((c) => !c.likely)).toBe(true);
      expect(match('0 9 * * 1').candidates.every((c) => c.likely)).toBe(true);
    });

    it('turns down prose and other word lists', () => {
      for (const text of ['the cat sat and ran', 'one two three four five', 'a b c d e', '* * * *', '* * * * * * * *', '0 9 * * MON\n0 10 * * TUE']) {
        expect(ids(detectPaste(text)), text).toBe('unknown');
      }
    });
  });

  describe('epoch and ISO instants', () => {
    it('offers the epoch converter for a 10-digit number, as a guess', () => {
      const d = match('1700000000');
      expect(d.snippet).toBe('epoch');
      expect(d.candidates).toEqual([
        expect.objectContaining({
          id: 'ORC-04',
          likely: false,
          handoff: { input: { value: '1700000000' }, options: { direction: 'epoch-to-iso', unit: 'auto' }, what: 'the pasted number' },
        }),
      ]);
      // A 10-digit number may be anything: the reason hedges rather than asserting a date.
      expect(d.candidates[0]!.reason).toMatch(/seconds, if it is a timestamp/);
    });

    it('names the likely unit from the number of digits, as ORC-04 auto does', () => {
      expect(match('1700000000123').candidates[0]!.reason).toMatch(/milliseconds/);
      expect(match('1700000000123456').candidates[0]!.reason).toMatch(/microseconds/);
      expect(match('1700000000123456789').candidates[0]!.reason).toMatch(/nanoseconds/);
      expect(match('-123456789').candidates[0]!.reason).toMatch(/seconds/);
    });

    it('leaves short and overlong numbers alone', () => {
      expect(ids(detectPaste('86400'))).toBe('unknown');
      expect(ids(detectPaste('12345678'))).toBe('unknown');
      expect(ids(detectPaste('1'.repeat(20)))).toBe('unknown');
      expect(ids(detectPaste('1.7e9'))).toBe('unknown');
      expect(ids(detectPaste('1,700,000,000'))).toBe('unknown');
    });

    it('offers the timezone converter, then the epoch converter, for an instant with an offset', () => {
      const d = match('2026-12-02T18:30:00Z');
      expect(d.snippet).toBe('instant');
      expect(ids(d)).toEqual(['ORC-03', 'ORC-04']);
      expect(d.candidates[0]!.handoff).toEqual({ input: { instant: '2026-12-02T18:30:00Z' }, what: 'the pasted time' });
      expect(d.candidates[1]!.handoff.options).toEqual({ direction: 'iso-to-epoch', unit: 'seconds' });
      expect(ids(detectPaste('2026-12-02T18:30:00.123456+05:30'))).toEqual(['ORC-03', 'ORC-04']);
    });

    it('offers only the timezone converter for a wall time without an offset', () => {
      const d = match('2026-12-02 18:30');
      expect(ids(d)).toEqual(['ORC-03']);
      expect(d.label).toBe('Date and time');
    });

    it('does not read a date alone as an instant', () => {
      expect(ids(detectPaste('2026-12-02'))).toBe('unknown');
    });
  });

  describe('IP addresses and CIDRs', () => {
    it('offers the classifier for an IPv4 address', () => {
      const d = match('100.64.1.20');
      expect(d.label).toBe('IPv4 address');
      expect(ids(d)).toEqual(['NET-02']);
      expect(d.candidates[0]!.handoff.input).toEqual({ address: '100.64.1.20' });
    });

    it('offers the CIDR calculator, then the subnet planner, for an IPv4 CIDR', () => {
      const d = match('10.42.5.17/24');
      expect(ids(d)).toEqual(['NET-01', 'NET-03']);
      expect(d.candidates[0]!.handoff.input).toEqual({ cidr: '10.42.5.17/24' });
      expect(d.candidates[1]!.handoff).toEqual({ input: { block: '10.42.5.17/24' }, options: { mode: 'split', splitBy: 'count', count: 2 }, what: 'the pasted CIDR' });
    });

    it('offers the subnet planner for IPv6 addresses and CIDRs', () => {
      expect(ids(detectPaste('2001:db8::/48'))).toEqual(['NET-03']);
      expect(match('2001:db8::/48').label).toBe('IPv6 CIDR');
      const address = match('2001:db8::1');
      expect(address.label).toBe('IPv6 address');
      expect(address.candidates[0]!.handoff).toEqual({ input: { list: '2001:db8::1' }, options: { mode: 'overlap' }, what: 'the pasted address' });
      expect(ids(detectPaste('::ffff:192.0.2.1'))).toEqual(['NET-03']);
    });

    it('refuses invalid addresses and prefixes', () => {
      for (const text of ['256.1.1.1', '010.0.0.1', '10.0.0', '10.0.0.0/33', '10.0.0.0/', '2001:db8::/129', '2001:db8:::1', 'fe80::1%eth0', '1:2:3:4:5:6:7:8:9']) {
        expect(ids(detectPaste(text)), text).toBe('unknown');
      }
      // Brackets start like a JSON array, never like an address.
      expect(ids(detectPaste('[2001:db8::1]'))).toEqual(['DAT-02']);
    });

    it('offers the overlap check for a list of networks, labels and comments allowed', () => {
      const list = '# VPCs\nprod 10.0.0.0/16\nstaging = 10.1.0.0/16\n\n2001:db8::/32 lab';
      const d = match(list);
      expect(d.snippet).toBe('cidr-list');
      expect(d.label).toBe('List of 3 networks');
      expect(d.candidates[0]!.handoff).toEqual({ input: { list }, options: { mode: 'overlap' }, what: 'the pasted list' });
      expect(ids(detectPaste('10.0.0.0/16\r\n10.1.0.0/16'))).toEqual(['NET-03']);
    });

    it('turns down a list with a line that holds no network', () => {
      expect(ids(detectPaste('10.0.0.0/16\nsee the wiki'))).toBe('unknown');
      expect(ids(detectPaste('# only one\n10.0.0.0/16\n'))).toEqual(['NET-01', 'NET-03']);
    });
  });

  describe('isIpv6', () => {
    it('accepts the RFC 4291 text forms', () => {
      for (const text of ['::', '::1', '1::', '2001:db8:0:0:0:0:0:1', 'FE80::ABCD', '::ffff:10.0.0.1', '1:2:3:4:5:6:1.2.3.4']) {
        expect(isIpv6(text), text).toBe(true);
      }
    });
    it('refuses the rest', () => {
      for (const text of ['', ':', '1:2:3:4:5:6:7', '1::2::3', '12345::', 'g::1', '::1.2.3.4:5', '1:2:3:4:5:6:7:1.2.3.4']) {
        expect(isIpv6(text), text).toBe(false);
      }
    });
  });

  describe('JSON', () => {
    it('offers the JSON formatter for an object or array that parses', () => {
      const d = match('{"pipeline":"daily_orders","retries":3}');
      expect(d.label).toBe('JSON');
      expect(d.candidates).toEqual([expect.objectContaining({ id: 'DAT-02', likely: true, handoff: { input: { text: '{"pipeline":"daily_orders","retries":3}' }, what: 'the pasted JSON' } })]);
      expect(ids(detectPaste('[1, 2, 3]'))).toEqual(['DAT-02']);
    });

    it('still offers it, as a guess, for text that starts like JSON but breaks', () => {
      const d = match('{"a": 1,}');
      expect(d.label).toBe('Text that starts like JSON');
      expect(d.candidates[0]!.likely).toBe(false);
    });

    it('does not read bare JSON values as JSON', () => {
      expect(ids(detectPaste('"text"'))).toBe('unknown');
      expect(ids(detectPaste('true'))).toBe('unknown');
      expect(match('1700000000').snippet).toBe('epoch');
    });
  });

  describe('SQL', () => {
    it('offers SQL Studio for a query', () => {
      const d = match('SELECT region, count(*) FROM orders GROUP BY region');
      expect(d.snippet).toBe('sql');
      expect(d.label).toBe('SQL (SELECT …)');
      expect(d.candidates).toEqual([expect.objectContaining({ id: 'SQL-04', likely: true, handoff: { input: { sql: 'SELECT region, count(*) FROM orders GROUP BY region' }, what: 'the pasted SQL' } })]);
    });

    it('skips leading comments and reads lower case and CTEs', () => {
      expect(ids(detectPaste('-- daily\n/* note */ with t as (select 1) select * from t'))).toEqual(['SQL-04']);
      expect(ids(detectPaste('insert into t values (1)'))).toEqual(['SQL-04']);
    });

    it('marks prose that starts with a keyword as only maybe SQL', () => {
      expect(match('Select one').candidates[0]!.likely).toBe(false);
      expect(match('SELECT 1;').candidates[0]!.likely).toBe(true);
    });

    it('needs the keyword to start the text', () => {
      expect(ids(detectPaste('selection of tools'))).toBe('unknown');
      expect(ids(detectPaste('Please SELECT * FROM t'))).toBe('unknown');
    });

    it('does not hang on an unclosed block comment', () => {
      const started = Date.now();
      expect(ids(detectPaste(`/*${' -- '.repeat(4000)}`))).toBe('unknown');
      expect(Date.now() - started).toBeLessThan(500);
    });
  });

  describe('large pastes', () => {
    it('only labels the start of a paste over the limit, and passes none of it on', () => {
      const big = `SELECT ${'x, '.repeat(MAX_PASTE_CHARS)}1 FROM t`;
      const d = match(big);
      expect(d.snippet).toBe('sql');
      expect(d.candidates[0]).toMatchObject({ id: 'SQL-04', tooLarge: true, handoff: { what: 'the pasted SQL' } });
      expect(d.candidates[0]!.handoff.input).toBeUndefined();
    });

    it('marks a paste under the limit as too large when escaping makes its hand-off too big', () => {
      // Every quote doubles in JSON, so the record outgrows the hand-off's byte limit.
      const text = `{"a":"${'\\"'.repeat(Math.floor(MAX_PASTE_CHARS / 2) - 10)}"}`;
      expect(text.length).toBeLessThanOrEqual(MAX_PASTE_CHARS);
      const d = match(text);
      expect(d.candidates[0]!.tooLarge).toBe(true);
      expect(d.candidates[0]!.handoff.input).toBeUndefined();
    });

    it('never offers cron, IP, JWT or a number for a paste over the limit', () => {
      expect(ids(detectPaste(`${JWT}${'a'.repeat(MAX_PASTE_CHARS)}`))).toBe('unknown');
      expect(ids(detectPaste('1'.repeat(MAX_PASTE_CHARS + 1)))).toBe('unknown');
    });

    it('stays fast on a long list of networks', () => {
      const list = Array.from({ length: 1000 }, (_, i) => `10.${i % 256}.${i >> 8}.0/24`).join('\n');
      expect(list.length).toBeLessThanOrEqual(MAX_PASTE_CHARS);
      const started = Date.now();
      expect(match(list).label).toBe('List of 1000 networks');
      expect(Date.now() - started).toBeLessThan(500);
    });
  });

  describe('hand-off', () => {
    class MemoryStorage {
      readonly data = new Map<string, string>();
      getItem = (key: string) => this.data.get(key) ?? null;
      setItem = (key: string, value: string) => void this.data.set(key, value);
      removeItem = (key: string) => void this.data.delete(key);
    }
    const tool = (shareInput: 'opt-in' | 'never') => ({
      id: 'ORC-01',
      slug: 'scheduler-cron-lab',
      shareInput,
      inputSchema: z.object({ expression: z.string() }).strict(),
      optionsSchema: z.object({ profile: z.enum(['unix', 'quartz', 'airflow']), timezone: z.string() }).strict(),
      sample: { input: { expression: '0 9 * * *' }, options: { profile: 'quartz' as const, timezone: 'UTC' } },
    });

    it('passes a candidate through sessionStorage, merged onto the tool sample, and never into the address', () => {
      const storage = new MemoryStorage();
      const candidate = match('*/5 * * * *').candidates[0]!;
      const sent = sendHandoff(storage, PASTE_SOURCE, tool('opt-in'), candidate.handoff);
      expect(sent).toEqual({ ok: true, href: '/tools/scheduler-cron-lab/' });
      expect(takeHandoff(storage, tool('opt-in'))).toEqual({
        ok: true,
        handoff: { from: 'paste', what: 'the pasted cron expression', input: { expression: '*/5 * * * *' }, options: { profile: 'unix', timezone: 'UTC' } },
      });
      expect(storage.data.size).toBe(0);
    });

    it('still drops the input for a tool whose shareInput is "never"', () => {
      const storage = new MemoryStorage();
      sendHandoff(storage, PASTE_SOURCE, tool('never'), match('*/5 * * * *').candidates[0]!.handoff);
      expect(takeHandoff(storage, tool('never'))).toMatchObject({ ok: true, handoff: { input: { expression: '0 9 * * *' } } });
    });
  });
});

it('detects tables for DAT-20 without trimming empty edge cells', () => {
  for (const raw of ['a\tb\n\tb\n', '| a | b |\n|---|---|\n|1|2|', '+---+---+\n| a | b |', 'a | b\n--+--\n1 | 2', '<table><tr><td>A</td></tr></table>']) {
    expect(detectPaste(raw)).toMatchObject({snippet: 'table', candidates: [{id:'DAT-20',handoff:{input:{text:raw}}}]});
  }
});

it.each([
  'Heading\n---\nBody',
  'Heading\n-------\nBody',
  '\tconst x = 1;',
  'one\ttwo',
  '\tfoo()\n\tbar()',
  '\t\tfoo()\n\t\tbar()',
])('does not offer DAT-20 for non-table text %j', text => {
  expect(detectPaste(text)).toMatchObject({ kind: 'unknown' });
});

it('recognises multi-document YAML as YAML, never as a DAT-20 table', () => {
  const d = match('a: 1\n---\nb: 2');
  expect(d.snippet).toBe('yaml');
  expect(ids(d)).not.toContain('DAT-20');
});

it.each(['code\n-----\nabc\n(1 row)', ' id \n----\n 42', 'a\tb\n\tb\n', '\tb\na\tb'])(
  'retains single-column psql and empty TSV fields %j', text => {
    expect(detectPaste(text)).toMatchObject({ snippet: 'table' });
  },
);

describe('newer tool matchers (#206)', () => {
  describe('AWS ARN', () => {
    it('offers CLD-03 for valid AWS ARNs across partitions and services', () => {
      for (const text of [
        'arn:aws:s3:::my-bucket/key.csv',
        'arn:aws:lambda:us-east-1:123456789012:function:orders:prod',
        'arn:aws:iam::aws:policy/ReadOnlyAccess',
        'arn:aws-us-gov:sqs:us-gov-west-1:123456789012:events',
      ]) {
        const d = match(text);
        expect(d.snippet, text).toBe('arn');
        expect(ids(d), text).toEqual(['CLD-03']);
        expect(d.candidates[0]!.handoff).toEqual({
          input: { arn: text },
          options: { mode: 'parse' },
          what: 'the pasted ARN',
        });
      }
    });

    it('rejects incomplete ARNs, trailing prose and multiline text', () => {
      for (const text of [
        'arn:',
        'arn:aws',
        'arn:aws:s3:::',
        'arn:aws:s3:::foo is not accessible, please help',
        'arn:aws:s3:::a\narn:aws:s3:::b',
        'arn:custom:s3:::bucket',
      ]) {
        expect(ids(detectPaste(text)), text).toBe('unknown');
      }
    });
  });

  describe('UUID and hex hashes', () => {
    it('offers SWE-04 in inspect mode for a UUID or urn:uuid', () => {
      const bare = '017F22E2-79B0-7CC3-98C4-DC0C0C07398F';
      const d = match(bare);
      expect(d.snippet).toBe('uuid');
      expect(ids(d)).toEqual(['SWE-04']);
      expect(d.candidates[0]!.handoff).toEqual({
        input: { id: bare },
        options: { mode: 'inspect' },
        what: 'the pasted UUID',
      });
      const urn = match(`urn:uuid:${bare}`);
      expect(urn.candidates[0]!.handoff.input).toEqual({ id: bare });
    });

    it('offers SWE-04 in hash mode for SHA-1, SHA-256, SHA-384 and SHA-512 hex digests', () => {
      const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
      for (const [len, name, likely] of [
        [40, 'SHA-1', false],
        [64, 'SHA-256', true],
        [96, 'SHA-384', true],
        [128, 'SHA-512', true],
      ] as const) {
        const digest = sha256.repeat(2).slice(0, len);
        const d = match(digest);
        expect(d.snippet, name).toBe('hash');
        expect(d.label, name).toBe(`${name} hash`);
        expect(ids(d), name).toEqual(['SWE-04']);
        expect(d.candidates[0]!.likely, name).toBe(likely);
        expect(d.candidates[0]!.handoff.options).toEqual({ mode: 'hash' });
      }
    });

    it('rejects MD5 (32 hex) and non-hex strings', () => {
      expect(ids(detectPaste('900150983cd24fb0d6963f7d28e17f72'))).toBe('unknown');
      expect(ids(detectPaste('g'.repeat(64)))).toBe('unknown');
      expect(ids(detectPaste('017F22E2-79B0-7CC3-98C4-DC0C0C07398'))).toBe('unknown');
    });
  });

  describe('TOML before JSON', () => {
    it('recognises TOML starting with [section] before the JSON fallback', () => {
      const snippet = '[tool.pytest]\naddopts = "-q"\nminversion = "8.0"';
      const d = match(snippet);
      expect(d.snippet).toBe('toml');
      expect(d.label).toBe('TOML');
      expect(ids(d)).toEqual(['SWE-07']);
      expect(d.candidates[0]!.handoff.options).toEqual({ sourceFormat: 'toml', targetFormat: 'json' });
    });

    it('labels oversized TOML pastes as TOML rather than JSON', () => {
      const big = '[tool]\nname = "demo"\n' + 'x = "a"\n'.repeat(Math.ceil(MAX_PASTE_CHARS / 8) + 10);
      const d = match(big);
      expect(d.snippet).toBe('toml');
      expect(d.candidates[0]!.tooLarge).toBe(true);
    });

    it('keeps JSON arrays and broken JSON-like brackets as JSON, not TOML', () => {
      expect(match('[1, 2, 3]').snippet).toBe('json');
      expect(match('[{"a": 1}]').snippet).toBe('json');
      expect(match('[tool]').snippet).toBe('json');
    });

    it('keeps T-SQL with bracketed table names as SQL, not TOML', () => {
      for (const query of [
        'SELECT *\nFROM\n[orders]\nWHERE\nid = 1',
        'UPDATE\n[orders]\nSET\nstatus = 1',
      ]) {
        const d = match(query);
        expect(d.snippet, query).toBe('sql');
        expect(ids(d), query).toEqual(['SQL-04']);
      }
    });

    it('does not label INI files with bare unquoted values as TOML', () => {
      expect(match('[default]\nregion = us-east-1').snippet).not.toBe('toml');
    });

    it('stays fast on long dot runs inside brackets (no catastrophic backtracking)', () => {
      const start = performance.now();
      for (const line of [`[${'.'.repeat(5000)}] 100%`, `[${'a.'.repeat(30)}b!`]) {
        const d = detectPaste(line);
        expect(d.kind === 'match' ? d.snippet : d.kind).not.toBe('toml');
      }
      expect(performance.now() - start).toBeLessThan(100);
    });
  });

  describe('YAML', () => {
    it('offers SWE-07 and SWE-03 for multi-line YAML configs', () => {
      const snippet = 'version: 2\nmodels:\n  - name: orders\n    description: Daily orders';
      const d = match(snippet);
      expect(d.snippet).toBe('yaml');
      expect(ids(d)).toEqual(['SWE-07', 'SWE-03']);
      expect(d.candidates.every((c) => c.likely)).toBe(true);
      expect(d.candidates[0]!.handoff.options).toEqual({ sourceFormat: 'yaml', targetFormat: 'json' });
      expect(d.candidates[1]!.handoff.options).toEqual({ format: 'yaml' });
    });

    it('marks flat key: text lines as a guess rather than a sure YAML match', () => {
      const d = match('Note: call me.\nWarning: it is late.');
      expect(d.snippet).toBe('yaml');
      expect(d.candidates.every((c) => !c.likely)).toBe(true);
    });

    it('rejects single-line colons, prose with colons and URLs', () => {
      for (const text of [
        'Note: deploy at 5pm',
        'Note: please check the logs.\nEverything else looks fine.',
        'https://example.com\nhttps://example.org',
      ]) {
        expect(ids(detectPaste(text)), text).toBe('unknown');
      }
    });
  });

  describe('CSV', () => {
    it('offers DAT-03 and DAT-19 for comma-separated rows with matching columns', () => {
      const snippet = 'id,name,amount\n1,"Alice, Jr.",12.50\n2,Bob,9.00';
      const d = match(snippet);
      expect(d.snippet).toBe('csv');
      expect(ids(d)).toEqual(['DAT-03', 'DAT-19']);
      expect(d.candidates.every((c) => c.likely)).toBe(true);
    });

    it('marks 2-row 2-column comma text as a guess rather than a sure CSV match', () => {
      const d = match('Hello, world\nGoodbye, moon');
      expect(d.snippet).toBe('csv');
      expect(d.candidates.every((c) => !c.likely)).toBe(true);
    });

    it('rejects prose with commas, single lines and unequal column counts', () => {
      for (const text of [
        'Hello world, this is a sentence.\nAnother line, with a comma.',
        'id,name',
        'id,name,amount\n1,Alice',
        'id,name\n1,"unclosed',
      ]) {
        expect(ids(detectPaste(text)), text).toBe('unknown');
      }
    });
  });

  describe('ID list (last check)', () => {
    it('offers DAT-21 as a guess for 3+ short one-per-line values with no spaces', () => {
      const snippet = 'ORD-1001\nORD-1002\nORD-1003';
      const d = match(snippet);
      expect(d.snippet).toBe('id-list');
      expect(ids(d)).toEqual(['DAT-21']);
      expect(d.candidates[0]!.likely).toBe(false);
      expect(d.candidates[0]!.handoff.input).toEqual({ listA: snippet, listB: '' });
    });

    it('rejects fewer than 3 lines, single words, numbers and prose with spaces', () => {
      for (const text of [
        'ORD-1001',
        'ORD-1001\nORD-1002',
        '42',
        'hello world\nfoo bar\nbaz qux',
        'const a = 1;\nconst b = 2;\nconst c = 3;',
      ]) {
        expect(ids(detectPaste(text)), text).toBe('unknown');
      }
    });
  });

  describe('raw text preservation, NDJSON and oversized pastes (#217)', () => {
    it('preserves leading/trailing spaces, CRLF line endings and YAML trailing blank lines in handoff', () => {
      const idsWithSpaces = ' A100\nA200\nA300 ';
      const dIds = match(idsWithSpaces);
      expect(dIds.snippet).toBe('id-list');
      expect(dIds.candidates[0]!.handoff.input).toEqual({ listA: idsWithSpaces, listB: '' });

      const crlfCsv = 'id,name\r\n1,Alice\r\n2,Bob\r\n';
      const dCsv = match(crlfCsv);
      expect(dCsv.snippet).toBe('csv');
      expect(dCsv.candidates[0]!.handoff.input).toEqual({ text: crlfCsv });

      const yamlKeepNewlines = 'version: 2\ntext: |+\n  hello\n\n';
      const dYaml = match(yamlKeepNewlines);
      expect(dYaml.snippet).toBe('yaml');
      expect(dYaml.candidates[0]!.handoff.input).toEqual({ text: yamlKeepNewlines });
      expect(dYaml.candidates[1]!.handoff.input).toEqual({ before: yamlKeepNewlines, after: '' });
    });

    it('measures hand-off size on the original text, not the trimmed text', () => {
      const payload = '{"a":1}';
      // Padded with leading/trailing spaces so the raw JSON exceeds MAX_PASTE_CHARS when serialized.
      const padded = ' '.repeat(MAX_PASTE_CHARS - payload.length) + payload;
      expect(padded.length).toBe(MAX_PASTE_CHARS);
      const d = match(padded);
      expect(d.snippet).toBe('json');
      expect(d.candidates[0]!.tooLarge).toBe(true);
      expect(d.candidates[0]!.handoff.input).toBeUndefined();
    });

    it('recognises flat and nested NDJSON for DAT-05 while keeping pretty-printed JSON on DAT-02', () => {
      for (const sample of [
        '{"id":1}\n{"id":2}',
        '{"id":1,"meta":{"tag":"a"}}\r\n{"id":2,"meta":{"tag":"b"}}\r\n',
      ]) {
        const d = match(sample);
        expect(d.snippet, sample).toBe('ndjson');
        expect(d.label, sample).toBe('NDJSON');
        expect(ids(d), sample).toEqual(['DAT-05']);
        expect(d.candidates[0]!.handoff.input).toEqual({ text: sample });
      }

      const pretty = '{\n  "id": 1,\n  "name": "orders"\n}';
      const dPretty = match(pretty);
      expect(dPretty.snippet).toBe('json');
      expect(ids(dPretty)).toEqual(['DAT-02']);
      expect(dPretty.candidates[0]!.handoff.input).toEqual({ text: pretty });
    });

    it('recognises oversized CSV cut mid-row without reporting a prefix row count', () => {
      const row = '1001,"Alice, Jr.",42.50\n';
      const bigCsv = 'id,name,amount\n' + row.repeat(Math.ceil(MAX_PASTE_CHARS / row.length) + 20);
      expect(bigCsv.length).toBeGreaterThan(MAX_PASTE_CHARS);
      // Confirm the 16 KiB sample cuts mid-row.
      expect(bigCsv.slice(0, MAX_PASTE_CHARS).endsWith('\n')).toBe(false);
      const d = match(bigCsv);
      expect(d.snippet).toBe('csv');
      expect(d.label).toBe('CSV');
      expect(ids(d)).toEqual(['DAT-03', 'DAT-19']);
      expect(d.candidates[0]!.reason).not.toMatch(/\d+ comma-separated rows/);
    });

    it('samples bounded rows for high row counts and wide rows on both sides of 16 KiB (#217)', () => {
      const manyNdjson = '{"a":1}\n'.repeat(2001);
      expect(manyNdjson.length).toBeLessThanOrEqual(MAX_PASTE_CHARS);
      const dManyNdjson = match(manyNdjson);
      expect(dManyNdjson.snippet).toBe('ndjson');
      expect(ids(dManyNdjson)[0]).toBe('DAT-05');

      const manyCsv = 'a,b\n' + '1,2\n'.repeat(2000);
      expect(manyCsv.length).toBeLessThanOrEqual(MAX_PASTE_CHARS);
      const dManyCsv = match(manyCsv);
      expect(dManyCsv.snippet).toBe('csv');
      expect(dManyCsv.label).toBe('CSV');
      expect(ids(dManyCsv)).toEqual(['DAT-03', 'DAT-19']);

      const wideNdjson = `{"s":"${'a'.repeat(600)}"}\n`.repeat(30);
      expect(wideNdjson.length).toBeGreaterThan(MAX_PASTE_CHARS);
      const dWideNdjson = match(wideNdjson);
      expect(dWideNdjson.snippet).toBe('ndjson');
      expect(ids(dWideNdjson)[0]).toBe('DAT-05');

      const wideCsv = 'id,s\n' + `1,${'a'.repeat(1100)}\n`.repeat(16);
      expect(wideCsv.length).toBeGreaterThan(MAX_PASTE_CHARS);
      const dWideCsv = match(wideCsv);
      expect(dWideCsv.snippet).toBe('csv');
      expect(dWideCsv.label).toBe('CSV');
      expect(ids(dWideCsv)).toEqual(['DAT-03', 'DAT-19']);
    });

    it('recognises oversized flat NDJSON, YAML and one-per-line ID lists', () => {
      const ndjsonRow = '{"id":1,"status":"paid"}\n';
      const bigNdjson = ndjsonRow.repeat(Math.ceil(MAX_PASTE_CHARS / ndjsonRow.length) + 10);
      expect(match(bigNdjson).snippet).toBe('ndjson');
      expect(ids(match(bigNdjson))).toEqual(['DAT-05']);

      const yamlItem = '  - name: model_item_name\n    owner: data_team\n';
      const bigYaml = 'version: 2\nmodels:\n' + yamlItem.repeat(Math.ceil(MAX_PASTE_CHARS / yamlItem.length) + 10);
      expect(match(bigYaml).snippet).toBe('yaml');
      expect(ids(match(bigYaml))).toEqual(['SWE-07', 'SWE-03']);

      const bigIds = Array.from({ length: 2000 }, (_, i) => `ORD-${10000 + i}`).join('\n');
      expect(bigIds.length).toBeGreaterThan(MAX_PASTE_CHARS);
      const dIds = match(bigIds);
      expect(dIds.snippet).toBe('id-list');
      expect(dIds.label).toBe('List of values');
      expect(ids(dIds)).toEqual(['DAT-21']);
    });
  });
});
