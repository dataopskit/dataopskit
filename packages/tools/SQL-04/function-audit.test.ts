/**
 * SQL-04 function audit (#173). SQL Studio blocks functions by name (logic.ts), on top of the
 * engine's lockdown. A name list fails open: a DuckDB upgrade that adds a function that reads files
 * or changes the engine would pass unnoticed. This test lists every table function and table macro
 * in the pinned engine and fails, naming it, for any that is neither blocked nor reviewed here.
 *
 * When it fails after an upgrade, look the function up in the DuckDB docs, then either add it to
 * REVIEWED_SAFE with the reason, or block it in logic.ts (BLOCKED_FUNCTIONS, BLOCKED_FUNCTION or
 * TABLE_NAME_FUNCTIONS) with a test in logic.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { blockedReference, checkStatement, TABLE_NAME_FUNCTIONS } from './logic.ts';

/**
 * Table functions and table macros reviewed against DuckDB 1.4.3 (the pinned engine) and allowed in
 * a SELECT. None reads or lists files, runs SQL from text, or changes settings or state.
 */
const REVIEWED_SAFE: Record<string, string> = {
  // Generators and row expanders: compute rows from their arguments only.
  generate_series: 'generator',
  range: 'generator',
  repeat: 'generator',
  repeat_row: 'generator',
  unnest: 'expands a list argument',
  json_each: 'expands a JSON value argument',
  json_tree: 'expands a JSON value argument',
  test_all_types: 'fixed test rows',
  test_vector_types: 'test rows from its arguments',
  summary: 'summarizes a subquery result',
  // Read-only catalog and engine introspection. The tab holds only the user's own tables, and the
  // settings it shows are the locked ones; no secret can be created (CREATE SECRET is blocked).
  duckdb_approx_database_count: 'introspection',
  duckdb_columns: 'introspection',
  duckdb_connection_count: 'introspection',
  duckdb_constraints: 'introspection',
  duckdb_databases: 'introspection',
  duckdb_dependencies: 'introspection',
  duckdb_extensions: 'introspection; LOAD and INSTALL are blocked statements',
  duckdb_external_file_cache: 'introspection of cached reads under /user/',
  duckdb_functions: 'introspection',
  duckdb_indexes: 'introspection',
  duckdb_keywords: 'introspection',
  duckdb_log_contexts: 'introspection; logging stays off (enable_logging is blocked)',
  duckdb_logs: 'introspection; logging stays off (enable_logging is blocked)',
  duckdb_logs_parsed: 'macro over duckdb_logs',
  duckdb_memory: 'introspection',
  duckdb_optimizers: 'introspection',
  duckdb_prepared_statements: 'introspection',
  duckdb_schemas: 'introspection',
  duckdb_secret_types: 'introspection',
  duckdb_secrets: 'introspection; no secret can be created',
  duckdb_sequences: 'introspection',
  duckdb_settings: 'introspection; settings are locked',
  duckdb_table_sample: 'introspection',
  duckdb_tables: 'introspection',
  duckdb_temporary_files: 'introspection',
  duckdb_types: 'introspection',
  duckdb_variables: 'introspection',
  duckdb_views: 'introspection',
  which_secret: 'introspection; no secret can be created',
  pragma_collations: 'introspection',
  pragma_database_size: 'introspection',
  pragma_metadata_info: 'introspection',
  pragma_platform: 'introspection',
  pragma_show: 'introspection of a catalog table',
  pragma_storage_info: 'introspection of a catalog table',
  pragma_table_info: 'introspection of a catalog table',
  pragma_user_agent: 'introspection',
  pragma_version: 'introspection',
};

let engine: NodeDuckDBEngine;
let tableFunctions: string[];

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
  const result = await engine.query(
    `SELECT DISTINCT function_name FROM duckdb_functions() WHERE function_type IN ('table', 'table_macro') ORDER BY 1`,
    { maxRows: 10_000 },
  );
  tableFunctions = result.rows.map((r) => String(r.function_name));
}, 60_000);

afterAll(async () => {
  await engine.close();
});

