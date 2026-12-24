/**
 * DAT-22 · Duplicate finder for one file (#107).
 *
 * Reuses DAT-03's file import (CSV/Parquet/JSON), scan worker, size limits, and DuckDB export
 * pipeline. Pure TypeScript, zero DOM access; all SQL identifiers go through quoteIdent and
 * every internal SQL alias is allocated collision-free against user columns.
 */
import type { QueryEngine } from '@dataopskit/core';
import {
  engineDiagnostic,
  ensureInput,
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
import {
  cappedSelect,
  exportChecked,
  exportDiagnostic,
  type ExportEngine,
  type ExportFormat,
  type ExportOutcome,
} from '@dataopskit/tool-dat-03/export';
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
  /** Active key columns whose values were rounded by DuckDB's JSON reader (PRECISION_LOSS). */
  roundedKeyColumns: string[];
  /** Present when deduplicated exports are blocked to prevent silent data loss. */
  dedupBlockedReason: string | null;
  diagnostics: DataDiagnostic[];
}

const toNumber = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));
const warning = (code: string, message: string): DataDiagnostic => ({ level: 'warning', code, message });
const info = (code: string, message: string): DataDiagnostic => ({ level: 'info', code, message });
const error = (code: string, message: string): DataDiagnostic => ({ level: 'error', code, message });

/** Defines an own property, so a column named "__proto__" stays an ordinary key. */
function put<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Maps an engine failure during duplicate analysis to a diagnostic.
 * Unlike file-import errors, a query failure on an already-imported table is an engine failure
 * rather than an INVALID_FORMAT problem with the file.
 */
export function duplicateEngineDiagnostic(failure: unknown, context: string): DataDiagnostic {
  const code = (failure as { code?: unknown } | null)?.code;
  if ((failure as { name?: unknown } | null)?.name === 'AbortError' && code !== 'CANCELLED') {
    return error('CANCELLED', 'Cancelled.');
  }
  const diag = engineDiagnostic(failure, context);
  if (code === 'QUERY_FAILED' && diag.code === 'INVALID_FORMAT') {
    return { ...diag, code: 'ENGINE_ERROR' };
  }
  return diag;
}

function isTextType(type: TypeNode): boolean {
  return type.kind === 'scalar' && /^(VARCHAR|TEXT|STRING|CHAR|BPCHAR)$/i.test(type.name);
}

/**
 * Allocates SQL aliases guaranteed not to collide (case-insensitively, as DuckDB matches)
 * with any source column, the table's ordinal column, or any previously allocated alias.
 */
function makeAliasPool(table: Pick<ImportedTable, 'columns' | 'ordinal'>): (base: string) => string {
  const taken = new Set(table.columns.map((c) => c.name.toLowerCase()));
  taken.add(table.ordinal.toLowerCase());
  return (base: string): string => {
    let candidate = base;
    while (taken.has(candidate.toLowerCase())) candidate += '_';
    taken.add(candidate.toLowerCase());
    return candidate;
  };
}

/** Returns active key columns affected by JSON floating-point precision loss during import. */
function findRoundedKeyColumns(table: ImportedTable, activeKeys: readonly string[]): string[] {
  const rounded = table.rounded ?? [];
  if (rounded.length === 0) return [];
  const colByName = new Map(table.columns.map((c) => [c.name, c]));
  const affected: string[] = [];
  for (const key of activeKeys) {
    const col = colByName.get(key);
    const isStructured = col ? col.type.kind !== 'scalar' : false;
    const hit = rounded.some((entry) => {
      if (entry.path === key) return true;
      // Match nested paths only for structured columns; keep conservative if an ambiguous sibling also exists.
      if (!isStructured) return false;
      return entry.path.startsWith(`${key}.`) || entry.path.startsWith(`${key}[`);
    });
    if (hit) affected.push(key);
  }
  return affected;
}

function formatTupleValue(value: unknown, composite: boolean): string {
  if (value === null || value === undefined) return 'NULL';
  const text = String(value);
  if (composite && (text.includes(' | ') || text === 'NULL')) {
    return JSON.stringify(text);
  }
  return text;
}

