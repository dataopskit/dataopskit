/**
 * DAT-18 · Join Checker (#11): what a join between two local files would do, without running it.
 *
 * Two files are imported with DAT-03's contract as the relations "left" and "right", as in DAT-07.
 * Keys are read with DAT-07's shared rules (keys.ts): how a pair of columns is matched, the NULL
 * rule, repeated keys and NULL keys. Then:
 *
 * 1. Each side's keys are grouped once into a small table: one row per distinct key, with how many
 *    records hold it. Its size is the number of distinct keys, never the join's.
 * 2. The two groupings are joined on the key. Each key appears at most once per side, so this is
 *    at most (left keys + right keys) rows, however much the real join would fan out.
 * 3. Every count follows from that: INNER = Σ left × right over matched keys; LEFT adds the left
 *    records with no match, RIGHT the right ones, FULL OUTER both. Sums are HUGEINT in DuckDB and
 *    BigInt here, never a JavaScript number, so counts past 2^53 stay exact.
 *
 * Pure TypeScript with no DOM: the engine arrives as a QueryEngine (D-016). Every name in SQL goes
 * through quoteIdent; key values only ever reach SQL as columns, never as literals.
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
  releaseTable,
  rowsSql,
  type DataDiagnostic,
  type ImportedTable,
  type ImportOutcome,
  type InputFile,
  type PreparedImport,
  type PrepareOutcome,
} from '@dataopskit/tool-dat-03/logic';
import { quoteIdent } from '@dataopskit/tool-dat-03/types';
import { scanInProcess, type Scanner } from '@dataopskit/tool-dat-03/scan';
import { textSql } from '@dataopskit/engines/decimal-text';
import {
  compareSchemas,
  findDuplicateKeys,
  keyExpr,
  keyLabel,
  keyMatch,
  keyTypeDiagnostics,
  nullKeyRows,
  pairColumns,
  rightName,
  suggestKeys,
  type ColumnPair,
  type DuplicateKeys,
  type KeyPlan,
  type NullMode,
  type Side,
} from '@dataopskit/tool-dat-07/keys';

export type { ColumnPair, DuplicateKeys, NullMode, Side } from '@dataopskit/tool-dat-07/keys';
export { keyText } from '@dataopskit/tool-dat-07/keys';

const MiB = 1024 * 1024;

/**
 * The most data the two files may hold together, as in DAT-07 (whose measurement this reuses):
 * both tables share the engine's 1 GB of memory. The key groupings are far smaller than the join
 * DAT-07 runs, so this is conservative here.
 */
export const JOIN_COMBINED_LIMIT = 256 * MiB;
/** The most key columns one check may use. */
export const MAX_KEYS = 8;
/** Keys listed in "Repeated keys". */
export const TOP_FANOUT = 10;
/** Unmatched keys listed per side. */
export const ORPHAN_EXAMPLES = 10;
/** Examples listed per hygiene finding. */
export const HYGIENE_EXAMPLES = 3;
/** Generous: the largest pair allowed groups its keys in well under this. */
const QUERY_TIMEOUT_MS = 5 * 60_000;

/** The Limits box line for the combined limit. */
export const JOIN_SIZE_LIMITS = `Each file has a size limit (Parquet up to ${formatLimit(FILE_LIMITS.Parquet)}, CSV and JSON up to ${formatLimit(FILE_LIMITS.CSV)}), and the two together may hold up to ${formatLimit(JOIN_COMBINED_LIMIT)} of data: CSV and JSON by file size, Parquet by its data uncompressed. A larger pair is refused before it is read.`;

/** One key: a column of the left file matched to a column of the right file. */
export interface KeyChoice {
  left: string;
  right: string;
}

export interface JoinOptions {
  keys: readonly KeyChoice[];
  /** 'distinct' (SQL =, the default): a NULL key never matches. 'equal': NULL matches NULL (IS NOT DISTINCT FROM). */
  nulls: NullMode;
}

export const DEFAULT_OPTIONS: JoinOptions = { keys: [], nulls: 'distinct' };

