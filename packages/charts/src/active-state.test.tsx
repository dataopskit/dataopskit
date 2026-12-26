import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Minimal React hook stand-in (same pattern as packages/core/src/live.test.ts) so we can drive
 * ChartFrame and every chart wrapper through stateful re-renders in Node without a DOM.
 */
const fakeReact = vi.hoisted(() => {
  type Effect = { deps?: readonly unknown[]; cleanup?: () => void };
  const slots: unknown[] = [];
  let cursor = 0;
  let queued: (() => void)[] = [];

  function changed(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((value, i) => !Object.is(value, prev[i]));
  }

  const api = {
    useId() {
      const i = cursor++;
      if (!(i in slots)) slots[i] = `:r${i}:`;
      return slots[i] as string;
    },
    useRef<T>(initial: T) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i] as { current: T };
    },
    useState<T>(initial: T) {
      const i = cursor++;
      if (!(i in slots)) {
        const cell: [T, (next: T | ((prev: T) => T)) => void] = [
          initial,
          (next) => {
            cell[0] = typeof next === 'function' ? (next as (prev: T) => T)(cell[0]) : next;
          },
        ];
        slots[i] = cell;
      }
      return slots[i] as [T, (next: T | ((prev: T) => T)) => void];
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const i = cursor++;
      const prev = slots[i] as Effect | undefined;
      if (prev && !changed(prev.deps, deps)) return;
      queued.push(() => {
        prev?.cleanup?.();
        slots[i] = { deps, cleanup: effect() ?? undefined } satisfies Effect;
      });
    },
  };

  return {
    api,
    render<T>(fn: () => T): T {
      cursor = 0;
      const out = fn();
      const run = queued;
      queued = [];
      for (const effect of run) effect();
      return out;
    },
    reset() {
      slots.length = 0;
      queued = [];
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, ...fakeReact.api };
});

const { BarChart, ChartFrame, DagGraph, Histogram, IntervalStrip, LineChart, ProportionStrip } = await import('./components.tsx');

/** Expand function components in a React element tree so we can inspect rendered props and text. */
function expand(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expand);
  if (!isValidElement(node)) return node;
  if (typeof node.type === 'function') {
    const fn = node.type as (props: Record<string, unknown>) => ReactNode;
    return expand(fn(node.props as Record<string, unknown>));
  }
  const props = node.props as { children?: ReactNode };
  if (props.children === undefined) return node;
  return { ...node, props: { ...props, children: expand(props.children) } };
}

function findElement(node: ReactNode, match: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (match(el)) return el;
  return findElement(el.props.children as ReactNode, match);
}

function hasActiveClass(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some(hasActiveClass);
  if (!isValidElement(node)) return false;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.props.className === 'string' && el.props.className.includes('dok-viz-active')) return true;
  return hasActiveClass(el.props.children as ReactNode);
}

function pressKey(tree: ReactNode, key: string) {
  const svg = findElement(tree, (el) => el.type === 'svg')!;
  const onKeyDown = svg.props.onKeyDown as (e: { key: string; preventDefault: () => void }) => void;
  onKeyDown({ key, preventDefault: () => {} });
}

function readoutText(tree: ReactNode): unknown {
  const p = findElement(tree, (el) => el.type === 'p' && el.props.className === 'dok-viz-readout');
  return p?.props.children;
}

beforeEach(() => {
  fakeReact.reset();
});

