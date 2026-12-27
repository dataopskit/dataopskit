import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool, type QueryEngine, type QueryOptions, type QueryResult } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { EngineError } from '../../engines/src/duckdb/errors.ts';
import { importFile, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { diagnosticShape, fixtureBytes, fixtureNames, oracle } from '../DAT-03/test-support.ts';
import { sql04Tool } from './tool.ts';
import { checkStatement, editedLength, exportQuery, MAX_ROWS, MAX_SQL_CHARS, runQuery, sqlFromFile, sqlTooLongNote, TIME_LIMIT_MS } from './logic.ts';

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

/**
 * The Node build of DuckDB blocks while a query runs, so it can't be interrupted. This wrapper
 * plays the browser engine's part for one query (D-016): it reports dispatch, then on cancel or at
 * the deadline it replaces the engine (a restart drops tables, as a new worker does) and rejects.
 * Every other query reaches the real, locked engine. It also counts executions.
 */
class ScriptedEngine implements QueryEngine {
  executions = 0;
  constructor(
    private readonly inner: NodeDuckDBEngine,
    private readonly script: (sql: string, opts: QueryOptions, inner: NodeDuckDBEngine) => Promise<QueryResult> | null,
  ) {}
  registerFile: QueryEngine['registerFile'] = (...args) => this.inner.registerFile(...args);
  listFiles() {
    return this.inner.listFiles();
  }
  query(sql: string, opts: QueryOptions = {}): Promise<QueryResult> {
    this.executions += 1;
    return this.script(sql, opts, this.inner) ?? this.inner.query(sql, opts);
  }
  close() {
    return Promise.resolve();
  }
}

const HEAVY = 'SELECT sum(a.range * b.range) FROM range(1000000) a, range(1000000) b';

async function scenario(table: ImportedTable, run: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sql = String(run.sql);
  const action = String(run.action);
  const actual: Record<string, unknown> = { sql, action };
  const counting = new ScriptedEngine(engine, () => null);

  if (action === 'Open shared link') {
    const link = encodeToolHash(sql04Tool, { options: { delimiter: 'auto' }, input: { sql } }, { includeInput: true });
    if (!link.ok) throw new Error(link.message);
    const decoded = decodeToolHash(sql04Tool, link.hash);
    expect(decoded.ok && decoded.input?.sql).toBe(sql); // the editor gets the query, and nothing runs
    return { ...actual, executions: counting.executions, diagnostics: [] };
  }
  if (action === 'Drop SQL file') {
    const dropped = sqlFromFile('query.sql', enc.encode(sql));
    expect(dropped.ok && dropped.sql).toBe(sql);
    return { ...actual, executions: counting.executions, diagnostics: [] };
  }

  let target: QueryEngine = engine;
  const controller = new AbortController();
  if (action === 'Cancel while pending') {
    let dispatched!: () => void;
    const onDispatch = new Promise<void>((resolve) => (dispatched = resolve));
    target = new ScriptedEngine(engine, (q, opts, inner) => {
      if (q !== sql) return null;
      dispatched();
      return new Promise((_, reject) =>
        opts.signal?.addEventListener('abort', () => void inner.restart().then(() => reject(new EngineError('CANCELLED', 'Query cancelled.')))),
      );
    });
    void onDispatch.then(() => controller.abort()); // cancel only after dispatch
  } else if (action === 'Allow 30-second deadline to expire') {
    target = new ScriptedEngine(engine, (q, opts, inner) => {
      if (q !== sql) return null;
      expect(opts.timeoutMs).toBe(TIME_LIMIT_MS);
      return inner.restart().then(() => Promise.reject(new EngineError('TIMEOUT', `Query stopped after ${opts.timeoutMs} ms (time limit).`)));
    });
  } else if (action === 'Simulate engine allocation failure during Run') {
    target = new ScriptedEngine(engine, (q) =>
      q === sql ? Promise.reject(new EngineError('QUERY_FAILED', 'Out of Memory Error: failed to allocate data of size 1.0 GiB (2.0 GiB/2.0 GiB used)')) : null,
    );
  }

  const outcome = await runQuery(target, table, sql, controller.signal);
  Object.assign(actual, diagnosticShape(outcome.diagnostics));
  if (run.rowCount !== undefined && outcome.ok) {
    const rows = outcome.output.rows;
    Object.assign(actual, { rowCount: rows.length, first: rows[0], last: rows.at(-1) });
  } else {
    actual.output = outcome.ok ? outcome.output : null;
  }
  if (run.nextQueryUsable !== undefined) {
    const next = await runQuery(engine, table, 'SELECT count(*) AS n FROM "input"');
    actual.nextQueryUsable = next.ok && next.diagnostics.length === 0;
  }
  // Key order doesn't matter to toEqual; keep the oracle's shape.
  const { diagnostics, ...rest } = actual;
  return { ...rest, diagnostics };
}

describe('SQL-04 oracles (packages/tools/SQL-04/expected)', () => {
  for (const fixture of fixtureNames()) {
    it(fixture, async () => {
      const expected = oracle(EXPECTED, fixture);
      const sql = String(expected.query);
      const result = await executeTool(sql04Tool, { sql, file: { name: fixture, bytes: fixtureBytes(fixture) } }, { delimiter: 'auto' }, { engine });
      const actual: Record<string, unknown> = { query: sql, output: result.ok ? result.output : null, ...diagnosticShape(result.diagnostics) };
      const runs = expected.additionalRuns as Array<Record<string, unknown>> | undefined;
      if (runs) {
        const imported = await importFile(engine, { name: fixture, bytes: fixtureBytes(fixture) });
        if (!imported.ok) throw new Error('import failed');
        actual.additionalRuns = [];
        for (const run of runs) (actual.additionalRuns as unknown[]).push(await scenario(imported.table, run));
      }
      expect(JSON.parse(JSON.stringify(actual))).toEqual(expected);
    }, 60_000);
  }

  it('covers every expected file', () => {
    expect(fixtureNames().length).toBe(12);
  });
});

describe('SQL-04 statement policy', () => {
  const verdict = async (sql: string) => (await checkStatement(engine, sql))?.code ?? 'OK';

  it('accepts one read-only SELECT in its usual forms', async () => {
    for (const sql of [
      'SELECT 1',
      'SELECT 1;',
      '-- comment\nSELECT 1',
      'WITH t AS (SELECT 1 AS x) SELECT * FROM t',
      'FROM "input"',
      'VALUES (1), (2)',
      'SELECT 1 UNION ALL SELECT 2',
      "SELECT ';' AS s",
      'SELECT 1 AS "a;b"',
      'SELECT 1 /* ; DROP TABLE x */',
      'DESCRIBE "input"',
      'SUMMARIZE "input"',
    ]) {
      expect(await verdict(sql), sql).toBe('OK');
    }
  });

  it('blocks writes, exports, extensions, configuration and EXPLAIN, even when the engine would accept them', async () => {
    for (const sql of [
      'CREATE TABLE y AS SELECT 1',
      'INSERT INTO "input" VALUES (1)',
      'DROP TABLE "input"',
      "COPY (SELECT 1) TO '/user/x.csv'",
      'LOAD json',
      "INSTALL httpfs",
      "ATTACH ':memory:' AS m",
      "SET memory_limit = '10GB'",
      'PRAGMA version',
      'CALL pragma_version()',
      'EXPLAIN SELECT 1',
      'EXPORT DATABASE \'/user/db\'',
      'CHECKPOINT',
    ]) {
      expect(await verdict(sql), sql).toBe('STATEMENT_BLOCKED');
    }
  });

  it('blocks file readers, path tables, dynamic SQL and side-effect functions found anywhere in the query (#145)', async () => {
    for (const sql of [
      "SELECT * FROM glob('/user/./../*')",
      "SELECT * FROM GLOB('/user/*')",
      "SELECT * FROM read_csv('/user/f1.csv')",
      "SELECT * FROM read_text('/user/./../etc/hosts')",
      "SELECT * FROM parquet_metadata('/user/f.parquet')",
      "SELECT * FROM sniff_csv('/user/f1.csv')",
      "SELECT * FROM '/user/./../x.csv'",
      "SELECT * FROM 'x.csv'",
      "SELECT * FROM query('SELECT 1')",
      'SELECT checkpoint()',
      'SELECT force_checkpoint()',
      'SELECT enable_logging()',
      "SELECT write_log('x')",
      'SELECT count(*) FROM "input" WHERE EXISTS (SELECT 1 FROM glob(\'/*\'))',
      "WITH t AS (SELECT * FROM read_json('/user/a.json')) SELECT * FROM t",
      "SELECT (SELECT max(file) FROM glob('/user/*')) AS f",
    ]) {
      expect(await verdict(sql), sql).toBe('STATEMENT_BLOCKED');
    }
  });

  it('blocks json_serialize_plan, which plans SQL from text, however it is written', async () => {
    const plan = "json_serialize_plan('SELECT * FROM read_csv(''/user/f1.csv'')')";
    for (const sql of [
      `SELECT ${plan} AS j`,
      `SELECT ${plan.replace('json_serialize_plan', 'JSON_SERIALIZE_PLAN')} AS j`,
      `SELECT main.${plan} AS j`,
      `SELECT system.main.${plan} AS j`,
      `WITH t AS (SELECT ${plan} AS j) SELECT * FROM t`,
      `SELECT * FROM (SELECT ${plan} AS j) AS s`,
      `SELECT count(*) FROM "input" WHERE EXISTS (SELECT ${plan})`,
      "SELECT json_serialize_plan('SELECT * FROM read_' || 'text(''/user/*'')') AS j",
      "SELECT json_serialize_plan(concat('COPY (SELECT 1) TO ', '''/user/x.csv''')) AS j",
      'SELECT json_serialize_plan(q) FROM (VALUES (\'SELECT 1\')) AS t(q)',
    ]) {
      expect(await verdict(sql), sql).toBe('STATEMENT_BLOCKED');
    }
    expect((await checkStatement(engine, `SELECT ${plan} AS j`))?.message).toContain('json_serialize_plan()');
    // json_serialize_sql only parses; checkStatement relies on it.
    expect(await verdict("SELECT json_serialize_sql('SELECT * FROM read_csv(''/user/f1.csv'')') AS j")).toBe('OK');
  });

  it('allows path-like text in string literals and ordinary functions', async () => {
    for (const sql of [
      "SELECT * FROM \"input\" WHERE name LIKE '%/../%'",
      "SELECT 'read_csv(/user/./../x)' AS s",
      "SELECT regexp_replace('/user/./../a', '/', '_') AS s",
      'SELECT * FROM range(3)',
      'SELECT 1 AS read_csv, 2 AS "glob"',
    ]) {
      expect(await verdict(sql), sql).toBe('OK');
    }
    const message = (await checkStatement(engine, "SELECT * FROM glob('/user/./../*')"))?.message;
    expect(message).toContain('glob()');
  });

  it('refuses a NUL character clearly, and points PIVOT statements to the query form (#145)', async () => {
    const nul = await checkStatement(engine, "SELECT 'a\u0000b'");
    expect(nul).toMatchObject({ code: 'QUERY_ERROR' });
    expect(nul?.message).toContain('NUL');
    for (const sql of ['PIVOT "input" ON name USING count(*)', '-- note\n/* x */ pivot "input" ON name']) {
      const pivot = await checkStatement(engine, sql);
      expect(pivot?.code, sql).toBe('STATEMENT_BLOCKED');
      expect(pivot?.message, sql).toContain('FROM "input"');
    }
    expect((await checkStatement(engine, 'FROM "input" PIVOT (count(*) FOR name IN (\'a\', \'b\'))'))).toBeNull();
    // The UNPIVOT statement serializes as a SELECT, so it already runs.
    expect(await checkStatement(engine, 'UNPIVOT "input" ON COLUMNS(*) INTO NAME k VALUE v')).toBeNull();
  });

  it('refuses multiple statements and reports parse errors and empty editors', async () => {
    expect(await verdict('SELECT 1; SELECT 2')).toBe('MULTIPLE_STATEMENTS');
    expect(await verdict('SELEC 1')).toBe('QUERY_ERROR');
    expect(await verdict('')).toBe('QUERY_ERROR');
    expect(await verdict('-- nothing')).toBe('QUERY_ERROR');
  });

  it('refuses multiple statements before running any', async () => {
    const counting = new ScriptedEngine(engine, () => null);
    const imported = await importFile(engine, { name: 't.csv', bytes: enc.encode('a\n1\n') });
    if (!imported.ok) throw new Error('import failed');
    const outcome = await runQuery(counting, imported.table, 'SELECT 1; SELECT 2');
    expect(outcome.ok).toBe(false);
    expect(counting.executions).toBe(1); // the parser check only
  });
});

describe('SQL-04 runs', () => {
  let table: ImportedTable;
  beforeAll(async () => {
    const imported = await importFile(engine, { name: 'o.csv', bytes: enc.encode('id,name\n9007199254740993,a\n2,b\n') });
    if (!imported.ok) throw new Error('import failed');
    table = imported.table;
  });

  it('keeps exact integers and reports binder types', async () => {
    const outcome = await runQuery(engine, table, 'SELECT max(id) AS m, sum(id) AS s, avg(id) AS a FROM "input"');
    expect(outcome.ok && outcome.output).toEqual({
      schema: [
        ['m', 'BIGINT'],
        ['s', 'HUGEINT'],
        ['a', 'DOUBLE'],
      ],
      rows: [['9007199254740993', '9007199254740995', 4503599627370497.5]],
    });
  });

  it('queries whole numbers past 64 bits from a JSON file exactly', async () => {
    const imported = await importFile(engine, { name: 'ids.json', bytes: enc.encode('[{"id":10000000000000000003},{"id":10000000000000000002},{"id":7}]') });
    if (!imported.ok) throw new Error('import failed');
    const outcome = await runQuery(engine, imported.table, 'SELECT count(DISTINCT id) AS n, max(id) AS m, sum(id) AS s FROM "input" WHERE id <> 10000000000000000002 OR id = 7');
    expect(outcome.ok && outcome.output.rows).toEqual([['2', '10000000000000000003', '10000000000000000010']]);
  });

  it('denies network reads and paths outside the opened file before they reach the engine', async () => {
    for (const sql of [
      "SELECT * FROM read_csv('https://example.invalid/x.csv')",
      "SELECT * FROM read_text('/etc/hosts')",
      "SELECT * FROM glob('/user/./../*')",
    ]) {
      const counting = new ScriptedEngine(engine, () => null);
      const outcome = await runQuery(counting, table, sql);
      expect(outcome.ok ? 'ran' : outcome.diagnostics[0]?.code, sql).toBe('STATEMENT_BLOCKED');
      expect(counting.executions, sql).toBe(1); // the parser check only
    }
  });

  it('reports runtime errors as QUERY_ERROR with the engine message', async () => {
    const outcome = await runQuery(engine, table, 'SELECT nope FROM "input"');
    expect(outcome.ok).toBe(false);
    expect(outcome.diagnostics[0]?.code).toBe('QUERY_ERROR');
    expect(outcome.diagnostics[0]?.message).toContain('nope');
  });

  it('keeps the hints DuckDB gives after its first line, and says which line (#130)', async () => {
    const csv = await importFile(engine, { name: 'orders.csv', bytes: enc.encode('region,amount\nEU,1.5\n') });
    if (!csv.ok) throw new Error('import failed');
    const message = async (sql: string) => {
      const outcome = await runQuery(engine, csv.table, sql);
      expect(outcome.ok, sql).toBe(false);
      expect(outcome.diagnostics[0]?.code, sql).toBe('QUERY_ERROR');
      return outcome.diagnostics[0]!.message;
    };
    expect(await message('SELECT regoin FROM input')).toBe('Binder Error: Referenced column "regoin" not found in FROM clause! Closest columns: "region", "amount".');
    expect(await message('SELECT DATEADD(1, current_date)')).toContain('does not exist! Did you mean "date_add"?');
    expect(await message('SELECT region, sum(amount) FROM input')).toContain('Either add it to the GROUP BY list');
    // DuckDB suggests an internal table here; the file's own name is what helps.
    const table_ = await message('SELECT * FROM orders');
    expect(table_).toContain('Table with name orders does not exist! Your file is "input".');
    expect(table_).not.toContain('pg_');
    // Double quotes name a column, so "EU" is not text.
    expect(await message('SELECT region\nFROM input\nWHERE region = "EU"')).toMatch(/If "EU" is text, not a column, use single quotes: 'EU'\. .*See line 3 of the query\.$/);
    // Not the long list of overloads, and no caret art.
    const overloads = await message('SELECT\n  sum(region) FROM input');
    expect(overloads).toBe("Binder Error: No function matches the given name and argument types 'sum(VARCHAR)'. You might need to add explicit type casts. See line 2 of the query.");
  });

  it('names the line of a syntax error in a query with several lines, counting past non-ASCII text', async () => {
    expect((await checkStatement(engine, 'SELECT TOP 10 * FROM input'))?.message).toBe('Syntax error: syntax error at or near "10"');
    expect((await checkStatement(engine, "SELECT 'né', '日本'\nFROM input\nWHRE x = 1 AND"))?.message).toMatch(/^Syntax error: .* See line 3 of the query\.$/);
  });

  it('shows exactly 1,000 rows without a warning when that is all there is', async () => {
    const outcome = await runQuery(engine, table, `SELECT * FROM range(${MAX_ROWS})`);
    expect(outcome.ok && outcome.output.rows.length).toBe(MAX_ROWS);
    expect(outcome.diagnostics).toEqual([]);
  });

  it('runs on an empty valid table', async () => {
    const imported = await importFile(engine, { name: 'h.csv', bytes: enc.encode('a,b\n') });
    if (!imported.ok) throw new Error('import failed');
    const outcome = await runQuery(engine, imported.table, 'SELECT * FROM "input"');
    expect(outcome.ok && outcome.output).toEqual({ schema: [['a', 'VARCHAR'], ['b', 'VARCHAR']], rows: [] });
  });

  it('reads a dropped .sql file as text only, and refuses non-UTF-8', () => {
    expect(sqlFromFile('q.sql', enc.encode('﻿SELECT 1'))).toEqual({ ok: true, sql: 'SELECT 1' });
    const bad = sqlFromFile('q.sql', new Uint8Array([0xff, 0xfe, 0x00]));
    expect(bad.ok).toBe(false);
  });

  it('works out the length an edit would leave, and words the too-long warning (#5)', () => {
    expect(editedLength(10, 0, 5)).toBe(15);
    expect(editedLength(10, 10, 3)).toBe(3);
    expect(editedLength(0, 4, 2)).toBe(2); // a stale selection never goes below zero
    expect(editedLength(MAX_SQL_CHARS, 1, 1)).toBe(MAX_SQL_CHARS);
    expect(sqlTooLongNote(123_456)).toBe(
      'That paste would make the query 123,456 characters long. The editor holds up to 100,000, so nothing was pasted. Shorten it, or split the work into smaller queries.',
    );
  });

  it('never puts the query in a link unless asked', () => {
    const plain = encodeToolHash(sql04Tool, { options: { delimiter: 'auto' }, input: { sql: 'SELECT secret' } });
    expect(plain.ok && atob(plain.hash.slice('#state='.length).replace(/-/g, '+').replace(/_/g, '/'))).not.toContain('secret');
  });
});

describe('SQL-04 downloads (issue #58)', () => {
  let table: ImportedTable;
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  beforeAll(async () => {
    const imported = await importFile(engine, { name: 'o.csv', bytes: enc.encode('id,name\n9007199254740993,a\n2,\n3,""\n') });
    if (!imported.ok) throw new Error('import failed');
    table = imported.table;
  });

  async function download(sql: string, format: 'csv' | 'json' | 'ndjson' | 'parquet' = 'csv', cap?: number) {
    const outcome = await exportQuery(engine, table, sql, format, cap === undefined ? {} : { cap });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    // Every JSON or NDJSON download these tests produce must parse with a strict JSON parser.
    const body = text(outcome.file.bytes);
    if (format === 'json') expect(JSON.parse(body)).toHaveLength(outcome.file.rows);
    if (format === 'ndjson') expect(body.split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown)).toHaveLength(outcome.file.rows);
    return outcome.file;
  }

  for (const [type, value] of [['BIGNUM', '123::VARINT'], ['TIME_NS', "'12:34:56.123456789'::TIME_NS"]] as const) {
    it(`gives the same cast advice for ${type} in results and downloads, including nested values`, async () => {
      for (const expr of [value, `[${value}]`, `{'v': ${value}}`, `row(${value}, 1)`, `map(['k'], [${value}])`,
        `map([${value}], [1])`, `union_value(v := ${value})`, `NULL::${type}[2]`]) {
        const sql = `SELECT ${expr} AS v`;
        const outcome = await runQuery(engine, table, sql);
        expect(outcome, sql).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringMatching(new RegExp(type + '.*VARCHAR')) }] });
        for (const format of ['csv', 'json', 'ndjson', 'parquet'] as const) {
          expect(await exportQuery(engine, table, sql, format), sql).toEqual(outcome);
        }
      }
    });
  }

  it('checks the real result even after empty statements and nested comments', async () => {
    const prefix = '-- ;\n; /* outer /* ; */ end */ ; ';
    const sql = prefix + 'SELECT 123::BIGNUM AS v';
    const outcome = await runQuery(engine, table, sql);
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ message: expect.stringMatching(/BIGNUM.*VARCHAR/) }] });
    expect(await exportQuery(engine, table, sql, 'csv')).toEqual(outcome);
    expect((await runQuery(engine, table, prefix + 'DESCRIBE SELECT 1')).ok).toBe(true);
    expect((await runQuery(engine, table, prefix + 'SELECT 1; SELECT 2')).diagnostics[0]?.code).toBe('MULTIPLE_STATEMENTS');
  });

  it('recognizes types only, leaving actual bytes, field names and enum labels alone', async () => {
    const sql = `SELECT from_hex('8000017B') AS "BIGNUM", {'TIME_NS': 1, 'v BIGNUM, x': 2} AS s, 'BIGNUM'::ENUM('BIGNUM') AS e`;
    const result = await runQuery(engine, table, sql);
    expect(result.ok && result.output.rows[0]![0]).toBe('\\x80\\x00\\x01{');
    expect((await download(sql)).rows).toBe(1);
  });

  it('preserves exact text after the suggested cast in the table and every download', async () => {
    const n = '12345678901234567890123456789012345678901234567890';
    const t = '12:34:56.123456789';
    const sql = `SELECT '${n}'::BIGNUM::VARCHAR AS n, '${t}'::TIME_NS::VARCHAR AS t`;
    const result = await runQuery(engine, table, sql);
    expect(result.ok && result.output.rows).toEqual([[n, t]]);
    expect(text((await download(sql)).bytes)).toBe(`n,t\n${n},${t}\n`);
    for (const format of ['json', 'ndjson'] as const) {
      expect(JSON.parse(text((await download(sql, format)).bytes))).toEqual(format === 'json' ? [{ n, t }] : { n, t });
    }
    const back = await engine.registerFile('exact.parquet', (await download(sql, 'parquet')).bytes);
    expect((await engine.query(`SELECT * FROM read_parquet('${back.path}')`)).rows).toEqual([{ n, t }]);
  });

  it('writes the full result, beyond the 1,000 rows shown, in query order', async () => {
    const file = await download('SELECT i FROM range(2500) t(i) ORDER BY i DESC');
    expect(file.rows).toBe(2500);
    const lines = text(file.bytes).trimEnd().split('\n');
    expect(lines.slice(0, 3)).toEqual(['i', '2499', '2498']);
    expect(lines.at(-1)).toBe('0');
  });

  it('keeps exact numbers and NULL vs empty text in CSV and JSON', async () => {
    const sql = 'SELECT id, name, sum(id) OVER () AS total FROM "input" ORDER BY id::HUGEINT DESC';
    expect(text((await download(sql)).bytes)).toBe(
      'id,name,total\n9007199254740993,a,9007199254740998\n3,"",9007199254740998\n2,,9007199254740998\n',
    );
    const json = text((await download(sql, 'json')).bytes);
    expect(json).toContain('"total":9007199254740998');
    expect((JSON.parse(json) as Array<{ name: unknown }>).map((r) => r.name)).toEqual(['a', '', null]);
    const parquet = await download(sql, 'parquet');
    const back = await engine.registerFile('back.parquet', parquet.bytes);
    expect((await engine.query(`SELECT total FROM read_parquet('${back.path}') LIMIT 1`)).rows).toEqual([{ total: '9007199254740998' }]);
  });

  it('accepts what Run accepts: trailing semicolons and comments, WITH, FROM-first, SUMMARIZE', async () => {
    expect((await download('SELECT 1 AS x; -- done')).rows).toBe(1);
    expect((await download('WITH t AS (SELECT 2 AS y) SELECT * FROM t /* end */ ;')).rows).toBe(1);
    expect((await download('FROM "input" LIMIT 2')).rows).toBe(2);
    expect((await download('SUMMARIZE "input"')).rows).toBe(2);
  });

  it('keeps the statement policy: COPY, writes and multiple statements are refused before anything runs', async () => {
    for (const sql of ["COPY \"input\" TO '/user/x.csv'", 'CREATE TABLE x AS SELECT 1', 'SELECT 1; SELECT 2', "SET memory_limit = '2GB'"]) {
      const outcome = await exportQuery(engine, table, sql, 'csv');
      expect(outcome.ok).toBe(false);
      expect(['STATEMENT_BLOCKED', 'MULTIPLE_STATEMENTS']).toContain(!outcome.ok && outcome.diagnostics[0]!.code);
    }
    // A query that would close the wrapper's parenthesis is not one SELECT, so it never reaches COPY.
    const escape = await exportQuery(engine, table, "SELECT 1) TO '/user/evil.csv' (FORMAT csv); --", 'csv');
    expect(escape.ok).toBe(false);
  });

  it('refuses a result over the cap instead of cutting it short', async () => {
    const over = await exportQuery(engine, table, 'SELECT * FROM range(11)', 'csv', { cap: 10 });
    expect(over).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPORT_LIMIT' }] });
    expect((await download('SELECT * FROM range(10)', 'csv', 10)).rows).toBe(10);
  });

  it('refuses JSON and NDJSON when a result holds NaN or ±Infinity, naming the column; CSV and Parquet keep them', async () => {
    for (const [sql, column] of [
      ['SELECT 0.0 / 0.0 AS ratio FROM "input"', 'ratio'],
      ["SELECT id, CASE WHEN name = 'a' THEN -'inf'::DOUBLE ELSE 1 END AS score FROM \"input\"", 'score'],
      ["SELECT [1.0, 'inf'::FLOAT] AS scores", 'scores'],
    ] as const) {
      for (const format of ['json', 'ndjson'] as const) {
        const outcome = await exportQuery(engine, table, sql, format);
        expect(outcome).toMatchObject({ ok: false, diagnostics: [{ level: 'error', code: 'JSON_NONFINITE' }] });
        expect(!outcome.ok && outcome.diagnostics[0]!.message).toBe(
          `Column "${column}" holds NaN or Infinity, which JSON cannot represent, so nothing was saved. Download CSV or Parquet instead, which keep these values, or turn them into NULL in SQL.`,
        );
      }
    }
    expect(text((await download('SELECT 0.0 / 0.0 AS ratio FROM "input" LIMIT 1')).bytes)).toMatch(/^ratio\n-?nan\n$/); // NaN's sign depends on the CPU
    expect((await download('SELECT 0.0 / 0.0 AS ratio FROM "input"', 'parquet')).rows).toBe(3);
    // The guide's fix: NaN and Infinity as NULL, and the JSON download works.
    const fixed = await download(
      'SELECT CASE WHEN isnan(r) OR isinf(r) THEN NULL ELSE r END AS ratio FROM (SELECT 0.0 / 0.0 AS r FROM "input")',
      'ndjson',
    );
    expect(text(fixed.bytes)).toBe('{"ratio":null}\n'.repeat(3));
  });

  it('reports query errors without a file', async () => {
    const outcome = await exportQuery(engine, table, 'SELECT nope FROM "input"', 'csv');
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPORT_FAILED' }] });
  });
});

