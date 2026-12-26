/**
 * Thin React SVG renderers over geometry.ts (#138). CSP-native: every color, stroke and font comes
 * from dok-viz-* classes in apps/site/src/styles/charts.css; no style attribute, no innerHTML.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import {
  layoutBars,
  layoutBins,
  layoutDag,
  layoutIntervals,
  layoutSegments,
  layoutSeries,
  nearestPoint,
  type BarDatum,
  type Bin,
  type DagNode,
  type DagOptions,
  type Interval,
  type Num,
  type Segment,
  type SeriesDatum,
} from './geometry.ts';
import { downloadSvg } from './svg-export.ts';

/** dok-viz-c1 … dok-viz-c6, cycling: the --viz-1 … --viz-6 categorical colors. */
export const colorClass = (i: number) => `dok-viz-c${(((i % 6) + 6) % 6) + 1}`;

/**
 * A chart width that follows its frame (#163): pass `ref` as the chart's `frameRef` (or as the ref
 * of any element) and `width` as its width. The content box is measured, so padding and border
 * are left out. Charts otherwise draw at their own width and only shrink, leaving a void beside
 * them in a wide frame. A callback ref, so a remounted chart is measured again.
 */
export function useFrameWidth(fallback = 600, min = 200): [(el: HTMLElement | null) => void, number] {
  const [el, ref] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const o = new ResizeObserver(([e]) => {
      const w = Math.floor(e?.contentRect.width ?? 0);
      if (w > 0) setWidth(w);
    });
    o.observe(el);
    return () => o.disconnect();
  }, [el]);
  return [ref, Math.max(min, width)];
}

/**
 * A value in full, for readouts and labels. Two decimals at most, except that a value under 0.01
 * keeps three significant digits, so 0.0012 reads 0.0012 rather than 0 (#180).
 */
export const formatNumber = (v: number) =>
  v !== 0 && Math.abs(v) < 0.01
    ? v.toLocaleString('en-US', { maximumSignificantDigits: 3 })
    : v.toLocaleString('en-US', { maximumFractionDigits: 2 });

const TICK_UNITS: ReadonlyArray<readonly [number, string]> = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
];

/**
 * Axis tick labels for a set of ticks (#180). The precision follows the gap between ticks, so
 * 0, 0.001, 0.002 stay apart instead of all reading 0, and from 100,000 up values are written
 * compactly (1.5M, 2B) so they fit the axis gutter. Readouts keep formatNumber's full value.
 */
export function formatTicks(values: readonly number[]): string[] {
  const finite = [...new Set(values.filter(Number.isFinite))].sort((a, b) => a - b);
  if (!finite.length) return values.map(String);
  const max = Math.max(...finite.map(Math.abs));
  const [div, suffix] = max >= 1e5 ? TICK_UNITS.find(([d]) => max >= d)! : ([1, ''] as const);
  let step = Infinity;
  for (let i = 1; i < finite.length; i++) step = Math.min(step, finite[i]! - finite[i - 1]!);
  if (!Number.isFinite(step)) step = max || 1; // one tick: precision from its own size
  const digits = Math.min(12, Math.max(0, Math.ceil(-Math.log10(step / div) - 1e-9)));
  return values.map((v) =>
    !Number.isFinite(v) ? String(v) : v === 0 ? '0' : `${(v / div).toLocaleString('en-US', { maximumFractionDigits: digits })}${suffix}`,
  );
}
const formatNum = (v: Num) => (typeof v === 'bigint' ? v.toString() : formatNumber(v));

export interface LegendItem {
  label: string;
  /** Color index, as colorClass. */
  color: number;
}

export function ChartHint() {
  return (
    <span className="dok-viz-hint">
      <span className="dok-viz-hover">Hover</span><span className="dok-viz-tap">Tap</span> or use the arrow keys to read values.
    </span>
  );
}

