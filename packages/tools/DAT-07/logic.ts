/**
 * DAT-07 · Local data diff and reconciliation (spec.md).
 *
 * Two files are imported with DAT-03's contract (prepareImport, importFile, the scan worker, the
 * per-format size limits and typed CSV inference) as the relations "left" and "right". This module
 * then compares them inside the locked engine:
 *
 * 1. Schemas: columns only on the left (removed), only on the right (added), and type changes.
 * 2. Keys: one or more columns on both sides. Duplicate keys stop the diff (DUPLICATE_KEYS), so a
 *    join never multiplies rows.
 * 3. Rows: one FULL OUTER JOIN on the keys. A matched row is changed when any compared column
 *    differs, under the NULL rule and the optional numeric tolerance.
 *
 * Pure TypeScript with no DOM: the engine arrives as a QueryEngine (D-016). Every name in SQL goes
 * through quoteIdent and every literal through sqlString; output columns get generated aliases.
 * Exact numbers never pass through JS numbers: values are compared in DuckDB, and the engine hands
 * BIGINT, HUGEINT and DECIMAL to the previews as exact decimal strings (D-016).
 */
import type { QueryEngine } from '@dataopskit/core';
import {
  FILE_LIMITS,
  formatLimit,
  formatSize,
  importFile,
  inputSize,
  PARQUET_DATA_LIMIT,
  prepareImport,
  rowsSql,
  releaseTable,
  type DataDiagnostic,
  type ImportedTable,
  type ImportOutcome,
  type InputFile,
  type PreparedImport,
  type PrepareOutcome,
} from '@dataopskit/tool-dat-03/logic';
import { cappedSelect, exportChecked, EXPORT_ROW_CAP, type ExportEngine, type ExportFormat, type ExportOutcome } from '@dataopskit/tool-dat-03/export';
import { quoteIdent, sqlString, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { scanInProcess, type Scanner } from '@dataopskit/tool-dat-03/scan';
import { textSql } from '@dataopskit/engines/decimal-text';
import {
  compareSchemas,
  findDuplicateKeys,
  joinCondition,
  keyExpr,
  keyMatch,
  keyText,
  keyTextSql,
  keyTypeDiagnostics,
  nullKeyRows,
  rightName,
  type ColumnPair,
  type Comparison,
  type DuplicateKeys,
  type NullMode,
  type SchemaDiff,
  type Side,
} from './keys.ts';

// The key and NULL logic lives in keys.ts (#11), shared with DAT-18; re-exported so imports of this
// module keep working.
export {
  compareSchemas,
  DUPLICATE_EXAMPLES,
  findDuplicateKeys,
  SIDES,
  suggestKeys,
  type ColumnPair,
  type Comparison,
  type DuplicateKeys,
  type NullMode,
  type SchemaColumn,
  type SchemaDiff,
  type Side,
} from './keys.ts';

const MiB = 1024 * 1024;

/**
 * The most data the two files may hold together: CSV and JSON by file size, Parquet by its data
 * uncompressed. Both tables and the join's hash table share the engine's 1 GB of memory, so two
 * files each at their own limit don't fit. Measured in Node (same pinned DuckDB, 1 GB limit), two order-like CSVs of 8 columns: 384 MiB together imported to 511 MB of tables and compared in ~1 s; 448 MiB ran out of memory in the comparison. 256 MiB leaves a third spare. In Chrome, two 127 MiB CSVs loaded in 4.1 s and compared in 0.8 s.
 */
export const DIFF_COMBINED_LIMIT = 256 * MiB;

/** Rows shown in each preview (changed, removed, added). Downloads hold every differing row. */
export const DIFF_PREVIEW_ROWS = 50;
/** Keys come first. Together with the row limit this bounds each preview at 1,600 values. */
export const DIFF_PREVIEW_COLUMNS = 32;
/** The most key columns one diff may use. */
export const MAX_KEYS = 8;
/** Generous: the largest pair allowed compares in well under this. */
const DIFF_TIMEOUT_MS = 5 * 60_000;

/** The Limits box line for the combined limit (spec.md quotes it verbatim). */
export const DIFF_SIZE_LIMITS = `Each file has a size limit (Parquet up to ${formatLimit(FILE_LIMITS.Parquet)}, CSV and JSON up to ${formatLimit(FILE_LIMITS.CSV)}), and the two together may hold up to ${formatLimit(DIFF_COMBINED_LIMIT)} of data: CSV and JSON by file size, Parquet by its data uncompressed. Both files and the comparison share the engine's 1 GB of memory, so a larger pair is refused before it is compared.`;

export interface DiffOptions {
  /** Key columns, present on both sides. */
  keys: readonly string[];
  /** 'equal': NULL matches NULL (in keys and values). 'distinct': a NULL never matches anything. */
  nulls: NullMode;
  /** Absolute tolerance for numeric columns, as decimal text ("0.01"); '' for none. Exact for integer and DECIMAL columns. */
  absTolerance: string;
  /** Relative tolerance for numeric columns, as decimal text ("0.001" = 0.1%); '' for none. Computed in DOUBLE. */
  relTolerance: string;
}

export const DEFAULT_OPTIONS: DiffOptions = { keys: [], nulls: 'equal', absTolerance: '', relTolerance: '' };

const error = (code: string, message: string): DataDiagnostic => ({ level: 'error', code, message });
const warning = (code: string, message: string): DataDiagnostic => ({ level: 'warning', code, message });
const info = (code: string, message: string): DataDiagnostic => ({ level: 'info', code, message });
const count = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, word: string, many = `${word}s`) => `${count(n)} ${n === 1 ? word : many}`;
const toNumber = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));

