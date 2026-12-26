import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DuckDBEngine } from './engine.ts';
import { copiedRows, copyStatement, EXPORT_COMPRESSIONS, EXPORT_DELIMITERS, exportPath, exportSpec, isExportPath, nonFiniteJsonColumn, parquetSelect } from './export.ts';
import { NodeDuckDBEngine } from './node-engine.ts';
import { isGeneratedUserPath } from './files.ts';

describe('export statement (pure)', () => {
  it('builds one fixed COPY into a generated /user/ path', () => {
    expect(exportPath(3, 'parquet')).toBe('/user/export-3.parquet');
    expect(copyStatement('SELECT 1 -- note', '/user/export-1.csv', 'csv')).toBe(
      `COPY (\nSELECT 1 -- note\n) TO '/user/export-1.csv' (FORMAT csv, HEADER true, DELIMITER ',', QUOTE '"', ESCAPE '"', USE_TMP_FILE false)`,
    );
    expect(copyStatement('SELECT 1', '/user/export-2.ndjson', 'ndjson')).toContain('(FORMAT json, ARRAY false, USE_TMP_FILE false)');
    expect(exportSpec('json')).toMatchObject({ extension: 'json', mime: 'application/json' });
  });

  it('writes the same statements as before when no file option is given (#15)', () => {
    const tail = (format: 'csv' | 'json' | 'ndjson' | 'parquet', file = {}) => copyStatement('Q', `/user/export-1.${format}`, format, file).split(' (').at(-1);
    expect(tail('csv')).toBe(`FORMAT csv, HEADER true, DELIMITER ',', QUOTE '"', ESCAPE '"', USE_TMP_FILE false)`);
    expect(tail('json')).toBe('FORMAT json, ARRAY true, USE_TMP_FILE false)');
    expect(tail('ndjson')).toBe('FORMAT json, ARRAY false, USE_TMP_FILE false)');
    expect(tail('parquet')).toBe('FORMAT parquet, COMPRESSION snappy, USE_TMP_FILE false)');
    expect(tail('csv', { delimiter: undefined, header: undefined, compression: undefined })).toBe(tail('csv'));
    expect(tail('csv', { delimiter: '\t', header: false })).toBe(`FORMAT csv, HEADER false, DELIMITER '\t', QUOTE '"', ESCAPE '"', USE_TMP_FILE false)`);
    expect(tail('parquet', { compression: 'zstd' })).toBe('FORMAT parquet, COMPRESSION zstd, USE_TMP_FILE false)');
  });

  it('refuses a file option it does not know, or that belongs to another format', () => {
    const csv = (file: unknown) => () => copyStatement('Q', '/user/export-1.csv', 'csv', file as never);
    const parquet = (file: unknown) => () => copyStatement('Q', '/user/export-1.parquet', 'parquet', file as never);
    expect(csv({ delimiter: "', FORMAT parquet --" })).toThrow(/Unknown CSV delimiter/);
    expect(csv({ delimiter: 'toString' })).toThrow(/Unknown CSV delimiter/);
    expect(csv({ header: 'true, FORCE_QUOTE *' })).toThrow(/true or false/);
    expect(csv({ overwrite: true })).toThrow(/Unknown export option/);
    expect(csv({ compression: 'zstd' })).toThrow(/does not apply to csv/);
    expect(parquet({ compression: 'zstd, ROW_GROUP_SIZE 1' })).toThrow(/Unknown Parquet compression/);
    expect(parquet({ compression: '__proto__' })).toThrow(/Unknown Parquet compression/);
    expect(parquet({ delimiter: ';' })).toThrow(/does not apply to parquet/);
    expect(() => copyStatement('Q', '/user/export-1.json', 'json', { header: false })).toThrow(/does not apply to json/);
  });

  it('never writes outside /user/export-n and never over a registered file', () => {
    expect(() => copyStatement('SELECT 1', '/tmp/x.csv', 'csv')).toThrow(/export path/);
    expect(() => copyStatement('SELECT 1', "/user/export-1.csv' (FORMAT csv); --", 'csv')).toThrow(/export path/);
    expect(() => copyStatement('SELECT 1', '/user/f1.csv', 'csv')).toThrow(/export path/);
    expect(() => copyStatement(' ', '/user/export-1.csv', 'csv')).toThrow(/SELECT/);
    expect(() => exportPath(0, 'csv')).toThrow();
    expect(() => exportSpec('xlsx' as never)).toThrow(/Unknown/);
    expect(() => exportSpec('__proto__' as never)).toThrow(/Unknown/);
    expect(isExportPath('/user/export-12.parquet')).toBe(true);
    expect(isGeneratedUserPath(exportPath(1, 'csv'))).toBe(false);
  });

  it('casts top-level HUGEINT to DECIMAL(38,0) for Parquet and refuses nested ones', () => {
    expect(parquetSelect('SELECT 1', [{ name: 'a', type: 'INTEGER' }])).toBe('SELECT 1');
    expect(parquetSelect('Q', [{ name: 'a"b', type: 'HUGEINT' }, { name: 'u', type: 'UHUGEINT' }])).toBe(
      'SELECT * REPLACE (CAST("a""b" AS DECIMAL(38,0)) AS "a""b", CAST("u" AS DECIMAL(38,0)) AS "u") FROM (\nQ\n)',
    );
    expect(() => parquetSelect('Q', [{ name: 's', type: 'STRUCT(x HUGEINT)' }])).toThrow(/CSV or JSON/);
    expect(() => parquetSelect('Q', [{ name: 's', type: 'STRUCT("HUGEINT" HUGEINT)' }])).toThrow(/CSV or JSON/);
    expect(() => parquetSelect('Q', [{ name: 'm', type: 'MAP(VARCHAR, STRUCT(x UHUGEINT))' }])).toThrow(/CSV or JSON/);
    expect(() => parquetSelect('Q', [{ name: 'a', type: 'HUGEINT[2]' }])).toThrow(/CSV or JSON/);
    expect(() => parquetSelect('Q', [{ name: 'u', type: 'UNION(a UHUGEINT, b VARCHAR)' }])).toThrow(/CSV or JSON/);
  });

  it('does not confuse STRUCT/UNION field names or ENUM labels named HUGEINT with the type', () => {
    expect(parquetSelect('Q', [{ name: 's', type: 'STRUCT("HUGEINT" INTEGER)' }])).toBe('Q');
    expect(parquetSelect('Q', [{ name: 's', type: 'STRUCT(HUGEINT INTEGER, "UHUGEINT" VARCHAR)' }])).toBe('Q');
    expect(parquetSelect('Q', [{ name: 'm', type: 'MAP(VARCHAR, STRUCT("HUGEINT" INTEGER))' }])).toBe('Q');
    expect(parquetSelect('Q', [{ name: 'u', type: 'UNION("HUGEINT" INTEGER, b VARCHAR)' }])).toBe('Q');
    expect(parquetSelect('Q', [{ name: 'e', type: "ENUM('HUGEINT', 'UHUGEINT')" }])).toBe('Q');
  });

  it('reads COPY row counts', () => {
    expect(copiedRows(3n)).toBe(3);
    expect(copiedRows('0')).toBe(0);
    expect(() => copiedRows(-1)).toThrow();
    expect(() => copiedRows(undefined)).toThrow();
  });
});