export interface FrameProps {
  title: string;
  desc?: string;
  width: number;
  height: number;
  /** One readout line per focusable item, in keyboard order. */
  items?: readonly string[];
  legend?: readonly LegendItem[];
  /** The dot-grid stage behind the chart. */
  grid?: boolean;
  /** File name for the Download SVG button; no button without it. */
  download?: string;
  className?: string;
  /** Enter or Space on the chart activates the active item; charts also call it on a click. */
  onActivate?: (i: number) => void;
  /**
   * For items too small to hit: the item within `reach` of a place in the drawing, or null. A pointer
   * or a tap then only has to come near one. `next` asks for the next of several in the same place.
   */
  pick?: (x: number, y: number, reach: number, current: number | null, next: boolean) => number | null;
  /** The <figure>, for useFrameWidth. */
  frameRef?: (el: HTMLElement | null) => void;
  children: (active: number | null, setActive: (i: number | null) => void) => ReactNode;
}

/**
 * A figure with an accessible SVG (role="img", <title>, <desc>), a legend, and a readout line in
 * plain HTML. Arrow keys, Home and End move through `items`; pointer hover sets the same item.
 */
export function ChartFrame({ title, desc, width, height, items = [], legend, grid, download, className, onActivate, pick, frameRef, children }: FrameProps) {
  const id = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  /** A finger picked the active item. It stays when the finger lifts or taps elsewhere, to be read. */
  const touched = useRef(false);
  const [active, setActive] = useState<number | null>(null);
  const n = items.length;
  const current = active !== null && active < n ? active : null;
  useEffect(() => {
    if (current !== active) setActive(null);
  }, [active, current]);
  const onKey = (e: KeyboardEvent) => {
    if (!n) return;
    if ((e.key === 'Enter' || e.key === ' ') && onActivate && current !== null) {
      e.preventDefault();
      onActivate(current);
      return;
    }
    const next =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? ((current ?? -1) + 1) % n
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? ((current ?? n) - 1 + n) % n
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? n - 1
              : e.key === 'Escape'
                ? null
                : undefined;
    if (next === undefined) return;
    e.preventDefault();
    touched.current = false;
    setActive(next);
  };
  const leave = () => !touched.current && setActive(null);
  const near = (e: MouseEvent<SVGSVGElement>, next: boolean) => {
    const box = e.currentTarget.getBoundingClientRect();
    const scale = width / box.width; // Below its natural width, the drawing is shrunk to fit.
    // Up to 22 CSS px away: a 44 px target.
    return pick!((e.clientX - box.left) * scale, (e.clientY - box.top) * scale, 22 * scale, current, next);
  };
  const point = (e: PointerEvent<SVGSVGElement>) => {
    touched.current = e.pointerType === 'touch';
    if (pick && !touched.current) setActive(near(e, false) ?? current); // A touch may be a scroll, so it waits for the tap.
  };
  const picking = pick && {
    onClick: (e: MouseEvent<SVGSVGElement>) => {
      const i = near(e, !onActivate);
      setActive(i);
      if (i !== null) onActivate?.(i);
    },
  };
  return (
    <figure ref={frameRef} className={`dok-viz-frame${grid ? ' stage-grid' : ''}${onActivate ? ' dok-viz-clickable' : ''}${className ? ` ${className}` : ''}`}>
      <svg
        ref={svgRef}
        className="dok-viz-svg"
        viewBox={`0 0 ${Math.max(1, width)} ${Math.max(1, height)}`}
        width={Math.max(1, width)}
        height={Math.max(1, height)}
        role="img"
        aria-labelledby={`${id}t`}
        aria-describedby={desc ? `${id}d` : undefined}
        tabIndex={n ? 0 : undefined}
        onKeyDown={onKey}
        onPointerDown={point}
        onPointerMove={pick ? point : undefined}
        onPointerEnter={(e) => { touched.current = e.pointerType === 'touch'; }}
        onPointerLeave={leave}
        onBlur={leave}
        {...picking}
      >
        <title id={`${id}t`}>{title}</title>
        {desc && <desc id={`${id}d`}>{desc}</desc>}
        {children(current, setActive)}
      </svg>
      {legend && legend.length > 0 && (
        <ul className="dok-viz-legend">
          {legend.map((l) => (
            <li key={l.label}>
              <span className={`dok-viz-swatch ${colorClass(l.color)}`} aria-hidden="true" />
              {l.label}
            </li>
          ))}
        </ul>
      )}
      {(n > 0 || download) && (
        <div className="dok-viz-bar">
          {n > 0 && (
            <p className="dok-viz-readout" aria-live="polite">
              {current === null ? <ChartHint /> : items[current]}
            </p>
          )}
          {download && (
            <button
              type="button"
              className="btn btn-subtle dok-viz-download"
              onClick={() => {
                // The file never shows an active item, so save once React has cleared it.
                setActive(null);
                setTimeout(downloadSvg, 0, svgRef.current!, download);
              }}
            >
              Download SVG
            </button>
          )}
        </div>
      )}
    </figure>
  );
}

