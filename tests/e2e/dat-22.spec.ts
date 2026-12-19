import { expect, test } from '@playwright/test';
import { cspViolations, downloadFrom, expectCleanNetwork, watch } from './data-studio.ts';

const PAGE = '/tools/duplicate-finder/';

test('DAT-22 finds repeated keys, highlights conflicts, exports deduplicated CSV, and sends nothing @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  network.inputStarted();

  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('10', { timeout: 30_000 });
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('3');
  await expect(page.locator('[data-field="extraRows"]')).toHaveText('3');
  await expect(page.locator('[data-field="conflictingGroups"]')).toHaveText('2');
  await expect(page.locator('[data-field="dedup-plan"]')).toContainText('Keeps 7 rows and removes 3 extra rows');

  // Download deduplicated CSV and verify latest row for order_id=1002 is kept.
  const dedup = await downloadFrom(page, 'deduplicated CSV');
  expect(dedup.text).toContain('1002,CUST-10,paid,18.00,2026-12-03');
  expect(dedup.text).not.toContain('1002,CUST-10,pending,18.00,2026-12-01');

  // Switch NULL handling to distinct and re-run: NULL group disappears (2 duplicate groups left).
  await page.getByLabel('NULL key values', { exact: true }).selectOption('distinct');
  await page.getByRole('button', { name: 'Find duplicates', exact: true }).click();
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('2');

  // Upload a custom CSV with private token & case/space near-matches; verify near-match warning and clean network.
  const privateCsv = 'code,amount\nPRIVATE_KEY,10\nprivate_key,20\nPRIVATE_KEY ,30\n';
  await page.locator('input[type="file"]').setInputFiles({
    name: 'PRIVATE_FILE.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(privateCsv),
  });
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('3', { timeout: 15_000 });
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('0');
  await expect(page.locator('[data-field="nearMatchGroups"]')).toHaveText('1');
  await expect(page.getByRole('region', { name: 'Near-match keys table' })).toContainText('PRIVATE_KEY');

  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_KEY', 'PRIVATE_FILE']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('DAT-22 keeps 320 px layout without horizontal overflow in light and dark themes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('10', { timeout: 30_000 });

  for (const theme of ['light', 'dark'] as const) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${theme} theme overflow`).toBe(0);
  }
});