describe('nonFiniteJsonColumn (pure)', () => {
  const scan = (text: string) => nonFiniteJsonColumn(new TextEncoder().encode(text));

  it('passes valid JSON, including text that reads NaN or Infinity', () => {
    expect(scan('[\n\t{"a":1,"NaN":"NaN","b":"Infinity \\" I N","c":[true,false,null,-1.5e+300]}\n]\n')).toBeUndefined();
    expect(scan('{"a":{"x":"\\u004eaN"}}\n{"a":null}\n')).toBeUndefined();
    expect(scan('[]\n')).toBeUndefined();
    expect(scan('')).toBeUndefined();
  });

  it('finds bare NaN, Infinity and -Infinity at any depth and names the top-level column', () => {
    expect(scan('[\n\t{"id":1,"ratio":NaN}\n]\n')).toEqual({ column: 'ratio' });
    expect(scan('{"id":1,"r":1.0}\n{"id":2,"r":-Infinity}\n')).toEqual({ column: 'r' });
    expect(scan('{"id":1,"s":{"k":"v","x":[1,Infinity]},"t":2}\n')).toEqual({ column: 's' });
    expect(scan('{"a \\"b\\" é":NaN}\n')).toEqual({ column: 'a "b" é' });
    expect(scan('{"m":{"NaN":NaN}}\n')).toEqual({ column: 'm' });
    // Lowercase, as C's printf spells them, in case a DuckDB build ever writes them.
    expect(scan('{"a":null,"r":-nan}\n')).toEqual({ column: 'r' });
    expect(scan('[\n\t{"a":[null,inf]}\n]\n')).toEqual({ column: 'a' });
    expect(scan('{"a":null,"b":[null,{"c":null}],"e":1e5,"f":-2E-3}\n')).toBeUndefined();
  });
});