type Common = Pick<FrameProps, 'title' | 'desc' | 'grid' | 'download' | 'className' | 'frameRef'> & {
  /** A click, or Enter or Space on the active item: the item's key (segment, bar, "series:index" point or node id). */
  onActivate?: (key: string) => void;
};
/** Hover sets the active item; with an activate handler, a click activates it. */
const hover = (set: (i: number | null) => void, i: number, act?: (i: number) => void) => ({ onPointerEnter: () => set(i), onClick: act && (() => act(i)) });
/** Turns a key handler into ChartFrame's index handler, or undefined when there is none. */
const by = (keys: readonly string[], f?: (key: string) => void) => f && ((i: number) => i < keys.length && f(keys[i]!));
const on = (active: number | null, i: number) => (active === i ? ' dok-viz-active' : '');

// ---------------------------------------------------------------------------

export function ProportionStrip({ segments, width = 600, height = 24, format = formatNumber, onActivate, ...frame }: Common & { segments: readonly Segment[]; width?: number; height?: number; format?: (v: number) => string }) {
  const boxes = layoutSegments(segments, width, 2);
  const items = boxes.map((b) => `${b.label}: ${format(Number(b.value))} (${Math.round(b.share * 1000) / 10}%)`);
  const act = by(boxes.map((b) => b.key), onActivate);
  return (
    <ChartFrame {...frame} width={width} height={height} items={items} onActivate={act} legend={boxes.map((b, i) => ({ label: b.label, color: i }))}>
      {(active, set) =>
        boxes.map((b, i) =>
          b.width > 0 ? <rect key={b.key} className={`dok-viz-mark ${colorClass(i)}${on(active, i)}`} x={b.x} y={0} width={b.width} height={height} {...hover(set, i, act)} /> : null,
        )
      }
    </ChartFrame>
  );
}

const M = { top: 8, right: 8, bottom: 22, left: 44 };

/** Tick labels for an x axis: formatTicks unless the chart was given its own format. */
const xTickLabels = (ticks: readonly { value: number }[], format: (v: number) => string) =>
  format === formatNumber ? formatTicks(ticks.map((t) => t.value)) : ticks.map((t) => format(t.value));

function ValueTicks({ ticks, vertical, length, offset, suffix }: { suffix?: string; ticks: { value: number; pos: number }[]; vertical: boolean; length: number; offset: number; }) {
  const labels = formatTicks(ticks.map((t) => t.value));
  return (
    <g className="dok-viz-axis">
      {ticks.map((t, i) =>
        vertical ? (
          <g key={t.value}>
            <line className="dok-viz-gridline" x1={offset} x2={offset + length} y1={t.pos + M.top} y2={t.pos + M.top} />
            <text className="dok-viz-tick" x={offset - 4} y={t.pos + M.top} textAnchor="end" dominantBaseline="middle">
              {labels[i]}{suffix}
            </text>
          </g>
        ) : (
          <g key={t.value}>
            <line className="dok-viz-gridline" x1={t.pos + offset} x2={t.pos + offset} y1={M.top} y2={M.top + length} />
            <text className="dok-viz-tick" x={t.pos + offset} y={M.top + length + 14} textAnchor="middle">
              {labels[i]}{suffix}
            </text>
          </g>
        ),
      )}
    </g>
  );
}

