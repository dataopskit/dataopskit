import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { dat03Tool, SAMPLE_FILES } from './tool.ts';
import { cellText, detectFormat, ensureInput, foldRowGroups, importFile, INPUT_SQL, MAX_FILE_BYTES, previewRows, releaseTable, relationSql, rowsSql } from './logic.ts';
import { exportInput, inputSelect, markdownTable } from './export.ts';
import { diagnosticShape, fixtureBytes, fixtureNames, oracle } from './test-support.ts';
import { displayType } from './types.ts';

const EXPECTED = new URL('./expected/', import.meta.url);
const enc = new TextEncoder();
let engine: NodeDuckDBEngine;

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterAll(async () => {
  await engine.close();
});

async function view(name: string, bytes: Uint8Array, delimiter: 'auto' | ',' | ';' | '\t' = 'auto') {
  return executeTool(dat03Tool, { name, bytes }, { delimiter }, { engine });
}

describe('DAT-03 oracles (packages/tools/DAT-03/expected)', () => {
  for (const fixture of fixtureNames()) {
    it(fixture, async () => {
      const result = await view(fixture, fixtureBytes(fixture));
      const actual = { output: result.ok ? result.output : null, ...diagnosticShape(result.diagnostics) };
      expect(JSON.parse(JSON.stringify(actual))).toEqual(oracle(EXPECTED, fixture));
    });
  }

  it('covers every expected file', () => {
    expect(fixtureNames().length).toBe(12);
  });
});

