import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectFile, SNIFF_BYTES, type FileSample } from '@dataopskit/core';
import { idn01Tool } from '@dataopskit/tool-idn-01';
import { snf01Tool } from '@dataopskit/tool-snf-01';
import { LIVE_TOOLS } from './registry.ts';
import { createMountGuard, doctorTool, dropCatalog, flattenerTool, formatSize, IN_PLACE, isCompareDataFile, looksNested, multiFileNotice, offersDiagnosis, offersFlattener } from './home-drop.ts';
import { dat19Tool } from '@dataopskit/tool-dat-19';
import { STUDIO_PANELS } from './data-studio.ts';
import { FILE_LIMITS } from '@dataopskit/tool-dat-03/logic';
import { dat05Tool } from '@dataopskit/tool-dat-05';
import { MAX_BYTES as FLATTEN_MAX_BYTES } from '@dataopskit/tool-dat-05/logic';

const root = new URL('../../../../', import.meta.url);
const read = (path: string) => new Uint8Array(readFileSync(new URL(path, root)));
const text = (s: string) => new TextEncoder().encode(s);

function sample(name: string, bytes: Uint8Array, size = bytes.length): FileSample {
  return { name, type: '', size, head: bytes.slice(0, SNIFF_BYTES) };
}

const catalog = dropCatalog(LIVE_TOOLS);
const detect = (name: string, bytes: Uint8Array, size?: number) => detectFile(sample(name, bytes, size), catalog);
const ids = (d: ReturnType<typeof detect>) => (d.kind === 'match' ? d.matches.map((m) => m.id) : []);

const STUDIO = ['DAT-03', 'DAT-01', 'SQL-07', 'SQL-04', 'DAT-12', 'DAT-22', 'DAT-04'];

