import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import {
  cappedSelect,
  csvText,
  downloadName,
  EXPORT_ROW_CAP,
  exportDiagnostic,
  exportInput,
  jsonText,
  markdownTable,
  pageExport,
  pageFile,
  trimStatementEnd,
} from './export.ts';
import { importFile } from './logic.ts';
import { list, scalar, struct } from './types.ts';
import { fixtureBytes } from './test-support.ts';

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const ORDERS = new Uint8Array(readFileSync(new URL('./samples/orders.csv', import.meta.url)));

describe('trimStatementEnd', () => {
  it('drops trailing semicolons, comments and whitespace only', () => {
    expect(trimStatementEnd('SELECT 1;')).toBe('SELECT 1');
    expect(trimStatementEnd('SELECT 1 ;; -- done\n  /* bye */ \n')).toBe('SELECT 1');
    expect(trimStatementEnd('SELECT 1 -- no semicolon')).toBe('SELECT 1');
    expect(trimStatementEnd("SELECT ';' AS s;")).toBe("SELECT ';' AS s");
    expect(trimStatementEnd(`SELECT 1 AS "a;--" ;`)).toBe(`SELECT 1 AS "a;--"`);
    expect(trimStatementEnd('SELECT $$;$$ AS x; ')).toBe('SELECT $$;$$ AS x');
    expect(trimStatementEnd("SELECT 'it''s'; /* a /* nested */ c */")).toBe("SELECT 'it''s'");
    expect(trimStatementEnd('SELECT 1 /* ; */ + 2;')).toBe('SELECT 1 /* ; */ + 2');
  });

  it('caps one row past the limit, on its own lines', () => {
    expect(cappedSelect('SELECT 1 -- x', 10)).toBe('SELECT * FROM (\nSELECT 1 -- x\n) LIMIT 11');
    expect(cappedSelect('SELECT 1')).toContain(`LIMIT ${EXPORT_ROW_CAP + 1}`);
  });
});

