/**
 * SQL-04 Chart view (#143): which charts a query result supports, and the data each one draws.
 * Pure TypeScript, no DOM. Values arrive as the engine gives them (packages/engines arrow.ts):
 * numbers for small integers and floats; decimal strings for BIGINT, HUGEINT and DECIMAL;
 * ISO strings for DATE and TIMESTAMP. Readouts show the cell as the table shows it, so a
 * DECIMAL or BIGINT keeps its exact digits even where the drawing rounds it to a double.
 */
import type { BarDatum, SeriesDatum } from '@dataopskit/charts';
import type { QueryOutput } from './logic.ts';

export type ColumnKind = 'numeric' | 'temporal' | 'categorical' | 'nested';
export type ChartType = 'bar' | 'hbar' | 'line' | 'scatter';

export const CHART_TYPES: readonly { id: ChartType; label: string }[] = [
  { id: 'bar', label: 'Bar' },
  { id: 'hbar', label: 'Horizontal bar' },
  { id: 'line', label: 'Line' },
  { id: 'scatter', label: 'Scatter' },
];

/** The chart draws at most this many rows of the result. */
export const MAX_CHART_ROWS = 500;
/** Bars past this many get too thin to read, so a bar chart draws the first ones only. */
export const MAX_BARS = 40;
/** A line chart draws up to this many Y columns. */
export const MAX_SERIES = 3;
/** More categories than this, or a label longer than this, turns bars on their side. */
const HBAR_CATEGORIES = 10;
const HBAR_LABEL = 10;

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|REAL|DOUBLE|DECIMAL(\(\d+,\s*\d+\))?|NUMERIC(\(\d+,\s*\d+\))?|INT[1248]?|FLOAT[48])$/;
const TEMPORAL = /^(DATE|TIMESTAMP(_S|_MS|_NS)?|TIMESTAMP WITH TIME ZONE|TIMESTAMPTZ|DATETIME)$/;
const NESTED = /(\[\d*\]$)|^(STRUCT|MAP|UNION)\b/;

/** How a column can be charted, from its DuckDB type name. */
export function columnKind(type: string): ColumnKind {
  const t = type.trim().toUpperCase();
  if (NESTED.test(t)) return 'nested';
  if (NUMERIC.test(t)) return 'numeric';
  if (TEMPORAL.test(t)) return 'temporal';
  return 'categorical';
}

/** A cell as a finite number, or null for NULL, NaN, ±Infinity and text that is not a number. */
export function cellNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'string' && /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(value)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const ISO = /^([-+]?\d{4,6})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?)?(Z)?$/;

/** A DATE or TIMESTAMP cell as milliseconds since 1970 (UTC), or null ('infinity', NULL). */
export function cellTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = ISO.exec(value.trim());
  if (!m) return null;
  const d = new Date(0);
  d.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setUTCHours(Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), m[7] ? Math.floor(Number(m[7]) * 1000) : 0);
  const t = d.getTime();
  return Number.isFinite(t) ? t : null;
}

/** A cell as the result table shows it. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (value === '') return 'empty';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Formats a time from cellTime: a date when every time in the axis falls on midnight. */
export function formatTime(ms: number, dateOnly: boolean): string {
  const iso = new Date(ms).toISOString();
  return dateOnly ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
}

export interface ChartSpec {
  type: ChartType;
  /** Column index of the X axis (the categories, for bars). */
  x: number;
  /** Column indexes plotted on Y: one for bars and scatter, up to three for lines. */
  y: number[];
}

type Schema = QueryOutput['schema'];

/** The columns that can go on each axis of a chart type. */
export function axisChoices(schema: Schema, type: ChartType): { x: number[]; y: number[] } {
  const kinds = schema.map(([, t]) => columnKind(t));
  const where = (ok: (k: ColumnKind) => boolean) => kinds.flatMap((k, i) => (ok(k) ? [i] : []));
  const y = where((k) => k === 'numeric');
  const x =
    type === 'line'
      ? where((k) => k === 'temporal' || k === 'numeric')
      : type === 'scatter'
        ? y
        : where((k) => k !== 'nested');
  return { x, y };
}

/** Keeps a spec valid for its type and schema: fixes X, drops Y columns that clash or are not numeric. */
export function fitSpec(schema: Schema, spec: ChartSpec): ChartSpec | null {
  const { x: xs, y: ys } = axisChoices(schema, spec.type);
  const x = xs.includes(spec.x) ? spec.x : (xs.find((i) => ys.some((j) => j !== i)) ?? xs[0]);
  if (x === undefined) return null;
  const max = spec.type === 'line' ? MAX_SERIES : 1;
  let y = spec.y.filter((i) => ys.includes(i) && i !== x).slice(0, max);
  if (!y.length) y = ys.filter((i) => i !== x).slice(0, 1);
  return y.length ? { type: spec.type, x, y } : null;
}

export type AutoChart = { ok: true; spec: ChartSpec } | { ok: false; reason: string };