describe('home drop zone catalog (issue #62)', () => {
  it('lists every live tool that declares detects, and each one opens in place', () => {
    const declared = LIVE_TOOLS.filter((t) => t.detects?.length).map((t) => t.id);
    expect(catalog.map((t) => t.id)).toEqual(declared);
    for (const id of declared) expect(IN_PLACE[id], id).toBeDefined();
    for (const { id } of STUDIO_PANELS) expect(IN_PLACE[id], id).toBe('studio');
  });

  it.each([
    ['orders.csv', 'packages/tools/DAT-03/fixtures/types.csv', 'CSV'],
    ['tab.tsv', 'packages/tools/DAT-03/fixtures/tab.tsv', 'TSV'],
    ['events.json', 'packages/tools/DAT-03/fixtures/events.json', 'JSON'],
    ['events.ndjson', 'packages/tools/DAT-03/fixtures/events.ndjson', 'NDJSON'],
    ['orders.parquet', 'packages/tools/DAT-03/fixtures/orders-snappy.parquet', 'Parquet'],
  ])('offers Data Studio for %s', (name, path, label) => {
    const d = detect(name, read(path));
    expect(ids(d)).toEqual(STUDIO);
    expect(d.kind === 'match' && d.label).toBe(label);
  });

  it('offers SQL Studio alone for a .sql file', () => {
    const d = detect('report.sql', text('select 1;\n'));
    expect(ids(d)).toEqual(['SQL-04']);
    expect(d.kind === 'match' && d.label).toBe('SQL');
  });

  it('offers the JWT Inspector for a JWT in a text file, whatever its name', () => {
    const d = detect('token.txt', text(`${idn01Tool.sample.input.token}\n`));
    expect(ids(d)).toEqual(['IDN-01']);
    expect(d.kind === 'match' && d.label).toBe('JWT');
    expect(ids(detect('token', text(idn01Tool.sample.input.token)))).toEqual(['IDN-01']);
  });

  it('offers SNF-01 first for a metering export, then Data Studio', () => {
    const d = detect('metering.csv', text(snf01Tool.sample.input));
    expect(ids(d)).toEqual(['SNF-01', ...STUDIO]);
    expect(d.kind === 'match' && d.label).toBe('Snowflake WAREHOUSE_METERING_HISTORY export');
    // Quoted, mixed-case headers with an extra column still match.
    expect(ids(detect('quoted.csv', read('packages/tools/SNF-01/fixtures/quoted.csv')))[0]).toBe('SNF-01');
    // A missing required column is an ordinary CSV.
    expect(ids(detect('m.csv', read('packages/tools/SNF-01/fixtures/missing-column.csv')))).toEqual(STUDIO);
  });

  it('offers ORC-11 first for a dbt manifest or run results, even a large minified one, then Data Studio', () => {
    const manifest = read('packages/tools/ORC-11/fixtures/sample/manifest.json');
    const d = detect('manifest.json', manifest);
    expect(ids(d)).toEqual(['ORC-11', ...STUDIO]);
    expect(d.kind === 'match' && d.label).toBe('dbt manifest.json');
    const minified = text(JSON.stringify(JSON.parse(new TextDecoder().decode(manifest))));
    expect(minified.length).toBeGreaterThan(SNIFF_BYTES / 2);
    // 30 MiB on disk: under the 64 MiB manifest limit, not the 32 MiB JSON limit of Data Studio.
    const big = detect('manifest.json', new Uint8Array([...minified, ...text(' '.repeat(SNIFF_BYTES))]), 30 * 1024 * 1024);
    expect(ids(big)[0]).toBe('ORC-11');
    expect(big.kind === 'match' && big.matches[0]!.tooLarge).toBe(false);
    expect(ids(detect('run_results.json', read('packages/tools/ORC-11/fixtures/sample/run_results.json')))[0]).toBe('ORC-11');
  });

  it('offers YAML, TOML, Delta commit logs and Duplicate Finder (#206)', () => {
    const yml = detect('schema.yml', text('version: 2\nmodels:\n  - name: orders\n'));
    expect(ids(yml)).toEqual(['SWE-03', 'SWE-07']);
    expect(yml.kind === 'match' && yml.label).toBe('YAML');

    const toml = detect('pyproject.toml', text('[tool.pytest]\naddopts = "-q"\n'));
    expect(ids(toml)).toEqual(['SWE-07']);
    expect(toml.kind === 'match' && toml.label).toBe('TOML');

    const delta = detect('00000000000000000000.json', text('{"commitInfo":{"timestamp":1700000000000}}\n'));
    expect(ids(delta)).toEqual(['DBX-07', ...STUDIO]);
    expect(delta.kind === 'match' && delta.label).toBe('Delta transaction log commit');
    expect(delta.kind === 'match' && delta.matches[0]!.specific).toBe(true);
  });

    it('says there is no tool for an unknown file', () => {
    expect(detect('photo.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toEqual({ kind: 'unknown', label: 'PNG image' });
    expect(detect('notes.md', text('# Notes\n'))).toEqual({ kind: 'unknown', label: 'Text' });
    expect(detect('data.xlsx', text('PK\x03\x04'))).toEqual({ kind: 'unknown', label: 'ZIP archive (including .xlsx)' });
  });

  it('reports an empty file', () => {
    expect(detect('empty.csv', new Uint8Array())).toEqual({ kind: 'empty' });
  });

  it('follows the content when the extension misleads', () => {
    // Parquet named .csv opens as Parquet (DAT-03 reads the PAR1 header first).
    const parquet = detect('really-parquet.csv', read('packages/tools/DAT-03/fixtures/orders-snappy.parquet'));
    expect(ids(parquet)).toEqual(STUDIO);
    expect(parquet.kind === 'match' && parquet.label).toBe('Parquet');
    // A binary file named .csv, .json or .sql is offered to no one.
    const binary = new Uint8Array([0x00, 0x01, 0xfe, 0xff]);
    for (const name of ['x.csv', 'x.json', 'x.sql']) expect(detect(name, binary)).toEqual({ kind: 'unknown', label: 'Binary file' });
    // A Windows-1252 or UTF-16 CSV says so (#43); still no Data Studio tool reads it.
    expect(detect('windows-1252.csv', read('packages/tools/DAT-19/fixtures/windows-1252.csv'))).toEqual({ kind: 'unknown', label: 'CSV, not UTF-8' });
    expect(detect('utf16le.csv', read('packages/tools/DAT-19/fixtures/utf16le.csv'))).toEqual({ kind: 'unknown', label: 'CSV, UTF-16' });
    // A .parquet name without the PAR1 header is not Parquet.
    expect(detect('fake.parquet', text('a,b\n1,2\n')).kind).toBe('unknown');
    // A JWT named .csv is still a JWT first.
    expect(ids(detect('token.csv', text(idn01Tool.sample.input.token)))).toEqual(['IDN-01', ...STUDIO]);
  });

  it('marks tools whose limit an oversized file exceeds, by format (issue #57)', () => {
    const MiB = 1024 * 1024;
    const d = detect('huge.csv', text('a,b\n1,2\n'), 300 * MiB);
    expect(d.kind).toBe('match');
    if (d.kind !== 'match') return;
    expect(d.matches.every((m) => m.tooLarge)).toBe(true);
    expect(d.matches[0]!.maxInputBytes).toBe(FILE_LIMITS.CSV);
    // The same size of Parquet is within its own, larger limit.
    const parquet = detect('huge.parquet', read('packages/tools/DAT-03/fixtures/orders-zstd.parquet'), 300 * MiB);
    expect(parquet.kind === 'match' && parquet.matches.map((m) => [m.id, m.tooLarge, m.maxInputBytes])).toEqual(
      STUDIO.map((id) => [id, false, FILE_LIMITS.Parquet]),
    );
    const json = detect('huge.ndjson', text('{"a":1}\n'), 300 * MiB);
    expect(json.kind === 'match' && json.matches[0]!.maxInputBytes).toBe(FILE_LIMITS.JSON);
    // A .sql file opens in SQL-04's editor, up to 1 MiB.
    const sql = detect('big.sql', text('select 1'), 2 * MiB);
    expect(sql.kind === 'match' && sql.matches.find((m) => m.id === 'SQL-04')).toMatchObject({ tooLarge: true, maxInputBytes: MiB });
    // SNF-01's limit is 16 MiB; a 20 MiB export is too large for it but not for Data Studio.
    const metering = detect('big-metering.csv', text(snf01Tool.sample.input), 20 * 1024 * 1024);
    expect(metering.kind === 'match' && metering.matches.map((m) => [m.id, m.tooLarge])).toEqual([
      ['SNF-01', true],
      ...STUDIO.map((id) => [id, false]),
    ]);
  });

  it('formats sizes', () => {
    expect(formatSize(1)).toBe('1 byte');
    expect(formatSize(2150)).toBe('2.1 KiB');
    expect(formatSize(30 * 1024 * 1024)).toBe('30.0 MiB');
  });
});

describe('CSV File Load Doctor on the home page (#43)', () => {
  it('is offered by name, opened in place, with its own input limit', () => {
    expect(doctorTool(LIVE_TOOLS)).toEqual({
      id: 'DAT-19',
      name: dat19Tool.name,
      slug: dat19Tool.slug,
      opener: 'doctor',
      detects: [],
      maxInputBytes: dat19Tool.limits.maxInputBytes,
    });
    expect(doctorTool([])).toBeNull();
    // It declares no detects, so it never joins the detection catalog.
    expect(catalog.some((t) => t.id === 'DAT-19')).toBe(false);
  });

  it('is offered for delimited text names only', () => {
    for (const name of ['orders.csv', 'ORDERS.TSV', 'export.txt', ' padded.csv ']) expect(offersDiagnosis(name), name).toBe(true);
    for (const name of ['orders.json', 'orders.parquet', 'orders.csv.gz', 'orders.sql', 'csv']) expect(offersDiagnosis(name), name).toBe(false);
  });

  it('is the answer for a Windows-1252 CSV, which no detected tool opens', () => {
    expect(detect('windows-1252.csv', read('packages/tools/DAT-19/fixtures/windows-1252.csv')).kind).toBe('unknown');
  });
});

describe('JSON Flattener on the home page (#153)', () => {
  const flattener = flattenerTool(LIVE_TOOLS)!;

  it('is offered by name, opened in place, with its own input limit', () => {
    expect(flattener).toEqual({
      id: 'DAT-05',
      name: dat05Tool.name,
      slug: dat05Tool.slug,
      opener: 'flatten',
      detects: [],
      maxInputBytes: FLATTEN_MAX_BYTES,
    });
    expect(flattenerTool([])).toBeNull();
    // It declares no detects, so it never joins the detection catalog, and Data Studio's offers are unchanged.
    expect(catalog.some((t) => t.id === 'DAT-05')).toBe(false);
    expect(ids(detect('events.json', read('packages/tools/DAT-03/fixtures/events.json')))).toEqual(STUDIO);
  });

  it.each([
    ['an array of records with an object', '[{"id":1,"meta":{"tag":"a"}},{"id":2}]'],
    ['an array of records with an array', '[{"order":1,"items":[{"sku":"A"}]}]'],
    ['NDJSON with a nested line', '{"id":1}\n{"id":2,"tags":["a"]}'],
    ['one document that wraps its records', '{"data":[{"a":1}]}'],
    ['records inside nested arrays', '[[{"a":1}]]'],
    ['a document cut off after nesting starts', '[{"a":1},{"b":{"c"'],
    ['pretty-printed JSON after a byte order mark', '\ufeff[\n  {\n    "a": { "b": 1 }\n  }\n]'],
  ])('reads %s as nested', (_, text) => {
    expect(looksNested(text)).toBe(true);
  });

  it.each([
    ['flat records', '[{"id":1,"name":"Ana"},{"id":2,"extra":"x"}]'],
    ['flat NDJSON', '{"id":1,"a":"x"}\n{"id":2,"b":false}\n'],
    ['empty objects and arrays', '{"o":{},"items":[ ]}\n{"a":[]}'],
    ['braces inside strings', '[{"a":"{\\"b\\": [1]}","c":"]}"}]'],
    ['an array of scalars', '[1, "two", null]'],
    ['an array of flat arrays', '[[1,2],[3,4]]'],
    ['a document cut off right after an inner bracket opens', '[{"a":['],
    ['a document cut off inside a string', '[{"a":"{\\"b'],
    ['CSV', 'a,b\n1,2\n'],
    ['a stray close', ']{"a":{"b":1}}'],
    ['nothing', ''],
  ])('reads %s as not nested', (_, text) => {
    expect(looksNested(text)).toBe(false);
  });

  const file = (name: string, json: string, size?: number) => {
    const head = text(json);
    return offersFlattener(flattener, { name, size: size ?? head.length }, head.slice(0, SNIFF_BYTES));
  };

  it('is offered for a nested .json, .ndjson or .jsonl file within its limit', () => {
    expect(file('events.json', '[{"id":1,"meta":{"tag":"a"}}]')).toBe(true);
    expect(file('EVENTS.NDJSON', '{"id":1,"meta":{"tag":"a"}}\n')).toBe(true);
    expect(file('events.jsonl', '{"id":1,"meta":{"tag":"a"}}\n')).toBe(true);
    expect(file('orders.json', dat05Tool.sample.input.text)).toBe(true);
    expect(file('deep.json', new TextDecoder().decode(read('packages/tools/DAT-05/fixtures/deep.json')))).toBe(true);
  });

  it('is not offered for flat records, which stay with Data Studio', () => {
    expect(file('events.ndjson', new TextDecoder().decode(read('packages/tools/DAT-05/fixtures/events.ndjson')))).toBe(false);
    expect(file('flat.json', '[{"id":1,"name":"Ana"}]')).toBe(false);
  });

  it('is offered up to its input limit and not one byte over it', () => {
    const nested = '[{"id":1,"meta":{"tag":"a"}}]';
    expect(file('big.json', nested, FLATTEN_MAX_BYTES)).toBe(true);
    expect(file('big.json', nested, FLATTEN_MAX_BYTES + 1)).toBe(false);
    expect(file('huge.ndjson', nested, 30 * 1024 * 1024)).toBe(false);
  });

  it('is not offered for other names or for text that is not UTF-8', () => {
    const nested = '{"a":{"b":1}}';
    for (const name of ['nested.txt', 'nested.csv', 'nested', 'nested.json.gz']) expect(file(name, nested), name).toBe(false);
    expect(offersFlattener(flattener, { name: 'x.json', size: 9 }, new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x7b, 0xe9, 0x7d, 0x7d]))).toBe(false);
  });
});

