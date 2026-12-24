// Tool guides fold their Gotchas and FAQ sections behind a native <details> (#125), so a tool page
// reads short while every word stays in the static HTML for search and for find-in-page. A hast
// plugin for Astro's Markdown processor (Sätteri), run at build time on packages/tools/*/guide.md
// only. The guide's markdown is unchanged, so the FAQPage structured data (seo.ts extractFaq, which reads that markdown) is unchanged too.
//
// The h2 stays outside the disclosure: heading navigation keeps working, and a heading inside a
// <summary> loses its role in some screen readers. The summary says what opening it shows.

/** The few hast fields this plugin reads or writes (hast's own types are not a direct dependency). */
export interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const GUIDE_PATH = /[\\/]packages[\\/]tools[\\/][^\\/]+[\\/]guide\.md$/;
const FAQ_HEADING = /^faq$/i;
const GOTCHAS_HEADING = /\bgotchas$/i;

const isElement = (node: HastNode | undefined, ...tags: string[]): boolean =>
  node?.type === 'element' && tags.includes(node.tagName ?? '');

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

function element(tagName: string, className: string | null, children: HastNode[]): HastNode {
  return { type: 'element', tagName, properties: className ? { className: [className] } : {}, children };
}

const text = (value: string): HastNode => ({ type: 'text', value });

/** "6 questions" for an FAQ (a paragraph that opens with a bold question), "5 gotchas" for a list. */
function countLabel(kind: 'faq' | 'gotchas', body: HastNode[]): string {
  if (kind === 'faq') {
    const n = body.filter(
      (node) => isElement(node, 'p') && isElement(node.children?.find((c) => c.type === 'element'), 'strong')
        && textOf(node.children!.find((c) => c.type === 'element')!).trim().endsWith('?'),
    ).length;
    return n > 0 ? `${n} question${n === 1 ? '' : 's'}` : 'questions';
  }
  const n = body
    .filter((node) => isElement(node, 'ul', 'ol'))
    .reduce((sum, list) => sum + (list.children ?? []).filter((c) => isElement(c, 'li')).length, 0);
  return n > 0 ? `${n} gotcha${n === 1 ? '' : 's'}` : 'gotchas';
}

function isRightAligned(node: HastNode): boolean {
  const props = node.properties;
  if (!props) return false;
  if (typeof props.align === 'string' && props.align.toLowerCase() === 'right') return true;
  if (typeof props.style === 'string' && /text-align\s*:\s*right/i.test(props.style)) return true;
  return false;
}

/**
 * Strips inline style/align attributes that Markdown table alignment emits (which style-src 'self'
 * would block) and replaces right alignment with the CSS class `.guide-table-num`.
 */
function normalizeTableCells(node: HastNode): void {
  if (isElement(node, 'th', 'td') && node.properties) {
    const right = isRightAligned(node);
    delete node.properties.style;
    delete node.properties.align;
    if (right) {
      const existing = Array.isArray(node.properties.className) ? (node.properties.className as string[]) : [];
      if (!existing.includes('guide-table-num')) {
        node.properties.className = [...existing, 'guide-table-num'];
      }
    }
  }
  for (const child of node.children ?? []) normalizeTableCells(child);
}

/**
 * Wraps each Markdown table in a focusable scroll region with scroll-edge shading and normalizes
 * cell alignment into CSP-safe CSS classes (no inline style attributes).
 */
export function enhanceGuideTables(tree: HastNode): void {
  let heading = 'Reference table';
  const walk = (parent: HastNode) => {
    if (!parent.children) return;
    const next: HastNode[] = [];
    for (const child of parent.children) {
      if (isElement(child, 'h2', 'h3')) {
        const label = textOf(child).trim();
        if (label) heading = label;
        next.push(child);
      } else if (isElement(child, 'table')) {
        normalizeTableCells(child);
        next.push({
          type: 'element',
          tagName: 'div',
          properties: {
            className: ['guide-table-wrap', 'table-scroll-edges'],
            tabIndex: 0,
            role: 'region',
            ariaLabel: heading,
          },
          children: [child],
        });
      } else {
        walk(child);
        next.push(child);
      }
    }
    parent.children = next;
  };
  walk(tree);
}

/**
 * Wraps the body of each top-level "FAQ" or "…gotchas" h2 section (up to the next h1 or h2) in
 * <details class="guide-fold">, closed by default. Other sections are left as they are.
 */
export function foldGuideSections(tree: HastNode): void {
  const children = tree.children ?? [];
  const out: HastNode[] = [];
  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    const heading = isElement(node, 'h2') ? textOf(node).trim() : '';
    const kind = FAQ_HEADING.test(heading) ? 'faq' : GOTCHAS_HEADING.test(heading) ? 'gotchas' : null;
    if (!kind) {
      out.push(node);
      continue;
    }
    let end = i + 1;
    while (end < children.length && !isElement(children[end], 'h1', 'h2')) end++;
    const body = children.slice(i + 1, end);
    if (!body.some((c) => c.type === 'element')) {
      out.push(node, ...body);
    } else {
      const summary = element('summary', null, [
        element('span', 'guide-fold-show', [text('Show')]),
        element('span', 'guide-fold-hide', [text('Hide')]),
        text(` ${countLabel(kind, body)}`),
      ]);
      out.push(node, text('\n'), element('details', 'guide-fold', [summary, ...body]));
    }
    i = end - 1;
  }
  tree.children = out;
}

/** The part of Sätteri's hast visitor context this plugin uses. */
interface FoldContext {
  readonly fileURL: URL | undefined;
  setField(node: Readonly<HastNode>, key: 'children', value: readonly HastNode[]): void;
}

export const isGuideFile = (fileURL: URL | undefined): boolean =>
  fileURL?.protocol === 'file:' && GUIDE_PATH.test(decodeURIComponent(fileURL.pathname));

/**
 * The Sätteri hast plugin (astro.config.mjs). It runs once per document, after the tree is built,
 * and before Astro's own heading-ID plugin, so the h2s keep their ids.
 */
export const guideFoldsPlugin = {
  name: 'dataopskit-guide-folds',
  after(root: Readonly<HastNode>, ctx: FoldContext): void {
    if (!isGuideFile(ctx.fileURL)) return;
    // A plain copy: the visitor's tree is read-only, and the new children are set in one step.
    const tree = JSON.parse(JSON.stringify(root)) as HastNode;
    enhanceGuideTables(tree);
    foldGuideSections(tree);
    ctx.setField(root, 'children', tree.children ?? []);
  },
};