// ---------------------------------------------------------------------------
// Options

const DECIMAL_TEXT = /^(\d{1,20})(?:\.(\d{1,18}))?$/;

/** A tolerance as entered: '' (none) or a non-negative decimal with at most 18 places. */
export function parseTolerance(text: string): { ok: true; value: string | null; scale: number } | { ok: false } {
  const t = text.trim();
  if (t === '') return { ok: true, value: null, scale: 0 };
  const m = DECIMAL_TEXT.exec(t);
  if (!m) return { ok: false };
  return { ok: true, value: t, scale: m[2]?.length ?? 0 };
}

/** Checks the options against the schema, before any query. */
export function checkOptions(schema: SchemaDiff, options: DiffOptions): DataDiagnostic[] {
  const out: DataDiagnostic[] = [];
  if (options.keys.length === 0) {
    out.push(error('NO_KEY', 'Choose at least one key column: the column (or columns) that identify the same record in both files.'));
  }
  if (options.keys.length > MAX_KEYS) out.push(error('NO_KEY', `Choose at most ${MAX_KEYS} key columns.`));
  if (new Set(options.keys).size !== options.keys.length) out.push(error('NO_KEY', 'A key column is chosen twice.'));
  const common = new Set(schema.common.map((c) => c.name));
  const leftOnly = new Set(schema.removed.map((c) => c.name));
  const rightOnly = new Set(schema.added.map((c) => c.name));
  for (const key of options.keys) {
    if (common.has(key)) continue;
    const where = leftOnly.has(key) ? 'only in the left file' : rightOnly.has(key) ? 'only in the right file' : 'in neither file';
    out.push(error('KEY_MISSING', `The key column "${key}" is ${where}. A key must be a column of both files.`));
  }
  if (!parseTolerance(options.absTolerance).ok) {
    out.push(error('BAD_TOLERANCE', 'The absolute tolerance must be a number of zero or more, like 0.01, with at most 18 decimal places.'));
  }
  if (!parseTolerance(options.relTolerance).ok) {
    out.push(error('BAD_TOLERANCE', 'The relative tolerance must be a number of zero or more, like 0.001 for 0.1%, with at most 18 decimal places.'));
  }
  if (options.nulls !== 'equal' && options.nulls !== 'distinct') out.push(error('BAD_OPTION', 'Choose how NULLs compare.'));
  return out;
}

// ---------------------------------------------------------------------------
// SQL

/** A table's ordinal column, which numbers its records in file order. */
const ordOf = (alias: string, table: Pick<ImportedTable, 'ordinal'>) => `${alias}.${quoteIdent(table.ordinal)}`;


interface Tolerance {
  abs: { value: string; scale: number } | null;
  rel: string | null;
}

function toleranceOf(options: DiffOptions): Tolerance {
  const abs = parseTolerance(options.absTolerance);
  const rel = parseTolerance(options.relTolerance);
  return {
    abs: abs.ok && abs.value !== null ? { value: abs.value, scale: abs.scale } : null,
    rel: rel.ok && rel.value !== null ? rel.value : null,
  };
}

/**
 * True when the two values of a common column count as the same: NULL-safe equality under the
 * pair's comparison, then the NULL rule, then the tolerance for numbers. Never NULL itself.
 */
export function sameExpr(pair: ColumnPair, nulls: NullMode, tolerance: Tolerance): string {
  const l = `l.${quoteIdent(pair.name)}`;
  const r = `r.${quoteIdent(rightName(pair))}`;
  // As text, a decimal between -1 and 1 keeps its zero (0.25, never .25), and text stays as written.
  const lText = textSql(l, pair.sql.left);
  const rText = textSql(r, pair.sql.right);
  // The columns' own scale, never the tolerance's: a tolerance with more decimal places would
  // leave less room for integer digits, and an equal value too large for it would differ.
  const asDecimal = (x: string) => `CAST(${x} AS DECIMAL(38, ${Math.min(38, pair.scale)}))`;
  let equal: string;
  switch (pair.comparison) {
    case 'same':
      equal = `(${l} IS NOT DISTINCT FROM ${r})`;
      break;
    case 'exact':
      // A value too large for DECIMAL(38, s) can't equal one that fits; two that don't fit are
      // integers and compare exactly as text.
      equal = `(CASE WHEN ${l} IS NULL OR ${r} IS NULL THEN ${l} IS NULL AND ${r} IS NULL ELSE coalesce(TRY(${asDecimal(l)} = ${asDecimal(r)}), ${lText} = ${rText}) END)`;
      break;
    case 'double':
      equal = `(CAST(${l} AS DOUBLE) IS NOT DISTINCT FROM CAST(${r} AS DOUBLE))`;
      break;
    case 'text':
      equal = `(${lText} IS NOT DISTINCT FROM ${rText})`;
      break;
  }
  // NULL distinct: a top-level NULL never matches, not even another NULL.
  const base = nulls === 'equal' ? equal : `(${l} IS NOT NULL AND ${r} IS NOT NULL AND ${equal})`;
  if (!pair.numeric || (!tolerance.abs && !tolerance.rel)) return base;

  const within: string[] = [];
  const isFloat = pair.comparison === 'double' || /FLOAT|REAL|DOUBLE/.test(pair.left);
  const dbl = (x: string) => `CAST(${x} AS DOUBLE)`;
  if (tolerance.abs) {
    within.push(
      isFloat
        ? `abs(${dbl(l)} - ${dbl(r)}) <= CAST(${sqlString(tolerance.abs.value)} AS DOUBLE)`
        : // Exact: DECIMAL arithmetic at the columns' scale, then compared with the tolerance at its own.
          // A difference too large for either is larger than the tolerance, which fits DECIMAL(38, its scale).
          `coalesce(TRY(abs(${asDecimal(l)} - ${asDecimal(r)}) <= CAST(${sqlString(tolerance.abs.value)} AS DECIMAL(38, ${tolerance.abs.scale}))), false)`,
    );
  }
  if (tolerance.rel) {
    within.push(`abs(${dbl(l)} - ${dbl(r)}) <= CAST(${sqlString(tolerance.rel)} AS DOUBLE) * greatest(abs(${dbl(l)}), abs(${dbl(r)}))`);
  }
  // Keep exact equality above, but never let an infinite or NaN bound hide a difference.
  const eligible = isFloat
    ? `isfinite(${dbl(l)}) AND isfinite(${dbl(r)})`
    : `${l} IS NOT NULL AND ${r} IS NOT NULL`;
  return `(${base} OR coalesce(${eligible} AND (${within.join(' OR ')}), false))`;
}

