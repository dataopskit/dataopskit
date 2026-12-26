/**
 * Pure geometry for @dataopskit/charts (#138): numbers in, coordinates and SVG path strings out.
 * No React, no DOM, so every helper is unit-tested in Node. Inputs from tools are untrusted:
 * NaN, Infinity, negatives, empty lists, huge and BigInt values are guarded, never thrown on.
 */

/** A value from a tool: a number, or a BigInt for 64- to 128-bit quantities such as IPv6 addresses. */
export type Num = number | bigint;

/** A finite number, or null. BigInt beyond the double range clamps to ±Number.MAX_VALUE. */
export function toNumber(v: unknown): number | null {
  if (typeof v === 'bigint') {
    const n = Number(v);
    return Number.isFinite(n) ? n : n > 0 ? Number.MAX_VALUE : -Number.MAX_VALUE;
  }
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Cut a label to `max` characters (code points, so emoji are not split), ending in an ellipsis. */
export function truncateLabel(label: string, max: number): string {
  const chars = Array.from(label);
  if (chars.length <= max) return label;
  if (max < 1) return '';
  return chars.slice(0, max - 1).join('').trimEnd() + '…';
}

/** A round step (1, 2 or 5 times a power of ten) giving about `count` steps over `span`; 0 if none. */
const niceStep = (span: number, count: number) => {
  const raw = span / Math.max(1, count);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? 10 * power;
};

/** Round tick values: 1, 2 or 5 times a power of ten. At least the two ends for a valid span. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) return [min];
  if (min > max) [min, max] = [max, min];
  const step = niceStep(max - min, count);
  if (!step) return [min, max];
  const ticks: number[] = [];
  const start = Math.ceil(min / step) * step;
  for (let v = start, i = 0; v <= max + step * 1e-9 && i < 1000; i++, v = start + i * step) {
    // Avoid 0.30000000000000004 and -0.
    ticks.push(Number.parseFloat(v.toPrecision(12)) || 0);
  }
  return ticks;
}

/**
 * The default tick count for an axis `len` px long: 5, or fewer where their labels would not have
 * `room` px each (#163). Value labels across a horizontal axis need about 60px, stacked ones 32px.
 */
export const tickCount = (len: number, room = 60) => Math.max(2, Math.min(5, Math.floor(len / room) || 0));

/** A linear map from a domain to a range. A zero-width domain is widened so nothing divides by 0. */
export interface Scale {
  domain: [number, number];
  map(v: number): number;
  ticks: number[];
}

export function linearScale(domain: [number, number], range: [number, number], count = 5, nice = true): Scale {
  let [d0, d1] = domain;
  if (!Number.isFinite(d0) || !Number.isFinite(d1)) [d0, d1] = [0, 1];
  if (d0 === d1) {
    const pad = d0 === 0 ? 1 : Math.abs(d0) * 0.1;
    [d0, d1] = [d0 - pad, d1 + pad];
  }
  if (d0 > d1) [d0, d1] = [d1, d0];
  // The step comes first, so a domain with one round value inside (0 to 438 in steps of 500)
  // still widens to the next one (0 to 500) and gets two ticks.
  const step = nice ? niceStep(d1 - d0, count) : 0;
  if (step) {
    const n0 = Math.floor(d0 / step) * step;
    const n1 = Math.ceil(d1 / step) * step;
    if (Number.isFinite(n0) && Number.isFinite(n1) && n1 > n0) [d0, d1] = [n0, n1];
  }
  const ticks = niceTicks(d0, d1, count);
  const [r0, r1] = range;
  const span = d1 - d0;
  const map = (v: number) => {
    const t = (v - d0) / span;
    return r0 + (Number.isFinite(t) ? t : 0) * (r1 - r0);
  };
  return { domain: [d0, d1], map, ticks };
}

const round = (v: number) => Math.round(v * 100) / 100;

// ---------------------------------------------------------------------------
// Proportion strip

export interface Segment {
  key: string;
  label: string;
  value: Num;
}

export interface SegmentBox extends Segment {
  share: number;
  x: number;
  width: number;
}

/**
 * Lay segments side by side across `width`, in order. Negative and non-finite values count as 0.
 * Non-zero segments narrower than `minWidth` are widened, and the others shrink to make room.
 */
export function layoutSegments(segments: readonly Segment[], width: number, minWidth = 0): SegmentBox[] {
  const values = segments.map((s) => Math.max(0, toNumber(s.value) ?? 0));
  const total = values.reduce((a, b) => a + b, 0);
  const w = Math.max(0, toNumber(width) ?? 0);
  let widths = values.map((v) => (total > 0 && Number.isFinite(total) ? (v / total) * w : 0));
  if (minWidth > 0 && total > 0) {
    const small = widths.map((x, i) => values[i]! > 0 && x < minWidth);
    const bumped = small.filter(Boolean).length * minWidth;
    const rest = widths.reduce((a, x, i) => a + (small[i] ? 0 : x), 0);
    const scale = rest > 0 ? Math.max(0, w - bumped) / rest : 0;
    if (bumped <= w) widths = widths.map((x, i) => (small[i] ? minWidth : x * scale));
  }
  let x = 0;
  return segments.map((s, i) => {
    const box = { ...s, share: total > 0 ? values[i]! / total : 0, x: round(x), width: round(widths[i]!) };
    x += widths[i]!;
    return box;
  });
}

// ---------------------------------------------------------------------------
// Bars

export interface BarDatum {
  key: string;
  label: string;
  /** Ignored when parts are given: the bar is their sum, stacked. */
  value?: Num;
  parts?: readonly { key: string; value: Num }[];
}

export interface BarRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BarBox extends BarRect {
  key: string;
  label: string;
  /** The label cut to `labelMax` characters, for the axis. */
  shortLabel: string;
  /** Whether the axis draws this bar's label: false only for a bar that `labelRoom` thins out. */
  showLabel: boolean;
  value: number | null;
  missing: boolean;
  parts: (BarRect & { key: string; value: number; index: number })[];
}

export interface BarOptions {
  width: number;
  height: number;
  orientation?: 'vertical' | 'horizontal';
  sort?: 'none' | 'asc' | 'desc';
  /** Share of each band left empty between bars, 0 to 0.9. */
  gap?: number;
  labelMax?: number;
  ticks?: number;
  /**
   * The least room, in px along the category axis, that each drawn label needs. Where bars are
   * narrower, only every n-th bar keeps its label, counted back from the last bar, so the last one
   * (the newest, on a time axis) is always labelled and no two labels are closer than this. Unset,
   * every bar keeps its label.
   */
  labelRoom?: number;
}

export interface BarLayout {
  bars: BarBox[];
  /** Value ticks with their position along the value axis. */
  ticks: { value: number; pos: number }[];
  /** Position of zero along the value axis. */
  baseline: number;
  orientation: 'vertical' | 'horizontal';
}

/** Bars from zero, negative values below (or left of) the baseline; stacked parts split by sign. */
export function layoutBars(data: readonly BarDatum[], opts: BarOptions): BarLayout {
  const orientation = opts.orientation ?? 'vertical';
  const width = Math.max(0, opts.width);
  const height = Math.max(0, opts.height);
  const gap = Math.min(0.9, Math.max(0, opts.gap ?? 0.2));
  const items = data.map((d) => {
    const parts = (d.parts ?? []).map((p, index) => ({ key: p.key, value: toNumber(p.value), index }));
    const value = d.parts ? parts.reduce((a, p) => a + (p.value ?? 0), 0) : toNumber(d.value);
    return { d, parts, value: d.parts && parts.every((p) => p.value === null) ? null : value };
  });
  if (opts.sort === 'asc' || opts.sort === 'desc') {
    const dir = opts.sort === 'asc' ? 1 : -1;
    items.sort((a, b) => (a.value === null ? 1 : b.value === null ? -1 : dir * (a.value - b.value)));
  }
  let lo = 0;
  let hi = 0;
  for (const it of items) {
    if (it.d.parts) {
      lo = Math.min(lo, it.parts.reduce((a, p) => a + Math.min(0, p.value ?? 0), 0));
      hi = Math.max(hi, it.parts.reduce((a, p) => a + Math.max(0, p.value ?? 0), 0));
    } else if (it.value !== null) {
      lo = Math.min(lo, it.value);
      hi = Math.max(hi, it.value);
    }
  }
  const vertical = orientation === 'vertical';
  const valueLen = vertical ? height : width;
  const bandLen = vertical ? width : height;
  const scale = linearScale([lo, hi], vertical ? [valueLen, 0] : [0, valueLen], opts.ticks ?? tickCount(valueLen, vertical ? 32 : 60));
  const base = scale.map(0);
  const band = items.length ? bandLen / items.length : 0;
  const thick = band * (1 - gap);
  // Labelled bars are `step` bands apart. A zero band leaves only the last bar's label.
  const room = toNumber(opts.labelRoom) ?? 0;
  const step = room > 0 ? (band > 0 ? Math.max(1, Math.ceil(room / band)) : Infinity) : 1;
  const rect = (slot: number, from: number, to: number): BarRect => {
    const a = Math.min(scale.map(from), scale.map(to));
    const b = Math.max(scale.map(from), scale.map(to));
    const along = slot * band + (band - thick) / 2;
    return vertical
      ? { x: round(along), y: round(a), width: round(thick), height: round(b - a) }
      : { x: round(a), y: round(along), width: round(b - a), height: round(thick) };
  };
  const bars = items.map((it, slot): BarBox => {
    const parts: BarBox['parts'] = [];
    let pos = 0;
    let neg = 0;
    for (const p of it.parts) {
      if (p.value === null || p.value === 0) continue;
      const start = p.value > 0 ? pos : neg;
      const end = start + p.value;
      if (p.value > 0) pos = end;
      else neg = end;
      parts.push({ key: p.key, value: p.value, index: p.index, ...rect(slot, start, end) });
    }
    const box = it.d.parts ? rect(slot, neg, pos) : rect(slot, 0, it.value ?? 0);
    return {
      key: it.d.key,
      label: it.d.label,
      shortLabel: truncateLabel(it.d.label, opts.labelMax ?? 16),
      showLabel: (items.length - 1 - slot) % step === 0,
      value: it.value,
      missing: it.value === null,
      parts,
      ...box,
    };
  });
  return { bars, ticks: scale.ticks.map((value) => ({ value, pos: round(scale.map(value)) })), baseline: round(base), orientation };
}

// ---------------------------------------------------------------------------
// Histogram

export interface Bin {
  x0: Num;
  x1: Num;
  count: Num;
}

export interface BinOptions {
  width: number;
  height: number;
  /** Spark mode: no ticks, no gap between bars. */
  compact?: boolean;
  ticks?: number;
}

export interface BinLayout {
  bars: (BarRect & { x0: number; x1: number; count: number; index: number })[];
  xTicks: { value: number; pos: number }[];
  yTicks: { value: number; pos: number }[];
  maxCount: number;
  /** Bins left out: non-finite edges or x1 not above x0. */
  dropped: number;
}

export function layoutBins(bins: readonly Bin[], opts: BinOptions): BinLayout {
  const valid: { x0: number; x1: number; count: number; index: number }[] = [];
  let dropped = 0;
  bins.forEach((b, index) => {
    const x0 = toNumber(b.x0);
    const x1 = toNumber(b.x1);
    if (x0 === null || x1 === null || x1 <= x0) {
      dropped++;
      return;
    }
    valid.push({ x0, x1, count: Math.max(0, toNumber(b.count) ?? 0), index });
  });
  const width = Math.max(0, opts.width);
  const height = Math.max(0, opts.height);
  const maxCount = valid.reduce((m, b) => Math.max(m, b.count), 0);
  if (!valid.length) return { bars: [], xTicks: [], yTicks: [], maxCount: 0, dropped };
  const lo = Math.min(...valid.map((b) => b.x0));
  const hi = Math.max(...valid.map((b) => b.x1));
  const xs = linearScale([lo, hi], [0, width], opts.ticks ?? tickCount(width), false);
  const ys = linearScale([0, maxCount || 1], [height, 0], opts.compact ? 2 : (opts.ticks ?? 4));
  const bars = valid.map((b) => {
    const x = xs.map(b.x0);
    const w = xs.map(b.x1) - x;
    const inset = !opts.compact && w > 3 ? 1 : 0;
    const y = b.count > 0 ? Math.min(ys.map(b.count), height - 1) : height;
    return { ...b, x: round(x + inset / 2), y: round(y), width: round(Math.max(0, w - inset)), height: round(height - y) };
  });
  const tick = (s: Scale) => s.ticks.map((value) => ({ value, pos: round(s.map(value)) }));
  return { bars, xTicks: opts.compact ? [] : tick(xs), yTicks: opts.compact ? [] : tick(ys), maxCount, dropped };
}

// ---------------------------------------------------------------------------
// Lines, areas and scatter

export interface SeriesDatum {
  key: string;
  label: string;
  points: readonly { x: Num; y: Num }[];
}

export interface SeriesOptions {
  width: number;
  height: number;
  thresholds?: readonly { label: string; value: Num }[];
  /** Start the y axis at zero. */
  zero?: boolean;
  ticks?: number;
}

export interface SeriesLayout {
  series: {
    key: string;
    label: string;
    index: number;
    /** SVG path; a missing point starts a new run. Empty when no two neighbours are valid. */
    line: string;
    area: string;
    /** `i` is the point's index in the input series (points with a missing x or y are skipped). */
    points: { x: number; y: number; px: number; py: number; i: number }[];
  }[];
  xTicks: { value: number; pos: number }[];
  yTicks: { value: number; pos: number }[];
  thresholds: { label: string; value: number; py: number }[];
}

export function layoutSeries(data: readonly SeriesDatum[], opts: SeriesOptions): SeriesLayout {
  const width = Math.max(0, opts.width);
  const height = Math.max(0, opts.height);
  const clean = data.map((s) => s.points.map((p) => ({ x: toNumber(p.x), y: toNumber(p.y) })));
  const xsAll = clean.flat().filter((p) => p.x !== null && p.y !== null);
  const thresholds = (opts.thresholds ?? []).flatMap((t) => {
    const value = toNumber(t.value);
    return value === null ? [] : [{ label: t.label, value }];
  });
  const ys = [...xsAll.map((p) => p.y!), ...thresholds.map((t) => t.value), ...(opts.zero ? [0] : [])];
  const xValues = xsAll.map((p) => p.x!);
  const xs = linearScale(xValues.length ? [Math.min(...xValues), Math.max(...xValues)] : [0, 1], [0, width], opts.ticks ?? tickCount(width), false);
  const yScale = linearScale(ys.length ? [Math.min(...ys), Math.max(...ys)] : [0, 1], [height, 0], opts.ticks ?? 5);
  const bottom = yScale.map(yScale.domain[0]);
  const series = data.map((s, index) => {
    const runs: { px: number; py: number }[][] = [];
    let run: { px: number; py: number }[] = [];
    const points: SeriesLayout['series'][number]['points'] = [];
    for (const [i, p] of clean[index]!.entries()) {
      if (p.x === null || p.y === null) {
        if (run.length) runs.push(run);
        run = [];
        continue;
      }
      const pt = { x: p.x, y: p.y, px: round(xs.map(p.x)), py: round(yScale.map(p.y)), i };
      points.push(pt);
      run.push(pt);
    }
    if (run.length) runs.push(run);
    const path = (r: { px: number; py: number }[]) => r.map((p, i) => `${i ? 'L' : 'M'}${p.px} ${p.py}`).join('');
    const lines = runs.filter((r) => r.length > 1);
    return {
      key: s.key,
      label: s.label,
      index,
      line: lines.map(path).join(''),
      area: lines.map((r) => `${path(r)}L${r[r.length - 1]!.px} ${round(bottom)}L${r[0]!.px} ${round(bottom)}Z`).join(''),
      points,
    };
  });
  const tick = (s: Scale) => s.ticks.map((value) => ({ value, pos: round(s.map(value)) }));
  return {
    series,
    xTicks: tick(xs),
    yTicks: tick(yScale),
    thresholds: thresholds.map((t) => ({ ...t, py: round(yScale.map(t.value)) })),
  };
}

/**
 * The point nearest to (x, y), up to `reach` away, so a tap or a pointer only has to come near one.
 * Of points in the same place it gives the one drawn on top, and keeps `current` when that is one of
 * them. `next` steps from `current` to the point below it, so repeated taps read each in turn.
 */
export function nearestPoint(points: readonly { px: number; py: number }[], x: number, y: number, reach: number, current: number | null = null, next = false): number | null {
  let best = -1;
  points.forEach((p, i) => {
    const d = Math.hypot(p.px - x, p.py - y);
    if (d <= reach) {
      best = i;
      reach = d;
    }
  });
  if (best < 0) return null;
  const { px, py } = points[best]!;
  const same = points.flatMap((p, i) => (Math.hypot(p.px - px, p.py - py) < 0.5 ? [i] : []));
  const place = same.indexOf(current ?? -1);
  return place < 0 ? best : next ? same.at(place - 1)! : current;
}

// ---------------------------------------------------------------------------
// Interval strip: address ranges, schedules, time windows

export interface Interval {
  key: string;
  label: string;
  /** Inclusive start. */
  start: Num;
  /** Exclusive end. */
  end: Num;
  lane?: number;
}

export interface IntervalLayout {
  blocks: { key: string; label: string; start: Num; end: Num; lane: number; x: number; width: number }[];
  /** Parts of the domain no interval covers. */
  gaps: { start: Num; end: Num; x: number; width: number }[];
  /** Parts covered by more than one interval. */
  overlaps: { start: Num; end: Num; x: number; width: number }[];
  ticks: { value: Num; x: number }[];
  lanes: number;
  /** Intervals left out: non-finite, or end not after start. */
  dropped: number;
}

type Arith<T extends Num> = { lt(a: T, b: T): boolean; frac(v: T): number };

/**
 * Lay intervals on [domain.start, domain.end) across `width`. If any value is a BigInt, all are
 * compared as BigInt (fractional numbers floor), so 128-bit ranges keep their order and gaps exact.
 */
export function layoutIntervals(
  ranges: readonly Interval[],
  domain: { start: Num; end: Num } | null,
  opts: { width: number; minWidth?: number; ticks?: number },
): IntervalLayout {
  const big = ranges.some((r) => typeof r.start === 'bigint' || typeof r.end === 'bigint') || typeof domain?.start === 'bigint' || typeof domain?.end === 'bigint';
  const conv = (v: Num): Num | null => {
    if (big) {
      if (typeof v === 'bigint') return v;
      return Number.isFinite(v) ? BigInt(Math.floor(v)) : null;
    }
    return toNumber(v);
  };
  let dropped = 0;
  const valid: { key: string; label: string; start: Num; end: Num; lane: number }[] = [];
  for (const r of ranges) {
    const start = conv(r.start);
    const end = conv(r.end);
    if (start === null || end === null || !(start < end)) {
      dropped++;
      continue;
    }
    valid.push({ key: r.key, label: r.label, start, end, lane: Math.max(0, Math.floor(r.lane ?? 0)) });
  }
  const width = Math.max(0, opts.width);
  const empty: IntervalLayout = { blocks: [], gaps: [], overlaps: [], ticks: [], lanes: 1, dropped };
  let d0 = domain ? conv(domain.start) : null;
  let d1 = domain ? conv(domain.end) : null;
  if (d0 === null || d1 === null) {
    if (!valid.length) return empty;
    d0 = valid.reduce((m, r) => (r.start < m ? r.start : m), valid[0]!.start);
    d1 = valid.reduce((m, r) => (r.end > m ? r.end : m), valid[0]!.end);
  }
  if (!(d0 < d1)) return empty;
  const lo = d0;
  const hi = d1;
  const arith: Arith<Num> = big
    ? { lt: (a, b) => a < b, frac: (v) => Number((((v as bigint) - (lo as bigint)) * 1_000_000n) / ((hi as bigint) - (lo as bigint))) / 1_000_000 }
    : { lt: (a, b) => a < b, frac: (v) => ((v as number) - (lo as number)) / ((hi as number) - (lo as number)) };
  const clamp = (v: Num): Num => (arith.lt(v, lo) ? lo : arith.lt(hi, v) ? hi : v);
  const box = (s: Num, e: Num) => {
    const x = Math.max(0, Math.min(1, arith.frac(clamp(s)))) * width;
    const x2 = Math.max(0, Math.min(1, arith.frac(clamp(e)))) * width;
    return { x: round(x), width: round(Math.max(x2 - x, opts.minWidth ?? 0)) };
  };
  const inside = valid.filter((r) => arith.lt(r.start, hi) && arith.lt(lo, r.end));
  const sorted = [...inside].sort((a, b) => (arith.lt(a.start, b.start) ? -1 : arith.lt(b.start, a.start) ? 1 : 0));
  const overlaps: IntervalLayout['overlaps'] = [];
  const gaps: IntervalLayout['gaps'] = [];
  let cursor: Num = lo;
  let maxEnd: Num | null = null;
  for (const r of sorted) {
    if (maxEnd !== null && arith.lt(r.start, maxEnd)) {
      const end = arith.lt(r.end, maxEnd) ? r.end : maxEnd;
      const last = overlaps[overlaps.length - 1];
      // Merge touching overlap pieces into one hatched region.
      if (last && !arith.lt(last.end, r.start)) {
        if (arith.lt(last.end, end)) Object.assign(last, { end }, box(last.start, end));
      } else overlaps.push({ start: r.start, end, ...box(r.start, end) });
    }
    const s = clamp(r.start);
    if (arith.lt(cursor, s)) gaps.push({ start: cursor, end: s, ...box(cursor, s) });
    const e = clamp(r.end);
    if (arith.lt(cursor, e)) cursor = e;
    if (maxEnd === null || arith.lt(maxEnd, r.end)) maxEnd = r.end;
  }
  if (arith.lt(cursor, hi)) gaps.push({ start: cursor, end: hi, ...box(cursor, hi) });
  const ticks: IntervalLayout['ticks'] = big
    ? [
        { value: lo, x: 0 },
        { value: hi, x: round(width) },
      ]
    : niceTicks(lo as number, hi as number, opts.ticks ?? 5).map((value) => ({ value, x: box(value, value).x }));
  const blocks = inside.map((r) => ({ ...r, ...box(r.start, r.end) }));
  return { blocks, gaps, overlaps, ticks, lanes: Math.max(1, ...blocks.map((b) => b.lane + 1)), dropped };
}

// ---------------------------------------------------------------------------
// DAG: layered left to right, cubic edges, cycle-safe

export interface DagNode {
  id: string;
  label: string;
  /** Border color: ok, warn, err (red) or muted (grey). */
  status?: 'ok' | 'warn' | 'err' | 'muted';
  /** A short pill at the node's right, such as a resource type: 4 characters at most fit. */
  badge?: string;
  /** Emphasis, such as a node on the critical path or the focused node. */
  highlight?: boolean;
}

export interface DagOptions {
  nodeWidth?: number;
  nodeHeight?: number;
  colGap?: number;
  rowGap?: number;
  labelMax?: number;
}

export interface DagLayout {
  /** Each input node, with its status, badge and highlight, placed. */
  nodes: (DagNode & { shortLabel: string; layer: number; order: number; x: number; y: number; width: number; height: number })[];
  /** back: the edge closes a cycle and is drawn against the flow. highlight is the input edge's. */
  edges: { from: string; to: string; d: string; back: boolean; highlight?: boolean }[];
  width: number;
  height: number;
  hasCycle: boolean;
  /** Edges left out: unknown ends, self-loops and duplicates. */
  dropped: number;
}

export function layoutDag(nodesIn: readonly DagNode[], edgesIn: readonly { from: string; to: string; highlight?: boolean }[], opts: DagOptions = {}): DagLayout {
  const nw = opts.nodeWidth ?? 140;
  const nh = opts.nodeHeight ?? 32;
  const colGap = opts.colGap ?? 56;
  const rowGap = opts.rowGap ?? 14;
  const index = new Map<string, number>();
  const nodes: DagNode[] = [];
  for (const n of nodesIn) {
    if (index.has(n.id)) continue;
    index.set(n.id, nodes.length);
    nodes.push(n);
  }
  let dropped = 0;
  let hasCycle = false;
  const seen = new Set<string>();
  const edges: { from: number; to: number; highlight?: boolean }[] = [];
  for (const e of edgesIn) {
    const from = index.get(e.from);
    const to = index.get(e.to);
    const key = `${e.from}\u0000${e.to}`;
    if (from === undefined || to === undefined || seen.has(key)) {
      dropped++;
      continue;
    }
    if (from === to) {
      dropped++;
      hasCycle = true;
      continue;
    }
    seen.add(key);
    edges.push({ from, to, highlight: e.highlight });
  }
  const out: number[][] = nodes.map(() => []);
  edges.forEach((e, i) => out[e.from]!.push(i));
  // Iterative DFS: an edge to a node still on the stack closes a cycle.
  const state = new Uint8Array(nodes.length); // 0 new, 1 on stack, 2 done
  const back = new Set<number>();
  for (let root = 0; root < nodes.length; root++) {
    if (state[root]) continue;
    const stack: [number, number][] = [[root, 0]];
    state[root] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const [v, i] = top;
      if (i < out[v]!.length) {
        top[1]++;
        const ei = out[v]![i]!;
        const w = edges[ei]!.to;
        if (state[w] === 1) back.add(ei);
        else if (state[w] === 0) {
          state[w] = 1;
          stack.push([w, 0]);
        }
      } else {
        state[v] = 2;
        stack.pop();
      }
    }
  }
  if (back.size) hasCycle = true;
  // Longest-path layers over the forward edges (Kahn order).
  const indeg = new Array<number>(nodes.length).fill(0);
  const fwd: number[][] = nodes.map(() => []);
  const preds: number[][] = nodes.map(() => []);
  edges.forEach((e, i) => {
    if (back.has(i)) return;
    fwd[e.from]!.push(e.to);
    preds[e.to]!.push(e.from);
    indeg[e.to]!++;
  });
  const layer = new Array<number>(nodes.length).fill(0);
  const queue = nodes.map((_, i) => i).filter((i) => indeg[i] === 0);
  for (let q = 0; q < queue.length; q++) {
    const v = queue[q]!;
    for (const w of fwd[v]!) {
      layer[w] = Math.max(layer[w]!, layer[v]! + 1);
      if (--indeg[w]! === 0) queue.push(w);
    }
  }
  const layers: number[][] = [];
  nodes.forEach((_, i) => (layers[layer[i]!] ??= []).push(i));
  const order = new Array<number>(nodes.length).fill(0);
  const setOrder = () => layers.forEach((l) => l?.forEach((v, i) => (order[v] = i)));
  setOrder();
  // Two barycenter sweeps to cut crossings: down by predecessors, then up by successors.
  const bary = (v: number, ns: number[]) => (ns.length ? ns.reduce((a, w) => a + order[w]!, 0) / ns.length : order[v]!);
  for (const [list, nbrs] of [
    [layers.slice(1), preds],
    [layers.slice(0, -1).reverse(), fwd],
  ] as const) {
    for (const l of list) {
      if (!l) continue;
      l.sort((a, b) => bary(a, nbrs[a]!) - bary(b, nbrs[b]!) || a - b);
      l.forEach((v, i) => (order[v] = i));
    }
  }
  const rows = Math.max(1, ...layers.map((l) => l?.length ?? 0));
  const placed = nodes.map((n, i) => ({
    ...n,
    shortLabel: truncateLabel(n.label, opts.labelMax ?? 20),
    layer: layer[i]!,
    order: order[i]!,
    x: layer[i]! * (nw + colGap),
    y: order[i]! * (nh + rowGap),
    width: nw,
    height: nh,
  }));
  const height = nodes.length ? rows * nh + (rows - 1) * rowGap : 0;
  const paths = edges.map((e, i) => {
    const a = placed[e.from]!;
    const b = placed[e.to]!;
    const sx = a.x + nw;
    const sy = a.y + nh / 2;
    const tx = b.x;
    const ty = b.y + nh / 2;
    if (!back.has(i)) {
      const c = Math.max(24, (tx - sx) / 2);
      return { from: a.id, to: b.id, d: `M${sx} ${sy}C${sx + c} ${sy} ${tx - c} ${ty} ${tx} ${ty}`, back: false, highlight: e.highlight };
    }
    // A back edge loops below both nodes, from the source's right to the target's left.
    const drop = Math.max(a.y, b.y) + nh + rowGap / 2 + 8;
    return { from: a.id, to: b.id, d: `M${sx} ${sy}C${sx + 40} ${drop} ${tx - 40} ${drop} ${tx} ${ty}`, back: true, highlight: e.highlight };
  });
  const width = nodes.length ? Math.max(...placed.map((n) => n.x + nw)) : 0;
  return { nodes: placed, edges: paths, width, height: height + (back.size ? rowGap + 16 : 0), hasCycle, dropped };
}