export function BarChart({
  data,
  width = 600,
  height = 280,
  orientation = 'vertical',
  sort,
  format = formatNumber,
  tickSuffix,
  partLabels,
  readout,
  labelRoom,
  onActivate,
  ...frame
}: Common & {
  data: readonly BarDatum[];
  width?: number;
  height?: number;
  orientation?: 'vertical' | 'horizontal';
  sort?: 'none' | 'asc' | 'desc';
  format?: (v: number) => string;
  tickSuffix?: string;
  partLabels?: readonly string[];
  /** The readout line for a bar, in place of "label: value", such as an exact value from the source. */
  readout?: (bar: { key: string; label: string; value: number | null }) => string;
  /**
   * Thin the bar labels so each drawn one has this many px along the axis, such as 68 for a date
   * at 11px: every n-th label is drawn, counted back from the last bar, which always keeps its
   * label. Every bar keeps its value in the readout. A vertical chart whose labels are thinned
   * also widens its right margin to half this, so the last label stays inside the drawing.
   */
  labelRoom?: number;
}) {
  const vertical = orientation === 'vertical';
  const left = vertical ? M.left : 110;
  const room = labelRoom !== undefined && Number.isFinite(labelRoom) && labelRoom > 0 ? labelRoom : 0;
  const thinned = vertical && room > 0 && (width - left - M.right) / Math.max(1, data.length) < room;
  // Keep the last percentage label inside the horizontal chart on narrow screens.
  const right = Math.max(M.right, !vertical && tickSuffix ? 24 : 0, thinned ? room / 2 : 0);
  const w = width - left - right;
  const h = height - M.top - M.bottom;
  const l = layoutBars(data, { width: w, height: h, orientation, sort, labelMax: vertical ? 10 : 16, labelRoom: room });
  const items = l.bars.map((b) => (readout ? readout(b) : `${b.label}: ${b.value === null ? 'no value' : format(b.value)}`));
  const legend = partLabels?.map((label, color) => ({ label, color }));
  const act = by(l.bars.map((b) => b.key), onActivate);
  return (
    <ChartFrame {...frame} width={width} height={height} items={items} legend={legend} onActivate={act}>
      {(active, set) => (
        <>
          <ValueTicks ticks={l.ticks} suffix={tickSuffix} vertical={vertical} length={vertical ? w : h} offset={left} />
          <g transform={`translate(${left} ${M.top})`}>
            {l.bars.map((b, i) => (
              <g key={b.key} className={`dok-viz-bargroup${on(active, i)}`} {...hover(set, i, act)}>
                {b.parts.length
                  ? b.parts.map((p) => <rect key={p.key} className={`dok-viz-mark ${colorClass(p.index)}`} x={p.x} y={p.y} width={p.width} height={p.height} />)
                  : !b.missing && <rect className={`dok-viz-mark ${colorClass(0)}${b.value! < 0 ? ' dok-viz-negative' : ''}`} x={b.x} y={b.y} width={b.width} height={b.height} />}
                {b.showLabel && (
                  <text
                    className="dok-viz-label"
                    x={vertical ? b.x + b.width / 2 : -6}
                    y={vertical ? h + 14 : b.y + b.height / 2}
                    textAnchor={vertical ? 'middle' : 'end'}
                    dominantBaseline={vertical ? undefined : 'middle'}
                  >
                    {b.shortLabel}
                  </text>
                )}
              </g>
            ))}
            <line className="dok-viz-baseline" x1={vertical ? 0 : l.baseline} x2={vertical ? w : l.baseline} y1={vertical ? l.baseline : 0} y2={vertical ? l.baseline : h} />
          </g>
        </>
      )}
    </ChartFrame>
  );
}

export function Histogram({ bins, width = 600, height = 200, compact = false, format = formatNumber, ...frame }: Omit<Common, 'onActivate'> & { bins: readonly Bin[]; width?: number; height?: number; compact?: boolean; format?: (v: number) => string }) {
  const left = compact ? 0 : M.left;
  const top = compact ? 0 : M.top;
  const w = width - left - (compact ? 0 : M.right);
  const h = height - top - (compact ? 0 : M.bottom);
  const l = layoutBins(bins, { width: w, height: h, compact });
  const items = l.bars.map((b) => `${format(b.x0)} to ${format(b.x1)}: ${formatNumber(b.count)}`);
  return (
    <ChartFrame {...frame} width={width} height={height} items={items}>
      {(active, set) => (
        <>
          {!compact && <ValueTicks ticks={l.yTicks} vertical length={w} offset={left} />}
          <g transform={`translate(${left} ${top})`}>
            {l.bars.map((b, i) => (
              <g key={b.index} className={on(active, i).trim() || undefined} {...hover(set, i)}>
                <rect className="dok-viz-hit" x={b.x} y={0} width={Math.max(b.width, 1)} height={h} />
                {b.height > 0 && <rect className={`dok-viz-mark ${colorClass(0)}`} x={b.x} y={b.y} width={b.width} height={b.height} />}
              </g>
            ))}
            {!compact &&
              l.xTicks.map((t, i) => (
                <text key={t.value} className="dok-viz-tick" x={t.pos} y={h + 14} textAnchor="middle">
                  {xTickLabels(l.xTicks, format)[i]}
                </text>
              ))}
          </g>
        </>
      )}
    </ChartFrame>
  );
}

