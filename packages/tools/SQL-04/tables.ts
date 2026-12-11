/**
 * SQL Studio's extra tables (issue #8): up to MAX_EXTRA_TABLES more files beside "input", each a
 * named relation for JOIN and UNION. Names follow DAT-03's relation rule (lower-case letters, digits
 * and _, starting with a letter, at most 31 characters), so they are safe in SQL; the panel still
 * shows and inserts them quoted. The size budget is DAT-03's (budget.ts).
 */
import type { QueryEngine } from '@dataopskit/core';
import { ensureInput, INPUT_RELATION, relationSql, rowsSql, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { quoteIdent } from '@dataopskit/tool-dat-03/types';

const NAME = /^[a-z][a-z0-9_]{0,30}$/;
const MAX_NAME = 31;

/** Why `name` can't name a table, or null when it can. `taken` holds the names already in use. */
export function tableNameProblem(name: string, taken: readonly string[]): string | null {
  if (name === '') return 'Enter a name.';
  if (!NAME.test(name)) return 'Use lower-case letters, digits and _, starting with a letter, at most 31 characters.';
  if (name === INPUT_RELATION) return '"input" is the main file.';
  if (name.startsWith('__dok') ) return 'Names starting with __dok are reserved.';
  if (taken.includes(name)) return `"${name}" is already open.`;
  return null;
}

/**
 * A table name from a file name: "Orders 2024.csv" → "orders_2024". Lower-case, with runs of other
 * characters as one _, a leading letter, at most 31 characters, and a _2, _3… suffix if it is taken.
 */
export function tableNameFromFile(fileName: string, taken: readonly string[]): string {
  const stem = fileName.replace(/^.*[\\/]/, '').replace(/\.(?:csv|tsv|txt|parquet|json|ndjson|jsonl)(?:\.gz)?$/i, '');
  let base = stem
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!/^[a-z]/.test(base)) base = `t_${base}`.replace(/_+$/, '');
  if (base === 't' || base === INPUT_RELATION || base.startsWith('__dok')) base = base === 't' ? 'table' : `${base}_2`;
  base = base.slice(0, MAX_NAME).replace(/_+$/, '');
  if (!tableNameProblem(base, taken)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    const name = `${base.slice(0, MAX_NAME - suffix.length).replace(/_+$/, '')}${suffix}`;
    if (!tableNameProblem(name, taken)) return name;
  }
}

/**
 * Renames an imported table's relation, keeping its records: the materialized rows move to the new
 * name and the view is recreated over them. If the engine restarted and the rows are gone, the
 * next ensureTables builds them under the new name from the file, which stays registered.
 */
export async function renameTable(engine: QueryEngine, table: ImportedTable, name: string): Promise<ImportedTable> {
  const renamed: ImportedTable = { ...table, relation: name };
  try {
    await engine.query(`DROP VIEW IF EXISTS ${relationSql(table)}`);
    await engine.query(`ALTER TABLE ${rowsSql(table)} RENAME TO ${rowsSql(renamed)}`);
    await engine.query(`CREATE VIEW ${relationSql(renamed)} AS SELECT * EXCLUDE (${quoteIdent(table.ordinal)}) FROM ${rowsSql(renamed)}`);
  } catch {
    // Gone after a restart: ensureTables rebuilds it under the new name.
  }
  return renamed;
}

/**
 * Makes sure "input" and every extra table exist before a query. The browser engine restarts after
 * a cancel or the time limit, which drops tables but keeps the files at their paths.
 */
export async function ensureTables(engine: QueryEngine, input: ImportedTable, extras: readonly ImportedTable[], signal?: AbortSignal): Promise<void> {
  await ensureInput(engine, input, signal);
  for (const table of extras) await ensureInput(engine, table, signal);
}