const error = (code: string, message: string): DataDiagnostic => ({ level: 'error', code, message });
const warning = (code: string, message: string): DataDiagnostic => ({ level: 'warning', code, message });
const count = (n: number | bigint) => n.toLocaleString('en-US');
const plural = (n: number | bigint, word: string, many = `${word}s`) => `${count(n)} ${n === 1 || n === 1n ? word : many}`;
const toNumber = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));
/** HUGEINT sums arrive as text (the queries cast them), so they never pass through a JS number. */
const toBigInt = (v: unknown): bigint => (v == null ? 0n : BigInt(String(v)));

// ---------------------------------------------------------------------------
// Options

/**
 * Suggested keys: DAT-07's rule (a shared column named like an identifier, else the first shared
 * column). Leave unrelated columns unpaired. The person can always choose others.
 */
export function suggestKeyChoices(left: Pick<ImportedTable, 'columns'>, right: Pick<ImportedTable, 'columns'>): KeyChoice[] {
  const schema = compareSchemas(left, right);
  const [name] = suggestKeys(schema);
  const pair = schema.common.find((c) => c.name === name);
  return pair ? [{ left: pair.name, right: rightName(pair) }] : [];
}

/** Checks the options against the two files' columns, before any query. */
export function checkOptions(left: Pick<ImportedTable, 'columns'>, right: Pick<ImportedTable, 'columns'>, options: JoinOptions): DataDiagnostic[] {
  const out: DataDiagnostic[] = [];
  if (options.keys.length === 0) out.push(error('NO_KEY', 'Choose at least one key: a column of the left file and the column of the right file it joins to.'));
  if (options.keys.length > MAX_KEYS) out.push(error('NO_KEY', `Choose at most ${MAX_KEYS} key columns.`));
  const seen = new Set<string>();
  for (const k of options.keys) {
    const id = JSON.stringify([k.left, k.right]);
    if (seen.has(id)) out.push(error('NO_KEY', `The key "${k.left}" = "${k.right}" is chosen twice.`));
    seen.add(id);
  }
  const leftNames = new Set(left.columns.map((c) => c.name));
  const rightNames = new Set(right.columns.map((c) => c.name));
  for (const k of options.keys) {
    if (!leftNames.has(k.left)) out.push(error('KEY_MISSING', `The left file has no column "${k.left}".`));
    if (!rightNames.has(k.right)) out.push(error('KEY_MISSING', `The right file has no column "${k.right}".`));
  }
  if (options.nulls !== 'equal' && options.nulls !== 'distinct') out.push(error('BAD_OPTION', 'Choose how NULL keys match.'));
  return out;
}

/** The key plan for keys.ts's queries: each chosen pair of columns, typed as keys.ts pairs them. */
export function planJoin(left: ImportedTable, right: ImportedTable, options: JoinOptions): KeyPlan & { keys: ColumnPair[] } {
  const byName = (table: ImportedTable, name: string) => table.columns.find((c) => c.name === name)!;
  const keys = options.keys.map((k) => pairColumns(byName(left, k.left), byName(right, k.right)));
  return { left, right, keys, nulls: options.nulls };
}

// ---------------------------------------------------------------------------
// SQL: the key groupings and their join

/** Work tables, dropped after each check. Names start with __dok_ like DAT-03's own. */
export const WORK_TABLES = {
  left: quoteIdent('__dok_join_left'),
  right: quoteIdent('__dok_join_right'),
  pairs: quoteIdent('__dok_join_pairs'),
} as const;

const kCols = (plan: Pick<KeyPlan, 'keys'>, prefix = 'k') => plan.keys.map((_, i) => `${prefix}${i}`);

/**
 * One side's keys, grouped: k0…kn as keys.ts matches them (keyExpr), n the records holding the key,
 * and f the first of them in file order.
 */
export function groupSql(plan: KeyPlan, side: Side): string {
  const table = side === 'left' ? plan.left : plan.right;
  const alias = side === 'left' ? 'l' : 'r';
  const exprs = plan.keys.map((k) => keyExpr(k, alias));
  const ks = kCols(plan);
  const ord = `${alias}.${quoteIdent(table.ordinal)}`;
  return `SELECT ${exprs.map((e, i) => `${e} AS ${ks[i]}`).join(', ')}, count(*) AS n, min(${ord}) AS f FROM ${rowsSql(table)} AS ${alias} GROUP BY ${exprs.join(', ')}`;
}

