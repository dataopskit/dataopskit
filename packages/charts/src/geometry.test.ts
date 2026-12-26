import { describe, expect, it } from 'vitest';
import {
  layoutBars,
  tickCount,
  layoutBins,
  layoutDag,
  layoutIntervals,
  layoutSegments,
  layoutSeries,
  linearScale,
  nearestPoint,
  niceTicks,
  toNumber,
  truncateLabel,
} from './geometry.ts';

const finite = (o: unknown): boolean => {
  if (typeof o === 'number') return Number.isFinite(o);
  if (Array.isArray(o)) return o.every(finite);
  if (o && typeof o === 'object') return Object.values(o).every(finite);
  return true;
};
const noNaNPath = (d: string) => !/NaN|Infinity/.test(d);

describe('toNumber, truncateLabel, ticks and scales', () => {
  it('guards NaN, Infinity and non-numbers; clamps huge BigInt', () => {
    expect(toNumber(NaN)).toBeNull();
    expect(toNumber(Infinity)).toBeNull();
    expect(toNumber('3')).toBeNull();
    expect(toNumber(12n)).toBe(12);
    expect(toNumber(10n ** 400n)).toBe(Number.MAX_VALUE);
    expect(toNumber(-(10n ** 400n))).toBe(-Number.MAX_VALUE);
  });

  it('truncates by code point with an ellipsis', () => {
    expect(truncateLabel('orders', 10)).toBe('orders');
    expect(truncateLabel('stg_orders_daily', 8)).toBe('stg_ord…');
    expect(truncateLabel('😀😀😀😀', 3)).toBe('😀😀…');
    expect(truncateLabel('abc', 0)).toBe('');
  });

  it('nice ticks for ordinary, tiny, huge, negative and degenerate ranges', () => {
    expect(niceTicks(0, 100, 5)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(0, 0.003, 3)).toEqual([0, 0.001, 0.002, 0.003]);
    expect(niceTicks(-50, 50, 4)).toEqual([-50, 0, 50]);
    expect(niceTicks(5, 5)).toEqual([5]);
    expect(niceTicks(NaN, 1)).toEqual([]);
    expect(niceTicks(1e300, 1.7e308).length).toBeGreaterThan(0);
    expect(finite(niceTicks(1e300, 1.7e308))).toBe(true);
    expect(niceTicks(100, 0)).toEqual(niceTicks(0, 100));
  });

  it('a zero-width domain widens instead of dividing by zero', () => {
    const s = linearScale([7, 7], [0, 100]);
    expect(Number.isFinite(s.map(7))).toBe(true);
    expect(s.domain[0]).toBeLessThan(7);
    expect(linearScale([0, 0], [0, 10]).domain).toEqual([-1, 1]);
    expect(Number.isFinite(linearScale([NaN, 1], [0, 10]).map(0.5))).toBe(true);
  });
});

describe('tickCount (#163)', () => {
  it('gives 5 ticks with room, fewer on a short axis, never under 2', () => {
    expect(tickCount(600)).toBe(5);
    expect(tickCount(204)).toBe(3);
    expect(tickCount(90)).toBe(2);
    expect(tickCount(0)).toBe(2);
    expect(tickCount(NaN)).toBe(2);
    expect(tickCount(200, 32)).toBe(5);
  });

  it('thins a narrow horizontal bar axis, and keeps a vertical one at 5', () => {
    const data = [{ key: 'a', label: 'a', value: 438 }];
    expect(layoutBars(data, { width: 70, height: 100, orientation: 'horizontal' }).ticks.length).toBeLessThanOrEqual(3);
    expect(layoutBars(data, { width: 470, height: 100, orientation: 'horizontal' }).ticks.length).toBeGreaterThanOrEqual(5);
    expect(layoutBars(data, { width: 300, height: 200 }).ticks.length).toBeGreaterThanOrEqual(5);
    expect(layoutBars(data, { width: 70, height: 100, orientation: 'horizontal', ticks: 5 }).ticks.length).toBeGreaterThanOrEqual(5);
    // Two ticks still reach a round end: 0 and 500 for a top value of 438, not 0 alone.
    expect(layoutBars(data, { width: 80, height: 100, orientation: 'horizontal' }).ticks.map((t) => t.value)).toEqual([0, 500]);
  });
});