describe('multi-file drop notice (#217)', () => {
  it('returns null for a single file and notes when only the first of multiple files is used', () => {
    expect(multiFileNotice([{ name: 'a.csv' }])).toBeNull();
    expect(multiFileNotice([{ name: 'left.csv' }, { name: 'right.parquet' }])).toEqual({
      statusSuffix: ' Only the first of 2 dropped files was used.',
      compareLinks: true,
    });
    expect(multiFileNotice([{ name: 'a.sql' }, { name: 'b.sql' }])).toEqual({
      statusSuffix: ' Only the first of 2 dropped files was used.',
      compareLinks: false,
    });
    expect(multiFileNotice([{ name: 'a.csv' }, { name: 'b.csv' }, { name: 'c.csv' }])).toEqual({
      statusSuffix: ' Only the first of 3 dropped files was used.',
      compareLinks: false,
    });
  });

  it('recognises tabular and JSON data extensions for Data Diff and Join Checker', () => {
    for (const name of ['a.csv', 'A.TSV', 'b.parquet', 'c.json', 'd.ndjson', 'e.jsonl']) {
      expect(isCompareDataFile(name), name).toBe(true);
    }
    for (const name of ['a.sql', 'b.yml', 'c.txt', 'd.png']) {
      expect(isCompareDataFile(name), name).toBe(false);
    }
  });
});

describe('createMountGuard', () => {
  it('removes only the closed tool host when a new tool mounts during async close', async () => {
    const guard = createMountGuard<string>();
    const hosts = new Set<string>();
    let resolveFirstClose!: () => void;
    const firstCloseDone = new Promise<void>((r) => {
      resolveFirstClose = r;
    });

    hosts.add('host-1');
    guard.mount({ host: 'host-1', close: () => firstCloseDone });

    let hiddenCount = 0;
    const closing = guard.close(
      () => {
        hiddenCount += 1;
      },
      (host) => {
        hosts.delete(host);
      },
    );
    expect(hiddenCount).toBe(1);
    expect(guard.current()).toBeNull();

    // While host-1's async close() is still awaiting engine teardown, a second tool mounts.
    hosts.add('host-2');
    guard.mount({ host: 'host-2', close: async () => {} });

    // Now host-1 finishes closing: only host-1 is removed; host-2 stays intact.
    resolveFirstClose();
    await closing;

    expect(hosts.has('host-1')).toBe(false);
    expect(hosts.has('host-2')).toBe(true);
    expect(guard.current()?.host).toBe('host-2');
  });
});
