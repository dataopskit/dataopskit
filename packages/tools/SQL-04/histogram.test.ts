/**
 * histogram is two DuckDB functions with one name: an ordinary aggregate, histogram(amount), that
 * counts values, and a table macro, FROM histogram('input', amount), whose first argument is a table
 * name resolved through query_table, so FROM histogram('/user/f1.csv', a) reads a file (#173).
 * SQL Studio lets the aggregate run wherever the parse tree shows a certain expression, and keeps
 * the table-name check everywhere else (logic.ts, EXPRESSION_TWINS). These tests run the real engine.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile, releaseTable, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { heldBytes, importTable } from '@dataopskit/tool-dat-03/budget';
import { checkStatement, runQuery } from './logic.ts';

const enc = new TextEncoder();
const csv = (name: string, text: string) => ({ name, bytes: enc.encode(text) });

let engine: NodeDuckDBEngine;
let input: ImportedTable;
let customers: ImportedTable;
/** A second file the queries must never read: its path, and how many reads the engine has seen. */
let secret: string;
let reads: () => number;

/** The Node engine's DuckDB instance, which counts reads per registered file (test only). */
interface FileStatisticsDB {
  collectFileStatistics(path: string, enable: boolean): void;
  exportFileStatistics(path: string): { totalFileReadsCold: number; totalFileReadsAhead: number; totalFileReadsCached: number };
}

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
  const orders = await importFile(engine, csv('orders.csv', 'region,amount\nEU,1\nUS,2\nEU,5\nUS,2\n'));
  if (!orders.ok) throw new Error('orders did not import');
  input = orders.table;
  const extra = await importTable(engine, 'customers', csv('customers.csv', 'region,name\nEU,Ada\nUS,Lin\n'), heldBytes(input));
  if (!extra.ok) throw new Error('customers did not import');
  customers = extra.table;
  secret = (await engine.registerFile('secret.csv', enc.encode('region,amount\nSECRET,999\n'))).path;
  const db = (engine as unknown as { db: FileStatisticsDB }).db;
  db.collectFileStatistics(secret, true);
  reads = () => {
    const s = db.exportFileStatistics(secret);
    return s.totalFileReadsCold + s.totalFileReadsAhead + s.totalFileReadsCached;
  };
}, 60_000);

afterAll(async () => {
  await releaseTable(engine, customers);
  await releaseTable(engine, input);
  await engine.close();
});

/** Runs `sql` as SQL Studio does, with the customers table open beside "input". */
const run = (sql: string) => runQuery(engine, input, sql, undefined, [customers]);
const rowsOf = async (sql: string) => {
  const outcome = await run(sql);
  if (!outcome.ok) throw new Error(`${sql}: ${outcome.diagnostics.map((d) => d.message).join(' ')}`);
  return JSON.stringify(outcome.output.rows);
};

/** The aggregate, in every position SQL Studio lets it run. */
const AGGREGATE_RUNS = [
  'SELECT histogram(i.region) FROM input i',
  'SELECT histogram(amount + 1) FROM input',
  'SELECT histogram(region) FROM input',
  'SELECT histogram(i.amount, [1, 2, 10]) FROM input i',
  'SELECT histogram(i.region) FILTER (WHERE i.amount > 1) FROM input i',
  'SELECT histogram(DISTINCT i.region) FROM input i',
  'SELECT i.region, histogram(i.amount) OVER (PARTITION BY i.region) AS h FROM input i ORDER BY ALL',
  'SELECT i.region, histogram(i.amount * 2) AS h FROM input i GROUP BY i.region ORDER BY i.region',
  'SELECT i.region FROM input i GROUP BY i.region HAVING cardinality(histogram(i.amount + 0)) > 1 ORDER BY 1',
  'WITH t AS (SELECT histogram(i.region) AS h FROM input i) SELECT * FROM t',
  'SELECT * FROM (SELECT histogram(amount + 1) AS h FROM input) s',
  'SELECT (SELECT histogram(i.region) FROM input i) AS h',
  'SELECT HISTOGRAM(i.region) FROM input i',
  'SELECT Histogram(amount + 1) FROM "input"',
  'SELECT histogram(c.name) FROM "input" o JOIN customers c ON c.region = o.region',
  'SELECT c.region, histogram(o.amount) FROM customers AS c JOIN "input" AS o USING (region) GROUP BY c.region ORDER BY 1',
];

describe('SQL-04 runs the histogram aggregate', () => {
  it.each(AGGREGATE_RUNS)('runs %s', async (sql) => {
    expect(await checkStatement(engine, sql)).toBeNull();
    const outcome = await run(sql);
    expect(outcome.ok, outcome.ok ? sql : outcome.diagnostics[0]!.message).toBe(true);
  });

  it('gives the aggregate’s answers', async () => {
    const counts = (entries: Record<string, string>) => JSON.stringify([[Object.entries(entries).map(([key, value]) => ({ key, value }))]]);
    expect(await rowsOf('SELECT histogram(i.region) FROM input i')).toBe(counts({ EU: '2', US: '2' }));
    expect(await rowsOf('SELECT histogram(amount + 1) FROM input')).toBe(counts({ 2: '1', 3: '2', 6: '1' }));
    expect(await rowsOf('SELECT histogram(c.name) FROM "input" o JOIN customers c ON c.region = o.region')).toBe(counts({ Ada: '2', Lin: '2' }));
  });
});