/** The chart a result suggests (#143), or why it has none. */
export function autoChart(output: QueryOutput): AutoChart {
  const { schema, rows } = output;
  if (!rows.length) return { ok: false, reason: 'The query returned no rows, so there is nothing to chart.' };
  const kinds = schema.map(([, t]) => columnKind(t));
  const of = (k: ColumnKind) => kinds.flatMap((c, i) => (c === k ? [i] : []));
  const numeric = of('numeric');
  const temporal = of('temporal');
  const categorical = of('categorical');
  if (!numeric.length) {
    return { ok: false, reason: 'A chart needs a numeric column for its values, and this result has none. Count or sum something with GROUP BY.' };
  }
  const first = numeric.slice(0, MAX_SERIES);
  if (temporal.length) return { ok: true, spec: { type: 'line', x: temporal[0]!, y: first } };
  if (categorical.length) {
    const x = categorical[0]!;
    const shown = rows.slice(0, MAX_BARS);
    const long = shown.length > HBAR_CATEGORIES || shown.some((r) => cellText(r[x]).length > HBAR_LABEL);
    return { ok: true, spec: { type: long ? 'hbar' : 'bar', x, y: [numeric[0]!] } };
  }
  if (numeric.length >= 2) return { ok: true, spec: { type: 'scatter', x: numeric[0]!, y: [numeric[1]!] } };
  return { ok: false, reason: 'A chart needs a second column for its X axis. Add a column to group by, such as a category or a date.' };
}

export interface ChartNotes {
  /** Rows of the result past the chart's cap, which it leaves out. */
  rowsLeftOut: number;
  /** Points or bars left out because a value was NULL, NaN, infinite or not a number. */
  skipped: number;
}

export type ChartData =
  | ({ kind: 'bar'; data: BarDatum[]; readouts: Record<string, string> } & ChartNotes)
  | ({ kind: 'series'; series: SeriesDatum[]; readouts: string[][]; time: boolean; dateOnly: boolean } & ChartNotes);

/** The data a spec draws, with exact readouts and counts of what was left out. */
export function chartData(output: QueryOutput, spec: ChartSpec): ChartData {
  const { schema, rows } = output;
  const name = (i: number) => schema[i]?.[0] ?? `column ${i + 1}`;
  if (spec.type === 'bar' || spec.type === 'hbar') {
    const y = spec.y[0]!;
    const shown = rows.slice(0, MAX_BARS);
    const data: BarDatum[] = [];
    const readouts: Record<string, string> = {};
    let skipped = 0;
    shown.forEach((row, r) => {
      const value = cellNumber(row[y]);
      if (value === null) {
        skipped += 1;
        return;
      }
      const key = String(r);
      const label = cellText(row[spec.x]);
      data.push({ key, label, value });
      readouts[key] = `${label}: ${name(y)} ${cellText(row[y])}`;
    });
    return { kind: 'bar', data, readouts, skipped, rowsLeftOut: rows.length - shown.length };
  }

  const shown = rows.slice(0, MAX_CHART_ROWS);
  const time = spec.type === 'line' && columnKind(schema[spec.x]?.[1] ?? '') === 'temporal';
  const xOf = (v: unknown) => (time ? cellTime(v) : cellNumber(v));
  let skipped = 0;
  let dateOnly = true;
  const series: SeriesDatum[] = [];
  const readouts: string[][] = [];
  for (const y of spec.y) {
    const points: { x: number; y: number; row: number }[] = [];
    shown.forEach((row, r) => {
      const px = xOf(row[spec.x]);
      const py = cellNumber(row[y]);
      if (px === null || py === null) {
        skipped += 1;
        return;
      }
      if (time && px % 86_400_000 !== 0) dateOnly = false;
      points.push({ x: px, y: py, row: r });
    });
    // A line joins its points left to right; a scatter keeps the result's order.
    if (spec.type === 'line') points.sort((a, b) => a.x - b.x || a.row - b.row);
    series.push({ key: `c${y}`, label: name(y), points: points.map(({ x, y }) => ({ x, y })) });
    readouts.push(points.map((p) => `${name(spec.x)} ${cellText(shown[p.row]![spec.x])}, ${name(y)} ${cellText(shown[p.row]![y])}`));
  }
  return { kind: 'series', series, readouts, time, dateOnly, skipped, rowsLeftOut: rows.length - shown.length };
}

/** The chart's title, such as "orders by region". */
export function chartTitle(schema: Schema, spec: ChartSpec): string {
  const name = (i: number) => schema[i]?.[0] ?? `column ${i + 1}`;
  const ys = spec.y.map(name);
  const list = ys.length > 1 ? `${ys.slice(0, -1).join(', ')} and ${ys[ys.length - 1]}` : (ys[0] ?? '');
  return spec.type === 'scatter' ? `${list} against ${name(spec.x)}` : `${list} by ${name(spec.x)}`;
}

/** One sentence on what the chart leaves out, or ''. */
export function chartNote(data: ChartData, totalRows: number): string {
  const parts: string[] = [];
  if (data.rowsLeftOut > 0) {
    const cap = data.kind === 'bar' ? MAX_BARS : MAX_CHART_ROWS;
    parts.push(
      `The chart draws the first ${cap.toLocaleString('en-US')} of ${totalRows.toLocaleString('en-US')} rows${data.kind === 'bar' ? ' as bars' : ''}. Use GROUP BY or LIMIT to choose what it shows.`,
    );
  }
  if (data.skipped > 0) {
    parts.push(`${data.skipped.toLocaleString('en-US')} ${data.skipped === 1 ? 'value was' : 'values were'} left out: NULL, NaN, infinite or not a number.`);
  }
  return parts.join(' ');
}