/**
 * The two groupings joined on the key under the NULL rule: one row per key and side. A key on
 * both sides has ln and rn; a key on one side only has NULL for the other's count.
 */
export function pairsSql(plan: KeyPlan, groups: { left: string; right: string } = WORK_TABLES): string {
  const op = plan.nulls === 'equal' ? 'IS NOT DISTINCT FROM' : '=';
  const ks = kCols(plan);
  const on = ks.map((k) => `l.${k} ${op} r.${k}`).join(' AND ');
  const select = [
    ...ks.map((k) => `l.${k} AS l${k}`),
    ...ks.map((k) => `r.${k} AS r${k}`),
    'l.n AS ln',
    'r.n AS rn',
    'l.f AS lf',
    'r.f AS rf',
  ];
  return `SELECT ${select.join(', ')} FROM ${groups.left} AS l FULL OUTER JOIN ${groups.right} AS r ON ${on}`;
}

const MATCHED = 'ln IS NOT NULL AND rn IS NOT NULL';
/** ln × rn without BIGINT overflow: two counts near 2^32 already pass 2^63. */
const PRODUCT = 'CAST(ln AS HUGEINT) * rn';
const asText = (sql: string) => `CAST(${sql} AS VARCHAR)`;

/**
 * The type of a key in one side's grouping (k0…kn): the column's own when both sides share it,
 * HUGEINT for two integer types, else VARCHAR (keyExpr already wrote it as text).
 */
function groupType(key: ColumnPair, side: Side): string {
  const match = keyMatch(key);
  if (match === 'stored') return side === 'left' ? key.sql.left : key.sql.right;
  return match === 'integer' ? 'HUGEINT' : 'VARCHAR';
}

/** One side's grouped key column as text: a stored DECIMAL(2,2) key is 0.25, never .25. */
const keyAsText = (key: ColumnPair, side: Side, expr: string) => textSql(expr, groupType(key, side));

/** The counts every join type follows from, read from the pairs table. Sums come back as text. */
export function countsSql(pairs: string = WORK_TABLES.pairs): string {
  return `SELECT ${[
    `${asText(`coalesce(sum(${PRODUCT}) FILTER (WHERE ${MATCHED}), 0)`)} AS inner_rows`,
    `${asText(`coalesce(sum(CAST(ln AS HUGEINT)) FILTER (WHERE rn IS NULL), 0)`)} AS left_orphan_rows`,
    `${asText(`coalesce(sum(CAST(rn AS HUGEINT)) FILTER (WHERE ln IS NULL), 0)`)} AS right_orphan_rows`,
    'count(*) FILTER (WHERE rn IS NULL) AS left_orphan_keys',
    'count(*) FILTER (WHERE ln IS NULL) AS right_orphan_keys',
    `count(*) FILTER (WHERE ${MATCHED}) AS matched_keys`,
    `count(*) FILTER (WHERE ${MATCHED} AND (ln > 1 OR rn > 1)) AS fanout_keys`,
    `count(*) FILTER (WHERE ${MATCHED} AND ln > 1 AND rn > 1) AS many_to_many_keys`,
  ].join(', ')} FROM ${pairs}`;
}

/** Distinct keys and the most records one key holds, from one side's grouping. */
function sideSql(groups: string): string {
  return `SELECT count(*) AS keys, coalesce(max(n), 0) AS max_n FROM ${groups}`;
}

// ---------------------------------------------------------------------------
// Hygiene: keys that would match if compared more loosely

export type HygieneCheck = 'whitespace' | 'case' | 'leading-zeros';

export const HYGIENE_CHECKS: readonly HygieneCheck[] = ['whitespace', 'case', 'leading-zeros'];

export const HYGIENE_LABELS: Record<HygieneCheck, string> = {
  whitespace: 'Leading or trailing whitespace',
  case: 'Case-only difference',
  'leading-zeros': 'Leading zeros',
};

