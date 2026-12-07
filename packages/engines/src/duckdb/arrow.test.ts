import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tableFromIPC } from 'apache-arrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  batchRows,
  civilFromDays,
  formatBlob,
  formatDate,
  formatInterval,
  formatScaled,
  formatTime,
  formatTimestamp,
  schemaColumns,
  wordsToBigInt,
} from './arrow.ts';

describe('exact number helpers', () => {
  it('reads little-endian two-complement words', () => {
    expect(wordsToBigInt(new Uint32Array([1250, 0, 0, 0]))).toBe(1250n);
    expect(wordsToBigInt(new Uint32Array([0xfffffffb, 0xffffffff, 0xffffffff, 0xffffffff]))).toBe(-5n);
    expect(wordsToBigInt(new Uint32Array([0xffffffff, 0xffffffff, 0xffffffff, 0x7fffffff]))).toBe(2n ** 127n - 1n);
    expect(wordsToBigInt(new Uint32Array([0, 0, 0, 0x80000000]))).toBe(-(2n ** 127n));
  });

  it('applies the scale without floating point', () => {
    expect(formatScaled(1250n, 2)).toBe('12.50');
    expect(formatScaled(50n, 2)).toBe('0.50');
    expect(formatScaled(-5n, 2)).toBe('-0.05');
    expect(formatScaled(0n, 3)).toBe('0.000');
    expect(formatScaled(9007199254740993n, 0)).toBe('9007199254740993');
    expect(formatScaled(123456789012345678901234567123456789n, 9)).toBe('123456789012345678901234567.123456789');
  });
});

describe('date and time helpers', () => {
  it('converts epoch days to civil dates, including leap days and BC', () => {
    expect(civilFromDays(0)).toEqual({ year: 1970, month: 1, day: 1 });
    expect(formatDate(19782)).toBe('2024-02-29');
    expect(formatDate(-1)).toBe('1969-12-31');
    expect(formatDate(-719529)).toBe('-000001-12-31');
    expect(formatDate(2147483647)).toBe('infinity');
  });

  it('keeps sub-millisecond precision and marks UTC instants', () => {
    expect(formatTimestamp(1709209800123456n, 2, false)).toBe('2024-02-29T12:30:00.123456');
    expect(formatTimestamp(1709209800000000n, 2, true)).toBe('2024-02-29T12:30:00Z');
    expect(formatTimestamp(-1n, 2, false)).toBe('1969-12-31T23:59:59.999999');
    expect(formatTimestamp(1n, 3, false)).toBe('1970-01-01T00:00:00.000000001');
    expect(formatTime(45001500000n, 2)).toBe('12:30:01.5');
  });

  it('formats intervals and blobs like DuckDB', () => {
    expect(formatInterval(14, 3, 14706789000000n)).toBe('1 year 2 months 3 days 04:05:06.789');
    expect(formatInterval(0, 1, 0n)).toBe('1 day');
    expect(formatInterval(0, 0, 0n)).toBe('00:00:00');
    expect(formatBlob(new Uint8Array([0x78, 0x00, 0xaa, 0x5c]))).toBe('x\\x00\\xAA\\x5C');
  });
});

// Real DuckDB output: the Node build of the same pinned package and wasm. Each query's
// Arrow IPC bytes come straight from DuckDB and are decoded here, as in the browser,
// where the worker hands the page the same IPC bytes.
const require = createRequire(import.meta.url);
type BlockingConnection = {
  useUnsafe<R>(callback: (bindings: { runQuery(conn: number, sql: string): Uint8Array }, conn: number) => R): R;
};
let conn: BlockingConnection;

beforeAll(async () => {
  const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const dist = dirname(require.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'));
  const db = await duckdb.createDuckDB(
    {
      mvp: { mainModule: join(dist, 'duckdb-mvp.wasm'), mainWorker: '' },
      eh: { mainModule: join(dist, 'duckdb-eh.wasm'), mainWorker: '' },
    },
    new duckdb.VoidLogger(),
    duckdb.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ query: { castBigIntToDouble: false, castDecimalToDouble: false } });
  conn = db.connect();
}, 60_000);

afterAll(() => {
  (conn as unknown as { close?: () => void } | undefined)?.close?.();
});

function run(sql: string, limit = 1000) {
  const table = tableFromIPC(conn.useUnsafe((bindings, id) => bindings.runQuery(id, sql)));
  const columns = schemaColumns(table.schema);
  const rows = table.batches.flatMap((b) => batchRows(b, columns, limit));
  return { columns, rows };
}