/** Everything a diff query needs, from the two tables, the schema and the options. */
export interface DiffPlan {
  left: Pick<ImportedTable, 'ordinal' | 'relation' | 'columns'>;
  right: Pick<ImportedTable, 'ordinal' | 'relation' | 'columns'>;
  keys: ColumnPair[];
  /** Common columns that aren't keys: the compared ones. */
  compared: ColumnPair[];
  schema: SchemaDiff;
  nulls: NullMode;
  tolerance: Tolerance;
}

export function planDiff(left: ImportedTable, right: ImportedTable, schema: SchemaDiff, options: DiffOptions): DiffPlan {
  const byName = new Map(schema.common.map((c) => [c.name, c]));
  const keys = options.keys.map((k) => byName.get(k)!);
  const keySet = new Set(options.keys);
  return {
    left,
    right,
    keys,
    compared: schema.common.filter((c) => !keySet.has(c.name)),
    schema,
    nulls: options.nulls,
    tolerance: toleranceOf(options),
  };
}

function fromJoin(plan: DiffPlan): string {
  return `${rowsSql(plan.left)} AS l FULL OUTER JOIN ${rowsSql(plan.right)} AS r ON ${joinCondition(plan.keys, plan.nulls)}`;
}

/** The row status: 'removed' (left only), 'added' (right only), 'changed' or 'unchanged'. */
function statusExpr(plan: DiffPlan, changed: readonly string[]): string {
  const any = changed.length > 0 ? changed.map((c) => `NOT ${c}`).join(' OR ') : 'false';
  return `CASE WHEN ${ordOf('r', plan.right)} IS NULL THEN 'removed' WHEN ${ordOf('l', plan.left)} IS NULL THEN 'added' WHEN ${any} THEN 'changed' ELSE 'unchanged' END`;
}

// ---------------------------------------------------------------------------
// Duplicate keys

/** DAT-18's page, where repeated keys are analysed. A path, not an import: DAT-18 imports this package. DAT-18's tests check it. */
export const JOIN_CHECKER_PATH = '/tools/join-checker/';

export function duplicateDiagnostic(found: readonly DuplicateKeys[], keys: readonly string[]): DataDiagnostic {
  const parts = found
    .filter((d) => d.groups > 0)
    .map(
      (d) =>
        `the ${d.side} file has ${plural(d.groups, 'key value')} on ${plural(d.rows, 'record')} (for example ${d.examples
          .map((e) => `${keyText(e.key)} ×${count(e.count)}`)
          .join('; ')})`,
    );
  const named = keys.map((k) => `"${k}"`).join(', ');
  return error(
    'DUPLICATE_KEYS',
    `The key ${keys.length === 1 ? 'column' : 'columns'} ${named} ${keys.length === 1 ? "doesn't" : "don't"} identify one record: ${parts.join(', and ')}. The row comparison stopped because a join on a repeated key would multiply rows. Add key columns until each key is unique, or remove the duplicates first. Join Checker shows what a join on these keys would return.`,
  );
}

// ---------------------------------------------------------------------------
// The diff

export interface ColumnChanges {
  name: string;
  comparison: Comparison;
  /** Matched rows where this column differs. */
  changed: number;
}

export interface DiffSummary {
  leftRows: number;
  rightRows: number;
  /** Rows only in the left file. */
  removed: number;
  /** Rows only in the right file. */
  added: number;
  /** Matched rows with at least one differing column. */
  changed: number;
  /** Matched rows with no differing column. */
  unchanged: number;
  columns: ColumnChanges[];
}