describe('DuckDBEngine.exportQuery (fake worker)', () => {
  it('validates arguments before touching the worker', async () => {
    const engine = new DuckDBEngine({
      origin: 'http://127.0.0.1:4321',
      boot: async () => {
        throw new Error('must not boot');
      },
    });
    await expect(engine.exportQuery('SELECT 1', 'xlsx' as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(engine.exportQuery('  ', 'csv')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(engine.exportQuery('SELECT 1', 'csv', { timeoutMs: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(engine.exportQuery('SELECT 1', 'csv', { file: { delimiter: '~' as never } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(engine.exportQuery('SELECT 1', 'ndjson', { file: { header: false } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('NodeDuckDBEngine.exportQuery: the locked engine writes under /user/ only', () => {
  let engine: NodeDuckDBEngine;
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const SOURCE = `SELECT * FROM (VALUES
    (1, 'a', 12.50::DECIMAL(10,2), 9007199254740993::BIGINT, ''),
    (2, NULL, NULL, NULL, 'x,"y"' || chr(10) || 'z'),
    (3, '=1+1', 1.5, 170141183460469231731687303715884105727::HUGEINT, NULL)) v(id, s, d, b, e)`;

  beforeAll(async () => {
    engine = new NodeDuckDBEngine();
    await engine.ready();
  }, 60_000);

  afterAll(async () => {
    await engine.close();
  });

  it('CSV: header, RFC 4180 quoting, exact numbers, NULL unquoted and empty text as ""', async () => {
    const file = await engine.exportQuery(SOURCE, 'csv');
    expect(file).toMatchObject({ format: 'csv', rows: 3, mime: 'text/csv', extension: 'csv' });
    expect(text(file.bytes)).toBe(
      'id,s,d,b,e\n1,a,12.50,9007199254740993,""\n2,,,,"x,""y""\nz"\n3,=1+1,1.50,170141183460469231731687303715884105727,\n',
    );
  });

  it('JSON array and NDJSON: exact digits, null distinct from ""', async () => {
    const json = await engine.exportQuery(SOURCE, 'json');
    const body = text(json.bytes);
    expect(body).toContain('"b":9007199254740993');
    expect(body).toContain('"b":170141183460469231731687303715884105727');
    expect((JSON.parse(body) as Array<Record<string, unknown>>).map((r) => r.e)).toEqual(['', 'x,"y"\nz', null]);
    const ndjson = text((await engine.exportQuery(SOURCE, 'ndjson')).bytes);
    expect(ndjson.trim().split('\n')).toHaveLength(3);
    expect(ndjson.trim().split('\n').map((line) => (JSON.parse(line) as Record<string, unknown>).e)).toEqual(['', 'x,"y"\nz', null]);
    expect(ndjson.split('\n')[0]).toBe('{"id":1,"s":"a","d":12.50,"b":9007199254740993,"e":""}'.replace('12.50', '12.5'));
    const empty = text((await engine.exportQuery(`${SOURCE} WHERE false`, 'json')).bytes);
    expect(JSON.parse(empty)).toEqual([]);
  });

  it('JSON and NDJSON refuse NaN and ±Infinity (top-level or nested), naming the column; CSV and Parquet keep them', async () => {
    const cases: Array<[string, string]> = [
      ["SELECT 1 AS id, 0.0 / 0.0 AS ratio", 'ratio'],
      ["SELECT x AS id, CASE WHEN x = 3 THEN 'inf'::FLOAT END AS f FROM range(5) t(x)", 'f'],
      ["SELECT 'NaN' AS label, [1.0, -'inf'::DOUBLE] AS l", 'l'],
      ["SELECT {'a': 'NaN', 'b': 'nan'::DOUBLE} AS s", 's'],
    ];
    for (const [select, column] of cases) {
      for (const format of ['json', 'ndjson'] as const) {
        const refused = engine.exportQuery(select, format);
        await expect(refused).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: new RegExp(`^Column "${column}" holds NaN or Infinity`) });
        await expect(refused).rejects.toHaveProperty('cause.code', 'NONFINITE_JSON');
      }
    }
    // The values have a form in CSV and Parquet, and those downloads still work.
    const csv = text((await engine.exportQuery('SELECT 0.0 / 0.0 AS n, \'inf\'::DOUBLE AS p, -\'inf\'::DOUBLE AS m', 'csv')).bytes);
    // NaN's sign bit depends on the CPU (x86 Linux writes -nan for 0.0 / 0.0), so either sign is fine.
    expect(csv).toMatch(/^n,p,m\n-?nan,inf,-inf\n$/);
    const parquet = await engine.exportQuery('SELECT 0.0 / 0.0 AS n, -\'inf\'::DOUBLE AS m', 'parquet');
    const back = await engine.registerFile('nonfinite.parquet', parquet.bytes);
    const { rows } = await engine.query(`SELECT isnan(n) AS n, m = -'inf'::DOUBLE AS m FROM read_parquet('${back.path}')`);
    expect(rows).toEqual([{ n: true, m: true }]);
    // Text that reads NaN is not a number, and finite doubles are fine.
    const ok = text((await engine.exportQuery("SELECT 'NaN' AS s, 1.5::DOUBLE AS d, [2.5] AS l", 'ndjson')).bytes);
    expect(JSON.parse(ok)).toEqual({ s: 'NaN', d: 1.5, l: [2.5] });
  });

  it('Parquet keeps declared types and reads back exactly', async () => {
    const big = '12345678901234567890123456789012345678'; // 38 digits: fits DECIMAL(38,0)
    const file = await engine.exportQuery(SOURCE.replace('170141183460469231731687303715884105727', big), 'parquet');
    expect(file.rows).toBe(3);
    expect(text(file.bytes.subarray(0, 4))).toBe('PAR1');
    const back = await engine.registerFile('round-trip.parquet', file.bytes);
    const { rows, columns } = await engine.query(`SELECT d, b, e FROM read_parquet('${back.path}') ORDER BY id`);
    // HUGEINT is written as DECIMAL(38,0), not DuckDB's default DOUBLE, so it stays exact.
    expect(columns.map((c) => c.type)).toEqual(['DECIMAL(10,2)', 'DECIMAL(38,0)', 'VARCHAR']);
    expect(rows).toEqual([
      { d: '12.50', b: '9007199254740993', e: '' },
      { d: null, b: null, e: 'x,"y"\nz' },
      { d: '1.50', b: big, e: null },
    ]);
  });

  it('CSV: each delimiter, with and without a header, quotes only what that delimiter needs (#15)', async () => {
    const select = `SELECT 'a,b' AS c, 'a;b' AS s, 'a' || chr(9) || 'b' AS t, 'a|b' AS p, '' AS e, NULL AS n`;
    const fields: Record<string, string[]> = {
      ',': ['"a,b"', 'a;b', 'a\tb', 'a|b', '""', ''],
      ';': ['a,b', '"a;b"', 'a\tb', 'a|b', '""', ''],
      '\t': ['a,b', 'a;b', '"a\tb"', 'a|b', '""', ''],
      '|': ['a,b', 'a;b', 'a\tb', '"a|b"', '""', ''],
    };
    expect(Object.keys(fields)).toEqual(EXPORT_DELIMITERS);
    for (const delimiter of EXPORT_DELIMITERS) {
      const row = `${fields[delimiter]!.join(delimiter)}\n`;
      expect(text((await engine.exportQuery(select, 'csv', { file: { delimiter } })).bytes)).toBe(`${['c', 's', 't', 'p', 'e', 'n'].join(delimiter)}\n${row}`);
      expect(text((await engine.exportQuery(select, 'csv', { file: { delimiter, header: false } })).bytes)).toBe(row);
    }
    await expect(engine.exportQuery(select, 'csv', { file: { compression: 'zstd' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('Parquet: each codec is the one in the file, and the rows read back the same (#15)', async () => {
    const select = "SELECT i, 'customer ' || (i % 50) AS s, (i * 1.5)::DECIMAL(12,2) AS d FROM range(5000) t(i)";
    for (const compression of EXPORT_COMPRESSIONS) {
      const file = await engine.exportQuery(select, 'parquet', { file: { compression } });
      const back = await engine.registerFile(`${compression}.parquet`, file.bytes);
      const codecs = await engine.query(`SELECT DISTINCT compression AS c FROM parquet_metadata('${back.path}')`);
      expect(codecs.rows).toEqual([{ c: compression.toUpperCase() }]);
      const diff = await engine.query(`SELECT count(*) AS n FROM ((${select}) EXCEPT ALL SELECT * FROM read_parquet('${back.path}'))`);
      expect([file.rows, Number(diff.rows[0]!.n)]).toEqual([5000, 0]);
    }
  });

  it('Parquet refuses a HUGEINT it cannot keep exact, instead of rounding it', async () => {
    await expect(engine.exportQuery('SELECT [1::HUGEINT] AS l', 'parquet')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: /HUGEINT values inside HUGEINT\[\]/,
    });
    await expect(engine.exportQuery('SELECT 170141183460469231731687303715884105727::HUGEINT AS h', 'parquet')).rejects.toMatchObject({
      code: 'QUERY_FAILED',
    });
    const ok = await engine.exportQuery('SELECT sum(range) AS "a""b" FROM range(10)', 'parquet');
    const back = await engine.registerFile('sum.parquet', ok.bytes);
    expect((await engine.query(`SELECT * FROM read_parquet('${back.path}')`)).rows).toEqual([{ 'a"b': '45' }]);

    // A struct field or enum label named HUGEINT is not a HUGEINT type and exports to Parquet cleanly.
    const namedField = await engine.exportQuery("SELECT {'HUGEINT': 7, 'UHUGEINT': 'ok'} AS s, 'HUGEINT'::ENUM('HUGEINT') AS e", 'parquet');
    const backNamed = await engine.registerFile('named-hugeint.parquet', namedField.bytes);
    expect((await engine.query(`SELECT * FROM read_parquet('${backNamed.path}')`)).rows).toEqual([
      { s: { HUGEINT: 7, UHUGEINT: 'ok' }, e: 'HUGEINT' },
    ]);
  });

  it('CSV and TSV write decimals between -1 and 1 with their zero, exactly, at any depth', async () => {
    // DuckDB's own CSV writer prints a DECIMAL(p,p) as .25, which reads back as text.
    const select = `SELECT * FROM (VALUES
      (0.25::DECIMAL(2,2), -0.05::DECIMAL(2,2), 0::DECIMAL(2,2), 0.5::DECIMAL(1,1), 1.25::DECIMAL(3,2)),
      (NULL, NULL, -0.99::DECIMAL(2,2), -0.5::DECIMAL(1,1), -0.05::DECIMAL(3,2))) v(a, b, c, d, e)`;
    expect(text((await engine.exportQuery(select, 'csv')).bytes)).toBe('a,b,c,d,e\n0.25,-0.05,0.00,0.5,1.25\n,,-0.99,-0.5,-0.05\n');
    expect(text((await engine.exportQuery(select, 'csv', { file: { delimiter: '\t', header: false } })).bytes)).toBe(
      '0.25\t-0.05\t0.00\t0.5\t1.25\n\t\t-0.99\t-0.5\t-0.05\n',
    );

    const wide = `SELECT '0.12345678901234567890123456789012345678'::DECIMAL(38,38) AS f38,
      '-0.00000000000000000000000000000000000001'::DECIMAL(38,38) AS n38,
      '-12345678901234567890123456789012345678'::DECIMAL(38,0) AS i38,
      '0.123456789012345678'::DECIMAL(18,18) AS f18,
      170141183460469231731687303715884105727::HUGEINT AS h,
      NULL::DECIMAL(38,38) AS null38`;
    expect(text((await engine.exportQuery(wide, 'csv')).bytes)).toBe(
      'f38,n38,i38,f18,h,null38\n0.12345678901234567890123456789012345678,-0.00000000000000000000000000000000000001,-12345678901234567890123456789012345678,0.123456789012345678,170141183460469231731687303715884105727,\n',
    );

    const nested = `SELECT [0.5::DECIMAL(1,1), -0.3::DECIMAL(1,1), NULL] AS l,
      {'x': 0.05::DECIMAL(2,2), 'y': [0.5::DECIMAL(1,1)], 'DECIMAL(2,2)': 'z'} AS s,
      MAP {0.5::DECIMAL(1,1): 0.25::DECIMAL(2,2)} AS m,
      union_value(k := 0.75::DECIMAL(2,2)) AS u,
      [0.5::DECIMAL(1,1), 0.3::DECIMAL(1,1)]::DECIMAL(1,1)[2] AS a,
      'DECIMAL(1,1)'::ENUM('DECIMAL(1,1)') AS e`;
    expect(text((await engine.exportQuery(nested, 'csv')).bytes)).toBe(
      `l,s,m,u,a,e\n"[0.5, -0.3, NULL]","{'x': 0.05, 'y': [0.5], 'DECIMAL(2,2)': z}",{0.5=0.25},0.75,"[0.5, 0.3]","DECIMAL(1,1)"\n`,
    );
  });

  it('drops the buffer afterwards, and a COPY elsewhere still fails', async () => {
    await engine.exportQuery('SELECT 1 AS x', 'csv');
    await expect(engine.query("SELECT * FROM read_csv('/user/export-1.csv')")).rejects.toThrow();
    await expect(engine.query("COPY (SELECT 1) TO '/tmp/dok-export.csv' (FORMAT csv)")).rejects.toThrow(/Permission Error/);
    await expect(engine.exportQuery('SELECT * FROM nope', 'csv')).rejects.toMatchObject({ code: 'QUERY_FAILED' });
  });
});