describe('Arrow results from the pinned DuckDB', () => {
  it('returns BIGINT, HUGEINT and DECIMAL exactly, as decimal strings', () => {
    const { columns, rows } = run(`SELECT
      9007199254740993::BIGINT AS big,
      12.50::DECIMAL(10,2) AS amount,
      -0.05::DECIMAL(4,2) AS neg,
      sum(x)::HUGEINT AS total,
      170141183460469231731687303715884105727::HUGEINT AS hmax,
      18446744073709551615::UBIGINT AS ubig,
      123456789012345678901234567.123456789::DECIMAL(38,9) AS wide,
      2::INTEGER AS small
      FROM (SELECT 9007199254740993::BIGINT AS x UNION ALL SELECT 9007199254740993::BIGINT)`);
    expect(rows).toEqual([
      {
        big: '9007199254740993',
        amount: '12.50',
        neg: '-0.05',
        total: '18014398509481986',
        hmax: '170141183460469231731687303715884105727',
        ubig: '18446744073709551615',
        wide: '123456789012345678901234567.123456789',
        small: 2,
      },
    ]);
    expect(columns.map((c) => c.type)).toEqual([
      'BIGINT',
      'DECIMAL(10,2)',
      'DECIMAL(4,2)',
      'DECIMAL(38,0)',
      'DECIMAL(38,0)',
      'UBIGINT',
      'DECIMAL(38,9)',
      'INTEGER',
    ]);
  });

  it('keeps exact values inside lists, structs and maps', () => {
    const { columns, rows } = run(`SELECT
      [9007199254740993::BIGINT, NULL, 2] AS ids,
      {'k': 9007199254740993::BIGINT, 'd': 1.25::DECIMAL(5,2), 'tags': ['a', 'b']} AS s,
      MAP {'a': 1.50::DECIMAL(4,2)} AS m,
      [[1.5::DECIMAL(3,1)], []] AS nested`);
    expect(rows[0]).toEqual({
      ids: ['9007199254740993', null, '2'],
      s: { k: '9007199254740993', d: '1.25', tags: ['a', 'b'] },
      m: [{ key: 'a', value: '1.50' }],
      nested: [['1.5'], []],
    });
    expect(columns.map((c) => c.type)).toEqual([
      'BIGINT[]',
      'STRUCT(k BIGINT, d DECIMAL(5,2), tags VARCHAR[])',
      'MAP(VARCHAR, DECIMAL(4,2))',
      'DECIMAL(3,1)[][]',
    ]);
  });

  it('returns dates, timestamps and times without rounding', () => {
    const { columns, rows } = run(`SELECT
      DATE '2024-02-29' AS day,
      TIMESTAMP '2024-02-29 12:30:00.123456' AS local_time,
      TIMESTAMPTZ '2024-02-29 12:30:00+00' AS instant,
      TIME '12:30:01.5' AS t,
      INTERVAL 3 DAY + INTERVAL 14 MONTH AS iv`);
    expect(rows[0]).toEqual({
      day: '2024-02-29',
      local_time: '2024-02-29T12:30:00.123456',
      instant: '2024-02-29T12:30:00Z',
      t: '12:30:01.5',
      iv: '1 year 2 months 3 days',
    });
    expect(columns.map((c) => c.type)).toEqual(['DATE', 'TIMESTAMP', 'TIMESTAMP WITH TIME ZONE', 'TIME', 'INTERVAL']);
  });

  it('reads intervals row by row past the first value', () => {
    const { rows } = run(`SELECT i, to_days(i::INTEGER) + to_microseconds(i::BIGINT) AS iv FROM range(3) t(i)`);
    expect(rows.map((r) => r.iv)).toEqual(['00:00:00', '1 day 00:00:00.000001', '2 days 00:00:00.000002']);
  });

  it('returns NULLs, strings, booleans, doubles, blobs and enums as plain values', () => {
    const { rows } = run(`SELECT NULL::BIGINT AS n, 'héllo' AS s, true AS b, 1.5::DOUBLE AS d,
      '\\xAA'::BLOB AS bl, 'b'::ENUM('a', 'b') AS e`);
    expect(rows[0]).toEqual({ n: null, s: 'héllo', b: true, d: 1.5, bl: '\\xAA', e: 'b' });
  });

  it('makes repeated column names unique and never touches the prototype', () => {
    const { columns, rows } = run(`SELECT 1 AS a, 2 AS a, 3 AS "__proto__"`);
    expect(columns.map((c) => c.name)).toEqual(['a', 'a_1', '__proto__']);
    const row = rows[0]!;
    expect(Object.keys(row)).toEqual(['a', 'a_1', '__proto__']);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(row, '__proto__')?.value).toBe(3);
  });

  it('stops at the row limit', () => {
    const { rows } = run('SELECT range AS i FROM range(10)', 3);
    expect(rows).toEqual([{ i: '0' }, { i: '1' }, { i: '2' }]);
  });
});
