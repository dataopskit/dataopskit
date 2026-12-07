/**
 * "Verify local-only" (#129): the tool page's "How to verify" disclosure shows what the page has
 * requested, read from Resource Timing. Opening it makes no request, it says 0 requests to other
 * sites, and it lists this site's files by kind. Its logic is unit-tested in lib/local-only.test.ts.
 */
import { expect, test } from '@playwright/test';
import { cspViolations } from './data-studio.ts';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __cspViolations?: string[] };
      (w.__cspViolations ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
});

test('opening How to verify shows 0 requests to other sites and lists this site\'s files, with no request of its own', async ({
  page,
}) => {
  await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'networkidle' });
  const strip = page.locator('.info-strip');
  const check = strip.locator('[data-local-check]');
  await expect(check).toBeHidden();

  const requests: string[] = [];
  page.on('request', (req) => requests.push(req.url()));
  await strip.getByText('How to verify').click();

  await expect(check).toBeVisible();
  await expect(check.locator('[data-local-headline]')).toHaveText(/^0 requests to other sites\. \d+ files from this site\.$/);
  await expect(check).toHaveAttribute('data-external', '0');
  await expect(check.locator('[data-local-external]')).toBeHidden();

  const files = check.getByText(/^Show the files \(/);
  await expect(files).toHaveText(/Scripts \d+ · Stylesheets \d+ · Fonts 2/);
  await files.click();
  const paths = await check.locator('.local-check-paths li').allTextContents();
  expect(paths.length).toBeGreaterThan(3);
  for (const path of paths) expect(path, path).toMatch(/^\/[^?#]*$/);
  expect(paths.some((p) => p.endsWith('.woff2'))).toBe(true);

  expect(requests).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});

test('the readout fits a 320 px screen with every disclosure open', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/tools/parquet-csv-json-viewer/');
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  const strip = page.locator('.info-strip');
  await strip.getByText('How to verify').click();
  await strip.getByText(/^Show the files \(/).click();
  await expect(strip.locator('.local-check-paths').first()).toBeVisible();
  const { width, scrollWidth } = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(width);
  expect(await page.locator('[style]').count()).toBe(0);
});
