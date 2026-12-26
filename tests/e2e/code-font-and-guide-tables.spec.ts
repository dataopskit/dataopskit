import { expect, test } from '@playwright/test';
import { trackCsp, cspViolations } from './data-studio.ts';

test.describe('Code font and guide tables', () => {
  test('renders JetBrains Mono in code blocks, inline code, and the SQL Studio shadow-root editor', async ({ page }) => {
    // 1. CodeBlock (.code-block) and inline <code> inside a guide article.
    await trackCsp(page);
    await page.goto('/tools/incremental-load-simulator/', { waitUntil: 'networkidle' });
    const codeBlock = page.locator('.code-block').first();
    await expect(codeBlock).toBeVisible({ timeout: 15_000 });
    const blockFont = await codeBlock.evaluate((el) => getComputedStyle(el).fontFamily);
    expect(blockFont).toContain('JetBrains Mono');

    const inlineCode = page.locator('.guide-article code').first();
    await expect(inlineCode).toBeVisible();
    const inlineFont = await inlineCode.evaluate((el) => getComputedStyle(el).fontFamily);
    expect(inlineFont).toContain('JetBrains Mono');
    expect(await cspViolations(page)).toEqual([]);

    // 2. SQL Studio editor inside its shadow root.
    await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
    const editor = page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
    await expect(editor).toBeVisible();
    const editorFont = await editor.evaluate((el) => getComputedStyle(el).fontFamily);
    expect(editorFont).toContain('JetBrains Mono');
    expect(await cspViolations(page)).toEqual([]);

    // No JetBrains Mono preload link is added to pages that may not show code.
    const monoPreloads = await page.locator('link[rel="preload"][href*="jetbrains"]').count();
    expect(monoPreloads).toBe(0);
  });

  test('styles guide tables, right-aligns amounts only, and checks line height and wrapping at 320 px in both themes', async ({ page, browserName }) => {
    await page.setViewportSize({ width: 320, height: 800 });

    // ORC-14: "Repeat reads" is an amount (right-aligned); "Scenario" and "Misses" stay left-aligned.
    await trackCsp(page);
    await page.goto('/tools/incremental-load-simulator/', { waitUntil: 'networkidle' });
    const orc14Wrap = page.locator('.guide-article .guide-table-wrap').first();
    await expect(orc14Wrap).toBeVisible();
    await expect(orc14Wrap).toHaveAttribute('role', 'region');
    await expect(orc14Wrap).toHaveAttribute('tabindex', '0');

    // Zero inline style attributes on guide table cells (CSP style-src 'self').
    expect(await page.locator('.guide-article table [style]').count()).toBe(0);
    const repeatHeader = orc14Wrap.locator('thead th').nth(2);
    const repeatCell = orc14Wrap.locator('tbody tr').first().locator('td').nth(2);
    const scenarioCell = orc14Wrap.locator('tbody tr').first().locator('td').nth(0);
    expect(await repeatHeader.evaluate((el) => getComputedStyle(el).textAlign)).toBe('right');
    expect(await repeatCell.evaluate((el) => getComputedStyle(el).textAlign)).toBe('right');
    expect(['left', 'start']).toContain(await scenarioCell.evaluate((el) => getComputedStyle(el).textAlign));

    // Check line-height and 320 px reflow in both light and dark themes.
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `ORC-14 ${theme} overflow`).toBe(0);

      const cellMetrics = await repeatCell.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { fontSize: parseFloat(cs.fontSize), lineHeight: parseFloat(cs.lineHeight), padTop: parseFloat(cs.paddingTop) };
      });
      expect(cellMetrics.lineHeight / cellMetrics.fontSize, `ORC-14 ${theme} line-height`).toBeGreaterThanOrEqual(1.4);
      expect(cellMetrics.padTop, `ORC-14 ${theme} cell padding`).toBeGreaterThanOrEqual(8);

      const codeMetrics = await page.locator('.code-block').first().evaluate((el) => {
        const cs = getComputedStyle(el);
        return { fontFamily: cs.fontFamily, fontSize: parseFloat(cs.fontSize), lineHeight: parseFloat(cs.lineHeight) };
      });
      expect(codeMetrics.fontFamily).toContain('JetBrains Mono');
      expect(codeMetrics.lineHeight / codeMetrics.fontSize, `code-block ${theme} line-height`).toBeGreaterThanOrEqual(1.4);
    }
    expect(await cspViolations(page)).toEqual([]);

    // ORC-01: "Sunday" holds weekday codes (0 or 7, 1, 0), NOT amounts — must stay left-aligned.
    await page.goto('/tools/scheduler-cron-lab/', { waitUntil: 'networkidle' });
    const orc01Wrap = page.getByRole('region', { name: 'How schedulers differ' });
    await expect(orc01Wrap).toBeVisible();
    const sundayHeader = orc01Wrap.locator('thead th').nth(2);
    const sundayCell = orc01Wrap.locator('tbody tr').first().locator('td').nth(2);
    expect(['left', 'start']).toContain(await sundayHeader.evaluate((el) => getComputedStyle(el).textAlign));
    expect(['left', 'start']).toContain(await sundayCell.evaluate((el) => getComputedStyle(el).textAlign));

    // At 320 px, the labelled wrapper owns horizontal scrolling (one focus + ArrowRight) with zero page overflow.
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `ORC-01 ${theme} overflow`).toBe(0);
      const headerHeight = await sundayHeader.evaluate((el) => el.getBoundingClientRect().height);
      expect(headerHeight, `ORC-01 ${theme} header single line`).toBeLessThan(48);

      await orc01Wrap.evaluate((el) => { el.scrollLeft = 0; });
      const dims = await orc01Wrap.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(dims.scroll, `ORC-01 ${theme} wrapper overflows horizontally`).toBeGreaterThan(dims.client);
      await orc01Wrap.scrollIntoViewIfNeeded();
      await orc01Wrap.focus();
      if (browserName === 'webkit') {
        // Playwright's WebKit build scrolls a focused container only when ArrowRight is held briefly.
        await page.keyboard.down('ArrowRight');
        try {
          await expect.poll(() => orc01Wrap.evaluate((el) => el.scrollLeft), { message: `ORC-01 ${theme} ArrowRight scroll` }).toBeGreaterThan(0);
        } finally {
          await page.keyboard.up('ArrowRight');
        }
      } else {
        await page.keyboard.press('ArrowRight');
        await expect.poll(() => orc01Wrap.evaluate((el) => el.scrollLeft), { message: `ORC-01 ${theme} ArrowRight scroll` }).toBeGreaterThan(0);
      }
    }
    expect(await cspViolations(page)).toEqual([]);
  });
});