export async function diffSummary(engine: QueryEngine, plan: DiffPlan, counts: { left: number; right: number }, signal?: AbortSignal): Promise<DiffSummary> {
  // Project each comparison once. A separate aggregate FILTER per column exhausts
  // DuckDB-WASM's memory on wide inputs, even with very few rows. countif aggregates
  // the flags directly. Keep unmatched rows in the join but out of all change counts.
  const flags = plan.compared.map((_, i) => `d${i}`);
  const projection = [
    `${ordOf('l', plan.left)} IS NULL AS right_only`,
    `${ordOf('r', plan.right)} IS NULL AS left_only`,
    ...plan.compared.map((c, i) => `NOT ${sameExpr(c, plan.nulls, plan.tolerance)} AS ${flags[i]}`),
  ];
  const matched = 'NOT left_only AND NOT right_only';
  const select = [
    'countif(left_only) AS removed',
    'countif(right_only) AS added',
    `countif(${matched}) AS matched`,
    `countif(${matched} AND (${flags.join(' OR ') || 'false'})) AS changed`,
    ...flags.map((flag, i) => `countif(${matched} AND ${flag}) AS c${i}`),
  ];
  const sql = `SELECT ${select.join(', ')} FROM (SELECT ${projection.join(', ')} FROM ${fromJoin(plan)})`;
  const result = await engine.query(sql, { maxRows: 1, timeoutMs: DIFF_TIMEOUT_MS, signal });
  const row = result.rows[0] ?? {};
  const changed = toNumber(row.changed);
  return {
    leftRows: counts.left,
    rightRows: counts.right,
    removed: toNumber(row.removed),
    added: toNumber(row.added),
    changed,
    unchanged: toNumber(row.matched) - changed,
    columns: plan.compared.map((c, i) => ({ name: c.name, comparison: c.comparison, changed: toNumber(row[`c${i}`]) })),
  };
}

/** A bounded preview. Values come as the engine returns them: exact numbers as decimal strings, NULL as null. */
export interface PreviewTable {
  /** Includes columns omitted from this preview, counting keys once. */
  totalColumns: number;
  columns: string[];
  rows: unknown[][];
  /**
   * The type of each column of `rows`, so numbers inside a list or struct are shown as numbers and
   * only text is quoted (#146). The engine returns a nested BIGINT 1 and a nested "1" alike.
   */
  types: (TypeNode | undefined)[];
  /** Changed rows only: per row, per column, whether that column differs (keys are never marked). */
  changed?: boolean[][];
  /** Changed rows only: per column, the left and right values when they differ. */
  before?: unknown[][];
  /** Changed rows only: the type of each column of `before`, from the left file. A column's type can differ by side. */
  beforeTypes?: (TypeNode | undefined)[];
  /** Keys come first: how many of `columns` are keys. */
  keyCount: number;
}

const cell = (v: unknown): unknown => (v === undefined ? null : v);

/** The type of a column of one side, by its name in that file. */
const typeOf = (table: Pick<ImportedTable, 'columns'>, name: string): TypeNode | undefined => table.columns.find((c) => c.name === name)?.type;

/** The first DIFF_PREVIEW_ROWS rows only in one file, in that file's order, with keys first. */
export async function previewOneSide(
  engine: QueryEngine,
  plan: DiffPlan,
  side: Side,
  columns: readonly string[],
  limit = DIFF_PREVIEW_ROWS,
  signal?: AbortSignal,
): Promise<PreviewTable> {
  const alias = side === 'left' ? 'l' : 'r';
  const other = side === 'left' ? ordOf('r', plan.right) : ordOf('l', plan.left);
  const own = side === 'left' ? ordOf('l', plan.left) : ordOf('r', plan.right);
  const keyNames = plan.keys.map((k) => (side === 'left' ? k.name : rightName(k)));
  const rest = columns.filter((c) => !keyNames.includes(c));
  const ordered = [...keyNames, ...rest.slice(0, DIFF_PREVIEW_COLUMNS - keyNames.length)];
  const select = ordered.map((c, i) => `${alias}.${quoteIdent(c)} AS v${i}`).join(', ');
  const result = await engine.query(`SELECT ${select} FROM ${fromJoin(plan)} WHERE ${other} IS NULL ORDER BY ${own} LIMIT ${limit}`, {
    maxRows: limit,
    timeoutMs: DIFF_TIMEOUT_MS,
    signal,
  });
  return {
    totalColumns: keyNames.length + rest.length,
    columns: side === 'left' ? ordered : ordered.map((c) => plan.keys.find((k) => rightName(k) === c)?.name ?? c),
    rows: result.rows.map((row) => ordered.map((_, i) => cell(row[`v${i}`]))),
    types: ordered.map((c) => typeOf(plan[side], c)),
    keyCount: keyNames.length,
  };
}

/**
 * The first DIFF_PREVIEW_ROWS changed rows, in the left file's order: the keys, then the first
 * compared columns that differ in at least one changed row. `rows` holds the right (new) values,
 * `before` the left (old) ones, and `changed` marks the cells that differ.
 */
