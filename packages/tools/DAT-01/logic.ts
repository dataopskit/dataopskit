/**
 * DAT-01 · Column profiler (spec.md). Profiles every imported row of the relation "input"
 * (DAT-03's import contract), not only the preview. Pure TypeScript; the engine runs the SQL.
 *
 * Exactness: for integer and DECIMAL columns the mean is the exact widened sum divided by the
 * count, the median comes from the middle value(s) in the source type, and the sample standard
 * deviation is computed from exact sums of squares. Only the final statistic is rounded: six
 * fractional digits, half to even, trailing zeros removed. Nothing exact passes through a
 * JavaScript number.
 *
 * Every query reads ROWS_SQL, the table behind the view "input". They hold the same records, but
 * DuckDB expands all of a view's columns for each query, so a file with thousands of columns took
 * minutes through the view and takes seconds from the table.
 */
import type { QueryEngine } from '@dataopskit/core';
import { ensureInput, ROWS_SQL, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { decimalParams, list, quoteIdent, scalar, struct, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { csvText, markdownTable, type ValueTypes } from '@dataopskit/tool-dat-03/export';

/** Up to this many rows every count is exact (spec.md). */
export const EXACT_ROW_LIMIT = 100_000;
const DIGITS = 6;
const QUERY_TIMEOUT_MS = 120_000;
/**
 * The most columns one query covers. DuckDB sets aside 2 MiB for each exact distinct count, however
 * few rows there are, so a single query over about 450 columns alone fills the engine's 1 GB.
 */
export const COLUMN_BATCH = 32;

export type TopValue = [value: unknown, count: number];

export interface ColumnProfile {
  missing: number;
  empty: number;
  /** Exact; approximate above 100,000 rows; null for nested columns above that threshold. */
  distinct: number | null;
  /** Up to three, by count then first occurrence; null when not computed (above 100,000 rows). */
  top: TopValue[] | null;
  min: string | null;
  max: string | null;
  mean: string | null;
  median: string | null;
  stddev: string | null;
}

export interface ProfileOutput {
  rows: number;
  /** Keyed by column name, in schema order. */
  columns: Record<string, ColumnProfile>;
  /** Present when rows > 100,000: distinct counts are estimates and some statistics are omitted. */
  approximate?: true;
}

export type ColumnKind = 'integer' | 'decimal' | 'float' | 'temporal' | 'text' | 'nested' | 'other';

const INTEGERS = new Set(['TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT', 'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT']);
const FLOATS = new Set(['FLOAT', 'DOUBLE', 'REAL']);
const TEMPORAL = new Set(['DATE', 'TIME', 'TIMETZ', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIMESTAMP_S', 'TIMESTAMP_MS', 'TIMESTAMP_NS']);

export function columnKind(type: TypeNode): ColumnKind {
  if (type.kind !== 'scalar') return 'nested';
  if (INTEGERS.has(type.name)) return 'integer';
  if (decimalParams(type)) return 'decimal';
  if (FLOATS.has(type.name)) return 'float';
  if (TEMPORAL.has(type.name)) return 'temporal';
  if (type.name === 'VARCHAR') return 'text';
  return 'other';
}

// ---------------------------------------------------------------------------
// Exact decimal arithmetic

/** "12.50" → { unscaled: 1250n, scale: 2 }; "-3" → { unscaled: -3n, scale: 0 }. */
export function parseDecimal(text: string): { unscaled: bigint; scale: number } {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new Error(`Not a decimal number: ${text}`);
  const fraction = m[3] ?? '';
  const unscaled = BigInt(`${m[2]}${fraction}`);
  return { unscaled: m[1] ? -unscaled : unscaled, scale: fraction.length };
}

/** Rounds p/q to `digits` fractional digits, half to even, and drops trailing zeros. q > 0. */
export function formatRational(p: bigint, q: bigint, digits = DIGITS): string {
  if (q <= 0n) throw new Error('Denominator must be positive');
  const negative = p < 0n;
  const abs = negative ? -p : p;
  const scale = 10n ** BigInt(digits);
  const scaled = abs * scale;
  let units = scaled / q;
  const twice = (scaled % q) * 2n;
  if (twice > q || (twice === q && units % 2n === 1n)) units += 1n;
  return withPoint(units, digits, negative);
}

function withPoint(units: bigint, digits: number, negative: boolean): string {
  if (units === 0n) return '0';
  const text = units.toString().padStart(digits + 1, '0');
  const whole = text.slice(0, text.length - digits);
  const fraction = text.slice(text.length - digits).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Integer square root: floor(sqrt(n)) for n ≥ 0. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error('Negative square root');
  if (n < 2n) return n;
  // Start at 2^ceil(bits/2), which is always ≥ sqrt(n). From any start at or
  // above the root, integer Newton steps fall monotonically and stop exactly at
  // floor(sqrt(n)). A float start (Math.sqrt) can land below the root for big
  // values, or be Infinity past 1e308, and then never converges.
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** sqrt(p/q) rounded to `digits` fractional digits, half to even. p ≥ 0, q > 0. */
export function formatSqrtRational(p: bigint, q: bigint, digits = DIGITS): string {
  const scale2 = 10n ** BigInt(2 * digits);
  const target = p * scale2; // sqrt(target / q) is the answer times 10^digits
  let t = isqrt(target / q);
  // floor is exact (isqrt(floor(y)) = floor(sqrt(y))); now compare with t + 1/2.
  const lhs = 4n * target;
  const rhs = (2n * t + 1n) * (2n * t + 1n) * q;
  if (lhs > rhs || (lhs === rhs && t % 2n === 1n)) t += 1n;
  return withPoint(t, digits, false);
}

/** A double, rounded the same way from its shortest decimal form. */
export function formatDouble(value: number, digits = DIGITS): string | null {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity';
  const [mantissa, exponent = '0'] = value.toExponential().split('e');
  const { unscaled, scale } = parseDecimal(mantissa!);
  const exp = Number(exponent) - scale;
  return exp >= 0 ? formatRational(unscaled * 10n ** BigInt(exp), 1n, digits) : formatRational(unscaled, 10n ** BigInt(-exp), digits);
}

const toBig = (v: unknown): bigint => BigInt(String(v));
const toNum = (v: unknown): number => (typeof v === 'number' ? v : Number(v));

// ---------------------------------------------------------------------------

function valueText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** Defines an own property, so a column named "__proto__" stays an ordinary key. */
function put<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

interface NumericStats {
  mean: string | null;
  median: string | null;
  stddev: string | null;
  exact: boolean;
  /** Float columns: NaN and ±Infinity values left out of the mean, median and stddev. */
  nonFinite?: number;
}

async function numericStats(
  engine: QueryEngine,
  col: string,
  kind: ColumnKind,
  type: TypeNode,
  count: number,
  withMedian: boolean,
  signal?: AbortSignal,
): Promise<NumericStats> {
  if (count === 0) return { mean: null, median: null, stddev: null, exact: true };
  const scale = kind === 'decimal' ? decimalParams(type)!.scale : 0;
  const n = BigInt(count);

  let median: string | null = null;
  if (withMedian) {
    const middle = await engine.query(
      `SELECT ${col} AS v FROM ${ROWS_SQL} WHERE ${col} IS NOT NULL ORDER BY ${col} LIMIT ${count % 2 === 1 ? 1 : 2} OFFSET ${Math.floor((count - 1) / 2)}`,
      { maxRows: 2, timeoutMs: QUERY_TIMEOUT_MS, signal },
    );
    const values = middle.rows.map((r) => r.v);
    if (kind === 'float') {
      const nums = values.map(toNum);
      median = formatDouble(nums.length === 2 ? (nums[0]! + nums[1]!) / 2 : nums[0]!);
    } else {
      const parsed = values.map((v) => parseDecimal(String(v)));
      const sum = parsed.reduce((acc, d) => acc + d.unscaled * 10n ** BigInt(scale - d.scale), 0n);
      median = formatRational(sum, BigInt(parsed.length) * 10n ** BigInt(scale));
    }
  }

  if (kind === 'float') {
    const r = await engine.query(`SELECT avg(${col}) AS a, stddev_samp(${col}) AS sd FROM ${ROWS_SQL}`, {
      maxRows: 1,
      timeoutMs: QUERY_TIMEOUT_MS,
      signal,
    }).catch((error: unknown) => {
      // NaN, ±Infinity or a spread past DOUBLE's range ("STDDEV_SAMP is out of range"): fall back below.
      rethrowInterrupt(error);
      return null;
    });
    const row = r?.rows[0] ?? {};
    const sane = (v: unknown) => v == null || Number.isFinite(toNum(v));
    if (r && sane(row.a) && sane(row.sd)) {
      return {
        mean: row.a == null ? null : formatDouble(toNum(row.a)),
        median,
        stddev: row.sd == null ? null : formatDouble(toNum(row.sd)),
        exact: true,
      };
    }
    return finiteFloatStats(engine, col, withMedian, signal);
  }

  // Exact: u is the unscaled integer (a DECIMAL times 10^scale is exact, then HUGEINT).
  const u = scale > 0 ? `(${col} * ${10n ** BigInt(scale)})::HUGEINT` : `${col}::HUGEINT`;
  const unit = 10n ** BigInt(scale);
  const one = (sql: string) => engine.query(sql, { maxRows: 1, timeoutMs: QUERY_TIMEOUT_MS, signal }).then((r) => r.rows[0] ?? {});
  const doubles = () => one(`SELECT avg(${col}::DOUBLE) AS a, stddev_samp(${col}::DOUBLE) AS sd FROM ${ROWS_SQL}`);

  let s: bigint;
  try {
    s = toBig((await one(`SELECT sum(${u}) AS s FROM ${ROWS_SQL}`)).s);
  } catch (error) {
    rethrowInterrupt(error);
    // The sum overflows even HUGEINT: fall back to DuckDB's DOUBLE aggregates, and say so.
    const row = await doubles();
    return { mean: row.a == null ? null : formatDouble(toNum(row.a)), median, stddev: row.sd == null ? null : formatDouble(toNum(row.sd)), exact: false };
  }
  const mean = formatRational(s, n * unit);
  if (count < 2) return { mean, median, stddev: null, exact: true };

  // Squares centred on m ≈ the mean stay small even near the edges of BIGINT:
  // n·Σu² − (Σu)² = n·Σd² − (Σd)² for d = u − m, so the sample variance is still exact.
  const m = s / n;
  try {
    const q = toBig((await one(`SELECT sum((${u} - ${m}::HUGEINT) * (${u} - ${m}::HUGEINT)) AS q FROM ${ROWS_SQL}`)).q);
    const r = s - n * m;
    return { mean, median, stddev: formatSqrtRational(n * q - r * r, n * (n - 1n) * unit * unit), exact: true };
  } catch (error) {
    rethrowInterrupt(error);
    const row = await doubles();
    return { mean, median, stddev: row.sd == null ? null : formatDouble(toNum(row.sd)), exact: false };
  }
}

/**
 * A float column's mean, median and stddev over its finite values only, so one NaN or Infinity
 * (or a spread such as 1e200 and -1e200) never costs the profile. Values are divided by the
 * largest finite magnitude first, so the sums stay in range; min, max and the counts are untouched.
 */
async function finiteFloatStats(engine: QueryEngine, col: string, withMedian: boolean, signal?: AbortSignal): Promise<NumericStats> {
  const one = (sql: string) => engine.query(sql, { maxRows: 1, timeoutMs: QUERY_TIMEOUT_MS, signal }).then((r) => r.rows[0] ?? {});
  const finite = `isfinite(${col})`;
  const head = await one(
    `SELECT count(*) FILTER (WHERE ${finite}) AS n, count(*) FILTER (WHERE ${col} IS NOT NULL AND NOT ${finite}) AS nf, max(abs(${col})) FILTER (WHERE ${finite}) AS m FROM ${ROWS_SQL}`,
  );
  const count = toNum(head.n ?? 0);
  const nonFinite = toNum(head.nf ?? 0);
  if (count === 0) return { mean: null, median: null, stddev: null, exact: true, nonFinite };
  const scale = toNum(head.m) > 0 ? toNum(head.m) : 1;

  let median: string | null = null;
  if (withMedian) {
    const middle = await engine.query(
      `SELECT ${col} AS v FROM ${ROWS_SQL} WHERE ${finite} ORDER BY ${col} LIMIT ${count % 2 === 1 ? 1 : 2} OFFSET ${Math.floor((count - 1) / 2)}`,
      { maxRows: 2, timeoutMs: QUERY_TIMEOUT_MS, signal },
    );
    const nums = middle.rows.map((r) => toNum(r.v));
    // Halve before adding: two values near DOUBLE's limit must not overflow on the way.
    median = formatDouble(nums.length === 2 ? nums[0]! / 2 + nums[1]! / 2 : nums[0]!);
  }
  const s = String(scale);
  const row = await one(
    `SELECT avg(${col} / ${s}::DOUBLE) FILTER (WHERE ${finite}) AS a, stddev_samp(${col} / ${s}::DOUBLE) FILTER (WHERE ${finite}) AS sd FROM ${ROWS_SQL}`,
  );
  return {
    mean: row.a == null ? null : formatDouble(toNum(row.a) * scale),
    median,
    stddev: row.sd == null ? null : formatDouble(toNum(row.sd) * scale),
    exact: true,
    nonFinite,
  };
}

function rethrowInterrupt(error: unknown): void {
  const code = (error as { code?: string }).code;
  if (code === 'CANCELLED' || code === 'TIMEOUT' || code === 'ENGINE_CLOSED' || code === 'ENGINE_FAILED') throw error;
}

export interface BetweenQueries {
  /**
   * Stops before the next query. Unlike `signal`, it never interrupts a running one, which would
   * restart the engine and cost every panel its tables.
   */
  stop?: AbortSignal;
  /** Called after each column. */
  onProgress?: (done: number, total: number) => void;
}

/** Throws CANCELLED once the work was stopped or its file was replaced, so a wide file's remaining queries never run for nobody. */
function checkStopped(table: ImportedTable, stop?: AbortSignal): void {
  if (stop?.aborted || table.sessionSignal?.aborted) throw Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' });
}

/** The first ten names, then how many more, so a warning about a wide file stays readable. */
function nameList(names: readonly string[], most = 10): string {
  return names.length <= most + 1 ? names.join(', ') : `${names.slice(0, most).join(', ')} and ${(names.length - most).toLocaleString('en-US')} more columns`;
}

function batches<T>(items: readonly T[]): T[][] {
  return Array.from({ length: Math.ceil(items.length / COLUMN_BATCH) }, (_, b) => items.slice(b * COLUMN_BATCH, (b + 1) * COLUMN_BATCH));
}

/**
 * Profiles every row of "input", COLUMN_BATCH columns at a time. It returns every column or
 * throws: a stopped or failed profile never passes for a finished one.
 */
export async function profileTable(
  engine: QueryEngine,
  table: ImportedTable,
  signal?: AbortSignal,
  { stop, onProgress }: BetweenQueries = {},
): Promise<{ output: ProfileOutput; diagnostics: DataDiagnostic[] }> {
  checkStopped(table, stop);
  await ensureInput(engine, table, signal);
  const rows = table.rowCount;
  const approximate = rows > EXACT_ROW_LIMIT;
  const ord = quoteIdent(table.ordinal);

  /** The counts, min and max of one batch, in one query. */
  const aggregates = async (batch: readonly { col: string; kind: ColumnKind }[]) => {
    const select = batch.flatMap(({ col, kind }, i) => {
      const parts = [`count(${col}) AS n${i}`];
      if (kind === 'text') parts.push(`count(*) FILTER (WHERE ${col} = '') AS e${i}`);
      if (!approximate) parts.push(`count(DISTINCT ${col}) AS d${i}`);
      else if (kind !== 'nested') parts.push(`approx_count_distinct(${col}) AS d${i}`);
      if (kind === 'integer' || kind === 'decimal' || kind === 'float' || kind === 'temporal' || kind === 'text') {
        parts.push(`min(${col}) AS lo${i}`, `max(${col}) AS hi${i}`);
      }
      return parts;
    });
    const r = await engine.query(`SELECT ${select.join(', ')} FROM ${ROWS_SQL}`, { maxRows: 1, timeoutMs: QUERY_TIMEOUT_MS, signal });
    return r.rows[0] ?? {};
  };

  const columns: Record<string, ColumnProfile> = {};
  const inexact: string[] = [];
  const nonFinite: string[] = [];
  let done = 0;
  for (const batch of batches(table.columns.map((c) => ({ ...c, col: quoteIdent(c.name), kind: columnKind(c.type) })))) {
    checkStopped(table, stop);
    const agg = await aggregates(batch);
    for (const [i, c] of batch.entries()) {
      checkStopped(table, stop);
      const { col, kind } = c;
      const present = toNum(agg[`n${i}`] ?? 0);
      let top: TopValue[] | null = null;
      if (!approximate) {
        const t = await engine.query(
          // Ties go to the value seen first in the file: the source ordinal, never rowid (a column may be named rowid).
          `SELECT ${col} AS v, count(*) AS n, min(${ord}) AS f FROM ${ROWS_SQL} WHERE ${col} IS NOT NULL GROUP BY ${col} ORDER BY n DESC, f LIMIT 3`,
          { maxRows: 3, timeoutMs: QUERY_TIMEOUT_MS, signal },
        );
        top = t.rows.map((r) => [r.v ?? null, toNum(r.n)]);
      }
      const numeric = kind === 'integer' || kind === 'decimal' || kind === 'float';
      const stats = numeric
        ? await numericStats(engine, col, kind, c.type, present, !approximate, signal)
        : { mean: null, median: null, stddev: null, exact: true };
      if (!stats.exact) inexact.push(c.name);
      if (stats.nonFinite) nonFinite.push(`"${c.name}" (${stats.nonFinite.toLocaleString('en-US')})`);
      const distinct = agg[`d${i}`];
      put(columns, c.name, {
        missing: rows - present,
        empty: kind === 'text' ? toNum(agg[`e${i}`] ?? 0) : 0,
        distinct: distinct === undefined || distinct === null ? null : toNum(distinct),
        top,
        min: valueText(agg[`lo${i}`]),
        max: valueText(agg[`hi${i}`]),
        mean: stats.mean,
        median: stats.median,
        stddev: stats.stddev,
      });
      done += 1;
      onProgress?.(done, table.columns.length);
    }
  }

  const diagnostics: DataDiagnostic[] = [...table.diagnostics];
  if (approximate) {
    diagnostics.push({
      level: 'warning',
      code: 'APPROXIMATE_PROFILE',
      message: `The file has ${rows.toLocaleString('en-US')} rows. Above ${EXACT_ROW_LIMIT.toLocaleString('en-US')}, distinct counts are estimates on scalar columns, and top values, medians and nested distinct counts are not computed.`,
    });
  }
  if (inexact.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'INEXACT_STATISTIC',
      message: `The exact sums of ${nameList(inexact.map((n) => `"${n}"`))} are too large, so some of their statistics come from floating point.`,
    });
  }
  if (nonFinite.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'NON_FINITE_VALUES',
      message: `NaN or Infinity values in ${nameList(nonFinite)} are left out of the mean, median and standard deviation. Min, max and the counts include them.`,
    });
  }
  const output: ProfileOutput = { rows, columns };
  if (approximate) output.approximate = true;
  return { output, diagnostics };
}

/** The profile as a table, for downloads: one row per column, in schema order. */
export const PROFILE_COLUMNS = ['column', 'type', 'missing', 'empty', 'distinct', 'top_values', 'min', 'max', 'mean', 'median', 'stddev'] as const;

export function profileRows(output: ProfileOutput, columns: ReadonlyArray<{ name: string; type: string }>): unknown[][] {
  return columns.flatMap(({ name, type }) => {
    if (!Object.prototype.hasOwnProperty.call(output.columns, name)) return [];
    const p = output.columns[name]!;
    const top = p.top === null ? null : p.top.map(([value, n]) => ({ value, count: n }));
    return [[name, type, p.missing, p.empty, p.distinct, top, p.min, p.max, p.mean, p.median, p.stddev]];
  });
}

/**
 * The profile as a data dictionary (#13): one row per column, with an empty description to fill
 * in. null_percent is the share of all records that are NULL, rounded half to even to at most two
 * decimals; it is null for a table with no records. sample_values are the top values without their
 * counts, and null when top values were not computed (above 100,000 rows).
 */
export const DICTIONARY_COLUMNS = ['column', 'type', 'null_percent', 'distinct', 'sample_values', 'description'] as const;

export function dictionaryRows(output: ProfileOutput, columns: ReadonlyArray<{ name: string; type: string }>): unknown[][] {
  return columns.flatMap(({ name, type }) => {
    if (!Object.prototype.hasOwnProperty.call(output.columns, name)) return [];
    const p = output.columns[name]!;
    const nullPercent = output.rows === 0 ? null : formatRational(BigInt(p.missing) * 100n, BigInt(output.rows), 2);
    const samples = p.top === null ? null : p.top.map(([value]) => value);
    return [[name, type, nullPercent, p.distinct, samples, '']];
  });
}

/** The dictionary as CSV, every column. The empty description is written as "" (empty text, not NULL). */
export function dictionaryCsv(rows: readonly (readonly unknown[])[], types?: ValueTypes): string {
  return csvText(DICTIONARY_COLUMNS, rows, types);
}

/** The dictionary as a GitHub-flavored Markdown table of every column, escaped as markdownTable does. */
export function dictionaryMarkdown(rows: readonly (readonly unknown[])[], types?: ValueTypes): string {
  return markdownTable(DICTIONARY_COLUMNS, rows, rows.length, types);
}

/** The columns that have a profile row, in schema order, as profileRows and dictionaryRows list them. */
const profiled = <C extends { name: string }>(output: ProfileOutput, columns: readonly C[]) =>
  columns.filter(({ name }) => Object.prototype.hasOwnProperty.call(output.columns, name));

/**
 * The types of profileRows' values (#146): top_values holds { value, count } records whose value
 * has the column's type, so numbers inside a nested value are written as numbers, not as text.
 */
export function profileTypes(output: ProfileOutput, columns: ReadonlyArray<{ name: string; type: TypeNode }>): ValueTypes {
  const top = PROFILE_COLUMNS.indexOf('top_values');
  const types = profiled(output, columns).map(({ type }) => list(struct([{ name: 'value', type }, { name: 'count', type: scalar('BIGINT') }])));
  return (row, column) => (column === top ? types[row] : undefined);
}

/** The types of dictionaryRows' values (#146): sample_values is a list in the column's type. */
export function dictionaryTypes(output: ProfileOutput, columns: ReadonlyArray<{ name: string; type: TypeNode }>): ValueTypes {
  const samples = DICTIONARY_COLUMNS.indexOf('sample_values');
  const types = profiled(output, columns).map(({ type }) => list(type));
  return (row, column) => (column === samples ? types[row] : undefined);
}

// ---------------------------------------------------------------------------
// Column shapes (#142): a histogram per numeric or date column, binned in DuckDB.

/** Histograms have at most this many bins; an integer column with fewer distinct steps gets one bin per value. */
export const HISTOGRAM_BINS = 16;
/** Shapes are drawn for the first this many columns, so a very wide file stays quick. */
export const MAX_SHAPE_COLUMNS = 100;

export type HistogramUnit = 'number' | 'date' | 'time';

export type ColumnHistogram =
  | { kind: 'bins'; unit: HistogramUnit; bins: { x0: number; x1: number; count: number }[]; values: number }
  /** Every finite value is the same. */
  | { kind: 'constant'; unit: HistogramUnit; value: number; values: number };

const DATE_TYPES = new Set(['DATE']);
const TIMESTAMP_TYPES = new Set(['TIMESTAMP', 'TIMESTAMPTZ', 'TIMESTAMP_S', 'TIMESTAMP_MS', 'TIMESTAMP_NS']);

/** The DOUBLE a column is binned on (dates and timestamps as epoch seconds), or null if it has no histogram. */
export function histogramValue(type: TypeNode, col: string): { expr: string; unit: HistogramUnit; integer: boolean } | null {
  const kind = columnKind(type);
  if (kind === 'integer' || kind === 'decimal' || kind === 'float') return { expr: `(${col})::DOUBLE`, unit: 'number', integer: kind === 'integer' };
  if (type.kind === 'scalar' && DATE_TYPES.has(type.name)) return { expr: `epoch(${col})::DOUBLE`, unit: 'date', integer: false };
  // The browser's DuckDB has no ICU, which epoch() on a TIMESTAMPTZ needs: read its text form
  // (UTC there) as a plain TIMESTAMP instead. TRY_CAST turns an odd value into NULL, not an error.
  if (type.kind === 'scalar' && type.name === 'TIMESTAMPTZ') {
    return { expr: `epoch(TRY_CAST(regexp_replace((${col})::VARCHAR, '[+-]\\d\\d(:\\d\\d)?$', '') AS TIMESTAMP))::DOUBLE`, unit: 'time', integer: false };
  }
  if (type.kind === 'scalar' && TIMESTAMP_TYPES.has(type.name)) return { expr: `epoch(${col})::DOUBLE`, unit: 'time', integer: false };
  return null;
}

export interface BinPlan {
  bins: number;
  /** Bins are computed on halves, (v/2 − lo/2) / step, so even ±1.7e308 never overflows. */
  halfLo: number;
  step: number;
}

/** How to cut [lo, hi] into bins. An integer range of at most HISTOGRAM_BINS values gets one bin per value. lo < hi. */
export function binPlan(lo: number, hi: number, integer: boolean): BinPlan {
  if (integer && hi - lo + 1 <= HISTOGRAM_BINS) return { bins: hi - lo + 1, halfLo: lo / 2, step: 0.5 };
  return { bins: HISTOGRAM_BINS, halfLo: lo / 2, step: (hi / 2 - lo / 2) / HISTOGRAM_BINS };
}

/** Bin k's edges in the column's units. Past ±Number.MAX_VALUE an edge is ±Infinity, and the chart leaves that bin out. */
export function binEdges(plan: BinPlan, k: number): { x0: number; x1: number } {
  return { x0: 2 * (plan.halfLo + k * plan.step), x1: 2 * (plan.halfLo + (k + 1) * plan.step) };
}

const dbl = (n: number) => `'${String(n)}'::DOUBLE`;

/** The SQL for one column's bins: one row per non-empty bin, b from 0 to plan.bins − 1. */
export function binSql(index: number, expr: string, plan: BinPlan): string {
  const b = `greatest(0, least(${plan.bins - 1}, floor((${expr} / 2 - ${dbl(plan.halfLo)}) / ${dbl(plan.step)})))::INTEGER`;
  return `SELECT ${index} AS c, ${b} AS b, count(*) AS n FROM ${ROWS_SQL} WHERE isfinite(${expr}) GROUP BY ALL`;
}

/**
 * Histograms of the numeric, date and timestamp columns among the first MAX_SHAPE_COLUMNS, over
 * their finite values: NULL, NaN and ±Infinity are left out. Keyed by column name; a column with
 * no finite value, or of another type, has none.
 */
export async function columnHistograms(
  engine: QueryEngine,
  table: ImportedTable,
  signal?: AbortSignal,
  { stop }: Pick<BetweenQueries, 'stop'> = {},
): Promise<Record<string, ColumnHistogram>> {
  checkStopped(table, stop);
  await ensureInput(engine, table, signal);
  const targets = table.columns.slice(0, MAX_SHAPE_COLUMNS).flatMap((c, i) => {
    const v = histogramValue(c.type, quoteIdent(c.name));
    return v ? [{ name: c.name, i, ...v }] : [];
  });
  const out: Record<string, ColumnHistogram> = {};
  for (const batch of batches(targets)) {
    checkStopped(table, stop);
    await batchHistograms(engine, batch, out, signal);
  }
  return out;
}

/** Adds one batch's histograms to `out`: a query for the ranges, then one for the bins. */
async function batchHistograms(
  engine: QueryEngine,
  targets: readonly { name: string; i: number; expr: string; unit: HistogramUnit; integer: boolean }[],
  out: Record<string, ColumnHistogram>,
  signal?: AbortSignal,
): Promise<void> {
  const options = { maxRows: 1, timeoutMs: QUERY_TIMEOUT_MS, signal };
  const ranges = await engine.query(
    `SELECT ${targets.map((t) => `count(*) FILTER (WHERE isfinite(${t.expr})) AS n${t.i}, min(${t.expr}) FILTER (WHERE isfinite(${t.expr})) AS lo${t.i}, max(${t.expr}) FILTER (WHERE isfinite(${t.expr})) AS hi${t.i}`).join(', ')} FROM ${ROWS_SQL}`,
    options,
  );
  const r = ranges.rows[0] ?? {};
  const plans = new Map<number, { name: string; unit: HistogramUnit; plan: BinPlan; values: number }>();
  const parts: string[] = [];
  for (const t of targets) {
    const values = toNum(r[`n${t.i}`] ?? 0);
    if (!values) continue;
    const lo = toNum(r[`lo${t.i}`]);
    const hi = toNum(r[`hi${t.i}`]);
    if (lo === hi) {
      put<ColumnHistogram>(out, t.name, { kind: 'constant', unit: t.unit, value: lo, values });
      continue;
    }
    const plan = binPlan(lo, hi, t.integer);
    plans.set(t.i, { name: t.name, unit: t.unit, plan, values });
    parts.push(`(${binSql(t.i, t.expr, plan)})`);
  }
  if (!parts.length) return;
  const counted = await engine.query(parts.join(' UNION ALL '), { ...options, maxRows: plans.size * HISTOGRAM_BINS });
  const counts = new Map<number, number[]>();
  for (const row of counted.rows) {
    const c = toNum(row.c);
    const p = plans.get(c);
    if (!p) continue;
    const list = counts.get(c) ?? new Array<number>(p.plan.bins).fill(0);
    list[toNum(row.b)] = toNum(row.n);
    counts.set(c, list);
  }
  for (const [c, p] of plans) {
    const list = counts.get(c) ?? new Array<number>(p.plan.bins).fill(0);
    put<ColumnHistogram>(out, p.name, { kind: 'bins', unit: p.unit, values: p.values, bins: list.map((count, k) => ({ ...binEdges(p.plan, k), count })) });
  }
}

/** A bin edge or a constant value as text: numbers to 4 significant digits, dates as ISO days, timestamps to the minute (UTC). */
export function formatShapeValue(value: number, unit: HistogramUnit): string {
  if (unit === 'number') return Number.isInteger(value) ? value.toLocaleString('en-US') : Number(value.toPrecision(4)).toLocaleString('en-US', { maximumSignificantDigits: 4 });
  const d = new Date(value * 1000);
  if (Number.isNaN(d.getTime())) return String(value);
  const iso = d.toISOString();
  return unit === 'date' ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
}

/** A column's completeness: present, NULL and (text only) empty, for the completeness strip. */
export function completeness(rows: number, p: Pick<ColumnProfile, 'missing' | 'empty'>): { key: string; label: string; value: number }[] {
  return [
    { key: 'present', label: 'Present', value: rows - p.missing - p.empty },
    { key: 'null', label: 'NULL', value: p.missing },
    { key: 'empty', label: 'Empty text', value: p.empty },
  ];
}
