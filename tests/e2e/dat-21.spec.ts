import { expect, test } from '@playwright/test';
import { cspViolations, downloadFrom, expectCleanNetwork, watch } from './data-studio.ts';

const PAGE = '/tools/compare-two-lists/';

test('DAT-21 compares lists, detects near-matches, escapes SQL per database, and sends nothing @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  network.inputStarted();

  // Sample runs on load.
  await expect(page.locator('[data-field="onlyA"]')).toHaveText('5');
  await expect(page.locator('[data-field="onlyB"]')).toHaveText('5');
  await expect(page.locator('[data-field="both"]')).toHaveText('3');
  await expect(page.locator('[data-field="nearMatches"]')).toHaveText('2');
  await expect(page.locator('[data-code="NULLS_SKIPPED"]')).toContainText('NOT IN');
  await expect(page.locator('[data-field="sql"]')).toContainText("'014'");
  // No share link button (shareInput: 'never').
  await expect(page.getByRole('button', { name: 'Copy share link' })).toHaveCount(0);

  // Turning on ignore case + trim matches Alice/alice and bob /bob.
  await page.getByLabel('Ignore case (A = a)').check();
  await page.getByLabel('Trim surrounding spaces').check();
  await expect(page.locator('[data-field="both"]')).toHaveText('5');
  await expect(page.locator('[data-field="nearMatches"]')).toHaveText('0');

  // Switch SQL group to Only in B and test Databricks backslash + quote escaping + BigQuery UNNEST.
  await page.getByLabel('Group', { exact: true }).selectOption('onlyB');
  await page.getByLabel('Database', { exact: true }).selectOption('databricks');
  await expect(page.locator('[data-field="sql"]')).toContainText("'C:\\\\exports\\\\q4'");
  await page.getByLabel('Database', { exact: true }).selectOption('bigquery');
  await page.getByLabel('Output format', { exact: true }).selectOption('values');
  await expect(page.locator('[data-field="sql"]')).toContainText('UNNEST([');

  // Download a group as text.
  const dl = await downloadFrom(page, 'Only in B (.txt)');
  expect(dl.text).toContain('ORD-1003');

  // XSS check + multi-column warning + private string check.
  await page.getByLabel('List A (one value per line)').fill('<img src=x onerror=alert(1)>\tPRIVATE_COL2\nsecret_a\tPRIVATE_VAL');
  await page.getByLabel('List B (one value per line)').fill('secret_b');
  await page.getByRole('button', { name: 'Compare lists', exact: true }).click();
  await expect(page.locator('[data-code="MULTI_COLUMN_DETECTED"]')).toBeVisible();
  await expect(page.locator('.dat21 img')).toHaveCount(0);

  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_COL2', 'PRIVATE_VAL', 'secret_a', 'secret_b']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('DAT-21 fits 320 px viewport without horizontal overflow in light and dark themes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await expect(page.locator('[data-field="onlyA"]')).toHaveText('5');

  for (const theme of ['light', 'dark'] as const) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${theme} theme overflow`).toBe(0);
  }
});

test('DAT-21 never leaves stale SQL copyable after option edits on large (>128 KiB) inputs', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const bigA = ['ALPHA', ...Array.from({ length: 1000 }, () => 'A'.repeat(140))].join('\n');
  await page.getByLabel('List A (one value per line)').fill(bigA);
  await page.getByLabel('List B (one value per line)').fill('BETA');

  // Above 128 KiB, live mode is off: old result is cleared immediately until Compare lists is clicked.
  await expect(page.locator('[data-field="sql"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Compare lists', exact: true }).click();
  await expect(page.locator('[data-field="sql"]')).toContainText("'ALPHA'");

  // Changing SQL options (Group -> Only in B, Format -> VALUES) regenerates SQL immediately instead of leaving stale IN ('ALPHA', ...).
  await page.getByLabel('Group', { exact: true }).selectOption('onlyB');
  await page.getByLabel('Output format', { exact: true }).selectOption('values');
  await expect(page.locator('[data-field="sql"]')).toContainText("('BETA')");
  await expect(page.locator('[data-field="sql"]')).not.toContainText("'ALPHA'");

  // Changing a comparison option (Ignore case) clears stale results in manual mode so nothing stale can be copied.
  await page.getByLabel('Ignore case (A = a)').check();
  await expect(page.locator('[data-field="sql"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy SQL list', exact: true })).toHaveCount(0);

  // Clicking Compare lists runs with the updated comparison options.
  await page.getByRole('button', { name: 'Compare lists', exact: true }).click();
  await expect(page.locator('[data-field="sql"]')).toContainText("('BETA')");
});

test('DAT-21 pauses live comparison above 128 KiB of UTF-8, not 128 Ki characters', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.clock.install();
  const paused = page.getByText('Input is over 128 KiB');
  // About 48,000 characters, but 144,000 bytes. Few, long lines: fill() types thousands of short ones slowly.
  const line = (i: number) => 'ありがとう'.repeat(80) + i;
  const list = Array.from({ length: 120 }, (_, i) => line(i)).join('\n');
  expect(list.length).toBeLessThan(128 * 1024);
  expect(Buffer.byteLength(list)).toBeGreaterThan(128 * 1024);
  await page.getByLabel('List A (one value per line)').fill(list);
  await page.getByLabel('List B (one value per line)').fill(line(3));
  await expect(paused).toBeVisible();
  // Advance past the live-run debounce without sleeping: nothing ran.
  await page.clock.runFor(1_000);
  await expect(page.locator('[data-field="both"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Compare lists', exact: true }).click();
  await expect(page.locator('[data-field="both"]')).toHaveText('1');

  // Under the limit again, it compares as you type.
  await page.getByLabel('List A (one value per line)').fill(`${line(3)}\n${line(4)}`);
  await expect(paused).toBeHidden();
  await page.clock.runFor(1_000);
  await expect(page.locator('[data-field="onlyA"]')).toHaveText('1');
});
