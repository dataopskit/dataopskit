import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// A rule left open (a merge once dropped a "}" in data-studio.css) swallows every rule after it,
// and browsers report nothing: the build passes and the styles silently stop applying (#163).
const dir = fileURLToPath(new URL('../styles/', import.meta.url));
const sheets = readdirSync(dir).filter((f) => f.endsWith('.css'));

/** The deepest unmatched "{" left at the end, or -1 if a "}" closes nothing. Comments and strings are skipped. */
function openRules(css: string): number {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  let depth = 0;
  for (const ch of text) {
    if (ch === '{') depth++;
    else if (ch === '}' && --depth < 0) return -1;
  }
  return depth;
}

describe('site stylesheets', () => {
  it('finds the stylesheets', () => {
    expect(sheets).toContain('global.css');
    expect(sheets).toContain('data-studio.css');
  });

  it.each(sheets)('%s closes every rule it opens', (file) => {
    expect(openRules(readFileSync(dir + file, 'utf8'))).toBe(0);
  });

  it('notices a rule left open or a stray close', () => {
    expect(openRules('.a { color: red;\n/* note } */\n.b { margin: 0; }')).toBe(1);
    expect(openRules('.a { content: "}"; }')).toBe(0);
    expect(openRules('.a { } }')).toBe(-1);
  });
});

// #30: chart tick labels are 10 px text in --viz-axis, so it needs 4.5:1 (WCAG 1.4.3) on every
// surface a chart sits on, in each theme block of global.css; and no rule asks for a weight the
// self-hosted fonts lack (Inter 400-700; JetBrains Mono 400-600, checked in the NET-01 e2e test).
describe('theme tokens and font weights', () => {
  const css = readFileSync(dir + 'global.css', 'utf8');
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  // The light :root block and the two dark ones (prefers-color-scheme and [data-theme='dark']).
  const themes = [...css.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!).filter((body) => body.includes('--viz-axis:'));
  const token = (block: string, name: string) => block.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1];

  it('finds a light and two dark theme blocks', () => {
    expect(themes).toHaveLength(3);
  });

  it.each(themes.map((block, i) => [i, block] as const))('theme block %i keeps axis labels at 4.5:1', (_, block) => {
    const axis = token(block, 'viz-axis')!;
    for (const bg of ['bg', 'surface', 'surface-alt', 'viz-bg']) {
      const surface = token(block, bg);
      if (!surface) continue;
      expect(contrast(axis, surface), `--viz-axis ${axis} on --${bg} ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps every font-weight inside Inter 400-700', () => {
    for (const file of sheets) {
      for (const m of readFileSync(dir + file, 'utf8').matchAll(/font-weight:\s*(\d+)/g)) {
        expect(Number(m[1]), `${file}: ${m[0]}`).toBeLessThanOrEqual(700);
      }
    }
  });
});

// #148: a file name with no spaces made Data Studio pages scroll sideways on a phone. The e2e test
// long-file-names.spec.ts measures the pages; this catches the rule being dropped or narrowed.
describe('long names in Data Studio', () => {
  const css = readFileSync(dir + 'data-studio.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const wrapped = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, , body]) => /overflow-wrap:\s*anywhere/.test(body!))
    .flatMap(([, selectors]) => selectors!.split(',').map((s) => s.trim()));

  it.each([".data-studio [role='status']", '.data-studio .field-hint', '.studio-download-status'])('%s wraps anywhere', (selector) => {
    expect(wrapped).toContain(selector);
  });
});