describe('ChartFrame and charts drop stale highlights when data shrinks', () => {
  it('ChartFrame clears an out-of-range highlight, keeps a valid readout, and never activates undefined', () => {
    const seen: (number | null)[] = [];
    const onActivate = vi.fn();
    const render = (items: string[]) =>
      fakeReact.render(() =>
        expand(
          ChartFrame({
            title: 'Test',
            width: 200,
            height: 100,
            items,
            onActivate,
            children: (active) => {
              seen.push(active);
              return null;
            },
          }),
        ),
      );

    let tree = render(['first', 'second', 'third']);
    pressKey(tree, 'End');
    tree = render(['first', 'second', 'third']);
    expect(seen.at(-1)).toBe(2);
    expect(readoutText(tree)).toBe('third');

    // Data shrinks from 3 items to 1: highlight must drop immediately on that render.
    tree = render(['first']);
    expect(seen.at(-1)).toBeNull();
    expect(readoutText(tree)).toBe('Hover, or focus the chart and use the arrow keys, to read the value.');

    // Pressing Enter must not activate the stale index.
    pressKey(tree, 'Enter');
    expect(onActivate).not.toHaveBeenCalled();

    // Growing back to 3 items must not resurrect the old highlight.
    tree = render(['first', 'second', 'third']);
    expect(seen.at(-1)).toBeNull();
    expect(readoutText(tree)).toBe('Hover, or focus the chart and use the arrow keys, to read each of 3 values.');
  });

  it('DagGraph does not crash when nodes shrink while the last node is highlighted', () => {
    const onActivate = vi.fn();
    const render = (count: number) =>
      fakeReact.render(() =>
        expand(
          DagGraph({
            title: 'Lineage',
            nodes: Array.from({ length: count }, (_, i) => ({ id: `n${i}`, label: `node_${i}` })),
            edges: count > 1 ? [{ from: 'n0', to: 'n1' }] : [],
            onActivate,
          }),
        ),
      );

    let tree = render(3);
    pressKey(tree, 'End');
    tree = render(3);
    expect(hasActiveClass(tree)).toBe(true);

    // Shrinking to 1 node used to throw TypeError on l.nodes[active]!.id.
    tree = render(1);
    expect(hasActiveClass(tree)).toBe(false);
    expect(readoutText(tree)).toBe('Hover, or focus the chart and use the arrow keys, to read the value.');
    pressKey(tree, 'Enter');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('BarChart, LineChart, IntervalStrip, ProportionStrip and Histogram clear stale highlights when data shrinks', () => {
    const cases: [string, (short: boolean, onActivate: (k: string) => void) => ReactNode][] = [
      [
        'BarChart',
        (short, onActivate) =>
          BarChart({
            title: 'Bars',
            data: (short ? [1] : [1, 2, 3]).map((v) => ({ key: `b${v}`, label: `B${v}`, value: v })),
            onActivate,
          }),
      ],
      [
        'LineChart',
        (short, onActivate) =>
          LineChart({
            title: 'Lines',
            series: [{ key: 's', label: 'S', points: (short ? [0] : [0, 1, 2]).map((x) => ({ x, y: x + 1 })) }],
            onActivate,
          }),
      ],
      [
        'IntervalStrip',
        (short) =>
          IntervalStrip({
            title: 'Intervals',
            ranges: (short ? [0] : [0, 1, 2]).map((i) => ({ key: `i${i}`, label: `I${i}`, start: i * 10, end: i * 10 + 5 })),
          }),
      ],
      [
        'ProportionStrip',
        (short, onActivate) =>
          ProportionStrip({
            title: 'Parts',
            segments: (short ? [1] : [1, 2, 3]).map((v) => ({ key: `p${v}`, label: `P${v}`, value: v })),
            onActivate,
          }),
      ],
      [
        'Histogram',
        (short) =>
          Histogram({
            title: 'Hist',
            bins: (short ? [0] : [0, 1, 2]).map((i) => ({ x0: i, x1: i + 1, count: i + 1 })),
          }),
      ],
    ];

    for (const [name, make] of cases) {
      fakeReact.reset();
      const onActivate = vi.fn();
      let tree = fakeReact.render(() => expand(make(false, onActivate)));
      pressKey(tree, 'End');
      tree = fakeReact.render(() => expand(make(false, onActivate)));
      expect(hasActiveClass(tree), `${name} highlighted`).toBe(true);

      tree = fakeReact.render(() => expand(make(true, onActivate)));
      expect(hasActiveClass(tree), `${name} cleared after shrink`).toBe(false);
      expect(readoutText(tree), `${name} readout after shrink`).toBe('Hover, or focus the chart and use the arrow keys, to read the value.');
      pressKey(tree, 'Enter');
      expect(onActivate, `${name} Enter after shrink`).not.toHaveBeenCalled();
    }
  });
});
