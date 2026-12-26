import { readdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { BarChart, ChartFrame, DagGraph, formatNumber, formatTicks, Histogram, IntervalStrip, LineChart, ProportionStrip, useFrameWidth } from './components.tsx';

const CHARTS: [string, ReactElement][] = [
  ['ProportionStrip', createElement(ProportionStrip, { title: 'Diff composition', segments: [{ key: 'a', label: 'Added', value: 3 }, { key: 'r', label: 'Removed', value: 1 }] })],
  ['BarChart', createElement(BarChart, { title: 'Credits', desc: 'Active and idle credits per warehouse.', data: [{ key: 'w', label: 'WH_ETL', parts: [{ key: 'a', value: 6 }, { key: 'i', value: 2 }] }], partLabels: ['Active', 'Idle'], download: 'credits' })],
  ['Histogram', createElement(Histogram, { title: 'Amount', bins: [{ x0: 0, x1: 10, count: 3 }, { x0: 10, x1: 20, count: 5 }] })],
  ['Histogram compact', createElement(Histogram, { title: 'Spark', compact: true, width: 80, height: 20, bins: [{ x0: 0, x1: 1, count: 1 }] })],
  ['LineChart', createElement(LineChart, { title: 'Burn rate', mode: 'area', series: [{ key: 'b', label: 'Burn', points: [{ x: 0, y: 1 }, { x: 1, y: 3 }] }], thresholds: [{ label: 'Budget', value: 4 }] })],
  ['IntervalStrip', createElement(IntervalStrip, { title: 'Subnets', ranges: [{ key: 'a', label: '10.0.0.0/25', start: 0, end: 128 }, { key: 'b', label: '10.0.0.64/26', start: 64, end: 128 }], domain: { start: 0, end: 256 } })],
  ['DagGraph', createElement(DagGraph, { title: 'Lineage', nodes: [{ id: 'a', label: 'stg_orders' }, { id: 'b', label: 'orders' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] })],
];

describe('number labels at extreme ranges (#180)', () => {
  it('keeps tiny tick values apart instead of all reading 0', () => {
    expect(formatTicks([0, 0.001, 0.002, 0.003])).toEqual(['0', '0.001', '0.002', '0.003']);
    expect(formatTicks([0, 0.0005, 0.001, 0.0015])).toEqual(['0', '0.0005', '0.001', '0.0015']);
    expect(formatTicks([-0.02, 0, 0.02])).toEqual(['-0.02', '0', '0.02']);
    expect(formatTicks([0, 0.5, 1, 1.5])).toEqual(['0', '0.5', '1', '1.5']);
    expect(formatTicks([0, 20, 40])).toEqual(['0', '20', '40']);
    expect(formatTicks([0, 2_000, 4_000, 6_000])).toEqual(['0', '2,000', '4,000', '6,000']);
  });

  it('writes large tick values compactly, so they fit the 44 px gutter', () => {
    expect(formatTicks([0, 2e9, 4e9, 6e9])).toEqual(['0', '2B', '4B', '6B']);
    expect(formatTicks([0, 5e8, 1e9, 1.5e9])).toEqual(['0', '0.5B', '1B', '1.5B']);
    // Close ticks keep enough digits to stay distinct.
    expect(formatTicks([1_000_000_000, 1_000_000_050])).toEqual(['1B', '1.00000005B']);
    expect(formatTicks([0, 250_000, 500_000])).toEqual(['0', '250K', '500K']);
    expect(formatTicks([0, 2e12, 4e12])).toEqual(['0', '2T', '4T']);
    for (const labels of [formatTicks([0, 2e9, 4e9]), formatTicks([0, 1e15, 2e15])]) for (const l of labels) expect(l.length).toBeLessThanOrEqual(7);
  });

  it('handles one tick and non-finite values', () => {
    expect(formatTicks([0.003])).toEqual(['0.003']);
    expect(formatTicks([5e9])).toEqual(['5B']);
    expect(formatTicks([])).toEqual([]);
    expect(formatTicks([Number.NaN])).toEqual(['NaN']);
  });

  it('keeps readouts in full, with small values not rounded to 0', () => {
    expect(formatNumber(1_234_567_890)).toBe('1,234,567,890');
    expect(formatNumber(0.0012345)).toBe('0.00123');
    expect(formatNumber(-0.004)).toBe('-0.004');
    expect(formatNumber(12.345)).toBe('12.35');
    expect(formatNumber(0)).toBe('0');
  });

  it('draws those labels on the value axis', () => {
    const tiny = renderToStaticMarkup(createElement(LineChart, { title: 't', series: [{ key: 'a', label: 'A', points: [{ x: 0, y: 0 }, { x: 1, y: 0.003 }] }] }));
    expect(tiny).toContain('>0.003<');
    const huge = renderToStaticMarkup(createElement(BarChart, { title: 'b', data: [{ key: 'w', label: 'W', value: 4.2e9 }] }));
    expect(huge).toMatch(/>\d(\.\d)?B</);
    expect(huge).not.toContain('4,000,000,000');
  });
});

describe('useFrameWidth (#163)', () => {
  function Fitted({ fallback, min }: { fallback?: number; min?: number }) {
    const [frameRef, width] = useFrameWidth(fallback, min);
    return createElement(BarChart, { title: 'Fitted', frameRef, width, grid: true, data: [{ key: 'a', label: 'a', value: 1 }] });
  }

  it('draws at the fallback width until the frame is measured, never under the minimum', () => {
    expect(renderToStaticMarkup(createElement(Fitted, {}))).toMatch(/<svg[^>]*width="600"/);
    expect(renderToStaticMarkup(createElement(Fitted, { fallback: 120 }))).toMatch(/<svg[^>]*width="200"/);
    expect(renderToStaticMarkup(createElement(Fitted, { fallback: 120, min: 100 }))).toMatch(/<svg[^>]*width="120"/);
  });

  it('adds nothing to the markup', () => {
    const html = renderToStaticMarkup(createElement(Fitted, {}));
    expect(html).not.toMatch(/\sstyle=|ref=/);
    expect(html).toMatch(/<figure class="dok-viz-frame stage-grid"/);
  });
});

describe('every chart renders CSP-safe, accessible SVG', () => {
  for (const [name, el] of CHARTS) {
    it(name, () => {
      const html = renderToStaticMarkup(el);
      expect(html).not.toMatch(/\sstyle=/);
      expect(html).not.toMatch(/<style/i);
      expect(html).toMatch(/<svg[^>]*role="img"/);
      expect(html).toMatch(/<title id="[^"]+">/);
      expect(html).toMatch(/aria-labelledby="[^"]+"/);
      expect(html).not.toMatch(/NaN|Infinity/);
      expect(html).toMatch(/class="dok-viz-frame/);
    });
  }

  it('the readout is plain HTML text with a polite live region, and Download SVG is a button', () => {
    const html = renderToStaticMarkup(CHARTS[1]![1]);
    expect(html).toContain('<p class="dok-viz-readout" aria-live="polite"><span class="dok-viz-hint">');
    expect(html).toContain('use the arrow keys to read values.');
    expect(html).toContain('<button type="button" class="btn btn-subtle dok-viz-download">Download SVG</button>');
    expect(html).toMatch(/<svg[^>]*tabindex="0"/);
  });

  it('desc is linked when given, and a frame with no items is not focusable', () => {
    const html = renderToStaticMarkup(createElement(ChartFrame, { title: 'T', desc: 'D', width: 10, height: 10, grid: true, children: () => null }));
    expect(html).toMatch(/aria-describedby="[^"]+"/);
    expect(html).toContain('stage-grid');
    expect(html).not.toContain('tabindex');
    expect(html).not.toContain('dok-viz-readout');
  });

  it('two charts on one page get different pattern and marker ids', () => {
    const html = renderToStaticMarkup(createElement('div', null, CHARTS[5]![1], CHARTS[5]![1], CHARTS[6]![1], CHARTS[6]![1]));
    const ids = [...html.matchAll(/ id="(dok-viz-[^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
  });

  it('a back edge in a DAG is drawn dashed by class, and labels are text, not HTML', () => {
    const html = renderToStaticMarkup(createElement(DagGraph, { title: 'x', nodes: [{ id: 'a', label: '<img src=x onerror=alert(1)>' }], edges: [] }));
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(renderToStaticMarkup(CHARTS[6]![1])).toContain('dok-viz-edge dok-viz-edge-back');
  });
});

describe('activation, readouts and DAG status (#141, #143)', () => {
  it('onActivate marks the frame clickable; without it, nothing changes', () => {
    const plain = renderToStaticMarkup(CHARTS[1]![1]);
    expect(plain).not.toContain('dok-viz-clickable');
    const html = renderToStaticMarkup(
      createElement(BarChart, { title: 'B', data: [{ key: 'a', label: 'A', value: 1 }], onActivate: () => {} }),
    );
    expect(html).toContain('class="dok-viz-frame dok-viz-clickable"');
  });

  it('DAG nodes carry status, badge and highlight classes; highlighted edges too', () => {
    const html = renderToStaticMarkup(
      createElement(DagGraph, {
        title: 'Lineage',
        nodes: [
          { id: 'a', label: 'stg_orders', status: 'ok', badge: 'mdl' },
          { id: 'b', label: 'orders', status: 'err', highlight: true },
          { id: 'c', label: '<img src=x onerror=alert(1)>', badge: '<b>' },
        ],
        edges: [
          { from: 'a', to: 'b', highlight: true },
          { from: 'a', to: 'c' },
        ],
        options: { labelMax: 15 },
      }),
    );
    expect(html).toContain('class="dok-viz-node dok-viz-status-ok"');
    expect(html).toContain('class="dok-viz-node dok-viz-status-err dok-viz-highlight"');
    expect(html).toContain('<g class="dok-viz-badge">');
    expect(html).toContain('>mdl</text>');
    expect(html.match(/dok-viz-edge dok-viz-highlight/g)).toHaveLength(1);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
  });

  it('BarChart labelRoom thins vertical labels, keeps the last inside the drawing, and changes nothing where labels fit', () => {
    const days = Array.from({ length: 30 }, (_, i) => ({ key: `k${i}`, label: `2026-11-${String(i + 1).padStart(2, '0')}`, value: i % 5 }));
    const chart = (props: Partial<Parameters<typeof BarChart>[0]>) => renderToStaticMarkup(createElement(BarChart, { title: 'Daily', data: days, width: 320, height: 200, ...props }));
    const labels = (html: string) => [...html.matchAll(/<text class="dok-viz-label" x="([\d.]+)"[^>]*>([^<]*)<\/text>/g)].map((m) => ({ x: Number(m[1]), text: m[2] }));

    // Without it, every bar is labelled, as before.
    expect(labels(chart({}))).toHaveLength(30);

    const html = chart({ labelRoom: 68 });
    const drawn = labels(html);
    expect(drawn.length).toBeGreaterThan(1);
    expect(drawn.length).toBeLessThan(30);
    expect(drawn.at(-1)!.text).toBe('2026-11-30');
    for (let i = 1; i < drawn.length; i++) expect(drawn[i]!.x - drawn[i - 1]!.x).toBeGreaterThanOrEqual(68 - 0.05);
    // Labels sit in a group translated by the 44 px left margin; the last one's half room fits before the right edge.
    expect(44 + drawn.at(-1)!.x + 34).toBeLessThanOrEqual(320);
    // Every bar keeps its readout item, and its mark.
    expect(html.match(/class="dok-viz-bargroup"/g)).toHaveLength(30);

    // Few wide bars: all labels fit, so the markup is exactly what it is without the option.
    const few = { data: days.slice(0, 3) };
    expect(chart({ ...few, labelRoom: 68 })).toBe(chart(few));
    // Horizontal charts keep their margins; only the rows' labels thin.
    const rows = chart({ orientation: 'horizontal', height: 140, labelRoom: 14 });
    expect(labels(rows).length).toBeLessThan(30);
    expect(rows).toContain('>2026-11-30</text>');
  });

  it('plain nodes and edges keep their old classes', () => {
    const html = renderToStaticMarkup(CHARTS[6]![1]);
    expect(html).toContain('class="dok-viz-node"');
    expect(html).not.toContain('dok-viz-badge');
    expect(html).not.toContain('dok-viz-highlight');
  });
});

describe('package rules', () => {
  const dir = join(import.meta.dirname, '.');
  const sources = readdirSync(dir).filter((f) => /\.tsx?$/.test(f) && !f.includes('.test.'));

  it('no innerHTML, no dangerouslySetInnerHTML, no style props, no network', () => {
    for (const f of sources) {
      // Code only: comments may name what the package must not do.
      const text = readFileSync(join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(text, f).not.toMatch(/innerHTML|dangerouslySetInnerHTML|\bstyle=\{|fetch\(|XMLHttpRequest|import\(/);
    }
  });

  it('no runtime dependencies besides React', () => {
    const pkg = JSON.parse(readFileSync(join(dir, '..', 'package.json'), 'utf8')) as { dependencies?: object; peerDependencies?: object };
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual(['react']);
  });

  // 8 KiB originally, 8.5 KiB after #163, 9 KiB after thinned labels, stale highlights and standalone
  // SVGs, 9.5 KiB after reading line charts by touch. Gzip on Linux gives about 60 bytes more than on
  // macOS, so leave some room.
  it('stays within 9.5 KiB gzipped, minified, React excluded', async () => {
    const out = await build({
      entryPoints: [join(dir, 'index.ts')],
      bundle: true,
      minify: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      external: ['react', 'react/jsx-runtime'],
      jsx: 'automatic',
    });
    const size = gzipSync(out.outputFiles[0]!.contents).length;
    expect(size).toBeLessThanOrEqual(9.5 * 1024);
  });
});
