import { expect, test } from '@playwright/test';
import { cspViolations, downloadFrom, expectCleanNetwork, watch } from './data-studio.ts';

const path = '/tools/json-flattener/';

test('DAT-05 counts local NDJSON, exports CSV and clears stale results @smoke', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  await page.goto(path, { waitUntil: 'networkidle' });
  network.inputStarted();
  const text = '{"tag":"<b>PRIVATE_TAG</b>","a":[1,2]}\n{"a":[3]}';
  await page.getByLabel('Open JSON or NDJSON').setInputFiles({
    name: 'PRIVATE_FILE.ndjson', mimeType: 'application/x-ndjson', buffer: Buffer.from(text),
  });
  const editor = page.getByLabel('JSON or NDJSON', { exact: true });
  await expect(editor).toHaveValue(text);
  await page.getByLabel('Nested arrays').selectOption('explode');
  await page.getByRole('button', { name: 'Count rows' }).click();
  await expect(page.locator('form').getByText('3 rows × 2 columns')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download CSV' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Flatten', exact: true }).click();
  const rows = page.getByRole('region', { name: 'Flattened rows' });
  await expect(rows).toContainText('<b>PRIVATE_TAG</b>');
  await expect(rows.locator('b')).toHaveCount(0);
  expect((await downloadFrom(page, 'CSV')).text).toContain('<b>PRIVATE_TAG</b>,2');
  await editor.fill('{');
  await expect(rows).toHaveCount(0);
  await editor.press('Control+Enter');
  await expect(page.getByRole('alert')).toContainText('Invalid JSON');
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_TAG', 'PRIVATE_FILE']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('DAT-05 copies CSV and shares input only on request, without running it', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Clipboard permissions require Chromium.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(path, { waitUntil: 'networkidle' });
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const read = () => page.evaluate(() => navigator.clipboard.readText());
  await click('Try a sample');
  await click('Copy CSV');
  expect(await read()).toContain('101,Ana,A');
  const editor = page.getByLabel('JSON or NDJSON', { exact: true });
  const input = await editor.inputValue();
  await click('Copy share link');
  const settings = await read();
  await page.getByLabel('Include input in link').check();
  await click('Copy share link');
  const withData = await read();
  await click('Clear');
  await page.goto(settings);
  await expect(editor).toHaveValue('');
  await page.goto(withData);
  await expect(editor).toHaveValue(input);
  await expect(page.getByRole('button', { name: 'Copy CSV' })).toHaveCount(0);
  await expect(page.getByLabel('Include input in link')).not.toBeChecked();
});

test('DAT-05 shows the kept row count near Flatten and identifies broken documents at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto(path, { waitUntil: 'networkidle' });
  const editor = page.getByLabel('JSON or NDJSON', { exact: true });
  await editor.fill('{"a.b":1,"a":{"b":[1,2,3]}}');
  await page.getByLabel('Nested arrays').selectOption('explode');
  await page.getByLabel('Column name collisions').selectOption('first');
  const count = page.getByRole('button', { name: 'Count rows' });
  await count.click();
  const flatten = page.getByRole('button', { name: 'Flatten', exact: true });
  await expect(page.locator('form').getByText('1 row × 1 column')).toBeInViewport();
  await expect(flatten).toBeInViewport();
  await flatten.click();
  await expect(page.locator('.studio-table tbody tr')).toHaveCount(1);
  await editor.fill('{\n  "a": 1,\n  "b": 2\n  "c": 3\n}');
  await count.click();
  await expect(page.getByRole('alert')).toContainText('Invalid JSON');
  await expect(page.getByRole('alert')).not.toContainText('line 1');
});

test('DAT-05 wraps a 70-letter file name in its status line at 320 px (#148)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(path, { waitUntil: 'networkidle' });
  const long = `${'a'.repeat(70)}.json`;
  await page.getByLabel('Open JSON or NDJSON').setInputFiles({ name: long, mimeType: 'application/json', buffer: Buffer.from('{"a":{"b":1}}') });
  await expect(page.getByRole('status').filter({ hasText: `Loaded ${long}.` })).toHaveText(`Loaded ${long}. Select Count rows to start.`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