describe('layoutSegments', () => {
  it('splits the width by share, in order', () => {
    const s = layoutSegments(
      [
        { key: 'a', label: 'Added', value: 30 },
        { key: 'b', label: 'Removed', value: 10 },
        { key: 'c', label: 'Same', value: 60 },
      ],
      200,
    );
    expect(s.map((b) => [b.x, b.width, b.share])).toEqual([
      [0, 60, 0.3],
      [60, 20, 0.1],
      [80, 120, 0.6],
    ]);
  });

  it('empty, all-zero, negative and NaN inputs give zero widths, never NaN', () => {
    expect(layoutSegments([], 100)).toEqual([]);
    const z = layoutSegments([{ key: 'a', label: 'a', value: 0 }, { key: 'b', label: 'b', value: -5 }, { key: 'c', label: 'c', value: NaN }], 100);
    expect(z.every((b) => b.width === 0 && b.share === 0)).toBe(true);
    expect(finite(z.map(({ x, width, share }) => ({ x, width, share })))).toBe(true);
  });

  it('a single segment fills the strip; BigInt values work; tiny shares get the minimum width', () => {
    expect(layoutSegments([{ key: 'a', label: 'a', value: 5n }], 80)[0]).toMatchObject({ x: 0, width: 80, share: 1 });
    const s = layoutSegments([{ key: 'big', label: 'big', value: 1_000_000 }, { key: 'tiny', label: 'tiny', value: 1 }], 100, 2);
    expect(s[1]!.width).toBe(2);
    expect(s[0]!.width + s[1]!.width).toBeCloseTo(100, 1);
  });
});