describe('DAT-03 CSV edge cases', () => {
  const csv = async (text: string, delimiter: 'auto' | ',' | ';' | '\t' = 'auto') => view('edge.csv', enc.encode(text), delimiter);

  it('asks for a delimiter when the header ties, and accepts an explicit one', async () => {
    const tied = await csv('a,b;c\n1,2;3\n');
    expect(tied.ok).toBe(false);
    expect(tied.diagnostics[0]?.code).toBe('AMBIGUOUS_DIALECT');
    const chosen = await csv('a,b;c\n1,2;3\n', ';');
    expect(chosen.ok && chosen.output.schema).toEqual([
      ['a,b', 'VARCHAR'],
      ['c', 'BIGINT'],
    ]);
  });

  it('finds the delimiter when a header name holds a stray quote mid-field (#145)', async () => {
    const semi = await csv('Title (5" version);Author\nDune;Herbert\nEmma;Austen\n');
    expect(semi.ok && semi.output.schema).toEqual([
      ['Title (5" version)', 'VARCHAR'],
      ['Author', 'VARCHAR'],
    ]);
    const tab = await csv('size" (in)\tname\n12\tbolt\n');
    expect(tab.ok && tab.output.schema).toEqual([
      ['size" (in)', 'BIGINT'],
      ['name', 'VARCHAR'],
    ]);
    // A quote at the start of a field still opens a quoted name that may hold delimiters.
    const quoted = await csv('"a,b";c\n1;2\n');
    expect(quoted.ok && quoted.output.schema.map(([name]) => name)).toEqual(['a,b', 'c']);
  });

  it('refuses a ragged record even when quoting could hide it', async () => {
    const result = await csv('a,b\n"1,2"\n');
    expect(diagnosticShape(result.diagnostics)).toEqual({
      diagnostics: ['RAGGED_ROW'],
      diagnosticDetails: [{ code: 'RAGGED_ROW', record: 1, expected: 2, actual: 1 }],
    });
    const wide = await csv('a,b\n1,2,3\n');
    expect(diagnosticShape(wide.diagnostics).diagnosticDetails).toEqual([{ code: 'RAGGED_ROW', record: 1, expected: 2, actual: 3 }]);
  });

  it('points a CSV file that will not import to the CSV File Load Doctor (#12)', async () => {
    const ragged = await csv('a,b\n1,2,3\n');
    expect(ragged.diagnostics[0]).toMatchObject({ code: 'RAGGED_ROW', doctor: true });
    const latin1 = await view('latin1.csv', Uint8Array.from([0x61, 0x0a, 0xe9, 0x0a]));
    expect(latin1.diagnostics[0]).toMatchObject({ code: 'INVALID_FORMAT', doctor: true });
    // A JSON file is not the doctor's.
    const bad = await view('bad.json', enc.encode('{"a": }'));
    expect(bad.diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect(bad.diagnostics[0]).not.toHaveProperty('doctor');
  });

  it('warns when the first row looks like data, and reads the file the same way (#131)', async () => {
    const read = await csv('1,Ana,10.5\n2,Bo,7.25\n');
    expect(read.ok && read.output).toMatchObject({ schema: [['1', 'BIGINT'], ['Ana', 'VARCHAR'], ['10.5', 'DECIMAL(3,2)']], rowCount: 1, sample: [['2', 'Bo', '7.25']] });
    expect(read.diagnostics).toEqual([
      {
        level: 'warning',
        code: 'DATA_IN_HEADER',
        message:
          'The first row looks like data, not column names: "1", "10.5". It was read as the header, so it is not among the records. If the file has no header, add a row of column names at the top and open it again.',
      },
    ]);
    const many = await csv('1,2,3,4,1,9\n2,3,4,5,6,7\n');
    expect(many.diagnostics.find((d) => d.code === 'DATA_IN_HEADER')?.message).toContain('"1", "2", "3" and 3 more.');
    const years = await csv('region,2024,2025\nEMEA,10,12\n');
    expect(years.diagnostics).toEqual([]);
  });

  it('points a pipe-separated file that opens as one column to the CSV File Load Doctor (#132)', async () => {
    const read = await csv('id|name\n1|Ana\n');
    expect(read.ok && read.output).toMatchObject({ schema: [['id|name', 'VARCHAR']], sample: [['1|Ana']] });
    expect(read.diagnostics).toEqual([
      {
        level: 'warning',
        code: 'PIPE_SEPARATED',
        message: 'The file opened as one column, and its header holds pipes: "id|name". The viewer splits a CSV file on commas, semicolons or tabs, not on pipes.',
        doctor: true,
      },
    ]);
    const long = await csv(`${'column|'.repeat(20)}end\nx\n`);
    expect(long.diagnostics[0]?.message).toContain(`"${'column|'.repeat(20).slice(0, 60)}…"`);
    expect((await csv('"id|name"\n1\n')).diagnostics).toEqual([]);
  });

  it('reads a header-less single column with comma as the default and still checks widths', async () => {
    const one = await csv('value\nx\ny\n');
    expect(one.ok && one.output.schema).toEqual([['value', 'VARCHAR']]);
    const ragged = await csv('value\nx,y\n');
    expect(ragged.diagnostics[0]?.code).toBe('RAGGED_ROW');
  });

  it('infers BIGINT only for canonical signed 64-bit integers', async () => {
    const result = await csv('a,b,c,d,e,f\n9223372036854775807,-9223372036854775808,01,+1,-0,9223372036854775808\n');
    expect(result.ok && result.output.schema.map(([, t]) => t)).toEqual(['BIGINT', 'BIGINT', 'VARCHAR', 'VARCHAR', 'VARCHAR', 'VARCHAR']);
    expect(result.ok && result.output.sample[0]?.slice(0, 2)).toEqual(['9223372036854775807', '-9223372036854775808']);
  });

  it('reads every inferred type back exactly from the engine (#55)', async () => {
    const big = `${'9'.repeat(36)}.99`;
    const result = await csv(
      [
        'dec,dbl,day,local,zoned,flag,wide',
        `129.90,1e5,2024-02-29,2026-11-02 09:15:00.123456,2026-11-02T09:15:00Z,TRUE,${big}`,
        '-0.5,-2.5E-3,0001-01-01,9999-12-31T23:59:59.999999,2026-11-02T10:15:00+01:00,false,0.01',
        '15,0.1,9999-12-31,2026-11-02T00:00:00,2026-11-02 04:15:00-0500,False,',
        '',
      ].join('\n'),
    );
    expect(result.ok && result.output.schema.map(([, t]) => t)).toEqual([
      'DECIMAL(5,2)',
      'DOUBLE',
      'DATE',
      'TIMESTAMP',
      'TIMESTAMPTZ',
      'BOOLEAN',
      'DECIMAL(38,2)',
    ]);
    expect(result.ok && result.output.sample).toEqual([
      ['129.90', 100000, '2024-02-29', '2026-11-02T09:15:00.123456', '2026-11-02T09:15:00Z', true, big],
      ['-0.50', -0.0025, '0001-01-01', '9999-12-31T23:59:59.999999', '2026-11-02T09:15:00Z', false, '0.01'],
      ['15.00', 0.1, '9999-12-31', '2026-11-02T00:00:00', '2026-11-02T09:15:00Z', false, null],
    ]);
  });

  it('falls back to VARCHAR and keeps the text as written (#55)', async () => {
    const result = await csv(
      [
        'zeros,negzero,toowide,exp16,feb30,mixedzone,yes,nanos,blank',
        `007.50,-0.0,${'9'.repeat(37)}.99,1e5,2026-02-30,2026-11-02T09:15:00Z,yes,2026-11-02T09:15:00.1234567,`,
        `1.5,1.5,1.5,9007199254740993,2026-02-28,2026-11-02T09:15:00,no,2026-11-02T09:15:00,`,
        '',
      ].join('\n'),
    );
    expect(result.ok && result.output.schema.every(([, t]) => t === 'VARCHAR')).toBe(true);
    expect(result.ok && result.output.sample[0]?.slice(0, 8)).toEqual([
      '007.50',
      '-0.0',
      `${'9'.repeat(37)}.99`,
      '1e5',
      '2026-02-30',
      '2026-11-02T09:15:00Z',
      'yes',
      '2026-11-02T09:15:00.1234567',
    ]);
  });

  it('keeps all-NULL columns as VARCHAR, whitespace as written, and NULL/NA as text', async () => {
    const result = await csv('a,b,c\n, x ,NULL\n,"",NA\n');
    expect(result.ok && result.output.schema).toEqual([
      ['a', 'VARCHAR'],
      ['b', 'VARCHAR'],
      ['c', 'VARCHAR'],
    ]);
    expect(result.ok && result.output.sample).toEqual([
      [null, ' x ', 'NULL'],
      [null, '', 'NA'],
    ]);
  });

  it('refuses mixed line endings, unterminated quotes and text after a closing quote', async () => {
    expect((await csv('a,b\r\n1,2\n')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await csv('a,b\n"1,2\n')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await csv('a,b\n"1"x,2\n')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await csv('')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await csv('\na\n')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
  });

  it('refuses text that is not UTF-8', async () => {
    const result = await view('latin1.csv', new Uint8Array([0x61, 0x0a, 0xe9, 0x0a]));
    expect(result.diagnostics[0]?.code).toBe('INVALID_FORMAT');
  });

  it('renames empty and repeated headers (DuckDB names ignore case) and says so', async () => {
    const result = await csv('id,ID,,id\n1,2,3,4\n');
    expect(result.ok && result.output.schema.map(([n]) => n)).toEqual(['id', 'ID_1', 'column_3', 'id_2']);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['HEADER_RENAMED']);
  });

  it('accepts CR line endings, a missing final line break and a trailing empty field', async () => {
    const cr = await csv('a,b\r1,2\r3,4\r');
    expect(cr.ok && cr.output.rowCount).toBe(2);
    const last = await csv('a,b\n1,');
    expect(last.ok && last.output.sample).toEqual([['1', null]]);
  });

  it('skips blank lines in multi-column files like DuckDB, and keeps them as NULL in one-column files', async () => {
    const multi = await csv('a,b\n1,2\n\n3,4\n\n');
    expect(multi.ok && multi.output.rowCount).toBe(2);
    expect(multi.diagnostics.map((d) => d.code)).toEqual(['BLANK_LINES_SKIPPED']);
    const single = await csv('a\n1\n\n2\n');
    expect(single.ok && single.output.sample).toEqual([['1'], [null], ['2']]);
  });

  it('handles odd header names safely in SQL', async () => {
    const result = await csv(`"it's",";DROP TABLE x;--","q""x"\n1,2,3\n`);
    expect(result.ok && result.output.schema.map(([n]) => n)).toEqual(["it's", ';DROP TABLE x;--', 'q"x']);
  });

  it('shows only the first 100 records and counts them all', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => `${i}`).join('\n');
    const result = await csv(`n\n${rows}\n`);
    expect(result.ok && result.output.rowCount).toBe(250);
    expect(result.ok && result.output.sampleCount).toBe(100);
    expect(result.ok && result.output.sample.at(-1)).toEqual(['99']);
  });
});