/** The loose form of one key part, as text. `type` is the part's DuckDB type (textSql writes it). */
export function normalizeSql(check: HygieneCheck, expr: string, type = 'VARCHAR'): string {
  const text = textSql(expr, type);
  switch (check) {
    case 'whitespace':
      return `regexp_replace(${text}, '^\\s+|\\s+$', '', 'g')`;
    case 'case':
      return `lower(${text})`;
    case 'leading-zeros':
      // "007" → "7", "000" → "0"; "0.5" and "A07" stay as they are.
      return `regexp_replace(${text}, '^0+([0-9])', '\\1')`;
  }
}

/**
 * Unmatched keys on one side that would match the other side's keys under a looser comparison.
 * The other side is grouped by its loose form first, so each unmatched key meets at most one row.
 */
export function hygieneSql(plan: KeyPlan, check: HygieneCheck, side: Side, mode: 'totals' | 'examples', tables = WORK_TABLES): string {
  const own = side === 'left' ? 'l' : 'r';
  const other = side === 'left' ? tables.right : tables.left;
  const otherSide: Side = side === 'left' ? 'right' : 'left';
  const ks = kCols(plan);
  const ownType = (i: number) => groupType(plan.keys[i]!, side);
  const otherType = (i: number) => groupType(plan.keys[i]!, otherSide);
  const op = plan.nulls === 'equal' ? 'IS NOT DISTINCT FROM' : '=';
  const orphans = `SELECT ${ks.map((k) => `${own}${k} AS ${k}`).join(', ')}, ${own}n AS n, ${own}f AS f FROM ${tables.pairs} WHERE ${side === 'left' ? 'rn' : 'ln'} IS NULL`;
  const loose = `SELECT ${ks.map((k, i) => `${normalizeSql(check, k, otherType(i))} AS m${i}`).join(', ')}, arg_min([${ks.map((k, i) => textSql(k, otherType(i))).join(', ')}], f) AS ex FROM ${other} GROUP BY ALL`;
  const on = ks.map((k, i) => `${normalizeSql(check, `o.${k}`, ownType(i))} ${op} x.m${i}`).join(' AND ');
  const from = `FROM (${orphans}) AS o JOIN (${loose}) AS x ON ${on}`;
  if (mode === 'totals') return `SELECT count(*) AS keys, coalesce(sum(o.n), 0) AS rows ${from}`;
  return `SELECT [${ks.map((k, i) => textSql(`o.${k}`, ownType(i))).join(', ')}] AS key, x.ex AS other ${from} ORDER BY o.f LIMIT ${HYGIENE_EXAMPLES}`;
}

// ---------------------------------------------------------------------------
// The report

export type Cardinality = '1:1' | '1:N' | 'N:1' | 'N:M';

/** left:right, from whether each side repeats a key that can match (keys.ts's duplicate rule). */
export function cardinalityOf(leftRepeats: boolean, rightRepeats: boolean): Cardinality {
  if (leftRepeats && rightRepeats) return 'N:M';
  if (leftRepeats) return 'N:1';
  if (rightRepeats) return '1:N';
  return '1:1';
}

export interface JoinCounts {
  inner: bigint;
  left: bigint;
  right: bigint;
  full: bigint;
}

/** Every join type's row count, from the matched product and each side's unmatched records. */
export function projectCounts(innerRows: bigint, leftOrphanRows: bigint, rightOrphanRows: bigint): JoinCounts {
  return {
    inner: innerRows,
    left: innerRows + leftOrphanRows,
    right: innerRows + rightOrphanRows,
    full: innerRows + leftOrphanRows + rightOrphanRows,
  };
}

export type KeyValue = Array<string | null>;

export interface SideReport {
  rows: number;
  /** Distinct key values, a NULL-holding key included. */
  distinctKeys: number;
  /** The most records that hold one key value. */
  maxPerKey: number;
  /** Records whose key holds a NULL. */
  nullKeyRows: number;
  /** Key values that repeat (keys.ts's rule: under NULL never matches, NULL keys don't count). */
  duplicates: DuplicateKeys;
  /** Key values, and the records holding them, with no match on the other side (NULL keys included under SQL =). */
  orphanKeys: number;
  orphanRows: number;
  /** The first ORPHAN_EXAMPLES unmatched keys, in file order. */
  orphans: Array<{ key: KeyValue; count: number }>;
}

