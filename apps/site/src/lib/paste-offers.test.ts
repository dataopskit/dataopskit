import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectPaste, PASTE_SOURCE, type PasteDetection } from '@dataopskit/core/detect-text';
import { sendHandoff, takeHandoff } from '@dataopskit/core/handoff';
import type { ToolDef } from '@dataopskit/core';
import { LIVE_TOOLS } from './registry.ts';
import { exceedsToolLimit, looksLikeLargeTsv, PASTE_IN_PLACE, PASTE_RECEIVERS, pasteCatalog, pasteStatus, stripJwtPaste, tooLargeNote, withFlattener, withHomeJwt, withLargeTable } from './paste-offers.ts';
import { MAX_HANDOFF_BYTES } from '@dataopskit/core/handoff';
import { FILE_LIMITS } from '@dataopskit/tool-dat-03/logic';
import { MAX_BYTES as FLATTEN_MAX_BYTES } from '@dataopskit/tool-dat-05/logic';

class MemoryStorage {
  readonly data = new Map<string, string>();
  getItem = (key: string) => this.data.get(key) ?? null;
  setItem = (key: string, value: string) => void this.data.set(key, value);
  removeItem = (key: string) => void this.data.delete(key);
}

const b64url = (s: string) => Buffer.from(s).toString('base64url');
const JWT = `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url('{"sub":"synthetic","exp":1893456000}')}.c2lnbmF0dXJl`;

/** One paste of each kind a tool here reads, all valid input for every tool offered. */
const PASTES = [
  "id\tname\n007\tAlex",
  `Bearer ${JWT}`,
  'arn:aws:s3:::my-bucket/key.csv',
  '017F22E2-79B0-7CC3-98C4-DC0C0C07398F',
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  '[tool.pytest]\naddopts = "-q"',
  'version: 2\nmodels:\n  - name: orders',
  'id,name,amount\n1,Alice,12.5\n2,Bob,9.0',
  'ORD-1001\nORD-1002\nORD-1003',
  '*/5 * * * *',
  '0 9 * * MON-FRI',
  '0 0/15 9-17 ? * MON-FRI',
  '@daily',
  '1700000000',
  '1700000000123',
  '2026-12-02T18:30:00Z',
  '2026-12-02T18:30:00+05:30',
  '100.64.1.20',
  '10.42.5.17/24',
  '2001:db8::/48',
  '2001:db8::1',
  'prod 10.0.0.0/16\nstaging 10.1.0.0/16',
  '{"pipeline":"daily_orders","retries":3}',
  'SELECT region, count(*) FROM orders GROUP BY region',
];

const byId = new Map<string, ToolDef<unknown, unknown, unknown>>(LIVE_TOOLS.map((t) => [t.id, t]));
const match = (text: string) => {
  const d = detectPaste(text);
  if (d.kind !== 'match') throw new Error(`no match for ${text}`);
  return d;
};

describe('pasteCatalog', () => {
  it('lists the live receivers and in-place tools, by registry order, with names and slugs only', () => {
    const catalog = pasteCatalog(LIVE_TOOLS);
    const expectedIds = [...new Set([...PASTE_RECEIVERS, ...PASTE_IN_PLACE])].sort();
    expect(catalog.map((t) => t.id).sort()).toEqual(expectedIds);
    for (const tool of catalog) {
      // An in-place tool also carries its input limit, and DAT-20 also carries handoff: true for small Quick-Open transfers.
      const keys = tool.inPlace
        ? tool.handoff
          ? ['handoff', 'id', 'inPlace', 'maxInputBytes', 'name', 'slug']
          : ['id', 'inPlace', 'maxInputBytes', 'name', 'slug']
        : ['id', 'inPlace', 'name', 'slug'];
      expect(Object.keys(tool).sort()).toEqual(keys);
      expect(tool.inPlace).toBe(PASTE_IN_PLACE.has(tool.id));
      expect(Boolean(tool.handoff)).toBe(tool.id === 'DAT-20');
      if (tool.inPlace) {
        const expectedMax = tool.id === 'DAT-03' ? FILE_LIMITS.CSV : byId.get(tool.id)!.limits.maxInputBytes;
        expect(tool.maxInputBytes, tool.id).toBe(expectedMax);
      }
    }
  });

  it('never passes input through storage to a tool whose input is never shared', () => {
    for (const tool of pasteCatalog(LIVE_TOOLS)) {
      if (byId.get(tool.id)!.shareInput === 'never') {
        expect(tool.inPlace, tool.id).toBe(true);
        expect(tool.handoff, tool.id).toBeUndefined();
      }
    }
    const fake = { ...byId.get('NET-01')!, shareInput: 'never' as const };
    expect(pasteCatalog([fake])).toEqual([]);
  });

  it('only names receivers whose page reads the hand-off, with a #state= link read first', () => {
    for (const id of PASTE_RECEIVERS) {
      const ui = readFileSync(new URL(`../../../../packages/tools/${id}/ui.tsx`, import.meta.url), 'utf8');
      expect(ui, id).toMatch(/takeHandoff\(sessionStore\(\), \w+Tool\)/);
      expect(ui, id).toMatch(/restoreLink\((?:window\.)?location\.hash[,)]/);
    }
  });
});

