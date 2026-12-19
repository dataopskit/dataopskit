/**
 * DAT-22 · Duplicate finder for one file (#107).
 *
 * Reuses DAT-03's file import (CSV/Parquet/JSON), scan worker, size limits, and DuckDB export
 * pipeline. Pure TypeScript, zero DOM access; all SQL identifiers go through quoteIdent.
 */
import type { QueryEngine } from '@dataopskit/core';
import {
  FILE_LIMITS,
  formatLimit,
  importFile,
  prepareImport,
  releaseTable,
  rowsSql,
  type DataDiagnostic,
  type ImportedTable,
  type ImportOutcome,
  type InputFile,
  type PreparedImport,
  type PrepareOutcome,
} from '@dataopskit/tool-dat-03/logic';
import { cappedSelect, exportChecked, type ExportEngine, type ExportFormat, type ExportOutcome } from '@dataopskit/tool-dat-03/export';
import { displayType, quoteIdent, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { scanInProcess, type Scanner } from '@dataopskit/tool-dat-03/scan';

export { FILE_LIMITS, formatLimit, releaseTable };

export const MAX_KEYS = 8;
export const MAX_GROUPS_PREVIEW = 20;
export const MAX_ROWS_PER_GROUP = 10;
export const MAX_NEAR_MATCH_EXAMPLES = 5;
const QUERY_TIMEOUT_MS = 5 * 60_000;
const RELATION = 'dup_source';

export type NullMode = 'equal' | 'distinct';
export type KeyMode = 'columns' | 'whole-row';
export type KeepRule = 'first' | 'last' | 'max' | 'min';

export interface DuplicateOptions {
  keyMode: KeyMode;
  keys: readonly string[];
  nulls: NullMode;
  keepRule: KeepRule;
  /** Required when keepRule is 'max' or 'min'. */
  orderColumn: string;
}

export const DEFAULT_OPTIONS: DuplicateOptions = {
  keyMode: 'columns',
  keys: [],
  nulls: 'equal',
  keepRule: 'first',
  orderColumn: '',
};

export interface DuplicateGroupRow {
  rowNumber: number;
  values: Record<string, unknown>;
}

export interface DuplicateGroup {
  keyValues: Record<string, unknown>;
  count: number;
  hasConflicts: boolean;
  differingColumns: string[];
  rows: DuplicateGroupRow[];
  truncatedRows: boolean;
}

export interface NearMatchExample {
  normalized: string;
  variants: string[];
  rowCount: number;
}

export interface DuplicateReport {
  table: ImportedTable;
  options: DuplicateOptions;
  activeKeys: string[];
  nonKeyColumns: string[];
  totalRows: number;
  duplicateGroups: number;
  duplicateRows: number;
  extraRows: number;
  keptRows: number;
  conflictingGroups: number;
  nullKeyRows: number;
  tiesCount: number;
  nearMatchGroups: number;
  nearMatchExamples: NearMatchExample[];
  groups: DuplicateGroup[];
  groupsTruncated: boolean;
  diagnostics: DataDiagnostic[];
}

const toNumber = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));
const warning = (code: string, message: string): DataDiagnostic => ({ level: 'warning', code, message });
const info = (code: string, message: string): DataDiagnostic => ({ level: 'info', code, message });
const error = (code: string, message: string): DataDiagnostic => ({ level: 'error', code, message });

function isTextType(type: TypeNode): boolean {
  return type.kind === 'scalar' && /^(VARCHAR|TEXT|STRING|CHAR|BPCHAR)$/i.test(type.name);
}

/** Suggests an initial key column (id / *_id / *_key) or falls back to the first column. */
export function suggestKey(table: Pick<ImportedTable, 'columns'>): string[] {
  const named = table.columns.find((c) => /(^|_)(id|key)$/i.test(c.name) || /^(id|key)$/i.test(c.name));
  const first = named ?? table.columns[0];
  return first ? [first.name] : [];
}

