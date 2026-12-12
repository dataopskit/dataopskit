import { expect, test } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

const examples = [
  ['join-checker', 'Repeated keys', 'C002', 'Close files and clear results'],
  ['data-diff', 'Changed rows', '9007199254740994', 'Close files and clear results'],
  ['csv-file-load-doctor', 'Ragged records', '1005;Björk', 'Clear'],
  ['dbt-artifact-analyzer', 'Failures and warnings table', 'int_customer_lifetime', 'Clear'],
] as const;

for (const [slug, region, example, clear] of examples) {
  test(`${slug} guide opens the example in a separate tab`, async ({ page }) => {
    await page.goto(`/tools/${slug}/`);
    const link = page.getByRole('link', { name: 'built-in example' });
    await expect(link).toHaveAttribute('target', '_blank', { timeout: 1500 });
    const opened = page.waitForEvent('popup');
    await link.click();
    const tab = await opened;
    await expect(tab.getByRole('region', { name: region, exact: true })).toContainText(example, { timeout: 30_000 });
    await expect(page).toHaveURL(`/tools/${slug}/`);
  });

  test(`${slug} opens its bundled sample once at 375 px @smoke`, async ({ page, context, request, baseURL }) => {
    const network = await watch(page, context);
    await page.setViewportSize({ width: 375, height: 667 });
    const path = `/tools/${slug}/#sample`;
    await page.goto(path);
    const output = page.getByRole('region', { name: region, exact: true });
    await expect(output).toContainText(example, { timeout: 30_000 });
    if (slug === 'join-checker') await expect(page.locator('[data-kpi="left"] .kpi-value')).toHaveText('13');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: clear, exact: true }).click();
    await expect(output).toHaveCount(0);
    await page.evaluate(() => { location.hash = '#guide'; });
    await page.evaluate(() => { location.hash = '#sample'; });
    await page.waitForLoadState('networkidle');
    await expect(output).toHaveCount(0);
    await expect(page).toHaveURL(new URL(path, baseURL).href);
    await expectCleanNetwork(request, baseURL, network, [example, 'orders_before.csv', 'orders-export.csv']);
    expect(await cspViolations(page)).toEqual([]);
    expect(network.consoleErrors).toEqual([]);
  });
}

test('a chosen file supersedes a Join Checker sample during engine startup', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  const engine = page.waitForRequest('**/duckdb-eh.wasm');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/duckdb-eh.wasm', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/tools/join-checker/#sample', { waitUntil: 'domcontentloaded' });
  try {
    await engine;
    network.inputStarted();
    const picker = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Choose another left file' }).click();
    await (await picker).setFiles({
      name: 'PRIVATE_REPLACEMENT.csv', mimeType: 'text/csv', buffer: Buffer.from('customer_id,amount\nPRIVATE_KEY,1\n'),
    });
  } finally {
    release();
  }
  await expect(page.locator('.join-side-file').first()).toContainText('PRIVATE_REPLACEMENT.csv · 1 record', { timeout: 30_000 });
  const check = page.getByRole('button', { name: 'Check join', exact: true });
  await expect(check).toBeEnabled();
  await expect(page.locator('[data-kpi="left"]')).toHaveCount(0);
  await check.click();
  await expect(page.locator('[data-kpi="left"] .kpi-value')).toHaveText('1');
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_REPLACEMENT', 'PRIVATE_KEY']);
});
