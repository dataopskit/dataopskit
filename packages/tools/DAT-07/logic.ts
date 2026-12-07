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
import { decimalParams, displayType, quoteIdent, sqlString, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { scanInProcess, type Scanner } from '@dataopskit/tool-dat-03/scan';

const MiB = 1024 * 1024;

export type Side = 'left' | 'right';
export const SIDES: readonly Side[] = ['left', 'right'];

/**
 * The most data the two files may hold together: CSV and JSON by file size, Parquet by its data
 * uncompressed. Both tables and the join's hash table share the engine's 1 GB of memory, so two
 * files each at their own limit don't fit. Measured in Node (same pinned DuckDB, 1 GB limit), two order-like CSVs of 8 columns: 384 MiB together imported to 511 MB of tables and compared in ~1 s; 448 MiB ran out of memory in the comparison. 256 MiB leaves a third spare. In Chrome, two 127 MiB CSVs loaded in 4.1 s and compared in 0.8 s.
 */
export const DIFF_COMBINED_LIMIT = 256 * MiB;

/** Rows shown in each preview (changed, removed, added). Downloads hold every differing row. */
export const DIFF_PREVIEW_ROWS = 50;
/** Duplicate keys listed per side when the diff is refused. */
export const DUPLICATE_EXAMPLES = 5;
/** The most key columns one diff may use. */
export const MAX_KEYS = 8;
/** Generous: the largest pair allowed compares in well under this. */
const DIFF_TIMEOUT_MS = 5 * 60_000;

/** The Limits box line for the combined limit (spec.md quotes it verbatim). */
export const DIFF_SIZE_LIMITS = `Each file follows Data Studio's limits (Parquet up to ${formatLimit(FILE_LIMITS.Parquet)}, CSV and JSON up to ${formatLimit(FILE_LIMITS.CSV)}), and the two together may hold up to ${formatLimit(DIFF_COMBINED_LIMIT)} of data: CSV and JSON by file size, Parquet by its data uncompressed. Both files and the comparison share the engine's 1 GB of memory, so a larger pair is refused before it is compared.`;

export type NullMode = 'equal' | 'distinct';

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
// Types and how a pair of columns is compared

const INTEGER_TYPES = new Set(['TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT', 'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT']);
const FLOAT_TYPES = new Set(['FLOAT', 'REAL', 'DOUBLE', 'DOUBLE PRECISION']);

type NumericClass = 'integer' | 'decimal' | 'float' | null;

function numericClass(type: TypeNode): NumericClass {
  if (type.kind !== 'scalar') return null;
  if (INTEGER_TYPES.has(type.name)) return 'integer';
  if (decimalParams(type)) return 'decimal';
  if (FLOAT_TYPES.has(type.name)) return 'float';
  return null;
}

const scaleOf = (type: TypeNode) => decimalParams(type)?.scale ?? 0;

/**
 * How a common column's values are compared:
 * - same: one type on both sides; compared as they are.
 * - exact: integer or DECIMAL on both sides, different types; compared as DECIMAL(38, s), exactly.
 * - double: a FLOAT or DOUBLE against another number; compared as DOUBLE (approximate).
 * - text: other different types; compared as their text (CAST AS VARCHAR).
 */
export type Comparison = 'same' | 'exact' | 'double' | 'text';

export interface ColumnPair {
  name: string;
  left: string;
  right: string;
  comparison: Comparison;
  /** Numeric on both sides: the tolerance applies. */
  numeric: boolean;
  /** For 'same' and 'exact' numeric columns: the scale both sides are cast to. */
  scale: number;
  /** The right file's name, when it differs from `name` in case only. */
  rightName?: string;
}

function pairOf(name: string, left: TypeNode, right: TypeNode): ColumnPair {
  const l = displayType(left);
  const r = displayType(right);
  const lc = numericClass(left);
  const rc = numericClass(right);
  const numeric = lc !== null && rc !== null;
  const scale = Math.max(scaleOf(left), scaleOf(right));
  let comparison: Comparison;
  if (l === r) comparison = 'same';
  else if (numeric && lc !== 'float' && rc !== 'float') comparison = 'exact';
  else if (numeric) comparison = 'double';
  else comparison = 'text';
  return { name, left: l, right: r, comparison, numeric, scale };
}

export interface SchemaColumn {
  name: string;
  type: string;
}

export interface SchemaDiff {
  /** Columns on both sides, in the left file's order. */
  common: ColumnPair[];
  /** Only in the left file: removed. */
  removed: SchemaColumn[];
  /** Only in the right file: added. */
  added: SchemaColumn[];
  /** Common columns whose type differs. */
  typeChanged: ColumnPair[];
}

/**
 * Matches columns by name, exactly. Two names that differ only in case are one column to DuckDB,
 * so they are matched too (the left name is shown).
 */
export function compareSchemas(left: Pick<ImportedTable, 'columns'>, right: Pick<ImportedTable, 'columns'>): SchemaDiff {
  const rightByName = new Map<string, { name: string; type: TypeNode }>();
  for (const c of right.columns) {
    if (!rightByName.has(c.name)) rightByName.set(c.name, c);
  }
  const rightByLower = new Map<string, { name: string; type: TypeNode }>();
  for (const c of right.columns) {
    const key = c.name.toLowerCase();
    if (!rightByLower.has(key)) rightByLower.set(key, c);
  }
  const used = new Set<string>();
  const common: ColumnPair[] = [];
  const removed: SchemaColumn[] = [];
  for (const c of left.columns) {
    const match = rightByName.get(c.name) ?? rightByLower.get(c.name.toLowerCase());
    if (match && !used.has(match.name)) {
      used.add(match.name);
      const pair = pairOf(c.name, c.type, match.type);
      common.push(match.name === c.name ? pair : { ...pair, rightName: match.name });
    } else removed.push({ name: c.name, type: displayType(c.type) });
  }
  const added = right.columns.filter((c) => !used.has(c.name)).map((c) => ({ name: c.name, type: displayType(c.type) }));
  return { common, removed, added, typeChanged: common.filter((c) => c.comparison !== 'same') };
}

/** The right file's name for a common column (it may differ in case only). */
function rightName(pair: ColumnPair): string {
  return pair.rightName ?? pair.name;
}

/**
 * Suggested keys: the first common column named like an identifier (id, *_id, *_key, key),
 * else the first common column. The person can always choose others.
 */
export function suggestKeys(schema: SchemaDiff): string[] {
  const named = schema.common.find((c) => /(^|_)(id|key)$/i.test(c.name) || /^(id|key)$/i.test(c.name));
  const first = named ?? schema.common[0];
  return first ? [first.name] : [];
}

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

/** Key expressions for one side. Different key types are matched as HUGEINT (both integer) or as text. */
function keyExpr(pair: ColumnPair, alias: 'l' | 'r'): string {
  const col = `${alias}.${quoteIdent(alias === 'l' ? pair.name : rightName(pair))}`;
  if (pair.comparison === 'same') return col;
  const bothIntegers = pair.numeric && pair.comparison === 'exact' && pair.scale === 0 && !/DECIMAL/.test(pair.left + pair.right);
  return bothIntegers ? `TRY_CAST(${col} AS HUGEINT)` : `CAST(${col} AS VARCHAR)`;
}

/**
 * The join condition: one equality per key, each between one side's expression and the other's,
 * so DuckDB runs a hash join. NULL = NULL matches with IS NOT DISTINCT FROM; NULL distinct uses =.
 */
function joinCondition(keys: readonly ColumnPair[], nulls: NullMode): string {
  const op = nulls === 'equal' ? 'IS NOT DISTINCT FROM' : '=';
  return keys.map((k) => `${keyExpr(k, 'l')} ${op} ${keyExpr(k, 'r')}`).join(' AND ');
}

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
  const exactScale = Math.min(38, Math.max(pair.scale, tolerance.abs?.scale ?? 0));
  const asDecimal = (x: string) => `CAST(${x} AS DECIMAL(38, ${exactScale}))`;
  let equal: string;
  switch (pair.comparison) {
    case 'same':
      equal = `(${l} IS NOT DISTINCT FROM ${r})`;
      break;
    case 'exact':
      // A value too large for DECIMAL(38, s) can't equal one that fits; two that don't fit are
      // integers and compare exactly as text.
      equal = `(CASE WHEN ${l} IS NULL OR ${r} IS NULL THEN ${l} IS NULL AND ${r} IS NULL ELSE coalesce(TRY(${asDecimal(l)} = ${asDecimal(r)}), CAST(${l} AS VARCHAR) = CAST(${r} AS VARCHAR)) END)`;
      break;
    case 'double':
      equal = `(CAST(${l} AS DOUBLE) IS NOT DISTINCT FROM CAST(${r} AS DOUBLE))`;
      break;
    case 'text':
      equal = `(CAST(${l} AS VARCHAR) IS NOT DISTINCT FROM CAST(${r} AS VARCHAR))`;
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
        : // Exact: DECIMAL arithmetic. A difference too large for DECIMAL(38, s) is outside any tolerance.
          `coalesce(TRY(abs(${asDecimal(l)} - ${asDecimal(r)}) <= CAST(${sqlString(tolerance.abs.value)} AS DECIMAL(38, ${exactScale}))), false)`,
    );
  }
  if (tolerance.rel) {
    within.push(`abs(${dbl(l)} - ${dbl(r)}) <= CAST(${sqlString(tolerance.rel)} AS DOUBLE) * greatest(abs(${dbl(l)}), abs(${dbl(r)}))`);
  }
  return `(${base} OR (${l} IS NOT NULL AND ${r} IS NOT NULL AND coalesce(${within.join(' OR ')}, false)))`;
}

