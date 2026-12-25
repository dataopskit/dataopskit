import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { RecordBatchReader, tableFromIPC } from 'apache-arrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  batchRows,
  civilFromDays,
  formatBit,
  formatBlob,
  formatDate,
  formatHugeInt,
  formatInterval,
  formatScaled,
  formatTime,
  formatTimeTz,
  formatTimestamp,
  formatUuid,
  schemaColumns,
  wordsToBigInt,
} from './arrow.ts';
import { NodeDuckDBEngine } from './node-engine.ts';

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

  it('formats intervals, blobs, bits, timetz, hugeints and uuids like DuckDB', () => {
    expect(formatInterval(14, 3, 14706789000000n)).toBe('1 year 2 months 3 days 04:05:06.789');
    expect(formatInterval(0, 1, 0n)).toBe('1 day');
    expect(formatInterval(0, 0, 0n)).toBe('00:00:00');
    expect(formatBlob(new Uint8Array([0x78, 0x00, 0xaa, 0x5c]))).toBe('x\\x00\\xAA\\x5C');
    expect(formatBit(new Uint8Array([0x05, 0xfd]))).toBe('101');
    expect(formatBit(new Uint8Array([0x07, 0xfe, 0xab]))).toBe('010101011');
    expect(formatBit(new Uint8Array([0x00, 0x55]))).toBe('01010101');
    expect(formatTimeTz(new Uint8Array([0xa7, 0x93, 0x00, 0x00, 0x82, 0x35, 0x7a, 0x0a]))).toBe('12:30:00+05:30');
    expect(formatTimeTz(new Uint8Array([0x86, 0x4a, 0x01, 0x40, 0x64, 0x37, 0x7a, 0x0a]))).toBe('12:30:00.123456-07:30:15');
    expect(formatTimeTz(new Uint8Array([0xff, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBe('00:00:00+00');
    expect(formatHugeInt(new Uint8Array([42, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), false)).toBe('42');
    expect(formatHugeInt(new Uint8Array(16).fill(0xff), false)).toBe('340282366920938463463374607431768211455');
    expect(formatHugeInt(new Uint8Array(16).fill(0xff), true)).toBe('-1');
    expect(
      formatUuid(new Uint8Array([0x55, 0x0e, 0x84, 0x00, 0xe2, 0x9b, 0x41, 0xd4, 0xa7, 0x16, 0x44, 0x66, 0x55, 0x44, 0x00, 0x00])),
    ).toBe('550e8400-e29b-41d4-a716-446655440000');
  });
});

// Real DuckDB output: the Node build of the same pinned package and wasm. Each query's
// Arrow IPC bytes come straight from DuckDB and are decoded here, as in the browser,
// where the worker hands the page the same IPC bytes.
const require = createRequire(import.meta.url);
type BlockingConnection = {
  useUnsafe<R>(
    callback: (
      bindings: {
        runQuery(conn: number, sql: string): Uint8Array;
        startPendingQuery(conn: number, sql: string, allowStreamResult: boolean): Uint8Array | null;
        pollPendingQuery(conn: number): Uint8Array | null;
        fetchQueryResults(conn: number): Uint8Array | null;
      },
      conn: number,
    ) => R,
  ): R;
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
  db.open({ arrowLosslessConversion: true, query: { castBigIntToDouble: false, castDecimalToDouble: false } });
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
      'HUGEINT',
      'HUGEINT',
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

  it('keeps TIMETZ offsets, BIT strings, UHUGEINT and UUID exact, including nested in LIST, STRUCT and NULL', () => {
    const { columns, rows } = run(`SELECT
      '12:30:00+05:30'::TIMETZ AS tz_pos,
      '12:30:00.123456-07:30:15'::TIMETZ AS tz_neg,
      '00:00:00+00'::TIMETZ AS tz_utc,
      NULL::TIMETZ AS tz_null,
      '101'::BIT AS b_short,
      '010101011'::BIT AS b_long,
      NULL::BIT AS b_null,
      42::UHUGEINT AS u_small,
      340282366920938463463374607431768211455::UHUGEINT AS u_max,
      NULL::UHUGEINT AS u_null,
      '550e8400-e29b-41d4-a716-446655440000'::UUID AS uu,
      ['12:30:00+05:30'::TIMETZ, NULL] AS l_tz,
      ['101'::BIT, NULL] AS l_bit,
      [42::UHUGEINT, 340282366920938463463374607431768211455::UHUGEINT, NULL] AS l_u,
      {'tz': '12:30:00+05:30'::TIMETZ, 'b': '101'::BIT, 'u': 340282366920938463463374607431768211455::UHUGEINT, 'n': NULL::BIT} AS st`);
    expect(rows[0]).toEqual({
      tz_pos: '12:30:00+05:30',
      tz_neg: '12:30:00.123456-07:30:15',
      tz_utc: '00:00:00+00',
      tz_null: null,
      b_short: '101',
      b_long: '010101011',
      b_null: null,
      u_small: '42',
      u_max: '340282366920938463463374607431768211455',
      u_null: null,
      uu: '550e8400-e29b-41d4-a716-446655440000',
      l_tz: ['12:30:00+05:30', null],
      l_bit: ['101', null],
      l_u: ['42', '340282366920938463463374607431768211455', null],
      st: {
        tz: '12:30:00+05:30',
        b: '101',
        u: '340282366920938463463374607431768211455',
        n: null,
      },
    });
    expect(columns.map((c) => c.type)).toEqual([
      'TIME WITH TIME ZONE',
      'TIME WITH TIME ZONE',
      'TIME WITH TIME ZONE',
      'TIME WITH TIME ZONE',
      'BIT',
      'BIT',
      'BIT',
      'UHUGEINT',
      'UHUGEINT',
      'UHUGEINT',
      'UUID',
      'TIME WITH TIME ZONE[]',
      'BIT[]',
      'UHUGEINT[]',
      'STRUCT(tz TIME WITH TIME ZONE, b BIT, u UHUGEINT, n BIT)',
    ]);
  });
});

describe('TIMETZ, BIT and UHUGEINT inside MAP and compared with CSV/JSON exports', () => {
  let engine: NodeDuckDBEngine;

  beforeAll(async () => {
    engine = new NodeDuckDBEngine();
    await engine.ready();
  }, 60_000);

  afterAll(async () => {
    await engine.close();
  });

  it('decodes TIMETZ, BIT, UHUGEINT, HUGEINT, UUID and BOOLEAN inside MAP (including NULL values)', async () => {
    const { columns, rows } = await engine.query(`SELECT
      MAP {'a': '12:30:00+05:30'::TIMETZ, 'b': NULL::TIMETZ} AS m_tz,
      MAP {'a': '101'::BIT, 'b': NULL::BIT} AS m_bit,
      MAP {'a': 42::UHUGEINT, 'b': 340282366920938463463374607431768211455::UHUGEINT, 'c': NULL::UHUGEINT} AS m_u,
      MAP {'a': true, 'b': false, 'c': NULL::BOOLEAN} AS m_bool,
      MAP {42::UHUGEINT: '101'::BIT} AS m_both,
      {'m': MAP {'k': '12:30:00+05:30'::TIMETZ}} AS st_m`);
    expect(rows[0]).toEqual({
      m_tz: [{ key: 'a', value: '12:30:00+05:30' }, { key: 'b', value: null }],
      m_bit: [{ key: 'a', value: '101' }, { key: 'b', value: null }],
      m_u: [
        { key: 'a', value: '42' },
        { key: 'b', value: '340282366920938463463374607431768211455' },
        { key: 'c', value: null },
      ],
      m_bool: [{ key: 'a', value: true }, { key: 'b', value: false }, { key: 'c', value: null }],
      m_both: [{ key: '42', value: '101' }],
      st_m: { m: [{ key: 'k', value: '12:30:00+05:30' }] },
    });
    expect(columns.map((c) => c.type)).toEqual([
      'MAP(VARCHAR, TIME WITH TIME ZONE)',
      'MAP(VARCHAR, BIT)',
      'MAP(VARCHAR, UHUGEINT)',
      'MAP(VARCHAR, BOOLEAN)',
      'MAP(UHUGEINT, BIT)',
      'STRUCT(m MAP(VARCHAR, TIME WITH TIME ZONE))',
    ]);
  });

  it('decodes lossless types inside UNION, including NULL, multi-member rows and MAPs', async () => {
    const { columns, rows } = await engine.query(`SELECT
      union_value(b := true) AS ub_t,
      union_value(b := false) AS ub_f,
      union_value(i := '550e8400-e29b-41d4-a716-446655440000'::UUID) AS uu,
      union_value(h := 5::HUGEINT) AS uh,
      union_value(u := 340282366920938463463374607431768211455::UHUGEINT) AS uuh,
      union_value(tz := '12:30:00+05:30'::TIMETZ) AS utz,
      union_value(bt := '101'::BIT) AS ubt,
      MAP {'t': union_value(b := true), 'f': union_value(b := false)} AS m_ub`);
    expect(rows[0]).toEqual({
      ub_t: true,
      ub_f: false,
      uu: '550e8400-e29b-41d4-a716-446655440000',
      uh: '5',
      uuh: '340282366920938463463374607431768211455',
      utz: '12:30:00+05:30',
      ubt: '101',
      m_ub: [{ key: 't', value: true }, { key: 'f', value: false }],
    });
    expect(columns.map((c) => c.type)).toEqual([
      'UNION(b BOOLEAN)',
      'UNION(b BOOLEAN)',
      'UNION(i UUID)',
      'UNION(h HUGEINT)',
      'UNION(u UHUGEINT)',
      'UNION(tz TIME WITH TIME ZONE)',
      'UNION(bt BIT)',
      'MAP(VARCHAR, UNION(b BOOLEAN))',
    ]);

    const multiSql = `SELECT u FROM (VALUES
      (union_value(b := true)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (union_value(b := false)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (union_value(i := '550e8400-e29b-41d4-a716-446655440000'::UUID)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (union_value(h := -5::HUGEINT)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (union_value(u := 340282366920938463463374607431768211455::UHUGEINT)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (union_value(tz := '12:30:00+05:30'::TIMETZ)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (union_value(bt := '101'::BIT)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (NULL::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT)),
      (union_value(b := NULL::BOOLEAN)::UNION(b BOOLEAN, i UUID, h HUGEINT, u UHUGEINT, tz TIMETZ, bt BIT))
    ) t(u)`;
    const multi = await engine.query(multiSql);
    expect(multi.rows.map((r) => r.u)).toEqual([
      true,
      false,
      '550e8400-e29b-41d4-a716-446655440000',
      '-5',
      '340282366920938463463374607431768211455',
      '12:30:00+05:30',
      '101',
      null,
      null,
    ]);
    const csv = new TextDecoder().decode((await engine.exportQuery(multiSql, 'csv')).bytes);
    expect(csv.trimEnd().split('\n').slice(1, 9)).toEqual([
      'true',
      'false',
      '550e8400-e29b-41d4-a716-446655440000',
      '-5',
      '340282366920938463463374607431768211455',
      '12:30:00+05:30',
      '101',
      '',
    ]);
  });

  it('recovers ENUM labels from DESCRIBE when streamed IPC omits DictionaryBatch', async () => {
    const sql = `SELECT
      'b'::ENUM('a', 'b', 'it''s') AS e,
      'it''s'::ENUM('a', 'b', 'it''s') AS quoted,
      NULL::ENUM('a', 'b', 'it''s') AS n,
      ['a', 'b', NULL, 'it''s']::ENUM('a', 'b', 'it''s')[] AS es,
      {'e': 'b'::ENUM('a', 'b')} AS st,
      MAP {'k': 'b'::ENUM('a', 'b')} AS mp,
      union_value(e := 'b'::ENUM('a', 'b')) AS un`;
    const chunks: Uint8Array[] = [];
    conn.useUnsafe((b, id) => {
      let header = b.startPendingQuery(id, sql, true);
      while (header === null) header = b.pollPendingQuery(id);
      chunks.push(header);
      for (;;) {
        const chunk = b.fetchQueryResults(id);
        if (chunk === null) continue;
        if (chunk.length === 0) break;
        chunks.push(chunk);
      }
    });
    async function* stream() {
      for (const c of chunks) yield c;
    }
    const reader = await RecordBatchReader.from(stream());
    await reader.open();
    const schema = reader.schema;
    const batches = [];
    for await (const batch of reader) batches.push(batch);
    // Confirm the bug exists in DuckDB-WASM's streamed IPC: dictionary is empty without DESCRIBE hints.
    expect(batches[0]!.data.children[0]!.dictionary?.length).toBe(0);

    const desc = tableFromIPC(conn.useUnsafe((b, id) => b.runQuery(id, `DESCRIBE ${sql}`)));
    const describedTypes = desc.toArray().map((r) => String((r.toJSON() as { column_type?: unknown }).column_type ?? ''));
    const columns = schemaColumns(schema, describedTypes);
    const rows = batches.flatMap((b) => batchRows(b, columns, 100, describedTypes));
    expect(rows).toEqual([
      {
        e: 'b',
        quoted: "it's",
        n: null,
        es: ['a', 'b', null, "it's"],
        st: { e: 'b' },
        mp: [{ key: 'k', value: 'b' }],
        un: 'b',
      },
    ]);
  });

  it('matches what CSV and JSON downloads write for TIMETZ, BIT and UHUGEINT', async () => {
    const sql = `SELECT
      '12:30:00+05:30'::TIMETZ AS tz,
      '12:30:00.123456-07:30:15'::TIMETZ AS tz_sub,
      '00:00:00+00'::TIMETZ AS tz_utc,
      '101'::BIT AS b,
      42::UHUGEINT AS u_small,
      340282366920938463463374607431768211455::UHUGEINT AS u_max`;
    const result = await engine.query(sql);
    const row = result.rows[0]!;
    const csv = new TextDecoder().decode((await engine.exportQuery(sql, 'csv')).bytes);
    const csvLine = csv.trim().split('\n')[1]!.split(',');
    expect(csvLine).toEqual([row.tz, row.tz_sub, row.tz_utc, row.b, row.u_small, row.u_max]);
    const json = new TextDecoder().decode((await engine.exportQuery(sql, 'json')).bytes);
    expect(json).toContain(`"tz":"${row.tz}"`);
    expect(json).toContain(`"tz_sub":"${row.tz_sub}"`);
    expect(json).toContain(`"tz_utc":"${row.tz_utc}"`);
    expect(json).toContain(`"b":"${row.b}"`);
    expect(json).toContain(`"u_small":${row.u_small}`);
    expect(json).toContain(`"u_max":${row.u_max}`);
  });
});