describe('page-built files', () => {
  const columns = ['id', 'note', 'tags', '__proto__'];
  const rows = [
    ['9007199254740993', '', ['a', 'b'], 1],
    ['2', null, null, null],
    ['3', 'a,"b"\nc', { k: 'v' }, 'NULL'],
    ['4', '=1+1', [], '|x|'],
  ];

  it('CSV: RFC 4180, NULL vs empty, values unchanged (no formula escaping)', () => {
    expect(csvText(columns, rows)).toBe(
      'id,note,tags,__proto__\n9007199254740993,"","[""a"",""b""]",1\n2,,,\n3,"a,""b""\nc","{""k"":""v""}",NULL\n4,=1+1,[],|x|\n',
    );
    expect(csvText(['a'], [])).toBe('a\n');
  });

  it('JSON and NDJSON: exact strings kept, null distinct from "", own keys only', () => {
    const parsed = JSON.parse(jsonText(columns, rows)) as Array<Record<string, unknown>>;
    expect(parsed[0]).toEqual({ id: '9007199254740993', note: '', tags: ['a', 'b'], ['__proto__']: 1 });
    expect(Object.getPrototypeOf(parsed[0])).toBe(Object.prototype);
    expect(parsed[1]!.note).toBeNull();
    expect(jsonText(columns, [])).toBe('[]\n');
    const lines = jsonText(columns, rows, true).trimEnd().split('\n');
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[2]!)).toMatchObject({ note: 'a,"b"\nc', __proto__: 'NULL' });
    const file = pageFile('ndjson', columns, rows);
    expect(file).toMatchObject({ format: 'ndjson', rows: 4, mime: 'application/x-ndjson', extension: 'ndjson' });
  });

  it('Markdown: escapes pipes and HTML, NULL in italics, line breaks as <br>, first rows only', () => {
    const md = markdownTable(columns, rows, 3);
    expect(md.split('\n')).toEqual([
      '| id | note | tags | \\_\\_proto\\_\\_ |',
      '| --- | --- | --- | --- |',
      '| 9007199254740993 |  | ["a","b"] | 1 |',
      '| 2 | *NULL* | *NULL* | *NULL* |',
      '| 3 | a,"b"<br>c | {"k":"v"} | NULL |',
      '',
    ]);
    expect(markdownTable(['x'], [['<img src=x> | *y* \\']])).toContain('| &lt;img src=x&gt; \\| \\*y\\* \\\\ |');
  });

  it('with types, writes numbers inside nested values as numbers, every digit, and only text in quotes (#146)', () => {
    // The engine returns a nested BIGINT and a nested VARCHAR "1" alike, as text.
    const nested = struct([
      { name: 'n', type: scalar('BIGINT') },
      { name: 's', type: scalar('VARCHAR') },
      { name: 'l', type: list(scalar('HUGEINT')) },
    ]);
    const cols = ['id', 'm', '__proto__'];
    const data = [
      ['1', { n: '1', s: '1', l: ['10000000000000000003'] }, 'x'],
      ['2', null, null],
    ];
    const byColumn = [undefined, nested, undefined];
    const json = jsonText(cols, data, false, byColumn);
    expect(json).toContain('{"id":"1","m":{"n":1,"s":"1","l":[10000000000000000003]},"__proto__":"x"}');
    expect(json).toContain('{"id":"2","m":null,"__proto__":null}');
    expect(() => JSON.parse(json) as unknown).not.toThrow();
    expect(jsonText(cols, data, true, byColumn).split('\n')[0]).toBe('{"id":"1","m":{"n":1,"s":"1","l":[10000000000000000003]},"__proto__":"x"}');
    expect(csvText(cols, data, byColumn)).toBe('id,m,__proto__\n1,"{""n"":1,""s"":""1"",""l"":[10000000000000000003]}",x\n2,,\n');
    expect(markdownTable(cols, data, 5, byColumn)).toContain('| 1 | {"n":1,"s":"1","l":[10000000000000000003]} | x |');
    // A type per cell, when each row comes from a different column.
    const perCell = (row: number, column: number) => (column === 1 ? (row === 0 ? list(scalar('BIGINT')) : list(scalar('VARCHAR'))) : undefined);
    expect(csvText(['c', 'v'], [['a', ['1']], ['b', ['1']]], perCell)).toBe('c,v\na,[1]\nb,"[""1""]"\n');
    expect(text(pageFile('json', ['c', 'v'], [['a', ['1']]], perCell).bytes)).toBe('[\n\t{"c":"a","v":[1]}\n]\n');
  });

  it('names files after the source, safely', () => {
    expect(downloadName('orders.csv', '', 'parquet')).toBe('orders.parquet');
    expect(downloadName('my orders.parquet', '-query', 'csv')).toBe('my orders-query.csv');
    expect(downloadName('../../etc/pa:ss\u0000wd.json', '-profile', 'ndjson')).toBe('_.._etc_pa_ss_wd-profile.ndjson');
    expect(downloadName('.csv', '', 'json')).toBe('data.json');
  });

  it('JSON and NDJSON refuse NaN and ±Infinity instead of writing null, naming the column; CSV keeps them', () => {
    const cols = ['column', 'mean', 'top_values'];
    const cases: Array<[unknown[][], string]> = [
      [[['a', 1.5, null], ['b', Number.NaN, null]], 'mean'],
      [[['a', Number.POSITIVE_INFINITY, null]], 'mean'],
      [[['a', 1, [{ value: Number.NEGATIVE_INFINITY, count: 2 }]]], 'top_values'],
    ];
    for (const [data, column] of cases) {
      for (const format of ['json', 'ndjson'] as const) {
        expect(() => jsonText(cols, data, format === 'ndjson')).toThrow(`Column "${column}" holds NaN or Infinity`);
        const out = pageExport(format, cols, data);
        expect(out).toMatchObject({ ok: false, diagnostics: [{ level: 'error', code: 'JSON_NONFINITE' }] });
        expect(!out.ok && out.diagnostics[0]!.message).toMatch(/Download CSV instead/);
      }
    }
    expect(csvText(['n', 'p', 'm'], [[Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]])).toBe('n,p,m\nNaN,Infinity,-Infinity\n');
    expect(pageExport('csv', cols, cases[0]![0]).ok).toBe(true);
    // Text that reads NaN is fine, and every page-built JSON parses.
    const fine = pageExport('ndjson', ['s', 'n'], [['NaN', 1.5], ['Infinity', null]]);
    if (!fine.ok) throw new Error(JSON.stringify(fine.diagnostics));
    expect(text(fine.file.bytes).trimEnd().split('\n').map((l) => JSON.parse(l) as unknown)).toEqual([
      { s: 'NaN', n: 1.5 },
      { s: 'Infinity', n: null },
    ]);
  });

  it('maps engine failures to diagnostics', () => {
    expect(exportDiagnostic({ code: 'CANCELLED' }).code).toBe('CANCELLED');
    expect(exportDiagnostic(new DOMException('aborted', 'AbortError')).code).toBe('CANCELLED');
    expect(exportDiagnostic({ code: 'TIMEOUT' }).code).toBe('TIME_LIMIT');
    expect(exportDiagnostic(Object.assign(new Error('nested HUGEINT'), { code: 'INVALID_ARGUMENT' }))).toMatchObject({
      code: 'EXPORT_UNAVAILABLE',
      message: 'nested HUGEINT',
    });
    expect(
      exportDiagnostic(Object.assign(new Error('Column "r" holds NaN'), { code: 'INVALID_ARGUMENT', cause: { code: 'NONFINITE_JSON' } })),
    ).toMatchObject({ code: 'JSON_NONFINITE', message: 'Column "r" holds NaN' });
    expect(exportDiagnostic(Object.assign(new Error('Out of Memory Error: x'), { code: 'QUERY_FAILED' })).code).toBe('MEMORY_LIMIT');
    expect(exportDiagnostic(Object.assign(new Error('Conversion Error'), { code: 'QUERY_FAILED' })).code).toBe('EXPORT_FAILED');
  });
});

