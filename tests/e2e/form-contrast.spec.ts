/**
 * Form field edges are at least 3:1 against what is around them, in light and dark (WCAG 1.4.11,
 * #5): measured from the computed styles of real fields, not only the tokens.
 */
import { expect, test, type Page } from '@playwright/test';

/** WCAG contrast of the field's border against its own fill and the panel behind it. */
async function fieldContrast(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((el) => {
    const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 4).map(Number);
    const lum = ([r, g, b]: number[]) =>
      [r!, g!, b!]
        .map((v) => v / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);
    const ratio = (a: number[], b: number[]) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    /** The first ancestor with an opaque background. */
    const behind = (node: Element | null): number[] => {
      for (let n = node; n; n = n.parentElement) {
        const c = rgb(getComputedStyle(n).backgroundColor);
        if (c.length === 3 || (c.length === 4 && c[3] === 1)) return c;
      }
      return rgb(getComputedStyle(document.body).backgroundColor);
    };
    const style = getComputedStyle(el);
    const border = rgb(style.borderTopColor);
    return {
      alpha: border.length === 4 ? border[3] : 1,
      fill: ratio(border, behind(el)),
      panel: ratio(border, behind(el.parentElement)),
    };
  });
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`text fields have a 3:1 edge in the ${colorScheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    for (const [path, selector] of [
      ['/tools/json-formatter/', '.text-input'],
      ['/tools/unix-epoch-converter/', '.text-input'],
      ['/tools/sql-studio/', '.sql-editor-box .cm-editor, .sql-editor'],
    ] as const) {
      await page.goto(path, { waitUntil: 'networkidle' });
      const measured = await fieldContrast(page, selector);
      expect(measured.alpha, path).toBe(1);
      expect(measured.fill, path).toBeGreaterThanOrEqual(3);
      expect(measured.panel, path).toBeGreaterThanOrEqual(3);
    }
  });
}