/** How SQL Studio treats a call to `name` with no arguments: blocked, guarded or neither. */
const treatment = (name: string) => blockedReference({ function_name: name, children: [] });

describe('SQL-04 function audit (#173)', () => {
  it('reads the pinned engine’s table functions', () => {
    expect(tableFunctions.length).toBeGreaterThan(50);
    expect(tableFunctions).toContain('read_csv');
  });

  it('blocks or has reviewed every table function and table macro in the pinned engine', () => {
    const unreviewed = tableFunctions.filter((name) => treatment(name) === null && !(name in REVIEWED_SAFE));
    expect(unreviewed, 'New table functions: review each one, then allow it in REVIEWED_SAFE or block it in logic.ts').toEqual([]);
  });

  it('lists only functions that exist and that logic.ts does not already block', () => {
    const stale = Object.keys(REVIEWED_SAFE).filter((name) => !tableFunctions.includes(name));
    const alsoBlocked = Object.keys(REVIEWED_SAFE).filter((name) => treatment(name) !== null);
    expect(stale, 'Gone from the pinned engine: remove from REVIEWED_SAFE').toEqual([]);
    expect(alsoBlocked, 'Blocked in logic.ts: remove from REVIEWED_SAFE').toEqual([]);
  });

  it('guards only table macros that exist', () => {
    for (const name of TABLE_NAME_FUNCTIONS) expect(tableFunctions).toContain(name);
  });

  it('blocks the file readers by name', () => {
    for (const name of ['read_csv', 'read_text', 'read_blob', 'parquet_metadata', 'glob', 'query_table', 'sniff_csv']) {
      expect(tableFunctions).toContain(name);
      expect(treatment(name)?.kind).toBe('function');
    }
  });
});

describe('SQL-04 histogram macros read only a named table (#173)', () => {
  let path: string;
  beforeAll(async () => {
    path = (await engine.registerFile('t.csv', new TextEncoder().encode('a\n1\n2\n'))).path;
  });

  it.each(['source', 'SOURCE', 'Source'])('checks the named %s argument regardless of case', async (alias) => {
    const sql = (table: string) => `SELECT * FROM histogram(col_name := a, ${alias} := '${table}')`;
    expect(await checkStatement(engine, sql('input'))).toBeNull();
    for (const file of [path, 'https://example.invalid/data.csv']) {
      const verdict = await checkStatement(engine, sql(file));
      expect(verdict?.code).toBe('STATEMENT_BLOCKED');
      expect(verdict?.message).toContain('looks like a file path');
    }
  });

  it.each([
    ['a string path', (p: string) => `SELECT * FROM histogram('${p}', a)`],
    ['histogram_values', (p: string) => `SELECT * FROM histogram_values('${p}', a)`],
    ['a quoted name that is a path', (p: string) => `SELECT * FROM histogram("${p}", a)`],
    ['a call inside a subquery', (p: string) => `SELECT count(*) FROM (SELECT * FROM histogram('${p}', a))`],
  ])('blocks %s', async (_label, sql) => {
    const verdict = await checkStatement(engine, sql(path));
    expect(verdict?.code).toBe('STATEMENT_BLOCKED');
    expect(verdict?.message).toContain('looks like a file path');
  });

  it.each([
    ["SELECT * FROM histogram('/us' || 'er/f1.csv', a)"],
    ["SELECT * FROM histogram(concat('x', '.csv'), a)"],
    ['SELECT * FROM histogram(NULL, a)'],
  ])('blocks a computed table name: %s', async (sql) => {
    const verdict = await checkStatement(engine, sql);
    expect(verdict?.code).toBe('STATEMENT_BLOCKED');
    expect(verdict?.message).toContain("needs its table written out");
  });

  it.each([["SELECT * FROM histogram('input', amount)"], ['SELECT * FROM histogram(input, amount)'], ["SELECT * FROM histogram_values('input', amount, bin_count := 5)"]])(
    'allows the table written out: %s',
    async (sql) => {
      expect(await checkStatement(engine, sql)).toBeNull();
    },
  );
});