describe('exportInput: every record of the imported file, in file order', () => {
  let engine: NodeDuckDBEngine;
  beforeAll(async () => {
    engine = new NodeDuckDBEngine();
    await engine.ready();
  }, 60_000);
  afterAll(async () => {
    await engine.close();
  });

  async function imported(name: string, bytes: Uint8Array) {
    const outcome = await importFile(engine, { name, bytes });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    return outcome.table;
  }

  it('CSV of the sample: exact ids, NULL vs "" vs the text NULL, embedded line breaks', async () => {
    const table = await imported('orders.csv', ORDERS);
    const out = await exportInput(engine, table, 'csv');
    if (!out.ok) throw new Error(JSON.stringify(out.diagnostics));
    expect(out.file.rows).toBe(6);
    const lines = text(out.file.bytes);
    expect(lines.startsWith('order_id,customer,region,amount,quantity,ordered_at,note\n9007199254740993,SYNTH_C001,EMEA,129.90,3,')).toBe(true);
    expect(lines).toContain('9007199254740995,SYNTH_C003,APAC,2450.00,12,2026-11-03 08:40:00+00,""\n');
    expect(lines).toContain('9007199254740996,SYNTH_C001,EMEA,89.50,,2026-11-03 13:05:00+00,NULL\n');
    expect(lines).toContain('"Two lines:\nleave at the door"');
    // The ordinal column never leaks into the file.
    expect(lines).not.toContain('__dok');
  });

  it('the exported CSV imports back to the same table', async () => {
    const table = await imported('quoted.csv', fixtureBytes('quoted.csv'));
    const out = await exportInput(engine, table, 'csv');
    if (!out.ok) throw new Error(JSON.stringify(out.diagnostics));
    const again = await imported('quoted-again.csv', out.file.bytes);
    expect(again.rowCount).toBe(table.rowCount);
    expect(again.columns.map((c) => c.name)).toEqual(table.columns.map((c) => c.name));
    const back = await engine.query('SELECT * FROM "input"');
    expect(back.rows.map((r) => r['étiquette'])).toEqual(['a\n"b"', '', null, 'NULL', 'NA']);
  });

  it('Parquet in, JSON and Parquet out, exact', async () => {
    const table = await imported('orders.parquet', fixtureBytes('orders-snappy.parquet'));
    const json = await exportInput(engine, table, 'json');
    if (!json.ok) throw new Error(JSON.stringify(json.diagnostics));
    expect(text(json.file.bytes)).toContain('9007199254740993');
    expect(JSON.parse(text(json.file.bytes))).toHaveLength(3);
    const parquet = await exportInput(engine, table, 'parquet');
    if (!parquet.ok) throw new Error(JSON.stringify(parquet.diagnostics));
    const back = await imported('back.parquet', parquet.file.bytes);
    expect(back.columns.map((c) => c.type)).toEqual(table.columns.map((c) => c.type));
    expect(back.rowCount).toBe(3);
  });

  it('refuses a file over the cap instead of cutting it short', async () => {
    const table = await imported('orders.csv', ORDERS);
    const out = await exportInput(engine, table, 'csv', { cap: 5 });
    expect(out).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPORT_LIMIT' }] });
    expect((await exportInput(engine, table, 'csv', { cap: 6 })).ok).toBe(true);
  });

  it('recreates "input" after an engine restart', async () => {
    const table = await imported('orders.csv', ORDERS);
    await engine.restart();
    const out = await exportInput(engine, table, 'ndjson');
    expect(out.ok && out.file.rows).toBe(6);
    expect(out.ok && text(out.file.bytes).trimEnd().split('\n').map((l) => JSON.parse(l) as unknown)).toHaveLength(6);
  });

  it('a CSV column type picked in the Preview is the type downloaded, also after an engine restart', async () => {
    const inferred = await imported('orders.csv', ORDERS);
    const id = inferred.columns.find((c) => c.name === 'order_id')!;
    const decimal = id.choices?.find((t) => t.startsWith('DECIMAL('));
    expect(decimal).toBeDefined();
    const outcome = await importFile(engine, { name: 'orders.csv', bytes: ORDERS }, { columnTypes: { order_id: decimal!, amount: 'VARCHAR' } });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    await engine.restart(); // "input" is rebuilt from the table as imported, overrides included
    const parquet = await exportInput(engine, outcome.table, 'parquet');
    if (!parquet.ok) throw new Error(JSON.stringify(parquet.diagnostics));
    const back = await engine.registerFile('typed.parquet', parquet.file.bytes);
    const { rows, columns } = await engine.query(`SELECT order_id, amount FROM read_parquet('${back.path}') LIMIT 1`);
    expect(columns.map((c) => c.type)).toEqual([decimal, 'VARCHAR']);
    expect(rows).toEqual([{ order_id: '9007199254740993', amount: '129.90' }]);
  });

  it('refuses JSON and NDJSON of a file holding NaN or Infinity, naming the column; CSV and Parquet keep them', async () => {
    const source = await engine.exportQuery(
      "SELECT * FROM (VALUES (1, 0.5::DOUBLE), (2, 'nan'::DOUBLE), (3, 'inf'::DOUBLE), (4, -'inf'::DOUBLE)) v(id, ratio)",
      'parquet',
    );
    const table = await imported('ratios.parquet', source.bytes);
    expect(table.columns.find((c) => c.name === 'ratio')?.type).toEqual({ kind: 'scalar', name: 'DOUBLE' });
    for (const format of ['json', 'ndjson'] as const) {
      const out = await exportInput(engine, table, format);
      expect(out).toMatchObject({ ok: false, diagnostics: [{ code: 'JSON_NONFINITE' }] });
      expect(!out.ok && out.diagnostics[0]!.message).toMatch(/^Column "ratio" holds NaN or Infinity.*Download CSV or Parquet instead/);
    }
    const csv = await exportInput(engine, table, 'csv');
    expect(csv.ok && text(csv.file.bytes)).toMatch(/^id,ratio\n1,0\.5\n2,-?nan\n3,inf\n4,-inf\n$/); // NaN's sign depends on the CPU
    expect((await exportInput(engine, table, 'parquet')).ok).toBe(true);
  });
});