describe('every offered paste fits its tool', () => {
  it.each(PASTES)('%s', async (text) => {
    const d = match(text);
    for (const candidate of d.candidates) {
      const tool = byId.get(candidate.id);
      expect(tool, candidate.id).toBeDefined();
      if (!PASTE_RECEIVERS.has(candidate.id)) continue;
      // Through the real hand-off: the receiving page gets the paste merged onto its sample.
      const storage = new MemoryStorage();
      expect(sendHandoff(storage, PASTE_SOURCE, tool!, candidate.handoff)).toMatchObject({ ok: true });
      const taken = takeHandoff(storage, tool!);
      expect(taken.ok && taken.handoff, `${candidate.id} ${JSON.stringify(taken)}`).toBeTruthy();
      if (!taken.ok || !taken.handoff) continue;
      expect(taken.handoff.from).toBe('paste');
      expect(taken.handoff.input).toMatchObject(candidate.handoff.input!);
      // And the tool reads it: nothing here offers a tool for input it then refuses. SQL Studio
      // needs the DuckDB engine to run, so only its schema check (above) applies here.
      if (candidate.id === 'SQL-04') continue;
      const result = await tool!.run(taken.handoff.input as never, taken.handoff.options as never, { signal: new AbortController().signal });
      expect(result.ok, `${candidate.id}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
    }
  });

  it('gives the JWT Inspector the bare token, which it decodes', async () => {
    const candidate = match(`Bearer ${JWT}`).candidates[0]!;
    expect(candidate.id).toBe('IDN-01');
    const tool = byId.get('IDN-01')!;
    const result = await tool.run(candidate.handoff.input as never, {} as never, { signal: new AbortController().signal });
    expect(result.ok).toBe(true);
  });
});

describe('JSON Flattener for a pasted nested JSON or NDJSON on Home (#153)', () => {
  const flattener = pasteCatalog(LIVE_TOOLS).find((t) => t.id === 'DAT-05')!;
  const offer = (text: string) => withFlattener(detectPaste(text), text, flattener);
  const flatten = async (text: string) => {
    const tool = byId.get('DAT-05')!;
    return tool.run({ text } as never, tool.sample.options as never, { signal: new AbortController().signal });
  };

  it('opens in place, with its own input limit', () => {
    expect(flattener).toEqual({ id: 'DAT-05', name: byId.get('DAT-05')!.name, slug: 'json-flattener', inPlace: true, maxInputBytes: FLATTEN_MAX_BYTES });
  });

  it('is offered first for nested JSON, with the whole paste, which it reads', async () => {
    const text = '[{"order":101,"buyer":{"name":"PRIVATE_BUYER"},"items":[{"sku":"A"}]}]';
    const d = offer(text);
    expect(d.kind === 'match' && d.label).toBe('JSON');
    expect(d.kind === 'match' && d.candidates.map((c) => [c.id, c.likely, c.tooLarge])).toEqual([['DAT-05', true, false], ['DAT-02', true, false]]);
    const candidate = d.kind === 'match' ? d.candidates[0]! : null;
    expect(candidate?.reason).toBe('JSON with nested records, to flatten into CSV');
    expect(candidate?.handoff).toEqual({ input: { text }, what: 'the pasted JSON' });
    expect((await flatten(text)).ok).toBe(true);
  });

  it('is offered alone for NDJSON instead of the JSON Formatter (#217)', async () => {
    const text = '{"id":1,"meta":{"tag":"a"}}\r\n{"id":2,"meta":{"tag":"b"}}\r\n';
    const d = offer(text);
    expect(d.kind === 'match' && d.label).toBe('NDJSON');
    expect(d.kind === 'match' && d.candidates.map((c) => [c.id, c.likely])).toEqual([['DAT-05', true]]);
    expect(d.kind === 'match' && d.candidates[0]!.handoff.what).toBe('the pasted NDJSON');
    expect(pasteStatus(d, 1, 0)).toBe('Pasted text: NDJSON. Open it in the tool below; nothing runs until you run it there.');
    expect((await flatten(text)).ok).toBe(true);
  });

  it('opens flat and nested NDJSON pastes too large for the hand-off, up to its own limit (#217)', async () => {
    for (const record of ['{"id":1,"meta":{"tag":"a"}}\n', '{"id":1,"tag":"a"}\n']) {
      const text = record.repeat(Math.ceil((MAX_HANDOFF_BYTES * 4) / record.length));
      const d = offer(text);
      expect(d.kind === 'match' && d.candidates.map((c) => [c.id, c.tooLarge]), record).toEqual([['DAT-05', false]]);
      expect(pasteStatus(d, 1, 0)).toBe('Pasted text: NDJSON. Open it in the tool below; nothing runs until you run it there.');
      expect((await flatten(text)).ok).toBe(true);
    }
    for (const text of [
      '{"a":1}\n'.repeat(2001),
      `{"s":"${'a'.repeat(600)}"}\n`.repeat(30),
    ]) {
      const d = offer(text);
      expect(d.kind === 'match' && d.candidates.map((c) => [c.id, c.tooLarge])).toEqual([['DAT-05', false]]);
      expect((await flatten(text)).ok).toBe(true);
    }
  });

  it('is not offered over its limit, counted in UTF-8 bytes', () => {
    const fill = (char: string, bytes: number) => `{"a":{"b":"${char.repeat(bytes)}"}}`;
    // 14 bytes of JSON around the string.
    const fits = fill('x', FLATTEN_MAX_BYTES - 14);
    expect(new TextEncoder().encode(fits).byteLength).toBe(FLATTEN_MAX_BYTES);
    expect(ids(offer(fits))[0]).toBe('DAT-05');
    expect(ids(offer(fill('x', FLATTEN_MAX_BYTES - 13)))).not.toContain('DAT-05');
    // Fewer characters than the limit, but more bytes.
    expect(ids(offer(fill('é', FLATTEN_MAX_BYTES / 2)))).not.toContain('DAT-05');
  });

  it('leaves flat JSON, other snippets and broken JSON to the tools that read them', () => {
    for (const text of ['{"pipeline":"daily_orders","retries":3}', '[{"a":[],"b":{}}]', '{"a":{"b":1}', '{"a":{"b":1}\n{"c":2}']) {
      const before = detectPaste(text);
      expect(withFlattener(before, text, flattener), text).toBe(before);
    }
    // The detected kind wins: a nested-looking paste that isn't JSON keeps its offers.
    for (const text of ['*/5 * * * *', `Bearer ${JWT}`]) {
      const before = detectPaste(text);
      expect(withFlattener(before, text, flattener)).toBe(before);
    }
  });

  it('is offered only where it is live and opens in place', () => {
    const text = '{"a":{"b":1}}';
    const before = detectPaste(text);
    expect(withFlattener(before, text, undefined)).toBe(before);
    expect(withFlattener(before, text, { ...flattener, inPlace: false })).toBe(before);
  });
});

const ids = (d: PasteDetection) => (d.kind === 'match' ? d.candidates.map((c) => c.id) : []);

describe('pasteStatus', () => {
  const unknown: PasteDetection = { kind: 'unknown' };
  it('names the snippet and says nothing runs, without repeating the paste', () => {
    const d = match('*/5 * * * *');
    const text = pasteStatus(d, 2, 0);
    expect(text).toBe('Pasted text: Cron expression (5 fields). Open it in a tool below; nothing runs until you run it there.');
    expect(text).not.toContain('*/5');
    expect(pasteStatus(match('100.64.1.20'), 1, 0)).toContain('Open it in the tool below');
  });

  it('says what the tools read when nothing matched, or when no live tool takes the match', () => {
    expect(pasteStatus(unknown, 0, 0)).toMatch(/^No tool here recognizes that paste\. Try a JWT, AWS ARN, UUID or SHA hash/);
    expect(pasteStatus(match('*/5 * * * *'), 0, 0)).toBe(pasteStatus(unknown, 0, 0));
  });

  it('says pasted CSV is read right away, and hedges uncertain CSV, SHA-1 and flat YAML guesses (#206)', () => {
    expect(pasteStatus(match('id,name,amount\n1,Alice,12.5\n2,Bob,9.0'), 2, 0)).toBe(
      'Pasted text: CSV (3 rows, 3 columns). Open it in a tool below, which reads it right away.',
    );
    expect(pasteStatus(match('Hello, world\nGoodbye, moon'), 2, 0)).toBe(
      'This may be CSV (2 rows, 2 columns). Open it in a tool below, which reads it right away.',
    );
    expect(pasteStatus(match('a'.repeat(40)), 1, 0)).toBe(
      'This may be a SHA-1 hash. Open it in the tool below; nothing runs until you run it there.',
    );
  });

  it('says when a paste is too large to pass on, and advises splitting oversized CSVs (#217, #226)', () => {
    expect(pasteStatus(match('{}'), 1, 1)).toBe('Pasted text: JSON. It is too large to pass on, so open the tool and paste it there.');
    expect(pasteStatus(match('id,name,amount\n1,Alice,12.5\n2,Bob,9.0'), 2, 2)).toBe(
      "Pasted text: CSV (3 rows, 3 columns). It exceeds the CSV tools' size limits; split the file into smaller parts before opening it.",
    );
    // When one CSV tool fits (e.g. DAT-03 between 128 MiB and 256 MiB) and the other is over limit, point to "the tool".
    expect(pasteStatus(match('id,name,amount\n1,Alice,12.5\n2,Bob,9.0'), 2, 1)).toBe(
      'Pasted text: CSV (3 rows, 3 columns). Open it in the tool below, which reads it right away.',
    );
  });

  it('explains where to open pasted CSV in Quick-Open (#217)', () => {
    expect(pasteStatus(match('id,name,amount\n1,Alice,12.5\n2,Bob,9.0'), 0, 0, { csvHomeOnly: true })).toBe(
      'Pasted text: CSV (3 rows, 3 columns). Paste CSV on the home page, or save it as a file to open in a CSV tool.',
    );
    expect(pasteStatus(match('Hello, world\nGoodbye, moon'), 0, 0, { csvHomeOnly: true })).toBe(
      'This may be CSV (2 rows, 2 columns). Paste CSV on the home page, or save it as a file to open in a CSV tool.',
    );
  });
});

describe('exceedsToolLimit, tooLargeNote and Home JWT boundaries (#217, #226)', () => {
  it('checks UTF-8 byte length against the tool input limit', () => {
    expect(exceedsToolLimit('abc', undefined)).toBe(false);
    expect(exceedsToolLimit('abc', 3)).toBe(false);
    expect(exceedsToolLimit('abcd', 3)).toBe(true);
    // "é" is 2 bytes in UTF-8: 2 characters = 4 bytes.
    expect(exceedsToolLimit('éé', 4)).toBe(false);
    expect(exceedsToolLimit('éé', 3)).toBe(true);
  });

  it('uses CSV-specific 256 MiB limit for DAT-03 and advises splitting files over limit', () => {
    const catalog = pasteCatalog(LIVE_TOOLS);
    const viewer = catalog.find((t) => t.id === 'DAT-03')!;
    const doctor = catalog.find((t) => t.id === 'DAT-19')!;
    expect(viewer.maxInputBytes).toBe(FILE_LIMITS.CSV);
    expect(viewer.maxInputBytes).toBeLessThan(FILE_LIMITS.Parquet);
    expect(tooLargeNote(doctor)).toBe(". Over this tool's 128.0 MiB limit: split the file into smaller parts first.");
    expect(tooLargeNote(viewer)).toBe(". Over this tool's 256.0 MiB limit: split the file into smaller parts first.");
    expect(tooLargeNote({ id: 'DAT-02', name: 'JSON Formatter', slug: 'json-formatter', inPlace: false })).toBe(
      '. Too large to pass on: paste it there.',
    );
  });

  it('recognises bounded whole JWTs up to IDN-01 limit on Home and strips Bearer prefix', () => {
    const jwtTool = pasteCatalog(LIVE_TOOLS).find((t) => t.id === 'IDN-01')!;
    const makeJwt = (repeat: number) =>
      [{ alg: 'none' }, { x: 'a'.repeat(repeat) }]
        .map((o) => Buffer.from(JSON.stringify(o)).toString('base64url'))
        .join('.') + '.';

    const borderJwt = makeJwt(12240); // 16,352 chars: detectPaste matches, handoffBytes > 16 KiB
    expect(stripJwtPaste(`Authorization: Bearer ${borderJwt}`)).toBe(borderJwt);
    expect(exceedsToolLimit(borderJwt, jwtTool.maxInputBytes)).toBe(false);

    const largeJwt = makeJwt(12500); // 16,699 chars: > MAX_PASTE_CHARS, still under 128 KiB
    expect(detectPaste(largeJwt).kind).toBe('unknown');
    const matched = withHomeJwt(detectPaste(largeJwt), `Bearer ${largeJwt}`, jwtTool);
    expect(matched.kind).toBe('match');
    if (matched.kind === 'match') {
      expect(matched.snippet).toBe('jwt');
      expect(matched.candidates[0]).toMatchObject({ id: 'IDN-01', tooLarge: false, handoff: { what: 'the pasted JWT' } });
      expect(matched.candidates[0]!.handoff.input).toBeUndefined();
    }

    // Above 128 KiB: stays unknown.
    const hugeJwt = makeJwt(100000);
    expect(exceedsToolLimit(hugeJwt, jwtTool.maxInputBytes)).toBe(true);
    expect(withHomeJwt({ kind: 'unknown' }, hugeJwt, jwtTool).kind).toBe('unknown');
  });

  it('recognises large TSV pastes around 16 KiB and 256 KiB boundaries while rejecting tab-indented code and logs', () => {
    const tableTool = pasteCatalog(LIVE_TOOLS).find((t) => t.id === 'DAT-20')!;
    expect(tableTool.inPlace).toBe(true);
    expect(tableTool.maxInputBytes).toBe(256 * 1024);

    // Just below 16 KiB: detectPaste recognises it directly.
    const row = '1001\t"line1\r\nline2"\t\r\n';
    const under16k = 'id\tnote\tempty\r\n' + row.repeat(Math.floor((MAX_HANDOFF_BYTES - 100) / row.length));
    expect(under16k.length).toBeLessThan(MAX_HANDOFF_BYTES);
    expect(detectPaste(under16k)).toMatchObject({ kind: 'match', snippet: 'table' });

    // Just above 16 KiB: withLargeTable recognises it (including empty cells, trailing empty col, CRLF, quoted line breaks).
    const over16k = 'id\tnote\tempty\r\n' + row.repeat(Math.ceil((MAX_HANDOFF_BYTES + 200) / row.length));
    expect(over16k.length).toBeGreaterThan(MAX_HANDOFF_BYTES);
    expect(exceedsToolLimit(over16k, tableTool.maxInputBytes)).toBe(false);
    expect(withLargeTable(detectPaste(over16k), over16k, tableTool)).toMatchObject({
      kind: 'match',
      snippet: 'table',
      candidates: [{ id: 'DAT-20', tooLarge: true }],
    });

    // TSV > 16 KiB whose cells contain commas still goes to DAT-20 instead of CSV.
    const commaTsv = 'id\taddr\n' + '1\t"123 Main, Apt 4"\n'.repeat(1000);
    expect(commaTsv.length).toBeGreaterThan(MAX_HANDOFF_BYTES);
    expect(withLargeTable(detectPaste(commaTsv), commaTsv, tableTool)).toMatchObject({
      kind: 'match',
      snippet: 'table',
      candidates: [{ id: 'DAT-20' }],
    });

    // At 256 KiB exact vs 256 KiB + 1 byte.
    const header = 'id\tval\n';
    const fillRow = '1\t' + 'x'.repeat(100) + '\n';
    const reps = Math.floor((256 * 1024 - header.length) / fillRow.length);
    const base = header + fillRow.repeat(reps - 1);
    const exact256k = base + '1\t' + 'x'.repeat(256 * 1024 - base.length - 2);
    expect(exact256k.length).toBe(256 * 1024);
    expect(exceedsToolLimit(exact256k, tableTool.maxInputBytes)).toBe(false);
    expect(exceedsToolLimit(exact256k + 'x', tableTool.maxInputBytes)).toBe(true);

    // Tab-indented code and logs > 16 KiB must NOT match as a table.
    const indentedCode = '\tconst value = compute(a, b);\n'.repeat(700);
    const indentedLogs = '2026-12-23 INFO request failed\n' + '\tat handler (/app/server.ts:42:10)\n'.repeat(600);
    expect(looksLikeLargeTsv(indentedCode)).toBe(false);
    expect(looksLikeLargeTsv(indentedLogs)).toBe(false);

    // Wide first data row (> 16 KiB) with/without final newline, with extra row, with quoted multiline, and over 256 KiB.
    const wideNoEol = 'id\tnote\n1\t' + 'a'.repeat(17_000);
    const wideWithEol = wideNoEol + '\n';
    const wideWithSecondRow = wideWithEol + '2\tshort';
    const wideQuotedMultiline = 'id\tnote\n1\t"line1\n' + 'a'.repeat(17_000) + '"';
    for (const sample of [wideNoEol, wideWithEol, wideWithSecondRow, wideQuotedMultiline]) {
      expect(exceedsToolLimit(sample, tableTool.maxInputBytes)).toBe(false);
      expect(withLargeTable(detectPaste(sample), sample, tableTool)).toMatchObject({
        kind: 'match',
        snippet: 'table',
        candidates: [{ id: 'DAT-20', tooLarge: true }],
      });
    }
    const wideOverLimit = 'id\tnote\n1\t' + 'a'.repeat(267_000);
    expect(exceedsToolLimit(wideOverLimit, tableTool.maxInputBytes)).toBe(true);
    expect(withLargeTable(detectPaste(wideOverLimit), wideOverLimit, tableTool)).toMatchObject({
      kind: 'match',
      snippet: 'table',
      candidates: [{ id: 'DAT-20', tooLarge: true }],
    });
    // Non-rectangular wide rows and oversized prose without tabs stay rejected.
    expect(looksLikeLargeTsv('id\tnote\n1\t' + 'a'.repeat(17_000) + '\textra')).toBe(false);
    expect(looksLikeLargeTsv('id\tnote\n' + 'prose without tabs '.repeat(20_000))).toBe(false);
    expect(looksLikeLargeTsv('id\tnote\n1\t2\t' + 'a'.repeat(267_000))).toBe(false);

    // Small TSVs whose first cell contains a quoted line break reach withLargeTable and keep handoff input when encoded size fits.
    for (const multilineSmall of ['"a\nb"\tc\n1\t2\n', '"a\nb"\tc\n1\t2', '"line1\nline2"\tcol\n1\t2']) {
      const matched = withLargeTable(detectPaste(multilineSmall), multilineSmall, tableTool);
      expect(matched).toMatchObject({
        kind: 'match',
        snippet: 'table',
        candidates: [{ id: 'DAT-20', tooLarge: false, handoff: { input: { text: multilineSmall }, what: 'the pasted table' } }],
      });
    }
    // Raw length < 16 KiB, but JSON escaping + handoff metadata pushes encoded record > 16 KiB -> tooLarge: true, no input.
    const escapedOverHandoff = '"a\nb"\tc\n1\t' + '"'.repeat(8_200) + '\n';
    expect(escapedOverHandoff.length).toBeLessThan(MAX_HANDOFF_BYTES);
    const escapedMatch = withLargeTable(detectPaste(escapedOverHandoff), escapedOverHandoff, tableTool);
    expect(escapedMatch).toMatchObject({
      kind: 'match',
      snippet: 'table',
      candidates: [{ id: 'DAT-20', tooLarge: true, handoff: { what: 'the pasted table' } }],
    });
    if (escapedMatch.kind === 'match') expect(escapedMatch.candidates[0]!.handoff.input).toBeUndefined();

    // Over-limit and Quick-Open messaging.
    expect(tooLargeNote(tableTool, { overToolLimit: true })).toBe(
      ". Over this tool's 256.0 KiB limit: paste a smaller slice or split the table.",
    );
    expect(tooLargeNote(tableTool, { inQuickOpen: true })).toBe(
      '. Too large to pass from Quick-Open (up to 256.0 KiB): paste it on the home page or in Paste to Table.',
    );
    expect(
      pasteStatus(
        { kind: 'match', snippet: 'table', label: 'Pasted table', candidates: [{ id: 'DAT-20', reason: '', likely: true, tooLarge: true, handoff: {} }] },
        1,
        1,
        { overLimitBytes: 256 * 1024, overLimitTool: 'Paste to Table' },
      ),
    ).toBe("Pasted text: Pasted table. It exceeds Paste to Table's 256.0 KiB limit; paste a smaller slice or split it first.");
    expect(
      pasteStatus(
        { kind: 'match', snippet: 'table', label: 'Pasted table', candidates: [{ id: 'DAT-20', reason: '', likely: true, tooLarge: true, handoff: {} }] },
        1,
        1,
        { quickOpenHomeHint: true },
      ),
    ).toBe('Pasted text: Pasted table. It is too large to pass from Quick-Open; paste it on the home page or open the tool and paste it there.');
  });
});