/** Table macro calls that must stay refused: paths, a glob, a URL, computed and named table names. */
const macroCalls = (path: string) => [
  `histogram('${path}', amount)`,
  "histogram('/user/*.csv', amount)",
  "histogram('https://example.invalid/data.csv', amount)",
  "histogram('/us' || 'er/f1.csv', amount)",
  "histogram(concat('x', '.csv'), amount)",
  // The forms the aggregate may take in an expression stay refused as a macro's table name.
  'histogram(i.region, amount)',
  'histogram(amount + 1, amount)',
  `histogram(col_name := amount, source := '${path}')`,
  `histogram(source := '${path}', col_name := amount)`,
  `histogram(SOURCE := '${path}', col_name := amount)`,
  `main.histogram('${path}', amount)`,
  `system.main.histogram('${path}', amount)`,
  `"histogram"('${path}', amount)`,
  `"HISTOGRAM"('${path}', amount)`,
  `HISTOGRAM('${path}', amount)`,
  `histogram("${path}", amount)`,
  `histogram_values('${path}', amount)`,
];
/** Every place a table macro can be called from. */
const macroPositions = (call: string) => [
  `SELECT * FROM ${call}`,
  `FROM ${call}`,
  `SELECT * FROM input i JOIN ${call} h ON true`,
  `SELECT * FROM input i, LATERAL ${call}`,
  `SELECT * FROM input i LEFT JOIN LATERAL ${call} ON true`,
  `SELECT * FROM (SELECT * FROM ${call}) s`,
  `SELECT count(*) FROM input WHERE EXISTS (SELECT 1 FROM ${call})`,
  `WITH t AS (SELECT * FROM ${call}) SELECT * FROM t`,
  `SELECT region FROM input UNION ALL SELECT bin FROM ${call}`,
  // Inside an aggregate that may run: the scalar subquery still reaches the macro.
  `SELECT histogram((SELECT max(bin) FROM ${call})) FROM input`,
  `SELECT histogram(i.region) FILTER (WHERE EXISTS (SELECT 1 FROM ${call})) FROM input i`,
  `SELECT (SELECT histogram(i.region) FROM input i, ${call})`,
];

describe('SQL-04 keeps the histogram table macro guarded', () => {
  it('refuses the macro with a file, glob, URL, computed or named table, in every position', async () => {
    const allowed: string[] = [];
    let cases = 0;
    for (const call of macroCalls(secret)) {
      for (const sql of macroPositions(call)) {
        cases += 1;
        if ((await checkStatement(engine, sql))?.code !== 'STATEMENT_BLOCKED') allowed.push(sql);
      }
    }
    expect(cases).toBe(204);
    expect(allowed).toEqual([]);
  });

  it('refuses a call written for the macro even where an aggregate could stand', async () => {
    for (const sql of [
      // Named arguments belong to the macro; the aggregate takes none.
      `SELECT histogram(source := '${secret}', col_name := amount) FROM input`,
      `SELECT histogram(col_name := amount, source := '${secret}') FROM input`,
      // histogram_values is a table macro only, so it keeps the check everywhere.
      `SELECT histogram_values('${secret}', amount) FROM input`,
      "SELECT histogram_values(i.region) FROM input i",
      // Places this check doesn't treat as certain expressions keep the table-name check.
      'SELECT * FROM input i ORDER BY histogram(i.region)',
      'VALUES (histogram(amount + 1))',
    ]) {
      expect((await checkStatement(engine, sql))?.code, sql).toBe('STATEMENT_BLOCKED');
    }
  });

  it('still says why: a path, or a table name it cannot read', async () => {
    expect((await checkStatement(engine, `SELECT * FROM input i, LATERAL histogram('${secret}', amount)`))?.message).toContain('looks like a file path');
    expect((await checkStatement(engine, "SELECT histogram((SELECT max(bin) FROM histogram('/us' || 'er/f1.csv', a))) FROM input"))?.message).toContain(
      'needs its table written out',
    );
  });
});

describe('SQL-04 histogram aggregate reads no file (#173)', () => {
  it('counts reads of a second file: the macro in FROM reads it, as the check assumes', async () => {
    const before = reads();
    const result = await engine.query(`SELECT * FROM histogram('${secret}', amount)`);
    expect(reads()).toBeGreaterThan(before);
    expect(JSON.stringify(result.rows)).toContain('999');
  });

  it.each([
    ...AGGREGATE_RUNS,
    // Allowed by the check, and refused or answered by the engine without opening the file.
    // SECRET_PATH stands for the second file's path, known only once beforeAll has run.
    "SELECT histogram('SECRET_PATH') FROM input",
    "SELECT histogram('SECRET_PATH', amount) FROM input",
    "SELECT histogram('SECRET_PATH', [1]) OVER () FROM input",
    "SELECT histogram('/user/*.csv') FROM input",
  ])('opens no file by name: %s', async (template) => {
    const sql = template.replace('SECRET_PATH', secret);
    expect(sql).not.toContain('undefined');
    expect(await checkStatement(engine, sql)).toBeNull();
    const before = reads();
    const outcome = await run(sql);
    expect(reads()).toBe(before);
    expect(JSON.stringify(outcome)).not.toMatch(/SECRET|999/);
  });
});