/** Everything a diff query needs, from the two tables, the schema and the options. */
export interface DiffPlan {
  left: Pick<ImportedTable, 'ordinal' | 'relation'>;
  right: Pick<ImportedTable, 'ordinal' | 'relation'>;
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

export interface DuplicateKeys {
  side: Side;
  /** Distinct key values that occur more than once. */
  groups: number;
  /** Records holding one of them. */
  rows: number;
  /** Up to DUPLICATE_EXAMPLES of them, as text, with how often each occurs. */
  examples: Array<{ key: Array<string | null>; count: number }>;
}

/**
 * Key values that occur more than once on one side. Under NULL distinct, a key holding a NULL
 * never matches, so it can't multiply rows and isn't counted.
 */
export async function findDuplicateKeys(engine: QueryEngine, plan: DiffPlan, side: Side, signal?: AbortSignal): Promise<DuplicateKeys> {
  const table = side === 'left' ? plan.left : plan.right;
  const cols = plan.keys.map((k) => quoteIdent(side === 'left' ? k.name : rightName(k)));
  const where = plan.nulls === 'distinct' ? `WHERE ${cols.map((c) => `${c} IS NOT NULL`).join(' AND ')}` : '';
  const ord = quoteIdent(table.ordinal);
  const grouped = `SELECT ${cols.map((c, i) => `CAST(${c} AS VARCHAR) AS k${i}`).join(', ')}, count(*) AS n, min(${ord}) AS f FROM ${rowsSql(table)} ${where} GROUP BY ${cols.join(', ')} HAVING count(*) > 1`;
  const totals = await engine.query(`SELECT count(*) AS groups, coalesce(sum(n), 0) AS rows FROM (${grouped})`, { maxRows: 1, timeoutMs: DIFF_TIMEOUT_MS, signal });
  const groups = toNumber(totals.rows[0]?.groups);
  if (groups === 0) return { side, groups: 0, rows: 0, examples: [] };
  const sample = await engine.query(`SELECT * FROM (${grouped}) ORDER BY f LIMIT ${DUPLICATE_EXAMPLES}`, {
    maxRows: DUPLICATE_EXAMPLES,
    timeoutMs: DIFF_TIMEOUT_MS,
    signal,
  });
  return {
    side,
    groups,
    rows: toNumber(totals.rows[0]?.rows),
    examples: sample.rows.map((row) => ({
      key: cols.map((_, i) => (row[`k${i}`] == null ? null : String(row[`k${i}`]))),
      count: toNumber(row.n),
    })),
  };
}

/** Rows whose key holds a NULL, per side: they never match under NULL distinct. */
async function nullKeyRows(engine: QueryEngine, plan: DiffPlan, side: Side, signal?: AbortSignal): Promise<number> {
  const table = side === 'left' ? plan.left : plan.right;
  const cols = plan.keys.map((k) => quoteIdent(side === 'left' ? k.name : rightName(k)));
  const r = await engine.query(`SELECT count(*) AS n FROM ${rowsSql(table)} WHERE ${cols.map((c) => `${c} IS NULL`).join(' OR ')}`, {
    maxRows: 1,
    timeoutMs: DIFF_TIMEOUT_MS,
    signal,
  });
  return toNumber(r.rows[0]?.n);
}

function keyText(key: ReadonlyArray<string | null>): string {
  return key.map((v) => (v === null ? 'NULL' : JSON.stringify(v))).join(', ');
}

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
    `The key ${keys.length === 1 ? 'column' : 'columns'} ${named} ${keys.length === 1 ? "doesn't" : "don't"} identify one record: ${parts.join(', and ')}. Nothing was compared, because a join on a repeated key would multiply rows. Add key columns until each key is unique, or remove the duplicates first.`,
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
  const same = plan.compared.map((c) => sameExpr(c, plan.nulls, plan.tolerance));
  const matched = `${ordOf('l', plan.left)} IS NOT NULL AND ${ordOf('r', plan.right)} IS NOT NULL`;
  const anyChanged = same.length > 0 ? same.map((s) => `NOT ${s}`).join(' OR ') : 'false';
  const select = [
    `count(*) FILTER (WHERE ${ordOf('r', plan.right)} IS NULL) AS removed`,
    `count(*) FILTER (WHERE ${ordOf('l', plan.left)} IS NULL) AS added`,
    `count(*) FILTER (WHERE ${matched} AND (${anyChanged})) AS changed`,
    `count(*) FILTER (WHERE ${matched}) AS matched`,
    ...same.map((s, i) => `count(*) FILTER (WHERE ${matched} AND NOT ${s}) AS c${i}`),
  ];
  const result = await engine.query(`SELECT ${select.join(', ')} FROM ${fromJoin(plan)}`, { maxRows: 1, timeoutMs: DIFF_TIMEOUT_MS, signal });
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
  columns: string[];
  rows: unknown[][];
  /** Changed rows only: per row, per column, whether that column differs (keys are never marked). */
  changed?: boolean[][];
  /** Changed rows only: per column, the left and right values when they differ. */
  before?: unknown[][];
  /** Keys come first: how many of `columns` are keys. */
  keyCount: number;
}