export interface FanoutKey {
  key: KeyValue;
  left: number;
  right: number;
  /** left × right: all joined rows for this matched key. */
  rows: bigint;
}

export interface HygieneFinding {
  check: HygieneCheck;
  /** The side whose unmatched keys would match. */
  side: Side;
  keys: number;
  rows: number;
  /** Up to HYGIENE_EXAMPLES: this side's key and the other side's key it would match. */
  examples: Array<{ key: KeyValue; other: KeyValue }>;
}

export interface JoinReport {
  options: JoinOptions;
  /** The keys as keys.ts paired them, with their types. */
  keys: ColumnPair[];
  cardinality: Cardinality;
  counts: JoinCounts;
  sides: Record<Side, SideReport>;
  /** Keys present on both sides. */
  matchedKeys: number;
  /** Matched keys held by more than one record on either side. */
  fanoutKeys: number;
  /** Matched keys repeated on both sides: the many-to-many part. */
  manyToManyKeys: number;
  /** Repeated matched keys ranked by extra LEFT JOIN rows, then first left occurrence. */
  fanout: FanoutKey[];
  /** Checks that found unmatched keys that would match more loosely. Empty when none did. */
  hygiene: HygieneFinding[];
  /** KEY_TYPE_MISMATCH and NULL_KEYS notes. */
  diagnostics: DataDiagnostic[];
}

export type JoinOutcome = { ok: true; report: JoinReport } | { ok: false; diagnostics: DataDiagnostic[] };

const keyValue = (v: unknown): KeyValue => (Array.isArray(v) ? v.map((x) => (x == null ? null : String(x))) : []);

async function dropWork(engine: QueryEngine): Promise<void> {
  for (const t of Object.values(WORK_TABLES)) {
    try {
      await engine.query(`DROP TABLE IF EXISTS ${t}`);
    } catch {
      // The engine may have restarted; the tables are gone then.
    }
  }
}

/**
 * Checks the join between two imported tables: the options, then keys.ts's duplicate and NULL
 * queries, then the groupings, the counts, the fan-out, the unmatched keys and the hygiene checks.
 * Nothing here joins the files' records: only their grouped keys.
 */