describe('DAT-03 CSV type overrides (#55)', () => {
  const bytes = enc.encode('id,amount,at\n1,129.90,2026-11-02T09:15:00Z\n2,15.00,2026-11-03T10:00:00+01:00\n');
  const types = (outcome: Awaited<ReturnType<typeof importFile>>) => (outcome.ok ? outcome.table.columns.map((c) => displayType(c.type)) : null);

  it('records the inferred type and the choices on each CSV column', async () => {
    const outcome = await importFile(engine, { name: 'o.csv', bytes });
    expect(outcome.ok && outcome.table.columns.map(({ name, inferred, choices }) => ({ name, inferred, choices }))).toEqual([
      { name: 'id', inferred: 'BIGINT', choices: ['BIGINT', 'DECIMAL(1,0)', 'DOUBLE', 'VARCHAR'] },
      { name: 'amount', inferred: 'DECIMAL(5,2)', choices: ['DECIMAL(5,2)', 'DOUBLE', 'VARCHAR'] },
      { name: 'at', inferred: 'TIMESTAMPTZ', choices: ['TIMESTAMPTZ', 'VARCHAR'] },
    ]);
  });

  it('re-imports with an explicit type, reads the values as written, and says so', async () => {
    const outcome = await importFile(engine, { name: 'o.csv', bytes }, { columnTypes: { amount: 'VARCHAR', id: 'BIGINT' } });
    expect(types(outcome)).toEqual(['BIGINT', 'VARCHAR', 'TIMESTAMPTZ']);
    if (!outcome.ok) return;
    expect(outcome.table.source).toContain(`'amount': 'VARCHAR'`);
    expect(await previewRows(engine, outcome.table)).toEqual([
      ['1', '129.90', '2026-11-02T09:15:00Z'],
      ['2', '15.00', '2026-11-03T09:00:00Z'],
    ]);
    // Only a change from the inferred type is reported.
    expect(outcome.table.diagnostics).toEqual([
      expect.objectContaining({ level: 'info', code: 'TYPE_OVERRIDE', message: expect.stringContaining('"amount" VARCHAR (inferred DECIMAL(5,2))') }),
    ]);
    const wider = await importFile(engine, { name: 'o.csv', bytes }, { columnTypes: { amount: 'DOUBLE', id: 'DECIMAL(1,0)' } });
    expect(wider.ok && (await previewRows(engine, wider.table))).toEqual([
      ['1', 129.9, '2026-11-02T09:15:00Z'],
      ['2', 15, '2026-11-03T09:00:00Z'],
    ]);
  });

  it('refuses a type the values do not allow, or an unknown column, instead of guessing', async () => {
    const wrong = await importFile(engine, { name: 'o.csv', bytes }, { columnTypes: { amount: 'BIGINT' } });
    expect(wrong.ok || wrong.diagnostics.map((d) => d.code)).toEqual(['INCOMPATIBLE_TYPES']);
    const injected = await importFile(engine, { name: 'o.csv', bytes }, { columnTypes: { amount: "VARCHAR'); DROP TABLE x; --" } });
    expect(injected.ok || injected.diagnostics.map((d) => d.code)).toEqual(['INCOMPATIBLE_TYPES']);
    const missing = await importFile(engine, { name: 'o.csv', bytes }, { columnTypes: { nope: 'VARCHAR' } });
    expect(missing.ok || missing.diagnostics.map((d) => d.code)).toEqual(['INCOMPATIBLE_TYPES']);
  });

  it('never stores a rounded integer as DOUBLE (Codex review on #92)', async () => {
    // Read back through the engine, not the preview: HUGEINT shows the stored binary64 value.
    // sci: an exponent form with 15 significant digits stays DOUBLE, which is approximate (owner on #92).
    const data = enc.encode(
      'n,lossy,exact,sci\n1,1e0,1e0,1e0\n2,1234567890123450000,9007199254740992,123456789012345e4\n3,1234567890123450000.0,-9007199254740992,6.02e23\n',
    );
    const outcome = await importFile(engine, { name: 'big.csv', bytes: data });
    expect(types(outcome)).toEqual(['BIGINT', 'VARCHAR', 'DOUBLE', 'DOUBLE']);
    expect(outcome.ok && outcome.table.columns[1]?.choices).toEqual(['VARCHAR']);
    expect(outcome.ok && outcome.table.columns[3]?.choices).toEqual(['DOUBLE', 'VARCHAR']);
    const stored = await engine.query(
      `SELECT CAST(lossy AS VARCHAR) AS lossy, CAST(exact AS HUGEINT) AS exact, CAST(sci AS HUGEINT) AS sci FROM ${INPUT_SQL} ORDER BY n`,
    );
    expect(stored.rows).toEqual([
      { lossy: '1e0', exact: '1', sci: '1' },
      { lossy: '1234567890123450000', exact: '9007199254740992', sci: '1234567890123450112' },
      { lossy: '1234567890123450000.0', exact: '-9007199254740992', sci: '601999999999999995805696' },
    ]);
    // The preview shows the 15 digits as written; the integer cast above shows the rounding it hides.
    expect(outcome.ok && (await previewRows(engine, outcome.table)).map((row) => row[3])).toEqual([1, 1234567890123450000, 6.02e23]);
    // DOUBLE isn't a choice, so asking for it is refused rather than rounding.
    const forced = await importFile(engine, { name: 'big.csv', bytes: data }, { columnTypes: { lossy: 'DOUBLE' } });
    expect(forced.ok || forced.diagnostics.map((d) => d.code)).toEqual(['INCOMPATIBLE_TYPES']);
  });

  it('ignores overrides for Parquet and JSON, whose types come from the file', async () => {
    const outcome = await importFile(engine, { name: 'j.json', bytes: enc.encode('[{"a":1}]') }, { columnTypes: { a: 'VARCHAR' } });
    expect(types(outcome)).toEqual(['BIGINT']);
  });

  it('types the bundled sample: DECIMAL money and a TIMESTAMPTZ instant', async () => {
    const result = await view(SAMPLE_FILES.csv().name, SAMPLE_FILES.csv().bytes);
    expect(result.ok && result.output.schema).toEqual([
      ['order_id', 'BIGINT'],
      ['customer', 'VARCHAR'],
      ['region', 'VARCHAR'],
      ['amount', 'DECIMAL(6,2)'],
      ['quantity', 'BIGINT'],
      ['ordered_at', 'TIMESTAMPTZ'],
      ['note', 'VARCHAR'],
    ]);
    expect(result.ok && result.output.sample[0]).toEqual(['9007199254740993', 'SYNTH_C001', 'EMEA', '129.90', '3', '2026-11-02T09:15:00Z', null]);
  });
});