function formatKeyTuple(values: readonly unknown[]): string {
  const composite = values.length > 1;
  return values.map((v) => formatTupleValue(v, composite)).join(' | ');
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
  const alloc = makeAliasPool(table);
  const ordAlias = quoteIdent(alloc('__dok_dup_ord'));
  const cntAlias = quoteIdent(alloc('__dok_dup_cnt'));
  const userCols = table.columns.map((c) => quoteIdent(c.name)).join(', ');
  const keyCols = activeKeys.map(quoteIdent).join(', ');
  const ord = quoteIdent(table.ordinal);
  const whereNulls =
    nulls === 'distinct' ? `WHERE ${activeKeys.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' AND ')}` : '';
  return (
    `WITH flagged AS (\n` +
    `  SELECT ${userCols}, ${ord} AS ${ordAlias}, count(*) OVER (PARTITION BY ${keyCols}) AS ${cntAlias}\n` +
    `  FROM ${rowsSql(table)}\n` +
    `  ${whereNulls}\n` +
    `)\n` +
    `SELECT ${userCols} FROM flagged WHERE ${cntAlias} > 1 ORDER BY ${ordAlias} ASC`
  );
}

/** Builds the SELECT query returning deduplicated rows (in original file order). */
export function deduplicatedRowsSql(
  table: ImportedTable,
  activeKeys: readonly string[],
  options: DuplicateOptions,
): string {
  const alloc = makeAliasPool(table);
  const ordAlias = quoteIdent(alloc('__dok_dup_ord'));
  const rnAlias = quoteIdent(alloc('__dok_dup_rn'));
  const userCols = table.columns.map((c) => quoteIdent(c.name)).join(', ');
  const keyCols = activeKeys.map(quoteIdent).join(', ');
  const ord = quoteIdent(table.ordinal);
  const orderBy = keepOrderExpr(table, options);

  if (options.nulls === 'distinct') {
    const anyNull = activeKeys.map((c) => `${quoteIdent(c)} IS NULL`).join(' OR ');
    const allNonNull = activeKeys.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' AND ');
    return (
      `WITH ranked AS (\n` +
      `  SELECT ${userCols}, ${ord} AS ${ordAlias},\n` +
      `    row_number() OVER (PARTITION BY ${keyCols} ORDER BY ${orderBy}) AS ${rnAlias}\n` +
      `  FROM ${rowsSql(table)}\n` +
      `  WHERE ${allNonNull}\n` +
      `), kept AS (\n` +
      `  SELECT ${userCols}, ${ordAlias} FROM ranked WHERE ${rnAlias} = 1\n` +
      `  UNION ALL\n` +
      `  SELECT ${userCols}, ${ord} AS ${ordAlias} FROM ${rowsSql(table)} WHERE ${anyNull}\n` +
      `)\n` +
      `SELECT ${userCols} FROM kept ORDER BY ${ordAlias} ASC`
    );
  }

  return (
    `WITH ranked AS (\n` +
    `  SELECT ${userCols}, ${ord} AS ${ordAlias},\n` +
    `    row_number() OVER (PARTITION BY ${keyCols} ORDER BY ${orderBy}) AS ${rnAlias}\n` +
    `  FROM ${rowsSql(table)}\n` +
    `)\n` +
    `SELECT ${userCols} FROM ranked WHERE ${rnAlias} = 1 ORDER BY ${ordAlias} ASC`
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

  // The browser engine restarts after a cancel or time limit, dropping tables while keeping the file.
  await ensureInput(engine, table, signal);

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

  // 2. Duplicate group totals and conflicting groups (collision-free aliases).
  const sumAlloc = makeAliasPool(table);
  const sumN = quoteIdent(sumAlloc('__dok_n'));
  const sumDiff = quoteIdent(sumAlloc('__dok_diff'));
  const sumFirst = quoteIdent(sumAlloc('__dok_first'));
  const sumKeyAliases = activeKeys.map((_, i) => quoteIdent(sumAlloc(`__dok_k${i}`)));

  const conflictChecks = nonKeyColumns.map((col) => {
    const q = quoteIdent(col);
    return `(count(DISTINCT ${q}) > 1 OR (count(${q}) > 0 AND count(${q}) < count(*)))`;
  });
  const conflictExpr = conflictChecks.length > 0 ? conflictChecks.join(' OR ') : 'FALSE';

  const summarySql =
    `WITH grp AS (\n` +
    `  SELECT ${keyCols.map((c, i) => `${c} AS ${sumKeyAliases[i]}`).join(', ')}, count(*) AS ${sumN}, (${conflictExpr}) AS ${sumDiff}, min(${ord}) AS ${sumFirst}\n` +
    `  FROM ${src}\n` +
    `  ${where}\n` +
    `  GROUP BY ${keyList}\n` +
    `  HAVING count(*) > 1\n` +
    `)\n` +
    `SELECT count(*) AS dup_groups, coalesce(sum(${sumN}), 0) AS dup_rows, coalesce(sum(CASE WHEN ${sumDiff} THEN 1 ELSE 0 END), 0) AS conflict_groups FROM grp`;

  const sumRes = await engine.query(summarySql, { ...qOpts, maxRows: 1 });
  const duplicateGroups = toNumber(sumRes.rows[0]?.dup_groups);
  const duplicateRows = toNumber(sumRes.rows[0]?.dup_rows);
  const conflictingGroups = toNumber(sumRes.rows[0]?.conflict_groups);
  const extraRows = Math.max(0, duplicateRows - duplicateGroups);
  const keptRows = totalRows - extraRows;

  // 3. Ties check when keepRule is 'max' or 'min' (collision-free aliases).
  let tiesCount = 0;
  if (duplicateGroups > 0 && (options.keepRule === 'max' || options.keepRule === 'min')) {
    const tieAlloc = makeAliasPool(table);
    const tieKeyNames = activeKeys.map((_, i) => quoteIdent(tieAlloc(`__dok_tk${i}`)));
    const tieV = quoteIdent(tieAlloc('__dok_tv'));
    const tieN = quoteIdent(tieAlloc('__dok_tn'));
    const tieWin = quoteIdent(tieAlloc('__dok_twin'));
    const tieWinCnt = quoteIdent(tieAlloc('__dok_twincnt'));
    const oc = quoteIdent(options.orderColumn);
    const agg = options.keepRule === 'max' ? `max(${tieV})` : `min(${tieV})`;
    const tieSql =
      `WITH dup_only AS (\n` +
      `  SELECT ${keyCols.map((c, i) => `${c} AS ${tieKeyNames[i]}`).join(', ')}, ${oc} AS ${tieV}, count(*) OVER (PARTITION BY ${keyList}) AS ${tieN}\n` +
      `  FROM ${src}\n` +
      `  ${where}\n` +
      `), winners AS (\n` +
      `  SELECT ${tieKeyNames.join(', ')}, ${agg} AS ${tieWin}\n` +
      `  FROM dup_only WHERE ${tieN} > 1 GROUP BY ${tieKeyNames.join(', ')}\n` +
      `), matched AS (\n` +
      `  SELECT d.${tieKeyNames[0]!}, count(*) AS ${tieWinCnt}\n` +
      `  FROM dup_only d\n` +
      `  JOIN winners w ON ${tieKeyNames.map((k) => `d.${k} IS NOT DISTINCT FROM w.${k}`).join(' AND ')}\n` +
      `  WHERE d.${tieN} > 1 AND d.${tieV} IS NOT DISTINCT FROM w.${tieWin}\n` +
      `  GROUP BY ${tieKeyNames.map((k) => `d.${k}`).join(', ')}\n` +
      `  HAVING count(*) > 1\n` +
      `)\n` +
      `SELECT count(*) AS ties FROM matched`;
    const tieRes = await engine.query(tieSql, { ...qOpts, maxRows: 1 });
    tiesCount = toNumber(tieRes.rows[0]?.ties);
  }

  // 4. Near-match check on VARCHAR key columns using typed tuples (no delimiter conflation, NULL preserved).
  let nearMatchGroups = 0;
  const nearMatchExamples: NearMatchExample[] = [];
  const textKeys = activeKeys.filter((k) => {
    const col = table.columns.find((c) => c.name === k);
    return col ? isTextType(col.type) : false;
  });
  if (textKeys.length > 0 && options.keyMode === 'columns') {
    const nmAlloc = makeAliasPool(table);
    const nkNames = activeKeys.map((_, i) => nmAlloc(`__dok_nk${i}`));
    const ekNames = activeKeys.map((_, i) => nmAlloc(`__dok_ek${i}`));
    const nkCols = nkNames.map(quoteIdent);
    const ekCols = ekNames.map(quoteIdent);
    const varName = nmAlloc('__dok_vars');
    const rowsName = nmAlloc('__dok_rows');
    const gidName = nmAlloc('__dok_ngid');
    const varCol = quoteIdent(varName);
    const rowsCol = quoteIdent(rowsName);
    const gidCol = quoteIdent(gidName);

    const normExprs = activeKeys.map((k, i) => {
      const col = table.columns.find((c) => c.name === k);
      const q = quoteIdent(k);
      const expr = col && isTextType(col.type) ? `lower(trim(${q}))` : q;
      return `${expr} AS ${nkCols[i]}`;
    });
    const exactExprs = activeKeys.map((k, i) => `${quoteIdent(k)} AS ${ekCols[i]}`);
    const exactStruct = `struct_pack(${ekCols.map((c, i) => `k${i} := ${c}`).join(', ')})`;
    const nmWhere =
      options.nulls === 'distinct' ? `WHERE ${activeKeys.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' AND ')}` : '';

    const nmBase =
      `WITH pairs AS (\n` +
      `  SELECT ${normExprs.join(', ')}, ${exactExprs.join(', ')}\n` +
      `  FROM ${src}\n` +
      `  ${nmWhere}\n` +
      `), near AS (\n` +
      `  SELECT ${nkCols.join(', ')},\n` +
      `    count(DISTINCT ${exactStruct}) AS ${varCol},\n` +
      `    count(*) AS ${rowsCol}\n` +
      `  FROM pairs\n` +
      `  GROUP BY ${nkCols.join(', ')}\n` +
      `  HAVING count(DISTINCT ${exactStruct}) > 1\n` +
      `)`;

    const nmCountRes = await engine.query(`${nmBase} SELECT count(*) AS n FROM near`, { ...qOpts, maxRows: 1 });
    nearMatchGroups = toNumber(nmCountRes.rows[0]?.n);

    if (nearMatchGroups > 0) {
      const topOrder = `${rowsCol} DESC, ${nkCols.map((c) => `${c} ASC NULLS LAST`).join(', ')}`;
      const nmExSql =
        `${nmBase},\n` +
        `top_near AS (\n` +
        `  SELECT ${nkCols.join(', ')}, ${rowsCol}, row_number() OVER (ORDER BY ${topOrder}) AS ${gidCol}\n` +
        `  FROM near\n` +
        `  ORDER BY ${topOrder}\n` +
        `  LIMIT ${MAX_NEAR_MATCH_EXAMPLES}\n` +
        `)\n` +
        `SELECT DISTINCT t.${gidCol}, t.${rowsCol}, ${nkCols.map((c) => `t.${c}`).join(', ')}, ${ekCols.map((c) => `p.${c}`).join(', ')}\n` +
        `FROM top_near t\n` +
        `JOIN pairs p ON ${nkCols.map((c) => `t.${c} IS NOT DISTINCT FROM p.${c}`).join(' AND ')}\n` +
        `ORDER BY t.${gidCol} ASC, ${ekCols.map((c) => `p.${c} ASC NULLS LAST`).join(', ')}`;

      const nmExRes = await engine.query(nmExSql, { ...qOpts, maxRows: MAX_NEAR_MATCH_EXAMPLES * 20 });
      const grouped = new Map<number, NearMatchExample>();
      for (const r of nmExRes.rows) {
        const gid = toNumber(r[gidName]);
        const variantLabel = formatKeyTuple(ekNames.map((name) => r[name]));
        const existing = grouped.get(gid);
        if (existing) {
          existing.variants.push(variantLabel);
        } else {
          grouped.set(gid, {
            normalized: formatKeyTuple(nkNames.map((name) => r[name])),
            variants: [variantLabel],
            rowCount: toNumber(r[rowsName]),
          });
        }
      }
      nearMatchExamples.push(...grouped.values());
    }
  }

  // 5. Top repeated groups + side-by-side rows and differing columns (collision-free aliases, 1-based ordinal).
  const groups: DuplicateGroup[] = [];
  if (duplicateGroups > 0) {
    const detAlloc = makeAliasPool(table);
    const kNames = activeKeys.map((_, i) => detAlloc(`__dok_k${i}`));
    const dNames = nonKeyColumns.map((_, i) => detAlloc(`__dok_d${i}`));
    const cNames = table.columns.map((_, i) => detAlloc(`__dok_c${i}`));
    const nName = detAlloc('__dok_n');
    const firstName = detAlloc('__dok_first');
    const gidName = detAlloc('__dok_gid');
    const ordName = detAlloc('__dok_ord');
    const rnName = detAlloc('__dok_rn');

    const kCols = kNames.map(quoteIdent);
    const dCols = dNames.map(quoteIdent);
    const cCols = cNames.map(quoteIdent);
    const nCol = quoteIdent(nName);
    const firstCol = quoteIdent(firstName);
    const gidCol = quoteIdent(gidName);
    const ordCol = quoteIdent(ordName);
    const rnCol = quoteIdent(rnName);

    const diffFlags = nonKeyColumns.map((col, i) => {
      const q = quoteIdent(col);
      return `(count(DISTINCT ${q}) > 1 OR (count(${q}) > 0 AND count(${q}) < count(*))) AS ${dCols[i]}`;
    });
    const topSql =
      `SELECT ${keyCols.map((c, i) => `${c} AS ${kCols[i]}`).join(', ')}, count(*) AS ${nCol}, min(${ord}) AS ${firstCol}` +
      (diffFlags.length ? `, ${diffFlags.join(', ')}` : '') +
      ` FROM ${src} ${where} GROUP BY ${keyList} HAVING count(*) > 1 ORDER BY ${nCol} DESC, ${firstCol} ASC LIMIT ${MAX_GROUPS_PREVIEW}`;
    const topRes = await engine.query(topSql, { ...qOpts, maxRows: MAX_GROUPS_PREVIEW });

    const allCols = table.columns.map((c, i) => `s.${quoteIdent(c.name)} AS ${cCols[i]}`).join(', ');
    const joinCond = activeKeys.map((k, i) => `s.${quoteIdent(k)} IS NOT DISTINCT FROM t.${kCols[i]}`).join(' AND ');
    const detailSql =
      `WITH top_grp AS (\n` +
      `  SELECT ${keyCols.map((c, i) => `${c} AS ${kCols[i]}`).join(', ')}, count(*) AS ${nCol}, min(${ord}) AS ${firstCol},\n` +
      `    row_number() OVER (ORDER BY count(*) DESC, min(${ord}) ASC) AS ${gidCol}\n` +
      `  FROM ${src} ${where} GROUP BY ${keyList} HAVING count(*) > 1\n` +
      `  ORDER BY ${nCol} DESC, ${firstCol} ASC LIMIT ${MAX_GROUPS_PREVIEW}\n` +
      `), matched AS (\n` +
      `  SELECT t.${gidCol}, s.${ord} AS ${ordCol}, ${allCols},\n` +
      `    row_number() OVER (PARTITION BY t.${gidCol} ORDER BY s.${ord} ASC) AS ${rnCol}\n` +
      `  FROM ${src} s JOIN top_grp t ON ${joinCond}\n` +
      `)\n` +
      `SELECT * FROM matched WHERE ${rnCol} <= ${MAX_ROWS_PER_GROUP} ORDER BY ${gidCol} ASC, ${ordCol} ASC`;

    const detailRes = await engine.query(detailSql, {
      ...qOpts,
      maxRows: MAX_GROUPS_PREVIEW * MAX_ROWS_PER_GROUP,
    });

    const rowsByGid = new Map<number, DuplicateGroupRow[]>();
    for (const r of detailRes.rows) {
      const gid = toNumber(r[gidName]);
      const values: Record<string, unknown> = {};
      table.columns.forEach((col, i) => {
        put(values, col.name, r[cNames[i]!]);
      });
      // DAT-03's table.ordinal (WITH ORDINALITY) is already 1-based across CSV, Parquet, and JSON.
      const entry: DuplicateGroupRow = { rowNumber: toNumber(r[ordName]), values };
      const bucket = rowsByGid.get(gid);
      if (bucket) bucket.push(entry);
      else rowsByGid.set(gid, [entry]);
    }

    topRes.rows.forEach((r, idx) => {
      const keyValues: Record<string, unknown> = {};
      activeKeys.forEach((k, i) => {
        put(keyValues, k, r[kNames[i]!]);
      });
      const differingColumns: string[] = [];
      nonKeyColumns.forEach((col, i) => {
        if (Boolean(r[dNames[i]!])) differingColumns.push(col);
      });
      const groupCount = toNumber(r[nName]);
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

  // 6. Diagnostics & JSON precision-loss guard on selected keys.
  const diagnostics: DataDiagnostic[] = [];
  const roundedKeyColumns = findRoundedKeyColumns(table, activeKeys);
  let dedupBlockedReason: string | null = null;

  if (roundedKeyColumns.length > 0) {
    const colList = roundedKeyColumns.map((c) => `"${c}"`).join(', ');
    dedupBlockedReason = `Deduplicated export is disabled because JSON import rounded numbers in key ${roundedKeyColumns.length === 1 ? 'column' : 'columns'} ${colList}, which can merge distinct IDs into false duplicates. Quote long numeric IDs as strings in the source JSON (or use CSV/Parquet) before deduplicating.`;
    diagnostics.push(warning('PRECISION_LOSS_KEY', dedupBlockedReason));
  }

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
      roundedKeyColumns,
      dedupBlockedReason,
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
  if (kind === 'deduplicated' && report.dedupBlockedReason) {
    return {
      ok: false,
      diagnostics: [error('PRECISION_LOSS_KEY', report.dedupBlockedReason)],
    };
  }
  try {
    await ensureInput(engine, report.table, signal);
  } catch (e) {
    return { ok: false, diagnostics: [exportDiagnostic(e)] };
  }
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