const cell = (v: unknown): unknown => (v === undefined ? null : v);

/** The first DIFF_PREVIEW_ROWS rows only in one file, in that file's order, with every column. */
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
  const ordered = [...keyNames, ...rest];
  const select = ordered.map((c, i) => `${alias}.${quoteIdent(c)} AS v${i}`).join(', ');
  const result = await engine.query(`SELECT ${select} FROM ${fromJoin(plan)} WHERE ${other} IS NULL ORDER BY ${own} LIMIT ${limit}`, {
    maxRows: limit,
    timeoutMs: DIFF_TIMEOUT_MS,
    signal,
  });
  return {
    columns: side === 'left' ? ordered : ordered.map((c) => plan.keys.find((k) => rightName(k) === c)?.name ?? c),
    rows: result.rows.map((row) => ordered.map((_, i) => cell(row[`v${i}`]))),
    keyCount: keyNames.length,
  };
}

/**
 * The first DIFF_PREVIEW_ROWS changed rows, in the left file's order: the keys, then each
 * compared column that differs in at least one changed row. `rows` holds the right (new) values,
 * `before` the left (old) ones, and `changed` marks the cells that differ.
 */
export async function previewChanged(
  engine: QueryEngine,
  plan: DiffPlan,
  summary: Pick<DiffSummary, 'columns'>,
  limit = DIFF_PREVIEW_ROWS,
  signal?: AbortSignal,
): Promise<PreviewTable> {
  const shown = plan.compared.filter((_, i) => (summary.columns[i]?.changed ?? 0) > 0);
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
    columns: [...keys, ...shown.map((c) => c.name)],
    rows: result.rows.map((row) => [...keys.map((_, i) => cell(row[`k${i}`])), ...shown.map((_, i) => cell(row[`b${i}`]))]),
    before: result.rows.map((row) => [...keys.map((_, i) => cell(row[`k${i}`])), ...shown.map((_, i) => cell(row[`a${i}`]))]),
    changed: result.rows.map((row) => [...keys.map(() => false), ...shown.map((_, i) => row[`d${i}`] === true)]),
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
  const unique = uniqueNames(names);
  const status = quoteIdent(unique[0]!);
  const projected = exprs.map((e, i) => `${e} AS ${quoteIdent(unique[i]!)}`).join(', ');
  const ords = `${ordOf('l', plan.left)} AS "__dok_l", ${ordOf('r', plan.right)} AS "__dok_r"`;
  return `SELECT * EXCLUDE ("__dok_l", "__dok_r") FROM (SELECT ${projected}, ${ords} FROM ${fromJoin(plan)}) WHERE ${status} <> 'unchanged' ORDER BY "__dok_l" NULLS LAST, "__dok_r"`;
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

/** Notes on how columns were compared, for the result. */
export function comparisonNotes(schema: SchemaDiff, keys: readonly string[]): DataDiagnostic[] {
  const out: DataDiagnostic[] = [];
  const keySet = new Set(keys);
  for (const c of schema.typeChanged) {
    const what = keySet.has(c.name) ? 'key' : 'column';
    if (c.comparison === 'text') {
      out.push(warning('COMPARED_AS_TEXT', `The ${what} "${c.name}" is ${c.left} on the left and ${c.right} on the right, so its values are compared as text.`));
    } else if (c.comparison === 'double') {
      out.push(info('COMPARED_AS_DOUBLE', `The ${what} "${c.name}" is ${c.left} on the left and ${c.right} on the right, so its values are compared as DOUBLE (about 15 significant digits).`));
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

  const notes = comparisonNotes(schema, options.keys);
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
