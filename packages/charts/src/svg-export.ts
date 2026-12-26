/**
 * Download SVG (#138): a standalone .svg of a rendered chart. The page styles charts with classes
 * and CSS variables, which a file opened on its own would lose, so each element's computed paint
 * is copied onto the clone as SVG presentation attributes (fill="…"), never a style attribute.
 * The clone is detached and serialized to text; nothing is fetched and nothing is sent.
 */

/** Computed properties copied as presentation attributes. */
export const EXPORTED_PROPERTIES = [
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-opacity',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'text-anchor',
  'dominant-baseline',
] as const;

const SVG_NS = 'http://www.w3.org/2000/svg';
const URL_FRAGMENT_RE = /url\(\s*(['"]?)[^)'"]*#([^)'"\s]+)\1\s*\)/gi;
const REF_ATTRS = ['marker-start', 'marker-mid', 'marker-end', 'clip-path', 'mask', 'filter'] as const;

/** Keep paint-server and marker references local (`url(#id)`), stripping any page URL or quotes. */
function localRefs(value: string): string {
  return value.replace(URL_FRAGMENT_RE, (_, _q, id: string) => `url(#${id})`);
}

/** The few DOM members used, so tests can pass plain objects. */
export interface ExportNode {
  readonly children: ArrayLike<ExportNode>;
  readonly tagName: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface ExportEnv {
  getComputedStyle(el: ExportNode): { getPropertyValue(name: string): string };
  serialize(el: ExportNode): string;
  clone(el: ExportNode): ExportNode;
  /** A <rect> in the SVG namespace, inserted first as the background. */
  createRect(owner: ExportNode): ExportNode;
  prepend(parent: ExportNode, child: ExportNode): void;
}

function copyPaint(source: ExportNode, target: ExportNode, env: ExportEnv) {
  const style = env.getComputedStyle(source);
  for (const prop of EXPORTED_PROPERTIES) {
    const value = style.getPropertyValue(prop).trim();
    if (value && value !== 'normal' && value !== 'auto') target.setAttribute(prop, localRefs(value));
  }
  for (const attr of REF_ATTRS) {
    const value = target.getAttribute(attr);
    if (value) target.setAttribute(attr, localRefs(value));
  }
  target.removeAttribute('class');
  target.removeAttribute('tabindex');
  for (let i = 0; i < source.children.length; i++) copyPaint(source.children[i]!, target.children[i]!, env);
}

/** The text of a standalone SVG file for `svg`, with its background and computed colors. */
export function standaloneSvg(svg: ExportNode, env: ExportEnv, background?: string): string {
  const clone = env.clone(svg);
  copyPaint(svg, clone, env);
  clone.setAttribute('xmlns', SVG_NS);
  const box = (svg.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
  if (box.length === 4 && box.every(Number.isFinite)) {
    clone.setAttribute('width', String(box[2]));
    clone.setAttribute('height', String(box[3]));
  }
  if (background) {
    const rect = env.createRect(clone);
    for (const [k, v] of [
      ['x', String(box[0] ?? 0)],
      ['y', String(box[1] ?? 0)],
      ['width', '100%'],
      ['height', '100%'],
      ['fill', background],
    ]) {
      rect.setAttribute(k!, v!);
    }
    env.prepend(clone, rect);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n${env.serialize(clone)}`;
}

/** The browser environment for standaloneSvg. */
export function browserEnv(): ExportEnv {
  return {
    getComputedStyle: (el) => getComputedStyle(el as unknown as Element),
    serialize: (el) => new XMLSerializer().serializeToString(el as unknown as Node),
    clone: (el) => (el as unknown as Element).cloneNode(true) as unknown as ExportNode,
    createRect: (owner) => (owner as unknown as Element).ownerDocument.createElementNS(SVG_NS, 'rect') as unknown as ExportNode,
    prepend: (parent, child) => (parent as unknown as Element).prepend(child as unknown as Element),
  };
}

/** A safe file name: letters, digits, dot, dash and underscore, ending in .svg. */
export function svgFileName(name: string): string {
  const base = name.replace(/\.svg$/i, '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return `${base || 'chart'}.svg`;
}

/** Save the chart as a file through a Blob URL, as DAT-03 saves exports. */
export function downloadSvg(svg: SVGSVGElement, name: string): void {
  const figure = svg.closest('.dok-viz-frame') ?? svg;
  const background = getComputedStyle(figure).getPropertyValue('--viz-bg').trim() || undefined;
  const text = standaloneSvg(svg as unknown as ExportNode, browserEnv(), background);
  const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = svgFileName(name);
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked later, not at once: some browsers read the URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