export function LineChart({
  series,
  thresholds,
  mode = 'line',
  width = 600,
  height = 260,
  zero,
  formatX = formatNumber,
  formatY = formatNumber,
  tickSuffix,
  readout,
  onActivate,
  ...frame
}: Common & {
  series: readonly SeriesDatum[];
  thresholds?: readonly { label: string; value: Num }[];
  mode?: 'line' | 'area' | 'scatter';
  width?: number;
  height?: number;
  zero?: boolean;
  formatX?: (v: number) => string;
  formatY?: (v: number) => string;
  tickSuffix?: string;
  /** The readout line for a point, by its series and its index in that series' input points. */
  readout?: (series: { key: string; label: string }, i: number) => string;
}) {
  const w = width - M.left - M.right;
  const h = height - M.top - M.bottom;
  const l = layoutSeries(series, { width: w, height: h, thresholds, zero });
  const flat = l.series.flatMap((s) => s.points.map((p) => ({ s, p })));
  const items = flat.map(({ s, p }) => (readout ? readout(s, p.i) : `${s.label}: ${formatX(p.x)}, ${formatY(p.y)}`));
  // A point's key is "series key:input index".
  const act = by(flat.map(({ s, p }) => `${s.key}:${p.i}`), onActivate);
  const places = flat.map(({ p }) => p);
  const circle = ({ s, p }: (typeof flat)[number], i: number, active: number | null) => (
    <circle
      key={i}
      className={`dok-viz-point ${colorClass(s.index)}${mode === 'scatter' ? ' dok-viz-scatter' : ''}${on(active, i)}`}
      cx={p.px}
      cy={p.py}
      r={mode === 'scatter' || active === i ? 3.5 : 2}
    />
  );
  // Made once, so React skips all but the active point as a pointer moves over 1,000 of them.
  const circles = flat.map((f, i) => circle(f, i, null));
  return (
    <ChartFrame {...frame} width={width} height={height} items={items} onActivate={act} pick={(x, y, ...rest) => nearestPoint(places, x - M.left, y - M.top, ...rest)} legend={series.length > 1 ? series.map((s, color) => ({ label: s.label, color })) : undefined}>
      {(active) => (
        <>
          <ValueTicks ticks={l.yTicks} suffix={tickSuffix} vertical length={w} offset={M.left} />
          <g transform={`translate(${M.left} ${M.top})`}>
            {l.xTicks.map((t, i) => (
              <text key={t.value} className="dok-viz-tick" x={t.pos} y={h + 14} textAnchor="middle">
                {xTickLabels(l.xTicks, formatX)[i]}
              </text>
            ))}
            {l.thresholds.map((t) => (
              <g key={t.label} className="dok-viz-threshold">
                <line x1={0} x2={w} y1={t.py} y2={t.py} />
                <text className="dok-viz-tick" x={w} y={t.py - 4} textAnchor="end">
                  {t.label}
                </text>
              </g>
            ))}
            {l.series.map((s) => (
              <g key={s.key} className={colorClass(s.index)}>
                {mode === 'area' && s.area && <path className="dok-viz-area" d={s.area} />}
                {mode !== 'scatter' && s.line && <path className="dok-viz-line" d={s.line} />}
              </g>
            ))}
            {circles.map((c, i) => (i === active ? circle(flat[i]!, i, i) : c))}
          </g>
        </>
      )}
    </ChartFrame>
  );
}