describe('SQL-04 without an open file', () => {
  let emptyEngine: NodeDuckDBEngine;

  beforeAll(async () => {
    emptyEngine = new NodeDuckDBEngine();
    await emptyEngine.ready();
  }, 60_000);

  afterAll(async () => {
    await emptyEngine.close();
  });

  it('runs standalone queries (VALUES, expressions) and exports results without a file', async () => {
    const calc = await runQuery(emptyEngine, null, 'SELECT 1 + 1 AS two');
    expect(calc.ok && calc.output).toEqual({
      schema: [['two', 'INTEGER']],
      rows: [[2]],
    });

    const pasted = await runQuery(
      emptyEngine,
      null,
      "SELECT * FROM (VALUES ('007', 'Alice'), ('008', 'Bob')) AS pasted(id, name) ORDER BY id",
    );
    expect(pasted.ok && pasted.output).toEqual({
      schema: [
        ['id', 'VARCHAR'],
        ['name', 'VARCHAR'],
      ],
      rows: [
        ['007', 'Alice'],
        ['008', 'Bob'],
      ],
    });

    const viaTool = await executeTool(sql04Tool, { sql: 'SELECT 1 + 1 AS two' }, { delimiter: 'auto' }, { engine: emptyEngine });
    expect(viaTool.ok && viaTool.output).toEqual({
      schema: [['two', 'INTEGER']],
      rows: [[2]],
    });

    const exported = await exportQuery(emptyEngine, null, 'SELECT 1 + 1 AS two', 'csv');
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(new TextDecoder().decode(exported.file.bytes)).toBe('two\n2\n');
    }
  });

  it('gives a plain NO_FILE message when a query uses "input" with no file open', async () => {
    const outcome = await runQuery(emptyEngine, null, 'SELECT * FROM "input" LIMIT 10');
    expect(outcome.ok).toBe(false);
    expect(outcome.diagnostics).toEqual([
      {
        level: 'error',
        code: 'NO_FILE',
        message: 'No file is open, so there is no "input" table yet. Open a file or load sample data above, or run a query that does not need a file.',
      },
    ]);

    const otherMissing = await runQuery(emptyEngine, null, 'SELECT * FROM orders');
    expect(otherMissing.ok).toBe(false);
    expect(otherMissing.diagnostics[0]?.code).toBe('QUERY_ERROR');
    expect(otherMissing.diagnostics[0]?.message).toContain('No file is open yet.');
  });

  it('still blocks file-reading functions, paths, and writes with no file open', async () => {
    for (const sql of [
      "SELECT * FROM read_csv('x.csv')",
      "SELECT * FROM glob('/user/*')",
      "SELECT * FROM 'x.csv'",
      'CREATE TABLE t AS SELECT 1',
      'SELECT 1; SELECT 2',
    ]) {
      const counting = new ScriptedEngine(emptyEngine, () => null);
      const outcome = await runQuery(counting, null, sql);
      expect(outcome.ok, sql).toBe(false);
      expect(['STATEMENT_BLOCKED', 'MULTIPLE_STATEMENTS']).toContain(outcome.diagnostics[0]?.code);
      expect(counting.executions, sql).toBe(1);
    }
  });
});
