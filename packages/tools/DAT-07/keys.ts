/**
 * DAT-07 · Keys shared with other tools (#11): how two files' columns are matched, how a key is
 * compared across them, the NULL rule, and the queries for repeated and NULL keys. DAT-07's diff
 * uses them, and so will DAT-18 (Join Checker), so both read keys the same way.
 *
 * Pure TypeScript with no DOM: the engine arrives as a QueryEngine (D-016). Every name in SQL goes
 * through quoteIdent.
 */
import type { QueryEngine } from '@dataopskit/core';
import { rowsSql, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { decimalParams, displayType, duckSql, quoteIdent, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { textSql } from '@dataopskit/engines/decimal-text';

/** Generous: the largest pair DAT-07 allows groups its keys in well under this. */
const KEY_QUERY_TIMEOUT_MS = 5 * 60_000;
const toNumber = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));

export type Side = 'left' | 'right';
export const SIDES: readonly Side[] = ['left', 'right'];

/** Duplicate keys listed per side when the diff is refused. */
export const DUPLICATE_EXAMPLES = 5;

/** 'equal': NULL matches NULL (in keys and values). 'distinct': a NULL never matches anything. */
export type NullMode = 'equal' | 'distinct';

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
 * - text: other different types; compared as their text (CAST AS VARCHAR, with decimals between
 *   -1 and 1 written with their zero: 0.25, never .25).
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
  /** The right file's name, when it differs from `name`: in case only from compareSchemas, or any name from pairColumns. */
  rightName?: string;
  /** Each side's type as DuckDB SQL, for writing its values as text (textSql). */
  sql: { left: string; right: string };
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
  return { name, left: l, right: r, comparison, numeric, scale, sql: { left: duckSql(left), right: duckSql(right) } };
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

/**
 * Pairs a left column with a right column as one key, as compareSchemas pairs a common column.
 * DAT-18 joins on columns whose names differ (orders.customer_id = customers.id).
 */
export function pairColumns(left: { name: string; type: TypeNode }, right: { name: string; type: TypeNode }): ColumnPair {
  const pair = pairOf(left.name, left.type, right.type);
  return right.name === left.name ? pair : { ...pair, rightName: right.name };
}