describe('layoutBars', () => {
  const data = [
    { key: 'a', label: 'alpha', value: 10 },
    { key: 'b', label: 'beta', value: -5 },
    { key: 'c', label: 'a very long category name', value: 25 },
  ];

  it('vertical bars rise from the zero baseline; negative bars hang below it', () => {
    const l = layoutBars(data, { width: 300, height: 100 });
    const [a, b] = l.bars;
    expect(a!.y + a!.height).toBeCloseTo(l.baseline, 1);
    expect(b!.y).toBeCloseTo(l.baseline, 1);
    expect(l.ticks.some((t) => t.value === 0)).toBe(true);
    expect(l.bars[2]!.shortLabel).toBe('a very long cat…');
  });

  it('horizontal, sorted, with a missing value kept as a slot', () => {
    const l = layoutBars([...data, { key: 'd', label: 'none', value: NaN }], { width: 300, height: 200, orientation: 'horizontal', sort: 'desc' });
    expect(l.bars.map((b) => b.key)).toEqual(['c', 'a', 'b', 'd']);
    expect(l.bars[3]).toMatchObject({ missing: true, value: null, width: 0 });
    expect(l.bars[0]!.x).toBeCloseTo(l.baseline, 1);
    expect(finite(l.bars.map(({ x, y, width, height }) => [x, y, width, height]))).toBe(true);
  });

  it('stacked parts split by sign and sum to the bar', () => {
    const l = layoutBars([{ key: 'w', label: 'wh', parts: [{ key: 'active', value: 6 }, { key: 'idle', value: 4 }, { key: 'credit', value: -2 }] }], { width: 100, height: 120 });
    const bar = l.bars[0]!;
    expect(bar.value).toBe(8);
    expect(bar.parts.map((p) => p.key)).toEqual(['active', 'idle', 'credit']);
    const [p0, p1, p2] = bar.parts;
    expect(p1!.y + p1!.height).toBeCloseTo(p0!.y, 1);
    expect(p2!.y).toBeCloseTo(l.baseline, 1);
  });

  it('empty input and huge values stay finite', () => {
    expect(layoutBars([], { width: 100, height: 100 }).bars).toEqual([]);
    const l = layoutBars([{ key: 'x', label: 'x', value: 1e308 }, { key: 'y', label: 'y', value: 10n ** 20n }], { width: 100, height: 100 });
    expect(finite(l.bars.map(({ x, y, width, height }) => [x, y, width, height]))).toBe(true);
  });

  describe('labelRoom thins the labels', () => {
    const days = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `d${i}`, label: `day ${i}`, value: i % 7 }));
    const labelled = (l: ReturnType<typeof layoutBars>) => l.bars.flatMap((b, i) => (b.showLabel ? [i] : []));
    const centre = (b: { x: number; width: number }) => b.x + b.width / 2;

    it('labels every bar without it, and lays the bars out the same with it', () => {
      const plain = layoutBars(days(30), { width: 300, height: 100 });
      expect(plain.bars.every((b) => b.showLabel)).toBe(true);
      const thinned = layoutBars(days(30), { width: 300, height: 100, labelRoom: 68 });
      const geometry = (l: ReturnType<typeof layoutBars>) => ({ ...l, bars: l.bars.map(({ showLabel: _, ...b }) => b) });
      expect(geometry(thinned)).toEqual(geometry(plain));
    });

    it('keeps every n-th label counted back from the last bar, never closer than the room', () => {
      // 30 bars of 10 px: a label every 7 bars, from the last one back.
      const l = layoutBars(days(30), { width: 300, height: 100, labelRoom: 68 });
      expect(labelled(l)).toEqual([1, 8, 15, 22, 29]);
      const xs = labelled(l).map((i) => centre(l.bars[i]!));
      for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeGreaterThanOrEqual(68);
    });

    it('always labels the last bar, whatever the count and width', () => {
      for (const n of [1, 2, 7, 30, 31, 400, 4_200]) {
        for (const width of [0, 1, 150, 300, 1_300]) {
          const l = layoutBars(days(n), { width, height: 100, labelRoom: 68 });
          expect(l.bars[n - 1]!.showLabel, `${n} bars across ${width} px`).toBe(true);
          const xs = labelled(l).map((i) => centre(l.bars[i]!));
          for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!, `${n} bars across ${width} px`).toBeGreaterThanOrEqual(68 - 0.05);
        }
      }
    });

    it('keeps every label where bars are wide enough, and only the last where they have no width', () => {
      expect(labelled(layoutBars(days(4), { width: 300, height: 100, labelRoom: 68 }))).toEqual([0, 1, 2, 3]);
      expect(labelled(layoutBars(days(5), { width: 0, height: 100, labelRoom: 68 }))).toEqual([4]);
    });

    it('ignores a room that is zero, negative or not finite', () => {
      for (const labelRoom of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(labelled(layoutBars(days(30), { width: 300, height: 100, labelRoom }))).toHaveLength(30);
      }
    });

    it('counts from the last bar as drawn, after sorting, and works across horizontal rows too', () => {
      const l = layoutBars(days(10), { width: 100, height: 300, orientation: 'horizontal', sort: 'asc', labelRoom: 60 });
      // 10 rows of 30 px: a label every 2 rows, from the bottom row up.
      expect(labelled(l)).toEqual([1, 3, 5, 7, 9]);
      expect(l.bars[9]!.value).toBe(Math.max(...l.bars.map((b) => b.value!)));
    });
  });
});

