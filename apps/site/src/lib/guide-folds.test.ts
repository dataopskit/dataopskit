import { describe, expect, it } from 'vitest';
import { enhanceGuideTables, foldGuideSections, guideFoldsPlugin, isGuideFile, type HastNode } from './guide-folds.ts';

const t = (value: string): HastNode => ({ type: 'text', value });
const el = (tagName: string, ...children: HastNode[]): HastNode => ({ type: 'element', tagName, properties: {}, children });
const nl = t('\n');

const textOf = (node: HastNode): string =>
  node.type === 'text' ? node.value ?? '' : (node.children ?? []).map(textOf).join('');

function guide(): HastNode {
  return {
    type: 'root',
    children: [
      el('h2', t('How to use')), nl, el('p', t('Open a file.')), nl,
      el('h2', t('Common gotchas')), nl,
      el('ul', nl, el('li', t('One')), nl, el('li', t('Two')), nl), nl,
      el('h2', t('FAQ')), nl,
      el('p', el('strong', t('Is it uploaded?')), t(' No.')), nl,
      el('p', el('strong', t('Does it work offline?')), t(' Yes.')), nl,
      el('p', el('strong', t('Related tools:')), t(' JSON Formatter.')), nl,
      el('h2', t('Sources')), nl, el('p', t('RFC 3339')),
    ],
  };
}

describe('foldGuideSections (#125)', () => {
  it('wraps Gotchas and FAQ bodies in a closed details after their h2, and leaves other sections alone', () => {
    const tree = guide();
    foldGuideSections(tree);
    const elements = tree.children!.filter((c) => c.type === 'element');
    expect(elements.map((e) => e.tagName)).toEqual(['h2', 'p', 'h2', 'details', 'h2', 'details', 'h2', 'p']);

    const [gotchas, faq] = elements.filter((e) => e.tagName === 'details');
    for (const d of [gotchas!, faq!]) {
      expect(d.properties).toEqual({ className: ['guide-fold'] });
      expect(d.properties).not.toHaveProperty('open');
      expect(d.children![0]!.tagName).toBe('summary');
    }
    expect(textOf(gotchas!.children![0]!)).toBe('ShowHide 2 gotchas');
    expect(textOf(faq!.children![0]!)).toBe('ShowHide 2 questions');
    // Every word stays in the tree, in order.
    expect(textOf(gotchas!)).toContain('One\nTwo');
    expect(textOf(faq!)).toContain('Is it uploaded? No.');
    expect(textOf(faq!)).toContain('Related tools: JSON Formatter.');
    expect(textOf(elements.at(-1)!)).toBe('RFC 3339');
  });

  it('runs to the end of the guide, matches "… and gotchas", and skips an empty section', () => {
    const tree: HastNode = {
      type: 'root',
      children: [
        el('h2', t('Strict JSON and gotchas')), el('p', t('Trailing commas fail.')),
        el('h2', t('FAQ')), nl,
      ],
    };
    foldGuideSections(tree);
    expect(tree.children!.filter((c) => c.type === 'element').map((e) => e.tagName)).toEqual(['h2', 'details', 'h2']);
    const details = tree.children!.find((c) => c.tagName === 'details')!;
    expect(textOf(details)).toBe('ShowHide gotchasTrailing commas fail.');
  });

  it('only folds packages/tools/*/guide.md', () => {
    expect(isGuideFile(new URL('file:///repo/packages/tools/DAT-01/guide.md'))).toBe(true);
    expect(isGuideFile(new URL('file:///repo/apps/site/src/pages/about.md'))).toBe(false);
    expect(isGuideFile(new URL('file:///repo/packages/tools/DAT-01/README.md'))).toBe(false);
    expect(isGuideFile(undefined)).toBe(false);

    const set: HastNode[][] = [];
    const ctx = (path: string) => ({
      fileURL: new URL(`file://${path}`),
      setField: (_node: Readonly<HastNode>, _key: 'children', value: readonly HastNode[]) => void set.push([...value]),
    });
    const page = guide();
    guideFoldsPlugin.after(page, ctx('/repo/apps/site/src/pages/about.md'));
    expect(set).toEqual([]);
    guideFoldsPlugin.after(page, ctx('/repo/packages/tools/DAT-01/guide.md'));
    expect(page).toEqual(guide());
    expect(set[0]!.filter((c) => c.tagName === 'details')).toHaveLength(2);
  });

  it('wraps guide tables in a focusable scroll region and converts right alignment to CSP-safe classes', () => {
    const rightTh: HastNode = { type: 'element', tagName: 'th', properties: { style: 'text-align:right' }, children: [t('Repeat reads')] };
    const rightTd: HastNode = { type: 'element', tagName: 'td', properties: { align: 'right' }, children: [t('4')] };
    const leftTd: HastNode = { type: 'element', tagName: 'td', properties: { align: 'left' }, children: [t('None')] };
    const table = el(
      'table',
      el('thead', el('tr', el('th', t('Scenario')), rightTh)),
      el('tbody', el('tr', leftTd, rightTd)),
    );
    const tree: HastNode = {
      type: 'root',
      children: [el('h2', t('Worked examples')), nl, table],
    };
    enhanceGuideTables(tree);
    const wrap = tree.children!.find((c) => c.tagName === 'div')!;
    expect(wrap.properties).toEqual({
      className: ['guide-table-wrap', 'table-scroll-edges'],
      tabIndex: 0,
      role: 'region',
      ariaLabel: 'Worked examples',
    });
    expect(wrap.children).toEqual([table]);
    expect(rightTh.properties).toEqual({ className: ['guide-table-num'] });
    expect(rightTd.properties).toEqual({ className: ['guide-table-num'] });
    expect(leftTd.properties).toEqual({});
  });
});