export async function checkJoin(engine: QueryEngine, left: ImportedTable, right: ImportedTable, options: JoinOptions, signal?: AbortSignal): Promise<JoinOutcome> {
  const problems = checkOptions(left, right, options);
  if (problems.length > 0) return { ok: false, diagnostics: problems };
  const plan = planJoin(left, right, options);
  const q = (sql: string, maxRows = 1) => engine.query(sql, { maxRows, timeoutMs: QUERY_TIMEOUT_MS, signal });
  const ks = kCols(plan);

  try {
    await q(`CREATE OR REPLACE TABLE ${WORK_TABLES.left} AS ${groupSql(plan, 'left')}`);
    await q(`CREATE OR REPLACE TABLE ${WORK_TABLES.right} AS ${groupSql(plan, 'right')}`);
    await q(`CREATE OR REPLACE TABLE ${WORK_TABLES.pairs} AS ${pairsSql(plan)}`);

    const c = (await q(countsSql())).rows[0] ?? {};
    const counts = projectCounts(toBigInt(c.inner_rows), toBigInt(c.left_orphan_rows), toBigInt(c.right_orphan_rows));

    const sides = {} as Record<Side, SideReport>;
    for (const side of ['left', 'right'] as const) {
      const table = side === 'left' ? left : right;
      const s = (await q(sideSql(WORK_TABLES[side]))).rows[0] ?? {};
      const p = side === 'left' ? 'l' : 'r';
      const otherCount = side === 'left' ? 'rn' : 'ln';
      const orphanRows = await q(
        `SELECT [${ks.map((k, i) => keyAsText(plan.keys[i]!, side, `${p}${k}`)).join(', ')}] AS key, ${p}n AS n FROM ${WORK_TABLES.pairs} WHERE ${otherCount} IS NULL ORDER BY ${p}f LIMIT ${ORPHAN_EXAMPLES}`,
        ORPHAN_EXAMPLES,
      );
      sides[side] = {
        rows: table.rowCount,
        distinctKeys: toNumber(s.keys),
        maxPerKey: toNumber(s.max_n),
        nullKeyRows: await nullKeyRows(engine, plan, side, signal),
        duplicates: await findDuplicateKeys(engine, plan, side, signal),
        orphanKeys: toNumber(side === 'left' ? c.left_orphan_keys : c.right_orphan_keys),
        orphanRows: Number(toBigInt(side === 'left' ? c.left_orphan_rows : c.right_orphan_rows)),
        orphans: orphanRows.rows.map((row) => ({ key: keyValue(row.key), count: toNumber(row.n) })),
      };
    }

    // Each matched left record already contributes one row. Rank the surplus before LIMIT.
    const fan = await q(
      `SELECT [${ks.map((k, i) => keyAsText(plan.keys[i]!, 'left', `l${k}`)).join(', ')}] AS key, ln, rn, ${asText(PRODUCT)} AS out FROM ${WORK_TABLES.pairs} WHERE ${MATCHED} AND (ln > 1 OR rn > 1) ORDER BY ${PRODUCT} - ln DESC, lf LIMIT ${TOP_FANOUT}`,
      TOP_FANOUT,
    );
    const fanout = fan.rows.map((row) => ({ key: keyValue(row.key), left: toNumber(row.ln), right: toNumber(row.rn), rows: toBigInt(row.out) }));

    const hygiene: HygieneFinding[] = [];
    for (const check of HYGIENE_CHECKS) {
      for (const side of ['left', 'right'] as const) {
        if (sides[side].orphanKeys === 0) continue;
        const t = (await q(hygieneSql(plan, check, side, 'totals'))).rows[0] ?? {};
        const keys = toNumber(t.keys);
        if (keys === 0) continue;
        const ex = await q(hygieneSql(plan, check, side, 'examples'), HYGIENE_EXAMPLES);
        hygiene.push({
          check,
          side,
          keys,
          rows: toNumber(t.rows),
          examples: ex.rows.map((row) => ({ key: keyValue(row.key), other: keyValue(row.other) })),
        });
      }
    }

    const diagnostics = keyTypeDiagnostics(plan.keys);
    const nulls = sides.left.nullKeyRows + sides.right.nullKeyRows;
    if (nulls > 0) {
      diagnostics.push(
        warning(
          'NULL_KEYS',
          options.nulls === 'distinct'
            ? `${plural(sides.left.nullKeyRows, 'left record')} and ${plural(sides.right.nullKeyRows, 'right record')} have a NULL key. As in SQL, a NULL key never matches, so they count as unmatched: they appear in LEFT, RIGHT and FULL OUTER joins with NULLs from the other side.`
            : `${plural(sides.left.nullKeyRows, 'left record')} and ${plural(sides.right.nullKeyRows, 'right record')} have a NULL key. With NULL matching NULL, every left NULL key pairs with every right one, as IS NOT DISTINCT FROM does.`,
        ),
      );
    }

    return {
      ok: true,
      report: {
        options: { keys: options.keys.map((k) => ({ ...k })), nulls: options.nulls },
        keys: plan.keys,
        cardinality: cardinalityOf(sides.left.duplicates.groups > 0, sides.right.duplicates.groups > 0),
        counts,
        sides,
        matchedKeys: toNumber(c.matched_keys),
        fanoutKeys: toNumber(c.fanout_keys),
        manyToManyKeys: toNumber(c.many_to_many_keys),
        fanout,
        hygiene,
        diagnostics,
      },
    };
  } finally {
    await dropWork(engine);
  }
}

// ---------------------------------------------------------------------------
// Wording shared by the page and the tests

export const CARDINALITY_TEXT: Record<Cardinality, string> = {
  '1:1': 'one to one: no key repeats on either side',
  '1:N': 'one to many: keys repeat on the right only',
  'N:1': 'many to one: keys repeat on the left only',
  'N:M': 'many to many: keys repeat on both sides',
};

