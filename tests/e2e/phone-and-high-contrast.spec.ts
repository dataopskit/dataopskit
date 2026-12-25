import { expect, test, type Page } from '@playwright/test';
import { cspViolations } from './data-studio.ts';

// Pre-launch polish (#180): charts drawn at the phone's own width, focus that survives forced
// colors, and fields large enough that iOS Safari does not zoom in on focus.

const trySample = (page: Page) => page.getByRole('button', { name: 'Try a sample', exact: true }).click();

/** For each chart SVG, the ratio of its drawn width to its viewBox width: 1 means text at its CSS size. */
async function chartScales(page: Page, selector: string) {
  const svgs = page.locator(selector);
  await expect(svgs.first()).toBeVisible();
  return svgs.evaluateAll((nodes) =>
    nodes.map((n) => {
      const svg = n as SVGSVGElement;
      const view = svg.viewBox.baseVal.width;
      return { view, scale: view ? svg.getBoundingClientRect().width / view : 1 };
    }),
  );
}

test('charts draw at a 375 px phone width instead of shrinking their text', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  const pages: [string, string][] = [
    ['/tools/slo-error-budget-calculator/', '[data-field="budgetCharts"] svg[viewBox]'],
    ['/tools/data-diff/', '.diff-visuals svg[viewBox]'],
    ['/tools/dbt-artifact-analyzer/', '.orc11-timing-chart svg[viewBox]'],
    ['/tools/delta-log-explorer/', 'svg.dbx07-histogram'],
  ];
  for (const [path, selector] of pages) {
    await page.goto(path, { waitUntil: 'networkidle' });
    await trySample(page);
    // The width is measured after layout, so give a late scroll bar or reflow a moment to settle.
    // Before #180 these drew 440–640 wide and scaled to about 0.5, so 11 px text read as 5–6 px.
    await expect
      .poll(async () => {
        const scales = await chartScales(page, selector);
        return scales.length > 0 && scales.every(({ view, scale }) => view < 375 && scale > 0.95);
      }, { message: `${path}: ${JSON.stringify(await chartScales(page, selector))}` })
      .toBe(true);
    expect(await cspViolations(page), path).toEqual([]);
  }
});

test('a focused tool card keeps a visible outline in forced-colors mode', async ({ page, browserName }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto('/', { waitUntil: 'networkidle' });
  const card = page.locator('.tool-card').first();
  // macOS WebKit requires Option+Tab (Alt+Tab) to move keyboard focus onto links.
  const tab = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  await card.locator('.tool-card-link').focus();
  await page.keyboard.press(`Shift+${tab}`);
  await page.keyboard.press(tab);
  await expect(card).toHaveCSS('outline-style', 'solid');
  expect(parseFloat(await card.evaluate((el) => getComputedStyle(el).outlineWidth))).toBeGreaterThanOrEqual(2);

  await page.emulateMedia({ forcedColors: 'none' });
  await expect(card).toHaveCSS('outline-style', 'none');
});

test('text fields and the SQL editor are 16 px at phone width, so iOS Safari does not zoom on focus', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'networkidle' });
  const field = page.locator('main .text-input').first();
  await expect(field).toHaveCSS('font-size', '16px');

  await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
  await expect(page.locator('.cm-editor').first()).toHaveCSS('font-size', '16px');
  await expect(page.locator('.cm-content').first()).toHaveCSS('font-size', '16px');

  // Desktop keeps the compact sizes.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator('.cm-editor').first()).not.toHaveCSS('font-size', '16px');
});