describe('DAT-03 JSON edge cases', () => {
  const json = async (text: string, name = 'edge.json') => view(name, enc.encode(text));

  it('unions nested keys in first-seen order and keeps big integers exact', async () => {
    const result = await json('[{"a":{"x":1}},{"a":{"y":"z","x":9223372036854775807},"b":[1,2.5]}]');
    expect(result.ok && result.output.schema).toEqual([
      ['a', 'STRUCT<x BIGINT, y VARCHAR>'],
      ['b', 'LIST<DOUBLE>'],
    ]);
    expect(result.ok && result.output.sample[1]?.[0]).toEqual({ x: '9223372036854775807', y: 'z' });
  });

  it('reads an overflowing number as text and warns about an underflowing one, never silently (#145)', async () => {
    const result = await json('[{"a":1e400,"b":1,"c":2.5},{"a":2.5,"b":1e-400,"c":1e-310}]');
    expect(result.ok && result.output.schema).toEqual([
      ['a', 'VARCHAR'],
      ['b', 'DOUBLE'],
      ['c', 'DOUBLE'],
    ]);
    // DuckDB reads 1e-400 as 0 even into VARCHAR, so "b" stays a number and the warning says so.
    expect(result.ok && result.output.sample.map((row) => row.slice(0, 2))).toEqual([
      ['1e400', 1],
      ['2.5', 0],
    ]);
    const warning = result.diagnostics.find((d) => d.code === 'NUMBER_OUT_OF_RANGE');
    expect(warning).toMatchObject({ level: 'warning' });
    expect(warning?.message).toContain('"a" (1e400)');
    expect(warning?.message).toContain('"b" (1e-400)');
    expect(warning?.message).not.toContain('"c"');
  });

  it('finds out-of-range numbers inside objects and arrays', async () => {
    const result = await json('[{"s":{"x":[1.5, -1e999]}}]');
    expect(result.ok && result.output.schema).toEqual([['s', 'STRUCT<x LIST<VARCHAR>>']]);
    expect(result.diagnostics.find((d) => d.code === 'NUMBER_OUT_OF_RANGE')?.message).toContain('"s.x[]" (-1e999)');
  });

  it('keeps whole numbers past 64 bits exact, at the top level and nested', async () => {
    const nines = '9'.repeat(38);
    const result = await json(`[{"id":10000000000000000003,"s":{"k":[18446744073709551617]}},{"id":-${nines},"s":{"k":[${nines}]}},{"id":7}]`);
    expect(result.ok && result.output.schema).toEqual([
      ['id', 'HUGEINT'],
      ['s', 'STRUCT<k LIST<HUGEINT>>'],
    ]);
    expect(result.ok && result.output.sample).toEqual([
      ['10000000000000000003', { k: ['18446744073709551617'] }],
      [`-${nines}`, { k: [nines] }],
      ['7', null],
    ]);
    expect(result.diagnostics).toEqual([]);
  });

  it('reads whole numbers of more than 38 digits as text, every digit kept, and says so', async () => {
    const long = `1${'0'.repeat(37)}23`;
    const result = await json(`[{"id":${long}},{"id":7}]`);
    expect(result.ok && result.output.schema).toEqual([['id', 'VARCHAR']]);
    expect(result.ok && result.output.sample).toEqual([[long], ['7']]);
    expect(result.diagnostics).toMatchObject([{ level: 'warning', code: 'NUMBER_OUT_OF_RANGE', message: expect.stringContaining(`"id" (${long})`) }]);
  });

  it('warns about every column DuckDB rounded, with a value before and after', async () => {
    const result = await json('[{"id":9007199254740993,"amount":1234567890123456.78,"ratio":0.30000000000000004},{"id":1.25,"amount":3.11,"ratio":1}]');
    expect(result.ok && result.output.schema.map(([, type]) => type)).toEqual(['DOUBLE', 'DOUBLE', 'DOUBLE']);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ level: 'warning', code: 'PRECISION_LOSS' });
    // The warning quotes what the engine really holds.
    expect(result.ok && result.output.sample[0]?.slice(0, 2)).toEqual([9007199254740992, 1234567890123456.8]);
    expect(result.diagnostics[0]!.message).toContain('"id" (9007199254740993 is read as 9007199254740992), "amount" (1234567890123456.78 is read as 1234567890123456.8).');
    expect(result.diagnostics[0]!.message).not.toContain('ratio');
  });

  it('lists three rounded columns, then a count', async () => {
    const record = ['a', 'b', 'c', 'd', 'e'].map((k) => `"${k}":0.1234567890123456789`).join(',');
    expect((await json(`[{${record}}]`)).diagnostics[0]?.message).toMatch(/"c" \([^)]*\), and 2 more columns or fields\. /);
  });

  it('a long decimal can only be kept by quoting it in the file', async () => {
    // Why the warning says so: the reader rounds before any column type applies, VARCHAR included.
    const file = await engine.registerFile('long.json', enc.encode('[{"v":1234567890123456.78}]'));
    for (const type of ['VARCHAR', 'DECIMAL(38,2)']) {
      const read = await engine.query(`SELECT CAST(v AS VARCHAR) AS v FROM read_json('${file.path}', format = 'array', columns = {'v': '${type}'})`);
      expect(read.rows[0]?.v, type).not.toBe('1234567890123456.78');
    }
    const quoted = await json('[{"v":"1234567890123456.78"}]');
    expect(quoted.ok && quoted.output.sample).toEqual([['1234567890123456.78']]);
    expect(quoted.diagnostics).toEqual([]);
  });

  it('refuses incompatible shapes instead of dropping keys', async () => {
    const result = await json('[{"a":1},{"a":"x"}]');
    expect(result.diagnostics[0]).toMatchObject({ code: 'INCOMPATIBLE_TYPES', path: 'a' });
    expect((await json('[{"a":{"b":1}},{"a":[1]}]')).diagnostics[0]?.code).toBe('INCOMPATIBLE_TYPES');
  });

  it('refuses keys that differ only in case, duplicate keys, non-objects and empty files', async () => {
    expect((await json('[{"a":1,"A":2}]')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await json('[{"a":1,"a":2}]')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await json('[1,2]')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await json('[]')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await json('[{"a":1}')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
    expect((await json('{"a":1} {"a":2}', 'x.ndjson')).diagnostics[0]?.code).toBe('INVALID_FORMAT');
  });

  it('reads pretty-printed records one after another, booleans and all-null fields', async () => {
    const result = await json('{\n  "ok": true,\n  "n": null\n}\n{\n  "ok": false,\n  "n": null\n}\n', 'pretty.ndjson');
    expect(result.ok && result.output.format).toEqual({ kind: 'JSON', shape: 'ndjson' });
    expect(result.ok && result.output.schema).toEqual([
      ['ok', 'BOOLEAN'],
      ['n', 'VARCHAR'],
    ]);
    expect(result.ok && result.output.sample).toEqual([
      [true, null],
      [false, null],
    ]);
  });
});