/** Validates file size, format, and CSV/JSON scan before importing into DuckDB. */
export async function prepareFile(
  input: InputFile,
  scanner: Scanner = scanInProcess,
  signal?: AbortSignal,
): Promise<PrepareOutcome> {
  return prepareImport(input, { delimiter: 'auto', signal }, scanner);
}

/** Imports a prepared file into the locked DuckDB engine as `dup_source`. */
export async function importSource(
  engine: QueryEngine,
  input: InputFile,
  prepared: PreparedImport,
  signal?: AbortSignal,
): Promise<ImportOutcome> {
  return importFile(engine, input, { relation: RELATION, signal, prepared });
}

export function validateDuplicateOptions(table: ImportedTable, options: DuplicateOptions): DataDiagnostic[] {
  const out: DataDiagnostic[] = [];
  const colSet = new Set(table.columns.map((c) => c.name));

  if (options.keyMode === 'columns') {
    if (options.keys.length === 0) {
      out.push(error('NO_KEY', 'Select at least one key column, or switch to Whole row.'));
    }
    if (options.keys.length > MAX_KEYS) {
      out.push(error('TOO_MANY_KEYS', `Select at most ${MAX_KEYS} key columns.`));
    }
    if (new Set(options.keys).size !== options.keys.length) {
      out.push(error('DUPLICATE_KEY_SELECTION', 'A key column is selected twice.'));
    }
    for (const k of options.keys) {
      if (!colSet.has(k)) {
        out.push(error('KEY_MISSING', `Column "${k}" does not exist in this file.`));
      }
    }
  }
  if ((options.keepRule === 'max' || options.keepRule === 'min') && !colSet.has(options.orderColumn)) {
    out.push(error('ORDER_COLUMN_MISSING', 'Choose a column to pick the largest or smallest row.'));
  }
  return out;
}

function keyPredicate(activeKeys: readonly string[], nulls: NullMode): string {
  if (nulls === 'equal') return '';
  return `WHERE ${activeKeys.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' AND ')}`;
}

function keepOrderExpr(table: ImportedTable, options: DuplicateOptions): string {
  const ord = quoteIdent(table.ordinal);
  switch (options.keepRule) {
    case 'first':
      return `${ord} ASC`;
    case 'last':
      return `${ord} DESC`;
    case 'max':
      return `${quoteIdent(options.orderColumn)} DESC NULLS LAST, ${ord} ASC`;
    case 'min':
      return `${quoteIdent(options.orderColumn)} ASC NULLS LAST, ${ord} ASC`;
  }
}

/** Builds the SELECT query returning all rows that belong to duplicate groups (in file order). */
export function repeatedRowsSql(table: ImportedTable, activeKeys: readonly string[], nulls: NullMode): string {
  const userCols = table.columns.map((c) => quoteIdent(c.name)).join(', ');
  const keyCols = activeKeys.map(quoteIdent).join(', ');
  const ord = quoteIdent(table.ordinal);
  const whereNulls = nulls === 'distinct' ? `WHERE ${activeKeys.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' AND ')}` : '';
  return (
    `WITH flagged AS (\n` +
    `  SELECT ${userCols}, ${ord} AS __ord, count(*) OVER (PARTITION BY ${keyCols}) AS __cnt\n` +
    `  FROM ${rowsSql(table)}\n` +
    `  ${whereNulls}\n` +
    `)\n` +
    `SELECT ${userCols} FROM flagged WHERE __cnt > 1 ORDER BY __ord ASC`
  );
}

