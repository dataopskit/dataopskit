import { expect, test, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

// Full-width layout for wide workbenches (issue #8): an opt-in UI preference, saved like the theme
// and applied before the first paint, that widens only the workbench section.
const WIDE_TOOLS = [
  '/tools/sql-studio/',
  '/tools/parquet-csv-json-viewer/',
  '/tools/column-profiler/',
  '/tools/data-quality-rule-generator/',
  '/tools/schema-to-ddl/',
  '/tools/csv-json-parquet-converter/',
  '/tools/data-diff/',
  '/tools/delta-log-explorer/',
  '/tools/dbt-artifact-analyzer/',
];

const width = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => Math.round(el.getBoundingClientRect().width));

test.use({ viewport: { width: 1600, height: 900 } });

test('the full-width toggle widens only the workbench, persists across pages and reloads, and clears', async ({
  page, context, request, baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto('/tools/delta-log-explorer/', { waitUntil: 'networkidle' });
  const toggle = page.getByRole('button', { name: 'Full width' });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(await width(page, '.tool-workbench-section')).toBe(1072);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-full-width', 'on');
  // 1,600 px less the container's 24 px padding on each side; the page never scrolls sideways.
  expect(await width(page, '.tool-workbench-section')).toBe(1552);
  expect(await width(page, '.limits-box')).toBe(1072);
  expect(await width(page, '.tool-header')).toBe(1072);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('dataopskit:full-width'))).toBe('on');

  // Saved: header-boot.js applies it before any module script runs, so the first layout is wide.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('data-full-width', 'on');
  await expect(page.getByRole('button', { name: 'Full width' })).toHaveAttribute('aria-pressed', 'true');

  // One preference for every wide workbench.
  for (const path of WIDE_TOOLS) {
    await page.goto(path, { waitUntil: 'networkidle' });
    await expect(page.getByRole('button', { name: 'Full width' }), path).toHaveAttribute('aria-pressed', 'true');
    expect(await width(page, '.tool-workbench-section'), path).toBe(1552);
  }

  // Tools that don't opt in keep the normal column and show no toggle.
  await page.goto('/tools/json-formatter/', { waitUntil: 'networkidle' });
  await expect(page.getByRole('button', { name: 'Full width' })).toHaveCount(0);
  expect(await width(page, '.tool-workbench-section')).toBe(1072);

  // Turning it off removes the key.
  await page.goto('/tools/dbt-artifact-analyzer/', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Full width' }).click();
  await expect(page.getByRole('button', { name: 'Full width' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('html')).not.toHaveAttribute('data-full-width', /.*/);
  expect(await page.evaluate(() => localStorage.getItem('dataopskit:full-width'))).toBeNull();
  expect(await width(page, '.tool-workbench-section')).toBe(1072);

  // "Clear preferences and offline copy" resets it with the other preferences.
  await page.getByRole('button', { name: 'Full width' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-full-width', 'on');
  await page.getByRole('button', { name: 'Clear preferences and offline copy' }).click();
  await expect(page.locator('#clear-local-status')).toHaveText('Cleared local preferences and offline cache.');
  await expect(page.getByRole('button', { name: 'Full width' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('html')).not.toHaveAttribute('data-full-width', /.*/);
  expect(await page.evaluate(() => localStorage.getItem('dataopskit:full-width'))).toBeNull();

  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
  await expectCleanNetwork(request, baseURL, network, []);
});

test('the toggle is hidden where the page is no wider than the normal column', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto('/tools/data-diff/', { waitUntil: 'networkidle' });
  await expect(page.getByRole('button', { name: 'Full width' })).toBeHidden();
});
