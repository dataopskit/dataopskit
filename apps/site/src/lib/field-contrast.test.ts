/**
 * Form field edges meet WCAG 1.4.11 (non-text contrast, 3:1) against every page and panel
 * background, in the light theme and both dark-theme blocks (#5).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../styles/global.css', import.meta.url), 'utf8');

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The custom properties of each theme block, in file order: light, dark (media query), dark (data-theme). */
function themeBlocks(): Record<string, string>[] {
  const starts = [':root {', ":root:not([data-theme='light']) {", ":root[data-theme='dark'] {"];
  return starts.map((start) => {
    const from = css.indexOf(start);
    expect(from, start).toBeGreaterThanOrEqual(0);
    const body = css.slice(from, css.indexOf('}', from));
    return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  });
}

describe('form field border contrast (WCAG 1.4.11, #5)', () => {
  it('measures contrast like WCAG', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  it.each(['light', 'dark (system)', 'dark (chosen)'].map((name, i) => [name, i] as const))(
    '--field-border is at least 3:1 against every background in the %s theme',
    (_name, index) => {
      const vars = themeBlocks()[index]!;
      const border = vars['--field-border'];
      expect(border).toMatch(/^#[0-9a-f]{6}$/i);
      for (const bg of ['--bg', '--surface', '--surface-alt']) {
        expect(contrast(border!, vars[bg]!), bg).toBeGreaterThanOrEqual(3);
      }
    },
  );

  it('text fields and the quick-open box draw their edge with it', () => {
    for (const rule of ['.text-input {', '.quick-open-input {']) {
      const from = css.indexOf(rule);
      expect(css.slice(from, css.indexOf('}', from)), rule).toContain('border: 1px solid var(--field-border);');
    }
  });
});

describe('drop zone contrast', () => {
  const styles = (name: string) => readFileSync(new URL(`../styles/${name}.css`, import.meta.url), 'utf8');
  const rule = (sheet: string, selector: string) => {
    const from = sheet.indexOf(`${selector} {`);
    expect(from, selector).toBeGreaterThanOrEqual(0);
    return sheet.slice(from, sheet.indexOf('}', from));
  };

  it('an idle drop zone draws its outline with --field-border', () => {
    const zones = [
      ['data-studio', '.studio-dropzone'], ['dat-19', '.dat19-drop'], ['dbx-07', '.dbx07-drop'],
      ['orc-11', '.orc11-drop'], ['orc-11', '.orc11-slot'], ['snf-01', '.snf01 .snf-dropzone'],
    ] as const;
    for (const [sheet, selector] of zones) {
      expect(rule(styles(sheet), selector), selector).toContain('border: 1px dashed var(--field-border);');
    }
  });

  it.each(['light', 'dark (system)', 'dark (chosen)'].map((name, i) => [name, i] as const))(
    'the outline and the home label are readable while a file is over the page in the %s theme',
    (_name, index) => {
      const vars = themeBlocks()[index]!;
      expect(contrast(vars['--focus']!, vars['--info-bg']!)).toBeGreaterThanOrEqual(3);
      const label = rule(styles('home'), '.home-hero-grid.home-drop-zone-active::after');
      const ink = label.match(/\n\s*color: var\((--[\w-]+)\);/)?.[1];
      expect(label).toContain('background: var(--focus);');
      expect(contrast(vars[ink!]!, vars['--focus']!)).toBeGreaterThanOrEqual(4.5);
    },
  );
});