/** Builds the SELECT query returning deduplicated rows (in original file order). */
export function deduplicatedRowsSql(table: ImportedTable, activeKeys: readonly string[], options: DuplicateOptions): string {
  const userCols = table.columns.map((c) => quoteIdent(c.name)).join(', ');
  const keyCols = activeKeys.map(quoteIdent).join(', ');
  const ord = quoteIdent(table.ordinal);
  const orderBy = keepOrderExpr(table, options);

  if (options.nulls === 'distinct') {
    const anyNull = activeKeys.map((c) => `${quoteIdent(c)} IS NULL`).join(' OR ');
    const allNonNull = activeKeys.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' AND ');
    return (
      `WITH ranked AS (\n` +
      `  SELECT ${userCols}, ${ord} AS __ord,\n` +
      `    row_number() OVER (PARTITION BY ${keyCols} ORDER BY ${orderBy}) AS __rn\n` +
      `  FROM ${rowsSql(table)}\n` +
      `  WHERE ${allNonNull}\n` +
      `), kept AS (\n` +
      `  SELECT ${userCols}, __ord FROM ranked WHERE __rn = 1\n` +
      `  UNION ALL\n` +
      `  SELECT ${userCols}, ${ord} AS __ord FROM ${rowsSql(table)} WHERE ${anyNull}\n` +
      `)\n` +
      `SELECT ${userCols} FROM kept ORDER BY __ord ASC`
    );
  }

  return (
    `WITH ranked AS (\n` +
    `  SELECT ${userCols}, ${ord} AS __ord,\n` +
    `    row_number() OVER (PARTITION BY ${keyCols} ORDER BY ${orderBy}) AS __rn\n` +
    `  FROM ${rowsSql(table)}\n` +
    `)\n` +
    `SELECT ${userCols} FROM ranked WHERE __rn = 1 ORDER BY __ord ASC`
  );
}

