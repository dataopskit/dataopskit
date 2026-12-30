import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { displayType, parseDuckType } from '@dataopskit/tool-dat-03/types';
import { fixtureBytes, fixtureNames } from '../DAT-03/test-support.ts';
import { conversionNotes, convertTable, DEFAULT_SETTINGS, fileOptions, nameList, outputName, suggestedFormat, type ConvertSettings } from './logic.ts';
import { dat04Tool } from './tool.ts';

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const set = (next: Partial<ConvertSettings>): ConvertSettings => ({ ...DEFAULT_SETTINGS, ...next });

describe('settings (pure)', () => {
  it('passes only the options that belong to the format', () => {
    expect(fileOptions(set({ format: 'csv', delimiter: ';', header: false }))).toEqual({ delimiter: ';', header: false });
    expect(fileOptions(set({ format: 'parquet', compression: 'zstd' }))).toEqual({ compression: 'zstd' });
    expect(fileOptions(set({ format: 'json' }))).toEqual({});
    expect(fileOptions(set({ format: 'ndjson' }))).toEqual({});
  });

  it('names the file after the source, with .tsv for tabs', () => {
    expect(outputName('orders.csv', set({ format: 'parquet' }))).toBe('orders.parquet');
    expect(outputName('orders.parquet', set({ format: 'csv' }))).toBe('orders.csv');
    expect(outputName('orders.parquet', set({ format: 'csv', delimiter: '\t' }))).toBe('orders.tsv');
    expect(outputName('orders.csv', set({ format: 'ndjson', delimiter: '\t' }))).toBe('orders.ndjson');
    expect(outputName('../a:b.json', set({ format: 'csv' }))).toBe('_a_b.csv');
  });

  it('lists up to three names, then a count', () => {
    expect(nameList(['a'])).toBe('"a"');
    expect(nameList(['a', 'b'])).toBe('"a" and "b"');
    expect(nameList(['a', 'b', 'c'])).toBe('"a", "b" and "c"');
    expect(nameList(['a', 'b', 'c', 'd', 'e'])).toBe('"a", "b", "c" and 2 more');
  });
});

describe('conversion notes (pure)', () => {
  const table = (kind: 'CSV' | 'Parquet', types: Record<string, string>) =>
    ({
      format: { kind } as ImportedTable['format'],
      columns: Object.entries(types).map(([name, type]) => ({ name, type: parseDuckType(type), required: false })),
    }) satisfies Pick<ImportedTable, 'columns' | 'format'>;
  const notes = (t: ReturnType<typeof table>, next: Partial<ConvertSettings>) => conversionNotes(t, set(next)).join('\n');

  it('names only the columns a change affects, at any depth', () => {
    const t = table('Parquet', { id: 'BIGINT', name: 'VARCHAR', tags: 'VARCHAR[]', seen: 'STRUCT(at TIMESTAMP WITH TIME ZONE)', price: 'DECIMAL(10,2)', raw: 'BLOB', r: 'DOUBLE' });
    expect(notes(t, { format: 'csv' })).toContain('Nested values in "tags" and "seen" become text');
    expect(notes(t, { format: 'csv' })).toContain('Timestamps in "seen" are written in UTC');
    expect(notes(t, { format: 'csv' })).toContain('Binary values in "raw" become text');
    expect(notes(t, { format: 'csv' })).not.toContain('"name"');
    const json = notes(t, { format: 'json' });
    expect(json).toContain('no date or time type, so "seen" is written as text');
    expect(json).toContain('Decimals in "price"');
    expect(json).toContain('Numbers in "id" are written with every digit');
    expect(json).toContain('If "r" holds NaN');
    expect(json).not.toContain('Nested');
  });

  it('says nothing that does not apply', () => {
    const plain = table('CSV', { a: 'VARCHAR', b: 'BOOLEAN' });
    expect(conversionNotes(plain, set({ format: 'json' }))).toEqual([]);
    expect(conversionNotes(plain, set({ format: 'csv' }))).toEqual([
      'CSV holds no column types, so the next program to open the file works them out again.',
      'Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.',
    ]);
    expect(notes(plain, { format: 'csv', header: false })).toContain('column names are not in the file');
    expect(notes(plain, { format: 'parquet' })).toContain('saved in the file');
    expect(notes(table('Parquet', { a: 'VARCHAR' }), { format: 'parquet' })).toContain('key/value metadata');
    expect(notes(table('CSV', { h: 'HUGEINT' }), { format: 'parquet' })).toContain('"h" is written as DECIMAL(38,0)');
  });
});