describe('layoutBins', () => {
  it('lays out bins on a shared x scale, tallest at the top', () => {
    const l = layoutBins(
      [
        { x0: 0, x1: 10, count: 4 },
        { x0: 10, x1: 20, count: 8 },
        { x0: 20, x1: 30, count: 0 },
      ],
      { width: 300, height: 100 },
    );
    expect(l.maxCount).toBe(8);
    expect(l.bars[1]!.y).toBeLessThan(l.bars[0]!.y);
    expect(l.bars[2]!.height).toBe(0);
    expect(l.xTicks.length).toBeGreaterThan(1);
  });

  it('compact mode has no ticks and no gaps; bad bins are dropped and counted', () => {
    const l = layoutBins(
      [
        { x0: 0, x1: 1, count: 2 },
        { x0: 1, x1: 1, count: 3 },
        { x0: NaN, x1: 2, count: 1 },
        { x0: 2, x1: 3, count: -4 },
      ],
      { width: 60, height: 20, compact: true },
    );
    expect(l.dropped).toBe(2);
    expect(l.xTicks).toEqual([]);
    // Domain 0 to 3 across 60 px: each valid bin is 20 px, with no gap in compact mode.
    expect(l.bars.map((b) => [b.x, b.width])).toEqual([
      [0, 20],
      [40, 20],
    ]);
    expect(l.bars[1]!.count).toBe(0);
    expect(layoutBins([], { width: 10, height: 10 })).toMatchObject({ bars: [], maxCount: 0 });
  });

  it('a single-value bin and BigInt counts', () => {
    const l = layoutBins([{ x0: 5, x1: 6, count: 3n }], { width: 50, height: 50 });
    expect(l.bars).toHaveLength(1);
    expect(l.bars[0]!.height).toBeGreaterThan(0);
  });
});

describe('layoutSeries', () => {
  it('draws lines, breaks runs at missing points, and places thresholds', () => {
    const l = layoutSeries(
      [{ key: 'burn', label: 'Burn', points: [{ x: 0, y: 1 }, { x: 1, y: 2 }, { x: 2, y: NaN }, { x: 3, y: 4 }, { x: 4, y: 3 }] }],
      { width: 200, height: 100, thresholds: [{ label: 'Budget', value: 10 }] },
    );
    const s = l.series[0]!;
    expect(s.line.match(/M/g)).toHaveLength(2);
    expect(s.points).toHaveLength(4);
    expect(noNaNPath(s.line) && noNaNPath(s.area)).toBe(true);
    expect(l.thresholds[0]!.py).toBeLessThan(s.points[0]!.py);
    expect(s.area.endsWith('Z')).toBe(true);
  });

  it('a single point has no line but still a point; all-equal values do not divide by zero', () => {
    const one = layoutSeries([{ key: 'a', label: 'a', points: [{ x: 3, y: 3 }] }], { width: 100, height: 50 });
    expect(one.series[0]!.line).toBe('');
    expect(finite(one.series[0]!.points)).toBe(true);
    const flat = layoutSeries([{ key: 'a', label: 'a', points: [{ x: 0, y: 5 }, { x: 1, y: 5 }] }], { width: 100, height: 50 });
    expect(noNaNPath(flat.series[0]!.line)).toBe(true);
    expect(layoutSeries([], { width: 10, height: 10 }).series).toEqual([]);
  });

  it('negative values and zero-based axes', () => {
    const l = layoutSeries([{ key: 'a', label: 'a', points: [{ x: 0, y: -3 }, { x: 1, y: 2 }] }], { width: 100, height: 100, zero: true });
    expect(l.yTicks.some((t) => t.value === 0)).toBe(true);
    expect(finite(l.series[0]!.points)).toBe(true);
  });
});

describe('layoutSeries point indexes (#143)', () => {
  it('each kept point keeps its index in the input, past skipped ones', () => {
    const l = layoutSeries(
      [{ key: 's', label: 'S', points: [{ x: 0, y: 1 }, { x: 1, y: Number.NaN }, { x: 2, y: 3 }, { x: 3, y: null as unknown as number }, { x: 4, y: 5 }] }],
      { width: 100, height: 50 },
    );
    expect(l.series[0]!.points.map((p) => p.i)).toEqual([0, 2, 4]);
  });
});