export function IntervalStrip({
  ranges,
  domain = null,
  width = 600,
  laneHeight = 22,
  format = formatNum,
  ...frame
}: Omit<Common, 'onActivate'> & { ranges: readonly Interval[]; domain?: { start: Num; end: Num } | null; width?: number; laneHeight?: number; format?: (v: Num) => string }) {
  const hatch = `dok-viz-hatch-${useId().replace(/[^\w-]/g, '')}`;
  const l = layoutIntervals(ranges, domain, { width, minWidth: 1 });
  const lanesH = l.lanes * (laneHeight + 4);
  const height = lanesH + 18;
  const items = l.blocks.map((b) => `${b.label}: ${format(b.start)} to ${format(b.end)}`);
  return (
    <ChartFrame {...frame} width={width} height={height} items={items}>
      {(active, set) => (
        <>
          <defs>
            <pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line className="dok-viz-hatchline" x1="0" y1="0" x2="0" y2="6" />
            </pattern>
          </defs>
          {l.gaps.map((g, i) => (
            <rect key={`g${i}`} className="dok-viz-gap" x={g.x} y={0} width={g.width} height={lanesH - 4} />
          ))}
          {l.blocks.map((b, i) => (
            <rect key={b.key} className={`dok-viz-mark ${colorClass(i)}${on(active, i)}`} x={b.x} y={b.lane * (laneHeight + 4)} width={b.width} height={laneHeight} {...hover(set, i)} />
          ))}
          {l.overlaps.map((o, i) => (
            <rect key={`o${i}`} className="dok-viz-overlap" x={o.x} y={0} width={Math.max(o.width, 1)} height={lanesH - 4} fill={`url(#${hatch})`} />
          ))}
          {l.ticks.map((t, i) => (
            <text key={i} className="dok-viz-tick" x={t.x} y={height - 4} textAnchor={i === 0 ? 'start' : i === l.ticks.length - 1 ? 'end' : 'middle'}>
              {format(t.value)}
            </text>
          ))}
        </>
      )}
    </ChartFrame>
  );
}

export function DagGraph({
  nodes,
  edges,
  options,
  readout,
  onActivate,
  ...frame
}: Common & {
  nodes: readonly DagNode[];
  /** An edge with `highlight` is drawn emphasized, such as one on the critical path. */
  edges: readonly { from: string; to: string; highlight?: boolean }[];
  options?: DagOptions;
  /** The readout line for a node, by id, in place of "label, depends on …". */
  readout?: (id: string) => string;
}) {
  const arrow = `dok-viz-arrow-${useId().replace(/[^\w-]/g, '')}`;
  // A badge takes the node's right end: callers that set badges should lower options.labelMax (15 fits).
  const l = layoutDag(nodes, edges, options);
  const pad = 8;
  const items = l.nodes.map((n) => {
    if (readout) return readout(n.id);
    const up = l.edges.filter((e) => e.to === n.id).map((e) => e.from);
    return `${n.label}${up.length ? `, depends on ${up.join(', ')}` : ', no upstream'}`;
  });
  const act = by(l.nodes.map((n) => n.id), onActivate);
  return (
    <ChartFrame {...frame} width={l.width + pad * 2} height={l.height + pad * 2} items={items} onActivate={act}>
      {(active, set) => {
        const focus = active === null ? null : (l.nodes[active]?.id ?? null);
        return (
          <g transform={`translate(${pad} ${pad})`}>
            <defs>
              <marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                <path className="dok-viz-arrowhead" d="M0 0L8 4L0 8Z" />
              </marker>
            </defs>
            {l.edges.map((e) => (
              <path
                key={`${e.from}>${e.to}`}
                className={`dok-viz-edge${e.back ? ' dok-viz-edge-back' : ''}${e.highlight ? ' dok-viz-highlight' : ''}${focus && (e.from === focus || e.to === focus) ? ' dok-viz-active' : ''}`}
                d={e.d}
                markerEnd={`url(#${arrow})`}
              />
            ))}
            {l.nodes.map((n, i) => {
              const cy = n.y + n.height / 2;
              return (
                <g key={n.id} className={`dok-viz-node${n.status ? ` dok-viz-status-${n.status}` : ''}${n.highlight ? ' dok-viz-highlight' : ''}${on(active, i)}`} {...hover(set, i, act)}>
                  <rect x={n.x} y={n.y} width={n.width} height={n.height} rx={6} />
                  <text className="dok-viz-label" x={n.x + 8} y={cy} dominantBaseline="middle">
                    {n.shortLabel}
                  </text>
                  {n.badge && (
                    <g className="dok-viz-badge">
                      <rect x={n.x + n.width - 34} y={cy - 8} width={28} height={16} rx={8} />
                      <text x={n.x + n.width - 20} y={cy} textAnchor="middle" dominantBaseline="middle">
                        {n.badge}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>
        );
      }}
    </ChartFrame>
  );
}