describe('converting files with the real engine', () => {
  let engine: NodeDuckDBEngine;
  beforeAll(async () => {
    engine = new NodeDuckDBEngine();
    await engine.ready();
  }, 60_000);
  afterAll(async () => {
    await engine.close();
  });

  async function open(name: string, data: Uint8Array, columnTypes: Record<string, string> = {}) {
    const outcome = await importFile(engine, { name, bytes: data }, { columnTypes });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    return outcome.table;
  }
  async function convert(table: ImportedTable, next: Partial<ConvertSettings>) {
    const outcome = await convertTable(engine, table, set(next));
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    return outcome.file;
  }
  const types = (table: ImportedTable) => Object.fromEntries(table.columns.map((c) => [c.name, displayType(c.type)]));

  it('suggests Parquet for a CSV or JSON file and CSV for a Parquet file', async () => {
    expect(suggestedFormat((await open('a.csv', bytes('a\n1\n'))).format)).toBe('parquet');
    expect(suggestedFormat((await open('a.json', bytes('[{"a":1}]'))).format)).toBe('parquet');
    expect(suggestedFormat((await open('a.parquet', fixtureBytes('orders-snappy.parquet'))).format)).toBe('csv');
  });

  it('converts every shared fixture to every format, keeping the row count', async () => {
    let converted = 0;
    for (const name of fixtureNames()) {
      const outcome = await importFile(engine, { name, bytes: fixtureBytes(name) });
      if (!outcome.ok) continue; // ragged.csv is refused on import, as in the viewer
      for (const format of ['csv', 'json', 'ndjson', 'parquet'] as const) {
        const file = await convert(outcome.table, { format });
        expect(file.rows, `${name} → ${format}`).toBe(outcome.table.rowCount);
        converted += 1;
      }
    }
    expect(converted).toBeGreaterThanOrEqual(40);
  });

  it('keeps leading zeros, and CSV → Parquet → CSV gives the same text back', async () => {
    const source = 'id,zip,qty,note\n1,00501,2,""\n2,02134,,"a,""b"""\n';
    const csv = await open('zips.csv', bytes(source));
    expect(types(csv)).toEqual({ id: 'BIGINT', zip: 'VARCHAR', qty: 'BIGINT', note: 'VARCHAR' });
    const parquet = await convert(csv, { format: 'parquet', compression: 'zstd' });
    const back = await open('zips.parquet', parquet.bytes);
    expect(types(back)).toEqual(types(csv));
    expect(back.format).toMatchObject({ kind: 'Parquet', compression: expect.stringMatching(/zstd/i) });
    expect(text((await convert(back, { format: 'csv' })).bytes)).toBe(source);
  });

  it('writes decimals between -1 and 1 with their zero, so CSV and TSV open again as the same numbers', async () => {
    // DuckDB alone writes DECIMAL(2,2) 0.25 as ".25", which reads back as text.
    const source = 'id,rate,share\n1,0.25,-0.05\n2,0.5,0\n3,,0.99\n';
    const csv = await open('rates.csv', bytes(source));
    expect(types(csv)).toEqual({ id: 'BIGINT', rate: 'DECIMAL(2,2)', share: 'DECIMAL(2,2)' });
    const out = await convert(csv, { format: 'csv' });
    expect(text(out.bytes)).toBe('id,rate,share\n1,0.25,-0.05\n2,0.50,0.00\n3,,0.99\n');
    expect(types(await open('rates-2.csv', out.bytes))).toEqual(types(csv));
    const tsv = await convert(csv, { format: 'csv', delimiter: '\t' });
    expect(types(await open('rates.tsv', tsv.bytes))).toEqual(types(csv));
    // From Parquet, where the type is declared.
    const parquet = await open('rates.parquet', (await convert(csv, { format: 'parquet' })).bytes);
    expect(text((await convert(parquet, { format: 'csv' })).bytes)).toBe(text(out.bytes));
  });

  it('keeps whole numbers past 64 bits from JSON exact in every format', async () => {
    const nines = '9'.repeat(38);
    const source = `[{"id":10000000000000000003},{"id":-${nines}},{"id":null}]`;
    const table = await open('ids.json', bytes(source));
    expect(types(table)).toEqual({ id: 'HUGEINT' });
    expect(conversionNotes(table, set({ format: 'parquet' })).join('\n')).toContain('"id" is written as DECIMAL(38,0), which keeps every digit');
    const back = await open('ids.parquet', (await convert(table, { format: 'parquet' })).bytes);
    expect(types(back)).toEqual({ id: 'DECIMAL(38,0)' });
    for (const from of [table, back]) {
      expect(text((await convert(from, { format: 'csv' })).bytes)).toBe(`id\n10000000000000000003\n-${nines}\n\n`);
      expect(text((await convert(from, { format: 'ndjson' })).bytes)).toBe(`{"id":10000000000000000003}\n{"id":-${nines}}\n{"id":null}\n`);
    }
  });

  it('refuses Parquet for such a number inside a list or object, rather than round it', async () => {
    const table = await open('nested.json', bytes('[{"s":{"id":10000000000000000003}}]'));
    const outcome = await convertTable(engine, table, set({ format: 'parquet' }));
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.diagnostics[0]!.message).toContain('which Parquet would round');
    expect(text((await convert(table, { format: 'ndjson' })).bytes)).toBe('{"s":{"id":10000000000000000003}}\n');
  });

  it('says first, for every format, which columns hold numbers that were rounded', async () => {
    const table = await open('lossy.json', bytes('[{"id":9007199254740993,"amount":1.234567890123456789,"n":1},{"id":1.25,"amount":3.11,"n":2}]'));
    for (const format of ['csv', 'json', 'ndjson', 'parquet'] as const) {
      expect(conversionNotes(table, set({ format }))[0], format).toMatch(/^Some numbers in "id" and "amount" were rounded when the JSON file was read/);
    }
    // What the note is about.
    expect(text((await convert(table, { format: 'csv' })).bytes)).toBe('id,amount,n\n9007199254740992.0,1.2345678901234567,1\n1.25,3.11,2\n');
    const clean = await open('clean.json', bytes('[{"amount":129.9}]'));
    expect(conversionNotes(clean, set({ format: 'csv' })).join('\n')).not.toContain('rounded');
  });

  it('writes the type the user picked, not the inferred one', async () => {
    const picked = await open('a.csv', bytes('code,n\n7,1\n8,2\n'), { code: 'VARCHAR' });
    expect(text((await convert(picked, { format: 'ndjson' })).bytes)).toBe('{"code":"7","n":1}\n{"code":"8","n":2}\n');
    const back = await open('a.parquet', (await convert(picked, { format: 'parquet' })).bytes);
    expect(types(back)).toEqual({ code: 'VARCHAR', n: 'BIGINT' });
  });

  it('writes CSV with each delimiter and without a header; tabs are a .tsv file', async () => {
    const table = await open('a.csv', bytes('a,b\nx;y,1\n'));
    expect(text((await convert(table, { format: 'csv', delimiter: ';' })).bytes)).toBe('a;b\n"x;y";1\n');
    expect(text((await convert(table, { format: 'csv', delimiter: '|', header: false })).bytes)).toBe('x;y|1\n');
    const tsv = await convert(table, { format: 'csv', delimiter: '\t' });
    expect(tsv).toMatchObject({ extension: 'tsv', mime: 'text/tab-separated-values' });
    expect(text(tsv.bytes)).toBe('a\tb\nx;y\t1\n');
    // An option of another format is dropped, not passed to the engine.
    expect((await convert(table, { format: 'json', delimiter: ';', header: false })).rows).toBe(1);
  });

  it('does what the notes say: nested text in CSV, decimals by value, UTC, every digit', async () => {
    const source = bytes('{"id":9007199254740993,"tags":["a","b"],"d":{"k":1}}\n');
    const nested = await open('n.ndjson', source);
    expect(conversionNotes(nested, set({ format: 'csv' })).join(' ')).toContain('Nested values in "tags" and "d"');
    const csv = text((await convert(nested, { format: 'csv' })).bytes);
    expect(csv).toBe(`id,tags,d\n9007199254740993,"[a, b]",{'k': 1}\n`);
    expect(text((await convert(nested, { format: 'ndjson' })).bytes)).toBe('{"id":9007199254740993,"tags":["a","b"],"d":{"k":1}}\n');

    const typed = await open('t.csv', bytes('price,at\n12.50,2026-11-02T10:15:00+01:00\n3.25,2026-11-02T09:15:00Z\n'));
    expect(types(typed)).toEqual({ price: 'DECIMAL(4,2)', at: 'TIMESTAMPTZ' });
    expect(text((await convert(typed, { format: 'ndjson' })).bytes).split('\n')[0]).toBe('{"price":12.5,"at":"2026-11-02 09:15:00+00"}');
    expect(text((await convert(typed, { format: 'csv' })).bytes).split('\n')[1]).toBe('12.50,2026-11-02 09:15:00+00');
  });

  it('Parquet → Parquet drops the key/value metadata and keeps rows and types, as the note says', async () => {
    const names = fixtureNames().filter((n) => n.endsWith('.parquet'));
    const sources = await Promise.all(names.map((n) => open(n, fixtureBytes(n))));
    const source = sources.find((t) => t.format.kind === 'Parquet' && Object.keys(t.format.metadata).length > 0);
    expect(source, 'a fixture with key/value metadata').toBeDefined();
    const back = await open('again.parquet', (await convert(source!, { format: 'parquet', compression: 'gzip' })).bytes);
    expect(types(back)).toEqual(types(source!));
    expect(back.rowCount).toBe(source!.rowCount);
    expect(back.format.kind === 'Parquet' && back.format.metadata).toEqual({});
  });

  it('handles a file with a header and no records', async () => {
    const empty = await open('empty.csv', bytes('a,b\n'));
    expect(text((await convert(empty, { format: 'csv' })).bytes)).toBe('a,b\n');
    expect(JSON.parse(text((await convert(empty, { format: 'json' })).bytes))).toEqual([]);
    expect((await convert(empty, { format: 'parquet' })).rows).toBe(0);
  });

  it('refuses rather than cuts short: the row cap, a cancel, and NaN in JSON', async () => {
    const table = await open('a.csv', bytes('a\n1\n2\n3\n'));
    expect(await convertTable(engine, table, set({ format: 'csv' }), { cap: 2 })).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPORT_LIMIT' }] });
    const abort = new AbortController();
    abort.abort();
    expect(await convertTable(engine, table, set({ format: 'csv' }), { signal: abort.signal })).toMatchObject({ ok: false, diagnostics: [{ code: 'CANCELLED' }] });

    const nan = await engine.exportQuery("SELECT 1 AS id, 'nan'::DOUBLE AS r", 'parquet');
    const withNan = await open('nan.parquet', nan.bytes);
    expect(conversionNotes(withNan, set({ format: 'json' })).join(' ')).toContain('If "r" holds NaN');
    expect(await convertTable(engine, withNan, set({ format: 'json' }))).toMatchObject({ ok: false, diagnostics: [{ code: 'JSON_NONFINITE' }] });
    expect((await convert(withNan, { format: 'csv' })).rows).toBe(1);
  });

  it('runs its own sample through the tool contract', async () => {
    const { input, options } = dat04Tool.sample;
    expect(dat04Tool.optionsSchema.safeParse(options).success).toBe(true);
    expect(dat04Tool.optionsSchema.safeParse({ ...options, output: { ...options.output, delimiter: '~' } }).success).toBe(false);
    const result = await dat04Tool.run(input, options, { engine } as never);
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.output).toMatchObject({ fileName: 'orders.parquet', rows: 6 });
    expect(text(result.output.bytes.subarray(0, 4))).toBe('PAR1');
    expect(await dat04Tool.run(input, options, {} as never)).toMatchObject({ ok: false, diagnostics: [{ code: 'READER_UNAVAILABLE' }] });
  });
});