describe('layoutIntervals', () => {
  it('finds gaps and overlaps on a number domain', () => {
    const l = layoutIntervals(
      [
        { key: 'a', label: 'A', start: 0, end: 40 },
        { key: 'b', label: 'B', start: 30, end: 50 },
        { key: 'c', label: 'C', start: 70, end: 80 },
      ],
      { start: 0, end: 100 },
      { width: 100 },
    );
    expect(l.overlaps.map((o) => [o.start, o.end])).toEqual([[30, 40]]);
    expect(l.gaps.map((g) => [g.start, g.end])).toEqual([
      [50, 70],
      [80, 100],
    ]);
    expect(l.blocks.map((b) => [b.x, b.width])).toEqual([
      [0, 40],
      [30, 20],
      [70, 10],
    ]);
  });

  it('keeps 128-bit IPv6 ranges exact with BigInt', () => {
    const base = 0x20010db8n << 96n;
    const size = 1n << 64n; // a /64
    const l = layoutIntervals(
      [
        { key: 'a', label: '2001:db8::/64', start: base, end: base + size },
        { key: 'b', label: '2001:db8:0:2::/64', start: base + 2n * size, end: base + 3n * size },
      ],
      { start: base, end: base + 4n * size },
      { width: 400 },
    );
    expect(l.gaps.map((g) => [g.start, g.end])).toEqual([
      [base + size, base + 2n * size],
      [base + 3n * size, base + 4n * size],
    ]);
    expect(l.blocks.map((b) => [b.x, b.width])).toEqual([
      [0, 100],
      [200, 100],
    ]);
    expect(l.ticks.map((t) => t.value)).toEqual([base, base + 4n * size]);
  });

  it('nested and chained overlaps merge; invalid ranges are dropped; an empty input is empty', () => {
    const l = layoutIntervals(
      [
        { key: 'a', label: 'a', start: 0, end: 100 },
        { key: 'b', label: 'b', start: 10, end: 20 },
        { key: 'c', label: 'c', start: 15, end: 30 },
        { key: 'bad', label: 'bad', start: 5, end: 5 },
        { key: 'nan', label: 'nan', start: NaN, end: 3 },
      ],
      null,
      { width: 100 },
    );
    expect(l.dropped).toBe(2);
    expect(l.overlaps.map((o) => [o.start, o.end])).toEqual([[10, 30]]);
    expect(l.gaps).toEqual([]);
    expect(layoutIntervals([], null, { width: 10 })).toMatchObject({ blocks: [], dropped: 0 });
  });

  it('clips blocks to the domain and counts lanes', () => {
    const l = layoutIntervals([{ key: 'a', label: 'a', start: -10, end: 10, lane: 2 }], { start: 0, end: 20 }, { width: 200 });
    expect(l.blocks[0]).toMatchObject({ x: 0, width: 100, lane: 2 });
    expect(l.lanes).toBe(3);
  });
});

