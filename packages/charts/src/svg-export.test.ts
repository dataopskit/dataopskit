import { describe, expect, it } from 'vitest';
import { EXPORTED_PROPERTIES, standaloneSvg, svgFileName, type ExportEnv, type ExportNode } from './svg-export.ts';

/** A tiny element tree: enough DOM for standaloneSvg, with a fake computed style per class. */
class FakeNode implements ExportNode {
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  constructor(
    readonly tagName: string,
    attrs: Record<string, string> = {},
    children: FakeNode[] = [],
  ) {
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
    this.children = children;
  }
  getAttribute(n: string) {
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
  clone(): FakeNode {
    return new FakeNode(this.tagName, Object.fromEntries(this.attrs), this.children.map((c) => c.clone()));
  }
  toString(): string {
    const a = [...this.attrs].map(([k, v]) => ` ${k}="${v}"`).join('');
    return `<${this.tagName}${a}>${this.children.join('')}</${this.tagName}>`;
  }
}

const PAINT: Record<string, Record<string, string>> = {
  'dok-viz-svg': { 'font-family': 'Inter', 'font-size': '11px' },
  'dok-viz-mark dok-viz-c1': { fill: 'rgb(11, 107, 176)' },
  'dok-viz-tick': { fill: 'rgb(107, 113, 109)', 'font-size': '10px', 'text-anchor': 'end' },
};

const env: ExportEnv = {
  getComputedStyle: (el) => ({ getPropertyValue: (p) => PAINT[el.getAttribute('class') ?? '']?.[p] ?? '' }),
  serialize: (el) => String(el),
  clone: (el) => (el as FakeNode).clone(),
  createRect: () => new FakeNode('rect'),
  prepend: (parent, child) => (parent as FakeNode).children.unshift(child as FakeNode),
};

const chart = () =>
  new FakeNode('svg', { class: 'dok-viz-svg', viewBox: '0 0 300 120', role: 'img', tabindex: '0' }, [
    new FakeNode('rect', { class: 'dok-viz-mark dok-viz-c1', x: '0', y: '0', width: '10', height: '20' }),
    new FakeNode('text', { class: 'dok-viz-tick' }),
  ]);

describe('standaloneSvg', () => {
  it('copies computed paint as presentation attributes, drops classes, and sizes the file', () => {
    const source = chart();
    const text = standaloneSvg(source, env, '#fafaf8');
    expect(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg')).toBe(true);
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(text).toContain('width="300" height="120"');
    expect(text).toContain('fill="rgb(11, 107, 176)"');
    expect(text).toContain('text-anchor="end"');
    expect(text).toContain('<rect x="0" y="0" width="100%" height="100%" fill="#fafaf8">');
    expect(text).not.toContain('class=');
    expect(text).not.toContain('tabindex');
    expect(text).not.toContain('style=');
    // The page's own chart is untouched.
    expect(source.getAttribute('class')).toBe('dok-viz-svg');
    expect(source.children[0]!.getAttribute('fill')).toBeNull();
  });

  it('works without a background or a viewBox', () => {
    const text = standaloneSvg(new FakeNode('svg', {}, []), env);
    expect(text).toContain('<svg xmlns="http://www.w3.org/2000/svg">');
    expect(text).not.toContain('100%');
  });

  it('never copies a style attribute', () => {
    expect(EXPORTED_PROPERTIES).not.toContain('style');
  });

  it('normalizes url(#id) paint and marker references to local #id without page URLs or quotes', () => {
    const paint: Record<string, Record<string, string>> = {
      'dok-viz-hatchline': { stroke: 'rgb(198, 40, 40)', 'stroke-width': '2px' },
      'dok-viz-overlap-abs': {
        fill: 'url("http://127.0.0.1:4321/tools/cidr-overlap-subnet-planner/#dok-viz-hatch-1")',
        stroke: 'rgb(198, 40, 40)',
      },
      'dok-viz-overlap-quoted': {
        fill: 'url("#dok-viz-hatch-1")',
        stroke: 'rgb(198, 40, 40)',
      },
      'dok-viz-arrowhead': { fill: 'rgb(122, 128, 124)' },
      'dok-viz-edge': { fill: 'none', stroke: 'rgb(122, 128, 124)', 'stroke-width': '1.25px' },
    };
    const localEnv: ExportEnv = {
      ...env,
      getComputedStyle: (el) => ({ getPropertyValue: (p) => paint[el.getAttribute('class') ?? '']?.[p] ?? '' }),
    };
    const source = new FakeNode('svg', { class: 'dok-viz-svg', viewBox: '0 0 200 80' }, [
      new FakeNode('defs', {}, [
        new FakeNode('pattern', { id: 'dok-viz-hatch-1' }, [new FakeNode('line', { class: 'dok-viz-hatchline' })]),
        new FakeNode('marker', { id: 'dok-viz-arrow-1' }, [new FakeNode('path', { class: 'dok-viz-arrowhead' })]),
      ]),
      new FakeNode('rect', { class: 'dok-viz-overlap-abs', fill: 'url(#dok-viz-hatch-1)' }),
      new FakeNode('rect', { class: 'dok-viz-overlap-quoted', fill: 'url(#dok-viz-hatch-1)' }),
      new FakeNode('path', {
        class: 'dok-viz-edge',
        'marker-end': 'url("http://127.0.0.1:4321/tools/dbt-artifact-analyzer/#dok-viz-arrow-1")',
      }),
    ]);

    const text = standaloneSvg(source, localEnv, '#fafaf8');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('/tools/');
    expect(text).not.toContain('url("#');
    expect(text).toContain('fill="url(#dok-viz-hatch-1)"');
    expect(text).toContain('marker-end="url(#dok-viz-arrow-1)"');
    expect(text).toContain('stroke="rgb(198, 40, 40)"');
    expect(text).toContain('fill="rgb(122, 128, 124)"');
  });
});

describe('svgFileName', () => {
  it('keeps safe characters and adds .svg', () => {
    expect(svgFileName('credits by warehouse')).toBe('credits-by-warehouse.svg');
    expect(svgFileName('../../etc/passwd')).toBe('..-..-etc-passwd.svg');
    expect(svgFileName('lineage.svg')).toBe('lineage.svg');
    expect(svgFileName('***')).toBe('chart.svg');
  });
});