export async function previewChanged(
  engine: QueryEngine,
  plan: DiffPlan,
  summary: Pick<DiffSummary, 'columns'>,
  limit = DIFF_PREVIEW_ROWS,
  signal?: AbortSignal,
): Promise<PreviewTable> {
  const differing = plan.compared.filter((_, i) => (summary.columns[i]?.changed ?? 0) > 0);
  // Bound the projection only. A row can differ solely in a column beyond the preview.
  const shown = differing.slice(0, DIFF_PREVIEW_COLUMNS - plan.keys.length);
  const same = shown.map((c) => sameExpr(c, plan.nulls, plan.tolerance));
  const allSame = plan.compared.map((c) => sameExpr(c, plan.nulls, plan.tolerance));
  const select = [
    ...plan.keys.map((k, i) => `l.${quoteIdent(k.name)} AS k${i}`),
    ...shown.flatMap((c, i) => [
      `l.${quoteIdent(c.name)} AS a${i}`,
      `r.${quoteIdent(rightName(c))} AS b${i}`,
      `NOT ${same[i]} AS d${i}`,
    ]),
  ];
  const matched = `${ordOf('l', plan.left)} IS NOT NULL AND ${ordOf('r', plan.right)} IS NOT NULL`;
  const anyChanged = allSame.length > 0 ? allSame.map((s) => `NOT ${s}`).join(' OR ') : 'false';
  const result =
    shown.length === 0
      ? { rows: [] as Record<string, unknown>[] }
      : await engine.query(`SELECT ${select.join(', ')} FROM ${fromJoin(plan)} WHERE ${matched} AND (${anyChanged}) ORDER BY ${ordOf('l', plan.left)} LIMIT ${limit}`, {
          maxRows: limit,
          timeoutMs: DIFF_TIMEOUT_MS,
          signal,
        });
  const keys = plan.keys.map((k) => k.name);
  return {
    totalColumns: keys.length + differing.length,
    columns: [...keys, ...shown.map((c) => c.name)],
    rows: result.rows.map((row) => [...keys.map((_, i) => cell(row[`k${i}`])), ...shown.map((_, i) => cell(row[`b${i}`]))]),
    before: result.rows.map((row) => [...keys.map((_, i) => cell(row[`k${i}`])), ...shown.map((_, i) => cell(row[`a${i}`]))]),
    changed: result.rows.map((row) => [...keys.map(() => false), ...shown.map((_, i) => row[`d${i}`] === true)]),
    // Keys are read from the left file on both lines; each compared column has its own side's type.
    types: [...keys.map((k) => typeOf(plan.left, k)), ...shown.map((c) => typeOf(plan.right, rightName(c)))],
    beforeTypes: [...keys.map((k) => typeOf(plan.left, k)), ...shown.map((c) => typeOf(plan.left, c.name))],
    keyCount: keys.length,
  };
}

// ---------------------------------------------------------------------------
// Download

/** Names unique to DuckDB (which compares names case-insensitively): "x", "x 2", "x 3"… */
export function uniqueNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    let candidate = name;
    for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `${name} ${n}`;
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

/**
 * Every row that differs, as one SELECT: diff_status ('removed', 'added' or 'changed'), the keys,
 * changed_columns (the names that differ, comma-separated), then each compared column as
 * "<name> (left)" and "<name> (right)" and each one-sided column once. Values keep their types,
 * so DuckDB writes BIGINT and DECIMAL exactly. Removed and changed rows come in the left file's
 * order, then added rows in the right file's.
 */
export function diffSelect(plan: DiffPlan): string {
  const same = plan.compared.map((c) => sameExpr(c, plan.nulls, plan.tolerance));
  const names: string[] = ['diff_status', ...plan.keys.map((k) => k.name), 'changed_columns'];
  const exprs: string[] = [statusExpr(plan, same)];
  for (const k of plan.keys) {
    const l = keyExpr(k, 'l');
    const r = keyExpr(k, 'r');
    exprs.push(`CASE WHEN ${ordOf('l', plan.left)} IS NULL THEN ${r} ELSE ${l} END`);
  }
  const matched = `${ordOf('l', plan.left)} IS NOT NULL AND ${ordOf('r', plan.right)} IS NOT NULL`;
  exprs.push(
    same.length === 0
      ? 'CAST(NULL AS VARCHAR)'
      : `CASE WHEN ${matched} THEN nullif(concat_ws(', ', ${plan.compared.map((c, i) => `CASE WHEN NOT ${same[i]} THEN ${sqlString(c.name)} END`).join(', ')}), '') END`,
  );
  for (const c of plan.compared) {
    names.push(`${c.name} (left)`, `${c.name} (right)`);
    exprs.push(`l.${quoteIdent(c.name)}`, `r.${quoteIdent(rightName(c))}`);
  }
  for (const c of plan.schema.removed) {
    names.push(`${c.name} (left)`);
    exprs.push(`l.${quoteIdent(c.name)}`);
  }
  for (const c of plan.schema.added) {
    names.push(`${c.name} (right)`);
    exprs.push(`r.${quoteIdent(c.name)}`);
  }
  // Allocate the ordering aliases last so user keys always keep their names.
  const unique = uniqueNames([...names, '__dok_l', '__dok_r']);
  const status = quoteIdent(unique[0]!);
  const projected = exprs.map((e, i) => `${e} AS ${quoteIdent(unique[i]!)}`).join(', ');
  const leftOrd = quoteIdent(unique[names.length]!);
  const rightOrd = quoteIdent(unique[names.length + 1]!);
  const ords = `${ordOf('l', plan.left)} AS ${leftOrd}, ${ordOf('r', plan.right)} AS ${rightOrd}`;
  return `SELECT * EXCLUDE (${leftOrd}, ${rightOrd}) FROM (SELECT ${projected}, ${ords} FROM ${fromJoin(plan)}) WHERE ${status} <> 'unchanged' ORDER BY ${leftOrd} NULLS LAST, ${rightOrd}`;
}

/** Writes every differing row (up to EXPORT_ROW_CAP) through DAT-03's export path. JSON refuses NaN and Infinity. */
export async function exportDiff(
  engine: ExportEngine,
  plan: DiffPlan,
  format: ExportFormat,
  options: { signal?: AbortSignal; cap?: number } = {},
): Promise<ExportOutcome> {
  return exportChecked(engine, cappedSelect(diffSelect(plan), options.cap ?? EXPORT_ROW_CAP), format, options);
}