describe('layoutDag', () => {
  const nodes = ['src', 'stg', 'int', 'mart', 'report'].map((id) => ({ id, label: id }));

  it('layers left to right by longest path', () => {
    const l = layoutDag(nodes, [
      { from: 'src', to: 'stg' },
      { from: 'stg', to: 'int' },
      { from: 'int', to: 'mart' },
      { from: 'stg', to: 'mart' },
      { from: 'mart', to: 'report' },
    ]);
    expect(Object.fromEntries(l.nodes.map((n) => [n.id, n.layer]))).toEqual({ src: 0, stg: 1, int: 2, mart: 3, report: 4 });
    expect(l.hasCycle).toBe(false);
    expect(l.edges.every((e) => !e.back && noNaNPath(e.d))).toBe(true);
    expect(l.width).toBe(4 * (140 + 56) + 140);
  });

  it('survives cycles and self-loops: back edges are marked, nothing loops forever', () => {
    const l = layoutDag(nodes.slice(0, 3), [
      { from: 'src', to: 'stg' },
      { from: 'stg', to: 'int' },
      { from: 'int', to: 'src' },
      { from: 'int', to: 'int' },
    ]);
    expect(l.hasCycle).toBe(true);
    expect(l.edges.filter((e) => e.back)).toHaveLength(1);
    expect(l.dropped).toBe(1);
    expect(finite(l.nodes.map(({ x, y }) => [x, y]))).toBe(true);
  });

  it('drops unknown ends and duplicates; truncates labels; handles empty and large graphs', () => {
    const l = layoutDag([{ id: 'a', label: 'model.analytics.a_very_long_model_name' }, { id: 'a', label: 'dup' }, { id: 'b', label: 'b' }], [
      { from: 'a', to: 'b' },
      { from: 'a', to: 'b' },
      { from: 'a', to: 'ghost' },
    ]);
    expect(l.nodes).toHaveLength(2);
    expect(l.dropped).toBe(2);
    expect(l.nodes[0]!.shortLabel).toBe('model.analytics.a_v…');
    expect(layoutDag([], [])).toMatchObject({ nodes: [], edges: [], width: 0, height: 0 });
    // A 2,000-node chain with a cycle back to the start: iterative, so no stack overflow.
    const many = Array.from({ length: 2000 }, (_, i) => ({ id: `n${i}`, label: `n${i}` }));
    const chain = many.slice(1).map((n, i) => ({ from: `n${i}`, to: n.id }));
    const big = layoutDag(many, [...chain, { from: 'n1999', to: 'n0' }]);
    expect(big.hasCycle).toBe(true);
    expect(big.nodes[1999]!.layer).toBe(1999);
  });

  it('orders nodes within a layer to reduce crossings', () => {
    const l = layoutDag(
      ['a', 'b', 'x', 'y'].map((id) => ({ id, label: id })),
      [
        { from: 'a', to: 'y' },
        { from: 'b', to: 'x' },
      ],
    );
    const order = Object.fromEntries(l.nodes.map((n) => [n.id, n.order]));
    expect(order.y! < order.x!).toBe(order.a! < order.b!);
  });
});

describe('nearestPoint', () => {
  const at = (...xy: [number, number][]) => xy.map(([px, py]) => ({ px, py }));

  it('gives the nearest point within reach, and none beyond it', () => {
    const points = at([0, 0], [10, 0], [10, 30]);
    expect(nearestPoint(points, 6, 3, 22)).toBe(1);
    expect(nearestPoint(points, 4, 3, 22)).toBe(0);
    expect(nearestPoint(points, 32, 0, 22)).toBe(1);
    expect(nearestPoint(points, 32.1, 0, 22)).toBeNull();
    expect(nearestPoint([], 0, 0, 22)).toBeNull();
  });

  it('reaches each of 1,500 close points', () => {
    const points = Array.from({ length: 1500 }, (_, i) => ({ px: i, py: 100 + 40 * Math.sin(i / 20) }));
    points.forEach((p, i) => expect(nearestPoint(points, p.px, p.py, 22, i ? i - 1 : null, true)).toBe(i));
  });

  it('steps through points in the same place, and keeps the current one otherwise', () => {
    const points = at([5, 5], [50, 5], [5, 5], [5, 5]);
    expect(nearestPoint(points, 6, 6, 22)).toBe(3);
    expect(nearestPoint(points, 6, 6, 22, 0)).toBe(0);
    expect(nearestPoint(points, 6, 6, 22, 3, true)).toBe(2);
    expect(nearestPoint(points, 6, 6, 22, 2, true)).toBe(0);
    expect(nearestPoint(points, 6, 6, 22, 0, true)).toBe(3);
    expect(nearestPoint(points, 6, 6, 22, 1, true)).toBe(3);
  });
});