/** "+40 rows" or "same as the 1,200 left records": how a join's output compares with one side's records. */
export function growth(rows: bigint, base: number, side: Side): string {
  const delta = rows - BigInt(base);
  if (delta === 0n) return `same as the ${plural(base, `${side} record`)}`;
  return `${delta > 0n ? '+' : '−'}${plural(delta > 0n ? delta : -delta, 'row')} vs ${plural(base, `${side} record`)}`;
}

export function extraLeftRows(key: FanoutKey): bigint {
  return key.rows - BigInt(key.left);
}

/** Keep exact counts alongside a rounded comparison. Only matched right repeats can grow a LEFT JOIN. */
export function leftJoinSummary(rows: bigint, base: number): string {
  const input = BigInt(base);
  const extra = rows - input;
  if (input === 0n) return 'LEFT JOIN returns 0 rows because the left file is empty.';
  if (extra === 0n) return `LEFT JOIN keeps all ${plural(base, 'row')}. No key adds extra rows.`;
  const decimal = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });
  let scale: string;
  if (rows >= 2n * input) scale = `${decimal(Number(rows) / base)}× the original count`;
  else if (extra * 1000n < input) scale = 'less than 0.1% more';
  else scale = `+${decimal(Number(extra) * 100 / base)}%`;
  return `LEFT JOIN turns ${plural(base, 'left record')} into ${plural(rows, 'row')} (+${plural(extra, 'extra row')}, ${scale}).`;
}

/** The keys as text, for a sentence. */
export function keysText(keys: readonly ColumnPair[]): string {
  return keys.map(keyLabel).join(', ');
}

// ---------------------------------------------------------------------------
// Importing the two files (as DAT-07 does, with this tool's combined limit and wording)

/** The FILE_LIMIT diagnostic when the two files together hold too much. */
export function combinedLimitDiagnostic(total: number | null): DataDiagnostic {
  const size = total === null ? `more than ${formatLimit(JOIN_COMBINED_LIMIT)}` : formatSize(total);
  return error(
    'FILE_LIMIT',
    `The two files together hold ${size} of data. Join Checker reads up to ${formatLimit(JOIN_COMBINED_LIMIT)} in all (CSV and JSON by file size, Parquet by its data uncompressed), because both files share the engine's memory. Nothing was checked. Check a sample or a partition of each file.`,
  );
}

/** The checks before the engine for one side: the combined limit by file size, then DAT-03's own. */
export async function prepareSide(
  input: InputFile,
  otherBytes: number,
  options: { signal?: AbortSignal } = {},
  scan: Scanner = scanInProcess,
): Promise<PrepareOutcome> {
  const size = inputSize(input);
  if (size + otherBytes > JOIN_COMBINED_LIMIT) return { ok: false, diagnostics: [combinedLimitDiagnostic(size + otherBytes)] };
  return prepareImport(input, { delimiter: 'auto', signal: options.signal }, scan);
}

/** Imports one side as its relation ("left" or "right"), after prepareSide. Parquet may hold at most what the other side leaves. */
export async function importSide(
  engine: QueryEngine,
  side: Side,
  input: InputFile,
  otherBytes: number,
  options: { signal?: AbortSignal; prepared?: PreparedImport } = {},
): Promise<ImportOutcome> {
  const room = JOIN_COMBINED_LIMIT - otherBytes;
  const parquetDataLimit = Math.min(PARQUET_DATA_LIMIT, room);
  const outcome = await importFile(engine, input, { relation: side, signal: options.signal, prepared: options.prepared, parquetDataLimit });
  if (!outcome.ok) {
    const overCombined = parquetDataLimit < PARQUET_DATA_LIMIT && outcome.diagnostics.some((d) => d.code === 'FILE_LIMIT' && /once uncompressed/.test(d.message));
    return overCombined ? { ok: false, diagnostics: [combinedLimitDiagnostic(null)] } : outcome;
  }
  const held = outcome.table.dataBytes ?? inputSize(input);
  if (held + otherBytes > JOIN_COMBINED_LIMIT) {
    await releaseTable(engine, outcome.table);
    return { ok: false, diagnostics: [combinedLimitDiagnostic(held + otherBytes)] };
  }
  return outcome;
}