// ---------------------------------------------------------------------------
// Running a diff

export interface DiffResult {
  schema: SchemaDiff;
  options: DiffOptions;
  summary: DiffSummary;
  changed: PreviewTable;
  removed: PreviewTable;
  added: PreviewTable;
  /** Notes about the comparison: NULL keys, columns compared as text or DOUBLE. */
  diagnostics: DataDiagnostic[];
}

export type DiffOutcome = { ok: true; result: DiffResult; plan: DiffPlan } | { ok: false; diagnostics: DataDiagnostic[] };

/** Values of one side that DOUBLE rounds, in a column compared as DOUBLE. */
export interface RoundedValues {
  name: string;
  side: 'left' | 'right';
  count: number;
}

const WIDE_INTEGER = /^U?(BIGINT|HUGEINT)$/;

/** True for a value of `col` that a cast to DOUBLE changes, or null when `type` has none. */
function roundedExpr(col: string, type: string): string | null {
  const back = (value: string) => `(${col} IS NOT NULL AND TRY_CAST(${value} AS ${type}) IS DISTINCT FROM ${col})`;
  if (WIDE_INTEGER.test(type)) return back(`CAST(${col} AS DOUBLE)`);
  // Up to 15 digits always survive. Back through text, the shortest form of the double: a direct
  // cast to a DECIMAL with many decimal places adds digits of its own.
  const precision = Number(/^DECIMAL\((\d+),/.exec(type)?.[1] ?? 0);
  return precision > 15 ? back(`CAST(CAST(${col} AS DOUBLE) AS VARCHAR)`) : null;
}

/**
 * Counts the exact values that comparing as DOUBLE rounds: BIGINT 9007199254740993 equals a DOUBLE
 * 9007199254740992. Neither file lost anything on import, so only the comparison can say so.
 */
export async function roundedValues(engine: QueryEngine, plan: DiffPlan, signal?: AbortSignal): Promise<RoundedValues[]> {
  const out: RoundedValues[] = [];
  for (const side of ['left', 'right'] as const) {
    const checks = plan.compared.flatMap((c) => {
      if (c.comparison !== 'double') return [];
      const test = roundedExpr(quoteIdent(side === 'left' ? c.name : rightName(c)), c[side]);
      return test ? [{ name: c.name, test }] : [];
    });
    if (checks.length === 0) continue;
    const select = checks.map((c, i) => `count(*) FILTER (WHERE ${c.test}) AS c${i}`).join(', ');
    const result = await engine.query(`SELECT ${select} FROM ${rowsSql(plan[side])}`, { maxRows: 1, timeoutMs: DIFF_TIMEOUT_MS, signal });
    checks.forEach((c, i) => {
      const n = toNumber(result.rows[0]?.[`c${i}`] ?? 0);
      if (n > 0) out.push({ name: c.name, side, count: n });
    });
  }
  return out;
}

/**
 * Notes on how value columns were compared, for the result. Keys are left out: a key is matched
 * either exactly (two integer types) or as text, and keyTypeDiagnostics' KEY_TYPE_MISMATCH,
 * shared with DAT-18, says which (#5).
 */
export function comparisonNotes(schema: SchemaDiff, keys: readonly string[], rounded: readonly RoundedValues[] = []): DataDiagnostic[] {
  const out: DataDiagnostic[] = [];
  const keySet = new Set(keys);
  for (const c of schema.typeChanged) {
    if (keySet.has(c.name)) continue;
    if (c.comparison === 'text') {
      out.push(warning('COMPARED_AS_TEXT', `The column "${c.name}" is ${c.left} on the left and ${c.right} on the right, so its values are compared as text.`));
    } else if (c.comparison === 'double') {
      const how = `The column "${c.name}" is ${c.left} on the left and ${c.right} on the right, so its values are compared as DOUBLE (about 15 significant digits).`;
      const lost = rounded.find((r) => r.name === c.name);
      out.push(
        lost
          ? warning(
              'COMPARED_AS_DOUBLE',
              `${how} ${plural(lost.count, 'value')} on the ${lost.side} ${lost.count === 1 ? 'has' : 'have'} more digits than that and ${lost.count === 1 ? 'is' : 'are'} rounded first, so different values can count as the same.`,
            )
          : info('COMPARED_AS_DOUBLE', how),
      );
    }
  }
  return out;
}

/**
 * Compares two imported tables: options check, duplicate keys, then the summary and the three
 * previews. Diagnostics from the options or duplicates stop it before the join runs.
 */
export async function runDiff(engine: QueryEngine, left: ImportedTable, right: ImportedTable, options: DiffOptions, signal?: AbortSignal): Promise<DiffOutcome> {
  const schema = compareSchemas(left, right);
  const problems = checkOptions(schema, options);
  if (problems.length > 0) return { ok: false, diagnostics: problems };
  const plan = planDiff(left, right, schema, options);
  const duplicates = [await findDuplicateKeys(engine, plan, 'left', signal), await findDuplicateKeys(engine, plan, 'right', signal)];
  if (duplicates.some((d) => d.groups > 0)) return { ok: false, diagnostics: [duplicateDiagnostic(duplicates, options.keys)] };

  // Keys of different types (BIGINT 1 against DECIMAL 1.00) are matched as text, so every row may
  // show as removed and added: say why first (#5).
  const notes = [...keyTypeDiagnostics(plan.keys), ...comparisonNotes(schema, options.keys, await roundedValues(engine, plan, signal))];
  if (options.nulls === 'distinct') {
    const [l, r] = [await nullKeyRows(engine, plan, 'left', signal), await nullKeyRows(engine, plan, 'right', signal)];
    if (l + r > 0) {
      notes.push(
        warning(
          'NULL_KEYS',
          `${plural(l, 'left record')} and ${plural(r, 'right record')} have a NULL key. With NULLs distinct they never match, so they count as removed and added.`,
        ),
      );
    }
  }
  const summary = await diffSummary(engine, plan, { left: left.rowCount, right: right.rowCount }, signal);
  const changed = await previewChanged(engine, plan, summary, DIFF_PREVIEW_ROWS, signal);
  const removed = await previewOneSide(engine, plan, 'left', left.columns.map((c) => c.name), DIFF_PREVIEW_ROWS, signal);
  const added = await previewOneSide(engine, plan, 'right', right.columns.map((c) => c.name), DIFF_PREVIEW_ROWS, signal);
  return { ok: true, plan, result: { schema, options: { ...options, keys: [...options.keys] }, summary, changed, removed, added, diagnostics: notes } };
}

// ---------------------------------------------------------------------------
// Optional measure reconciliation (#69). Aggregate before joining so repeated keys are safe.

export interface MeasureChoice {
  measure: string;
  group: string;
}

export interface MeasureSide {
  rows: number;
  nonNull: number;
  sum: string | null;
}

export interface MeasureRow {
  group: string | null;
  left: MeasureSide | null;
  right: MeasureSide | null;
  delta: string | null;
}

export interface MeasureResult extends MeasureChoice {
  approximate: boolean;
  groupDiagnostics: DataDiagnostic[];
  overall: MeasureRow;
  groups: MeasureRow[];
  truncated: boolean;
}

export async function reconcileMeasure(
  engine: QueryEngine,
  left: ImportedTable,
  right: ImportedTable,
  choice: MeasureChoice,
  signal?: AbortSignal,
): Promise<MeasureResult> {
  const common = compareSchemas(left, right).common;
  const measure = common.find((c) => c.name === choice.measure && c.numeric);
  const group = common.find((c) => c.name === choice.group);
  if (!measure || (choice.group && !group)) throw new Error('Choose a numeric measure and optional group present in both files.');

  // Group keys use keyExpr's text matching even when row values compare as DOUBLE.
  const groupDiagnostics: DataDiagnostic[] = [];
  if (group?.comparison === 'double') {
    groupDiagnostics.push(warning(
      'GROUPED_AS_TEXT',
      `"${group.name}" is ${group.left} on the left and ${group.right} on the right. Data Diff matches these groups as text, so equal numbers such as 1 and 1.0 can appear in separate groups. Use the same type in both files to compare them together.`,
    ));
  }
  const approximate = measure.comparison === 'double' || /^(FLOAT|REAL|DOUBLE)/.test(measure.left);
  const type = approximate ? 'DOUBLE' : measure.scale ? `DECIMAL(38,${measure.scale})` : 'HUGEINT';
  function aggregate(table: ImportedTable, alias: 'l' | 'r', column: string): string {
    const value = `CAST(${alias}.${quoteIdent(column)} AS ${type})`;
    let dimension = group ? keyExpr(group, alias) : 'NULL';
    if (group?.comparison === 'exact' && group.scale > 0) {
      // Normalize only fractional zeros. Text retains integers too wide for a shared decimal scale.
      const key = `CAST(${dimension} AS VARCHAR)`;
      dimension = `CASE WHEN contains(${key}, '.') THEN rtrim(rtrim(${key}, '0'), '.') ELSE ${key} END`;
    }
    // GROUPING distinguishes the overall row from the group whose value is NULL.
    return `SELECT ${group ? 'k, GROUPING(k)' : 'NULL AS k, 1'} AS overall,
        count(*) AS n, count(v) AS filled, sum(v) AS amount
      FROM (SELECT ${dimension} AS k, ${value} AS v FROM ${rowsSql(table)} AS ${alias}) AS src
      ${group ? 'GROUP BY GROUPING SETS ((), (k))' : ''}`;
  }

  // A stored group keeps its type in k; written as text, a DECIMAL(2,2) group is 0.25, never .25.
  const label = group && keyMatch(group) === 'stored' ? keyTextSql(group, 'left', 'coalesce(b.k, a.k)') : 'CAST(coalesce(b.k, a.k) AS VARCHAR)';
  // An absent group or empty file contributes zero. An existing all-NULL group has an unknown delta.
  const sql = `WITH before_totals AS (${aggregate(left, 'l', measure.name)}),
      after_totals AS (${aggregate(right, 'r', rightName(measure))}),
      differences AS (
        SELECT coalesce(b.overall, a.overall) AS overall, ${label} AS label,
          b.n AS bn, b.filled AS bf, b.amount AS bv,
          a.n AS an, a.filled AS af, a.amount AS av,
          (CASE WHEN coalesce(a.n, 0) = 0 THEN CAST(0 AS ${type}) ELSE a.amount END) -
          (CASE WHEN coalesce(b.n, 0) = 0 THEN CAST(0 AS ${type}) ELSE b.amount END) AS delta
        FROM before_totals b FULL OUTER JOIN after_totals a
          ON b.overall = a.overall AND b.k IS NOT DISTINCT FROM a.k
      )
    SELECT label, bn, bf, ${textSql('bv', type)} AS before_sum, an, af, ${textSql('av', type)} AS after_sum,
      ${textSql('delta', type)} AS change_text
    FROM differences
    ORDER BY overall DESC, abs(delta) DESC NULLS LAST, label NULLS LAST
    LIMIT ${DIFF_PREVIEW_ROWS + 2}`;
  const result = await engine.query(sql, { signal, maxRows: DIFF_PREVIEW_ROWS + 2, timeoutMs: DIFF_TIMEOUT_MS });
  const text = (v: unknown) => v == null ? null : String(v);
  const rows = result.rows.map((r): MeasureRow => ({
    group: text(r.label),
    left: r.bn == null ? null : { rows: Number(r.bn), nonNull: Number(r.bf), sum: text(r.before_sum) },
    right: r.an == null ? null : { rows: Number(r.an), nonNull: Number(r.af), sum: text(r.after_sum) },
    delta: text(r.change_text),
  }));
  return { ...choice, approximate, groupDiagnostics, overall: rows[0]!, groups: rows.slice(1, DIFF_PREVIEW_ROWS + 1), truncated: rows.length > DIFF_PREVIEW_ROWS + 1 };
}

// ---------------------------------------------------------------------------
// Importing the two files

/** The FILE_LIMIT diagnostic when the two files together hold too much. */
export function combinedLimitDiagnostic(total: number | null): DataDiagnostic {
  const size = total === null ? `more than ${formatLimit(DIFF_COMBINED_LIMIT)}` : formatSize(total);
  return error(
    'FILE_LIMIT',
    `The two files together hold ${size} of data. Data Diff compares up to ${formatLimit(DIFF_COMBINED_LIMIT)} in all (CSV and JSON by file size, Parquet by its data uncompressed), because both files and the comparison share the engine's memory. Nothing was compared. Compare a sample or a partition of each file.`,
  );
}

/**
 * The checks before the engine for one side: the combined limit by file size (a lower bound for
 * Parquet), then DAT-03's own (size limit, format, CSV/JSON scan). `otherBytes` is what the other
 * side holds, or its file size before it is imported.
 */
export async function prepareSide(
  input: InputFile,
  otherBytes: number,
  options: { signal?: AbortSignal; delimiter?: 'auto' | ',' | ';' | '\t' } = {},
  scan: Scanner = scanInProcess,
): Promise<PrepareOutcome> {
  const size = inputSize(input);
  if (size + otherBytes > DIFF_COMBINED_LIMIT) {
    return { ok: false, diagnostics: [combinedLimitDiagnostic(size + otherBytes)] };
  }
  return prepareImport(input, { delimiter: options.delimiter ?? 'auto', signal: options.signal }, scan);
}

/**
 * Imports one side as its relation ("left" or "right"), after prepareSide. A Parquet file may hold
 * at most what the combined limit leaves; that is read from its footer, before any record.
 */
export async function importSide(
  engine: QueryEngine,
  side: Side,
  input: InputFile,
  otherBytes: number,
  options: { signal?: AbortSignal; prepared?: PreparedImport } = {},
): Promise<ImportOutcome> {
  const room = DIFF_COMBINED_LIMIT - otherBytes;
  const parquetDataLimit = Math.min(PARQUET_DATA_LIMIT, room);
  const outcome = await importFile(engine, input, { relation: side, signal: options.signal, prepared: options.prepared, parquetDataLimit });
  if (!outcome.ok) {
    const overCombined = parquetDataLimit < PARQUET_DATA_LIMIT && outcome.diagnostics.some((d) => d.code === 'FILE_LIMIT' && /once uncompressed/.test(d.message));
    return overCombined ? { ok: false, diagnostics: [combinedLimitDiagnostic(null)] } : outcome;
  }
  const held = outcome.table.dataBytes ?? inputSize(input);
  if (held + otherBytes > DIFF_COMBINED_LIMIT) {
    await releaseTable(engine, outcome.table);
    return { ok: false, diagnostics: [combinedLimitDiagnostic(held + otherBytes)] };
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Visuals (#142): the diff's composition and the columns that drift.

/** Unchanged, changed, removed and added rows, in that order: every distinct key once. */
export function diffComposition(s: DiffSummary): { key: string; label: string; value: number }[] {
  return [
    { key: 'unchanged', label: 'Unchanged', value: s.unchanged },
    { key: 'changed', label: 'Changed', value: s.changed },
    { key: 'removed', label: 'Removed', value: s.removed },
    { key: 'added', label: 'Added', value: s.added },
  ];
}

export interface ColumnDrift {
  name: string;
  changed: number;
  /** Share of matched rows where the column differs, 0 to 1. */
  share: number;
}

/** Columns that differ in at least one matched row, most-changed share first (ties in column order). */
export function columnDrift(s: DiffSummary): ColumnDrift[] {
  const matched = s.changed + s.unchanged;
  if (!matched) return [];
  return s.columns
    .map((c, i) => ({ name: c.name, changed: c.changed, share: c.changed / matched, i }))
    .filter((c) => c.changed > 0)
    .sort((a, b) => b.changed - a.changed || a.i - b.i)
    .map(({ name, changed, share }) => ({ name, changed, share }));
}

/** A share as a percent: one decimal, never rounded to 0% or 100% when it is not exactly that. */
export function percent(share: number): string {
  if (share <= 0) return '0%';
  if (share >= 1) return '100%';
  const p = Math.round(share * 1000) / 10;
  return `${p === 0 ? '<0.1' : p === 100 ? '>99.9' : p.toLocaleString('en-US')}%`;
}