export async function analyzeDuplicates(
  engine: QueryEngine,
  table: ImportedTable,
  options: DuplicateOptions,
  signal?: AbortSignal,
): Promise<{ ok: true; report: DuplicateReport } | { ok: false; diagnostics: DataDiagnostic[] }> {
  const problems = validateDuplicateOptions(table, options);
  if (problems.length > 0) return { ok: false, diagnostics: problems };

  const activeKeys =
    options.keyMode === 'whole-row' ? table.columns.map((c) => c.name) : [...options.keys];
  const activeKeySet = new Set(activeKeys);
  const nonKeyColumns = table.columns.filter((c) => !activeKeySet.has(c.name)).map((c) => c.name);
  const keyCols = activeKeys.map(quoteIdent);
  const keyList = keyCols.join(', ');
  const ord = quoteIdent(table.ordinal);
  const src = rowsSql(table);
  const where = keyPredicate(activeKeys, options.nulls);

  const qOpts = { timeoutMs: QUERY_TIMEOUT_MS, signal };

  // 1. Total rows and rows containing any NULL in the active key.
  const anyNullExpr = keyCols.map((c) => `${c} IS NULL`).join(' OR ');
  const baseRes = await engine.query(
    `SELECT count(*) AS total_rows, coalesce(sum(CASE WHEN ${anyNullExpr} THEN 1 ELSE 0 END), 0) AS null_key_rows FROM ${src}`,
    { ...qOpts, maxRows: 1 },
  );
  const totalRows = toNumber(baseRes.rows[0]?.total_rows);
  const nullKeyRows = toNumber(baseRes.rows[0]?.null_key_rows);

  // 2. Duplicate group totals and conflicting groups (where any non-key column varies within a group).
  const conflictChecks = nonKeyColumns.map((col) => {
    const q = quoteIdent(col);
    return `(count(DISTINCT ${q}) > 1 OR (count(${q}) > 0 AND count(${q}) < count(*)))`;
  });
  const conflictExpr = conflictChecks.length > 0 ? conflictChecks.join(' OR ') : 'FALSE';

  const summarySql =
    `WITH grp AS (\n` +
    `  SELECT ${keyList}, count(*) AS __n, (${conflictExpr}) AS __diff, min(${ord}) AS __first\n` +
    `  FROM ${src}\n` +
    `  ${where}\n` +
    `  GROUP BY ${keyList}\n` +
    `  HAVING count(*) > 1\n` +
    `)\n` +
    `SELECT count(*) AS dup_groups, coalesce(sum(__n), 0) AS dup_rows, coalesce(sum(CASE WHEN __diff THEN 1 ELSE 0 END), 0) AS conflict_groups FROM grp`;

  const sumRes = await engine.query(summarySql, { ...qOpts, maxRows: 1 });
  const duplicateGroups = toNumber(sumRes.rows[0]?.dup_groups);
  const duplicateRows = toNumber(sumRes.rows[0]?.dup_rows);
  const conflictingGroups = toNumber(sumRes.rows[0]?.conflict_groups);
  const extraRows = Math.max(0, duplicateRows - duplicateGroups);
  const keptRows = totalRows - extraRows;

  // 3. Ties check when keepRule is 'max' or 'min'.
  let tiesCount = 0;
  if (duplicateGroups > 0 && (options.keepRule === 'max' || options.keepRule === 'min')) {
    const oc = quoteIdent(options.orderColumn);
    const agg = options.keepRule === 'max' ? 'max(__v)' : 'min(__v)';
    const tieSql =
      `WITH dup_only AS (\n` +
      `  SELECT ${keyList}, ${oc} AS __v, count(*) OVER (PARTITION BY ${keyList}) AS __n\n` +
      `  FROM ${src}\n` +
      `  ${where}\n` +
      `), winners AS (\n` +
      `  SELECT ${keyList}, ${agg} AS __win\n` +
      `  FROM dup_only WHERE __n > 1 GROUP BY ${keyList}\n` +
      `), matched AS (\n` +
      `  SELECT d.${keyCols[0]!}, count(*) AS __win_cnt\n` +
      `  FROM dup_only d\n` +
      `  JOIN winners w ON ${activeKeys.map((k) => `d.${quoteIdent(k)} IS NOT DISTINCT FROM w.${quoteIdent(k)}`).join(' AND ')}\n` +
      `  WHERE d.__n > 1 AND d.__v IS NOT DISTINCT FROM w.__win\n` +
      `  GROUP BY ${activeKeys.map((k) => `d.${quoteIdent(k)}`).join(', ')}\n` +
      `  HAVING count(*) > 1\n` +
      `)\n` +
      `SELECT count(*) AS ties FROM matched`;
    const tieRes = await engine.query(tieSql, { ...qOpts, maxRows: 1 });
    tiesCount = toNumber(tieRes.rows[0]?.ties);
  }

  // 4. Near-match check on VARCHAR key columns (case / surrounding whitespace differences).
  let nearMatchGroups = 0;
  const nearMatchExamples: NearMatchExample[] = [];
  const textKeys = activeKeys.filter((k) => {
    const col = table.columns.find((c) => c.name === k);
    return col ? isTextType(col.type) : false;
  });
  if (textKeys.length > 0 && options.keyMode === 'columns') {
    const exactConcat = activeKeys
      .map((k) => `coalesce(CAST(${quoteIdent(k)} AS VARCHAR), '<NULL>')`)
      .join(` || ' | ' || `);
    const normConcat = activeKeys
      .map((k) => {
        const col = table.columns.find((c) => c.name === k);
        const expr = `coalesce(CAST(${quoteIdent(k)} AS VARCHAR), '<NULL>')`;
        return col && isTextType(col.type) ? `lower(trim(${expr}))` : expr;
      })
      .join(` || ' | ' || `);
    const nmWhere = options.nulls === 'distinct' ? `WHERE ${activeKeys.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' AND ')}` : '';
    const nmBase =
      `WITH pairs AS (\n` +
      `  SELECT ${normConcat} AS __norm, ${exactConcat} AS __exact\n` +
      `  FROM ${src}\n` +
      `  ${nmWhere}\n` +
      `), near AS (\n` +
      `  SELECT __norm, count(DISTINCT __exact) AS __variants, count(*) AS __rows,\n` +
      `    string_agg(DISTINCT __exact, ' ↔ ' ORDER BY __exact) AS __list\n` +
      `  FROM pairs\n` +
      `  GROUP BY __norm\n` +
      `  HAVING count(DISTINCT __exact) > 1\n` +
      `)`;
    const nmCountRes = await engine.query(`${nmBase} SELECT count(*) AS n FROM near`, { ...qOpts, maxRows: 1 });
    nearMatchGroups = toNumber(nmCountRes.rows[0]?.n);
    if (nearMatchGroups > 0) {
      const nmExRes = await engine.query(
        `${nmBase} SELECT __norm, __list, __rows FROM near ORDER BY __rows DESC, __norm ASC LIMIT ${MAX_NEAR_MATCH_EXAMPLES}`,
        { ...qOpts, maxRows: MAX_NEAR_MATCH_EXAMPLES },
      );
      for (const r of nmExRes.rows) {
        const list = String(r.__list ?? '');
        nearMatchExamples.push({
          normalized: String(r.__norm ?? ''),
          variants: list ? list.split(' ↔ ') : [],
          rowCount: toNumber(r.__rows),
        });
      }
    }
  }

  // 5. Top repeated groups + side-by-side rows and differing columns.
  const groups: DuplicateGroup[] = [];
  if (duplicateGroups > 0) {
    const diffFlags = nonKeyColumns.map((col, i) => {
      const q = quoteIdent(col);
      return `(count(DISTINCT ${q}) > 1 OR (count(${q}) > 0 AND count(${q}) < count(*))) AS __d${i}`;
    });
    const topSql =
      `SELECT ${keyCols.map((c, i) => `${c} AS __k${i}`).join(', ')}, count(*) AS __n, min(${ord}) AS __first` +
      (diffFlags.length ? `, ${diffFlags.join(', ')}` : '') +
      ` FROM ${src} ${where} GROUP BY ${keyList} HAVING count(*) > 1 ORDER BY __n DESC, __first ASC LIMIT ${MAX_GROUPS_PREVIEW}`;
    const topRes = await engine.query(topSql, { ...qOpts, maxRows: MAX_GROUPS_PREVIEW });

    // Fetch up to MAX_ROWS_PER_GROUP rows for all top groups in a single query.
    const allCols = table.columns.map((c, i) => `s.${quoteIdent(c.name)} AS __c${i}`).join(', ');
    const joinCond = activeKeys.map((k, i) => `s.${quoteIdent(k)} IS NOT DISTINCT FROM t.__k${i}`).join(' AND ');
    const detailSql =
      `WITH top_grp AS (\n` +
      `  SELECT ${keyCols.map((c, i) => `${c} AS __k${i}`).join(', ')}, count(*) AS __n, min(${ord}) AS __first,\n` +
      `    row_number() OVER (ORDER BY count(*) DESC, min(${ord}) ASC) AS __gid\n` +
      `  FROM ${src} ${where} GROUP BY ${keyList} HAVING count(*) > 1\n` +
      `  ORDER BY __n DESC, __first ASC LIMIT ${MAX_GROUPS_PREVIEW}\n` +
      `), matched AS (\n` +
      `  SELECT t.__gid, s.${ord} AS __ord, ${allCols},\n` +
      `    row_number() OVER (PARTITION BY t.__gid ORDER BY s.${ord} ASC) AS __rn\n` +
      `  FROM ${src} s JOIN top_grp t ON ${joinCond}\n` +
      `)\n` +
      `SELECT * FROM matched WHERE __rn <= ${MAX_ROWS_PER_GROUP} ORDER BY __gid ASC, __ord ASC`;

    const detailRes = await engine.query(detailSql, {
      ...qOpts,
      maxRows: MAX_GROUPS_PREVIEW * MAX_ROWS_PER_GROUP,
    });

    const rowsByGid = new Map<number, DuplicateGroupRow[]>();
    for (const r of detailRes.rows) {
      const gid = toNumber(r.__gid);
      const values: Record<string, unknown> = {};
      table.columns.forEach((col, i) => {
        values[col.name] = r[`__c${i}`];
      });
      const entry: DuplicateGroupRow = { rowNumber: toNumber(r.__ord) + 1, values };
      const bucket = rowsByGid.get(gid);
      if (bucket) bucket.push(entry);
      else rowsByGid.set(gid, [entry]);
    }

    topRes.rows.forEach((r, idx) => {
      const keyValues: Record<string, unknown> = {};
      activeKeys.forEach((k, i) => {
        keyValues[k] = r[`__k${i}`];
      });
      const differingColumns: string[] = [];
      nonKeyColumns.forEach((col, i) => {
        if (Boolean(r[`__d${i}`])) differingColumns.push(col);
      });
      const groupCount = toNumber(r.__n);
      const groupRows = rowsByGid.get(idx + 1) ?? [];
      groups.push({
        keyValues,
        count: groupCount,
        hasConflicts: differingColumns.length > 0,
        differingColumns,
        rows: groupRows,
        truncatedRows: groupCount > groupRows.length,
      });
    });
  }

  // Diagnostics
  const diagnostics: DataDiagnostic[] = [];
  if (conflictingGroups > 0) {
    diagnostics.push(
      warning(
        'CONFLICTING_DUPLICATES',
        `${conflictingGroups.toLocaleString('en-US')} duplicate ${conflictingGroups === 1 ? 'group has' : 'groups have'} differing values in non-key columns. They may be versions of a record rather than identical copies — check the highlighted cells before deduplicating.`,
      ),
    );
  }
  if (nearMatchGroups > 0) {
    diagnostics.push(
      warning(
        'NEAR_MATCH_KEYS',
        `${nearMatchGroups.toLocaleString('en-US')} additional key ${nearMatchGroups === 1 ? 'group differs' : 'groups differ'} only by letter case or surrounding spaces (keys are compared exactly by default).`,
      ),
    );
  }
  if (tiesCount > 0) {
    diagnostics.push(
      warning(
        'KEEP_RULE_TIES',
        `${tiesCount.toLocaleString('en-US')} duplicate ${tiesCount === 1 ? 'group ties' : 'groups tie'} on "${options.orderColumn}" for ${options.keepRule === 'max' ? 'largest' : 'smallest'} value. Ties keep the row that appears first in the file.`,
      ),
    );
  }
  if (nullKeyRows > 0) {
    diagnostics.push(
      info(
        'NULL_KEYS',
        `${nullKeyRows.toLocaleString('en-US')} ${nullKeyRows === 1 ? 'row has' : 'rows have'} a NULL in the selected key. Under the current setting, NULL keys are treated as ${options.nulls === 'equal' ? 'equal to each other' : 'distinct (never duplicates)'}.`,
      ),
    );
  }

  return {
    ok: true,
    report: {
      table,
      options,
      activeKeys,
      nonKeyColumns,
      totalRows,
      duplicateGroups,
      duplicateRows,
      extraRows,
      keptRows,
      conflictingGroups,
      nullKeyRows,
      tiesCount,
      nearMatchGroups,
      nearMatchExamples,
      groups,
      groupsTruncated: duplicateGroups > groups.length,
      diagnostics,
    },
  };
}

/** Exports either the repeated rows or the deduplicated rows via DuckDB COPY. */
export async function exportDuplicateResult(
  engine: ExportEngine,
  report: DuplicateReport,
  kind: 'repeated' | 'deduplicated',
  format: ExportFormat,
  signal?: AbortSignal,
): Promise<ExportOutcome> {
  const rawSql =
    kind === 'repeated'
      ? repeatedRowsSql(report.table, report.activeKeys, report.options.nulls)
      : deduplicatedRowsSql(report.table, report.activeKeys, report.options);
  const select = cappedSelect(rawSql);
  return exportChecked(engine, select, format, { signal });
}

export function columnDisplayType(type: TypeNode): string {
  return displayType(type);
}