describe('DAT-03 formats and limits', () => {
  it('rejects files over the size limit before reading them (more in limits.test.ts)', async () => {
    const outcome = await importFile(engine, { name: 'big.csv', file: { size: MAX_FILE_BYTES + 1 } as File });
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code: 'FILE_LIMIT' }] });
  });

  it('detects formats by magic bytes before the extension', () => {
    expect(detectFormat('data.csv', fixtureBytes('orders-zstd.parquet'))).toEqual({ ok: true, kind: 'Parquet' });
    expect(detectFormat('x.parquet', enc.encode('a,b\n'))).toMatchObject({ ok: false, diagnostic: { code: 'INVALID_FORMAT' } });
    expect(detectFormat('x.avro', enc.encode('Obj\u0001'))).toMatchObject({ ok: false, diagnostic: { code: 'READER_UNAVAILABLE' } });
    expect(detectFormat('x.csv.gz', new Uint8Array([0x1f, 0x8b]))).toMatchObject({ ok: false, diagnostic: { code: 'INVALID_FORMAT' } });
    expect(detectFormat('export', enc.encode(' [{"a":1}]'))).toEqual({ ok: true, kind: 'JSON' });
    expect(detectFormat('export', enc.encode('a,b'))).toEqual({ ok: true, kind: 'CSV' });
  });

  it('refuses a truncated Parquet file', async () => {
    const whole = fixtureBytes('orders-zstd.parquet');
    const result = await view('cut.parquet', whole.slice(0, whole.length - 10));
    expect(result.diagnostics[0]?.code).toBe('INVALID_FORMAT');
  });

  it('shows one codec when every leaf uses it, and per group and leaf otherwise', async () => {
    const result = await view('orders.parquet', fixtureBytes('orders-zstd.parquet'));
    expect(result.ok && result.output.format).toMatchObject({ compression: 'zstd', rowGroups: [1, 1, 1] });
    expect(
      foldRowGroups([
        { group: '0', rows: 5, leaf: 'id', codec: 'zstd' },
        { group: '0', rows: 5, leaf: 'items.list.element', codec: 'snappy' },
        { group: '1', rows: 2, leaf: 'id', codec: 'zstd' },
        { group: '1', rows: 2, leaf: 'items.list.element', codec: 'zstd' },
      ]),
    ).toEqual({
      rowGroups: [5, 2],
      compression: [
        { id: 'zstd', 'items.list.element': 'snappy' },
        { id: 'zstd', 'items.list.element': 'zstd' },
      ],
    });
    expect(foldRowGroups([])).toEqual({ rowGroups: [], compression: 'uncompressed' });
  });

  it('never puts the file name in SQL, and works again after an engine restart', async () => {
    const outcome = await importFile(engine, { name: "x'); DROP TABLE y; --.csv", bytes: enc.encode('a\n1\n') });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.table.source).not.toContain('DROP');
    expect(outcome.table.file.path).toMatch(/^\/user\/f\d+\.csv$/);
    await engine.restart();
    await expect(engine.query(`SELECT * FROM ${INPUT_SQL}`)).rejects.toThrow();
    await ensureInput(engine, outcome.table);
    expect(await previewRows(engine, outcome.table)).toEqual([['1']]);
  });

  it('releases the file and prevents late work from rebuilding a closed dataset', async () => {
    const outcome = await importFile(engine, { name: 'closing.csv', bytes: enc.encode('amount\n17\n') });
    if (!outcome.ok) throw new Error('Fixture did not import');
    const session = new AbortController();
    const table = { ...outcome.table, sessionSignal: session.signal };
    session.abort();
    await releaseTable(engine, table);

    await expect(ensureInput(engine, table)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(engine.query(`SELECT * FROM ${INPUT_SQL}`)).rejects.toThrow();
    expect(engine.listFiles().map(({ path }) => path)).not.toContain(table.file.path);
  });

  it('keeps file order when a column is named rowid, ROWID, ordinality or __dok_ord', async () => {
    for (const header of ['rowid', 'ROWID', 'RowId']) {
      const result = await view('r.csv', enc.encode(`${header},value\n2,first\n1,second\n`));
      expect(result.ok && result.output.sample, header).toEqual([
        ['2', 'first'],
        ['1', 'second'],
      ]);
    }
    const taken = await importFile(engine, { name: 't.csv', bytes: enc.encode('__dok_ord,ordinality,rowid\n3,2,1\n6,5,4\n') });
    expect(taken.ok && taken.table.ordinal).toBe('__dok_ord_');
    if (!taken.ok) return;
    expect(await previewRows(engine, taken.table)).toEqual([
      ['3', '2', '1'],
      ['6', '5', '4'],
    ]);
    // "input" shows exactly the file's columns; the ordinal stays internal.
    const all = await engine.query(`SELECT * FROM ${INPUT_SQL}`);
    expect(all.columns.map((c) => c.name)).toEqual(['__dok_ord', 'ordinality', 'rowid']);
  });

  it('keeps Parquet and JSON in file order through the ordinal', async () => {
    const json = await view('j.json', enc.encode('[{"rowid":9,"v":"a"},{"rowid":1,"v":"b"},{"rowid":5,"v":"c"}]'));
    expect(json.ok && json.output.sample.map((r) => r[1])).toEqual(['a', 'b', 'c']);
    const parquet = await view('orders-zstd.parquet', fixtureBytes('orders-zstd.parquet'));
    expect(parquet.ok && parquet.output.sample[0]?.[0]).toBe('9007199254740993');
  });

  it('shows numbers inside nested values as numbers, from JSON and from Parquet, and keeps text quoted (#133)', async () => {
    const text =
      '[{"id":1,"m":{"n":1,"s":"1"},"l":[1,2],"big":[9007199254740993,10000000000000000003],"deep":[{"k":[-9223372036854775808]}],"t":["1","x"]}]';
    const shown = ['1', '{"n":1,"s":"1"}', '[1,2]', '[9007199254740993,10000000000000000003]', '[{"k":[-9223372036854775808]}]', '["1","x"]'];
    const json = await importFile(engine, { name: 'n.json', bytes: enc.encode(text) });
    if (!json.ok) throw new Error('The file did not import');
    const { columns } = json.table;
    const rows = await previewRows(engine, json.table);
    expect(rows[0]!.map((value, i) => cellText(value, columns[i]!.type))).toEqual(shown);
    // "Copy as Markdown" writes the same text as the screen (its emphasis and pipes escaped).
    expect(markdownTable(columns.map((c) => c.name), rows, 20, columns.map((c) => c.type)).split('\n')[2]).toBe(`| ${shown.join(' | ')} |`);
    // The JSON download was always right; it stays so.
    const saved = await exportInput(engine, json.table, 'json');
    expect(saved.ok && new TextDecoder().decode(saved.file.bytes)).toContain('"m":{"n":1,"s":"1"},"l":[1,2],"big":[9007199254740993,10000000000000000003]');

    const made = await engine.exportQuery(
      `SELECT {'d': 12.50::DECIMAL(10,2), 'day': DATE '2024-02-29'} AS s, MAP {1::BIGINT: '1'} AS m, [1::BIGINT, NULL] AS l, [1.5::DOUBLE] AS f`,
      'parquet',
    );
    const parquet = await importFile(engine, { name: 'n.parquet', bytes: made.bytes });
    if (!parquet.ok) throw new Error('The Parquet file did not import');
    const types = parquet.table.columns.map((c) => c.type);
    expect(types.map(displayType)).toEqual(['STRUCT<d DECIMAL(10,2), day DATE>', 'MAP<BIGINT, VARCHAR>', 'LIST<BIGINT>', 'LIST<DOUBLE>']);
    const [row] = await previewRows(engine, parquet.table);
    expect(row!.map((value, i) => cellText(value, types[i]))).toEqual(['{"d":12.50,"day":"2024-02-29"}', '[{"key":1,"value":"1"}]', '[1,null]', '[1.5]']);
  });

  it('imports under a named relation beside "input", and releases only its own (DAT-07)', async () => {
    const main = await importFile(engine, { name: 'main.csv', bytes: enc.encode('a\n1\n') });
    const left = await importFile(engine, { name: 'l.csv', bytes: enc.encode('a\n2\n3\n') }, { relation: 'left' });
    const right = await importFile(engine, { name: 'r.parquet', bytes: fixtureBytes('orders-zstd.parquet') }, { relation: 'right' });
    if (!main.ok || !left.ok || !right.ok) throw new Error('Fixture did not import');
    expect(main.table.relation).toBeUndefined();
    expect(left.table.relation).toBe('left');
    expect(relationSql(left.table)).toBe('"left"');
    expect(rowsSql(left.table)).toBe('"__dok_rows_left"');
    expect(rowsSql(main.table)).toBe('"__dok_rows"');
    expect(inputSelect(left.table)).toContain('"__dok_rows_left"');
    // CSV and JSON hold their file size; Parquet its data uncompressed, from the footer.
    expect(left.table.dataBytes).toBe(6);
    expect(right.table.dataBytes).toBeGreaterThan(fixtureBytes('orders-zstd.parquet').byteLength / 4);
    expect(await previewRows(engine, left.table)).toEqual([['2'], ['3']]);
    expect((await engine.query(`SELECT count(*) AS n FROM "left"`)).rows[0]?.n).toBe('2');
    expect((await engine.query(`SELECT count(*) AS n FROM ${INPUT_SQL}`)).rows[0]?.n).toBe('1');

    await releaseTable(engine, left.table);
    await expect(engine.query('SELECT * FROM "left"')).rejects.toThrow();
    expect((await engine.query(`SELECT count(*) AS n FROM ${INPUT_SQL}`)).rows[0]?.n).toBe('1');
    // After a restart, ensureInput rebuilds the named relation, not "input".
    await engine.restart();
    await ensureInput(engine, right.table);
    await expect(engine.query(`SELECT * FROM ${INPUT_SQL}`)).rejects.toThrow();
    expect((await engine.query('SELECT count(*) AS n FROM "right"')).rows[0]?.n).toBe(String(right.table.rowCount));
    await releaseTable(engine, right.table);
  });

  it('refuses a relation name that is not a plain lower-case word', async () => {
    for (const relation of ['Input', 'a b', 'x"; DROP TABLE y; --', '', '1st']) {
      await expect(importFile(engine, { name: 'x.csv', bytes: enc.encode('a\n1\n') }, { relation })).rejects.toThrow(RangeError);
    }
  });

  it('returns READER_UNAVAILABLE without an engine', async () => {
    const result = await executeTool(dat03Tool, SAMPLE_FILES.csv(), { delimiter: 'auto' });
    expect(result.diagnostics.map((d) => d.code)).toEqual(['READER_UNAVAILABLE']);
  });

  it('ships the Parquet sample as the exact fixture bytes', () => {
    expect(SAMPLE_FILES.parquet().bytes).toEqual(fixtureBytes('orders-zstd.parquet'));
  });

  it('reads both bundled samples', async () => {
    const csvSample = await view(SAMPLE_FILES.csv().name, SAMPLE_FILES.csv().bytes);
    expect(csvSample.ok && csvSample.output.rowCount).toBe(6);
    expect(csvSample.ok && csvSample.output.sample[0]?.[0]).toBe('9007199254740993');
    const parquet = await view(SAMPLE_FILES.parquet().name, SAMPLE_FILES.parquet().bytes);
    expect(parquet.ok && parquet.output.format.kind).toBe('Parquet');
  });

  it('rejects NUL bytes in CSV headers and JSON keys cleanly without a raw DuckDB parser error', async () => {
    const csvRes = await importFile(engine, { name: 'nul-header.csv', bytes: enc.encode('a\0b,c\n1,2\n') });
    expect(csvRes.ok).toBe(false);
    if (!csvRes.ok) {
      expect(csvRes.diagnostics[0]?.code).toBe('INVALID_FORMAT');
      expect(csvRes.diagnostics[0]?.message).toMatch(/NUL/i);
      expect(csvRes.diagnostics[0]?.message).not.toMatch(/Parser Error/i);
    }

    const jsonRes = await importFile(engine, { name: 'nul-key.json', bytes: enc.encode('[{"a\\u0000b": 1, "c": 2}]') });
    expect(jsonRes.ok).toBe(false);
    if (!jsonRes.ok) {
      expect(jsonRes.diagnostics[0]?.code).toBe('INVALID_FORMAT');
      expect(jsonRes.diagnostics[0]?.message).toMatch(/NUL/i);
      expect(jsonRes.diagnostics[0]?.message).not.toMatch(/Parser Error/i);
    }

    const nestedRes = await importFile(engine, { name: 'nul-nested.json', bytes: enc.encode('[{"a": {"x\\u0000y": 1}}]') });
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) {
      expect(nestedRes.diagnostics[0]?.code).toBe('INVALID_FORMAT');
      expect(nestedRes.diagnostics[0]?.message).toMatch(/NUL/i);
      expect(nestedRes.diagnostics[0]?.message).not.toMatch(/Parser Error/i);
    }
  });
});