/** The right file's name for a common column (it may differ in case only). */
export function rightName(pair: ColumnPair): string {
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
// Joining on keys

/**
 * How a key's values are matched across the two files:
 * - stored: one type on both sides; matched as they are.
 * - integer: two integer types (INTEGER and BIGINT); matched as HUGEINT, exactly.
 * - text: any other pair of types; matched as their text (CAST AS VARCHAR), so 1 and 1.00 differ.
 *   A decimal between -1 and 1 is written with its zero (textSql), so DECIMAL(2,2) 0.25 matches
 *   DECIMAL(3,2) 0.25 and the text "0.25".
 */
export type KeyMatch = 'stored' | 'integer' | 'text';

export function keyMatch(pair: ColumnPair): KeyMatch {
  if (pair.comparison === 'same') return 'stored';
  const bothIntegers = pair.numeric && pair.comparison === 'exact' && pair.scale === 0 && !/DECIMAL/.test(pair.left + pair.right);
  return bothIntegers ? 'integer' : 'text';
}

/** Key expressions for one side. Different key types are matched as HUGEINT (both integer) or as text. */
export function keyExpr(pair: ColumnPair, alias: 'l' | 'r'): string {
  const col = `${alias}.${quoteIdent(alias === 'l' ? pair.name : rightName(pair))}`;
  const match = keyMatch(pair);
  if (match === 'stored') return col;
  return match === 'integer' ? `TRY_CAST(${col} AS HUGEINT)` : textSql(col, alias === 'l' ? pair.sql.left : pair.sql.right);
}

/**
 * The text of a key column's value, for examples and labels: `expr` is the column itself, or its
 * key expression. Stored keys keep their type, so a DECIMAL(2,2) is written 0.25, never .25.
 */
export function keyTextSql(pair: ColumnPair, side: Side, expr: string): string {
  return keyMatch(pair) === 'stored' ? textSql(expr, side === 'left' ? pair.sql.left : pair.sql.right) : `CAST(${expr} AS VARCHAR)`;
}

const EXACT_DISPLAY = /^(U?(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|DECIMAL\(\d+,\d+\))$/;
const displayScale = (type: string) => Number(/^DECIMAL\(\d+,(\d+)\)$/.exec(type)?.[1] ?? 0);

/**
 * True when matching a key as text is the same as matching it as a number: two integer or DECIMAL
 * types with the same number of decimal places, such as DECIMAL(2,2) and DECIMAL(3,2), or BIGINT
 * and DECIMAL(10,0). Each number then has one text, so the same number always matches.
 */
export function textMatchesNumbers(pair: ColumnPair): boolean {
  return EXACT_DISPLAY.test(pair.left) && EXACT_DISPLAY.test(pair.right) && displayScale(pair.left) === displayScale(pair.right);
}

const NUMERIC_DISPLAY = /^(U?(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|DECIMAL\(|NUMERIC\(|FLOAT|REAL|DOUBLE)/;

/** A key's name as people read it: "id", or "customer_id" = "id" when the two files name it differently. */
export function keyLabel(pair: ColumnPair): string {
  return pair.rightName && pair.rightName !== pair.name ? `"${pair.name}" = "${rightName(pair)}"` : `"${pair.name}"`;
}

/**
 * KEY_TYPE_MISMATCH (#5, #11): one warning per key whose two types are matched as text, which is
 * every pair of different types except two integer types. The same value written two ways then
 * doesn't match: BIGINT 1 against DECIMAL 1.00, the number 42 against the text "042". Two exact
 * numbers with the same scale get none: their text matches whenever their value does
 * (textMatchesNumbers). Shared, so DAT-07 and DAT-18 word it the same way.
 */
export function keyTypeDiagnostics(keys: readonly ColumnPair[]): DataDiagnostic[] {
  const out: DataDiagnostic[] = [];
  for (const k of keys) {
    if (keyMatch(k) !== 'text' || textMatchesNumbers(k)) continue;
    const leftNumber = NUMERIC_DISPLAY.test(k.left);
    const rightNumber = NUMERIC_DISPLAY.test(k.right);
    const types = `The key ${keyLabel(k)} is ${k.left} on the left and ${k.right} on the right`;
    let what: string;
    if (leftNumber && rightNumber) what = `${types}. Keys whose types differ are matched as their text here, so the same number written two ways, such as 1 and 1.00, does not match.`;
    else if (leftNumber || rightNumber) what = `${types}: a number against text. Keys whose types differ are matched as their text here, so 42 matches "42" but not "042", " 42" or "42.0".`;
    else what = `${types}. Keys whose types differ are matched as their text here, so values such as 2026-11-02 and 2026-11-02 00:00:00 do not match.`;
    out.push({
      level: 'warning',
      code: 'KEY_TYPE_MISMATCH',
      message: `${what} A database may convert one side and match them, so cast both columns to one type before you rely on the match.`,
    });
  }
  return out;
}

/**
 * The join condition: one equality per key, each between one side's expression and the other's,
 * so DuckDB runs a hash join. NULL = NULL matches with IS NOT DISTINCT FROM; NULL distinct uses =.
 */
export function joinCondition(keys: readonly ColumnPair[], nulls: NullMode): string {
  const op = nulls === 'equal' ? 'IS NOT DISTINCT FROM' : '=';
  return keys.map((k) => `${keyExpr(k, 'l')} ${op} ${keyExpr(k, 'r')}`).join(' AND ');
}

/** The two tables and the keys: what the key queries need. DAT-07's DiffPlan is one. */
export interface KeyPlan {
  left: Pick<ImportedTable, 'ordinal' | 'relation'>;
  right: Pick<ImportedTable, 'ordinal' | 'relation'>;
  keys: readonly ColumnPair[];
  nulls: NullMode;
}

// ---------------------------------------------------------------------------
// Repeated and NULL keys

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
export async function findDuplicateKeys(engine: QueryEngine, plan: KeyPlan, side: Side, signal?: AbortSignal): Promise<DuplicateKeys> {
  const table = side === 'left' ? plan.left : plan.right;
  const cols = plan.keys.map((k) => quoteIdent(side === 'left' ? k.name : rightName(k)));
  const where = plan.nulls === 'distinct' ? `WHERE ${cols.map((c) => `${c} IS NOT NULL`).join(' AND ')}` : '';
  const ord = quoteIdent(table.ordinal);
  const texts = plan.keys.map((k, i) => textSql(cols[i]!, side === 'left' ? k.sql.left : k.sql.right));
  const grouped = `SELECT ${texts.map((t, i) => `${t} AS k${i}`).join(', ')}, count(*) AS n, min(${ord}) AS f FROM ${rowsSql(table)} ${where} GROUP BY ${cols.join(', ')} HAVING count(*) > 1`;
  const totals = await engine.query(`SELECT count(*) AS groups, coalesce(sum(n), 0) AS rows FROM (${grouped})`, { maxRows: 1, timeoutMs: KEY_QUERY_TIMEOUT_MS, signal });
  const groups = toNumber(totals.rows[0]?.groups);
  if (groups === 0) return { side, groups: 0, rows: 0, examples: [] };
  const sample = await engine.query(`SELECT * FROM (${grouped}) ORDER BY f LIMIT ${DUPLICATE_EXAMPLES}`, {
    maxRows: DUPLICATE_EXAMPLES,
    timeoutMs: KEY_QUERY_TIMEOUT_MS,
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
export async function nullKeyRows(engine: QueryEngine, plan: KeyPlan, side: Side, signal?: AbortSignal): Promise<number> {
  const table = side === 'left' ? plan.left : plan.right;
  const cols = plan.keys.map((k) => quoteIdent(side === 'left' ? k.name : rightName(k)));
  const r = await engine.query(`SELECT count(*) AS n FROM ${rowsSql(table)} WHERE ${cols.map((c) => `${c} IS NULL`).join(' OR ')}`, {
    maxRows: 1,
    timeoutMs: KEY_QUERY_TIMEOUT_MS,
    signal,
  });
  return toNumber(r.rows[0]?.n);
}

export function keyText(key: ReadonlyArray<string | null>): string {
  return key.map((v) => (v === null ? 'NULL' : JSON.stringify(v))).join(', ');
}
