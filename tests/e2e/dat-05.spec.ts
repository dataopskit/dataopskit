import { expect, test } from '@playwright/test';
import { cspViolations, downloadFrom, dropFile, expectCleanNetwork, watch } from './data-studio.ts';

const path = '/tools/json-flattener/';

test('DAT-05 flattens local NDJSON, exports CSV and clears stale results @smoke', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  await page.goto(path, { waitUntil: 'networkidle' });
  network.inputStarted();
  const text = '{"tag":"<b>PRIVATE_TAG</b>","a":[1,2]}\n{"a":[3]}';
  await page.locator('input[type=file]').setInputFiles({
    name: 'PRIVATE_FILE.ndjson', mimeType: 'application/x-ndjson', buffer: Buffer.from(text),
  });
  const editor = page.getByLabel('JSON or NDJSON', { exact: true });
  await expect(editor).toHaveValue(text);
  await page.getByLabel('Nested arrays').selectOption('explode');
  await expect(page.getByRole('button', { name: 'Download CSV' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Flatten', exact: true }).click();
  await expect(page.locator('.result-panel').getByText('3 rows × 2 columns', { exact: true })).toBeVisible();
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

// #149: one Flatten button that keeps its label and place; the size comes with the result.
test('DAT-05 keeps one Flatten button in place, sizes the result and stops large tables at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto(path, { waitUntil: 'networkidle' });
  const editor = page.getByLabel('JSON or NDJSON', { exact: true });
  await editor.fill('{"a.b":1,"a":{"b":[1,2,3]}}');
  await page.getByLabel('Nested arrays').selectOption('explode');
  await page.getByLabel('Column name collisions').selectOption('first');
  const flatten = page.getByRole('button', { name: 'Flatten', exact: true });
  // Measured from the top of the page, so scrolling to the result doesn't count as moving.
  const place = () => page.locator('form .button-row').filter({ has: flatten }).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top + scrollY, left: r.left + scrollX, width: r.width, height: r.height };
  });
  const before = await place();
  await flatten.click();
  await expect(page.locator('.studio-table tbody tr')).toHaveCount(1);
  await expect(page.locator('.result-panel').getByText('1 row × 1 column', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Count rows' })).toHaveCount(0);
  await expect(flatten).toBeEnabled();
  expect(await place()).toEqual(before);
  // Over the limits: stopped before any row is built, with its size and what to change.
  const items = JSON.stringify(Array(250).fill(0));
  await editor.fill(`{"a":${items},"b":${items}}`);
  await expect(page.locator('.studio-table')).toHaveCount(0);
  await flatten.click();
  await expect(page.getByRole('alert')).toHaveText('62,500 rows × 2 columns exceeds 50,000 rows or 500,000 cells. Keep arrays as JSON, index them into columns or lower the maximum depth.');
  await expect(page.locator('.studio-table')).toHaveCount(0);
  expect(await place()).toEqual(before);
  await editor.fill('{\n  "a": 1,\n  "b": 2\n  "c": 3\n}');
  await flatten.click();
  await expect(page.getByRole('alert')).toContainText('Invalid JSON');
  await expect(page.getByRole('alert')).not.toContainText('line 1');
});

test('DAT-05 keeps number-like columns in place and warns about a repeated name', async ({ page }) => {
  await page.goto(path, { waitUntil: 'networkidle' });
  const editor = page.getByLabel('JSON or NDJSON', { exact: true });
  const flatten = page.getByRole('button', { name: 'Flatten', exact: true });
  const warning = page.locator('.result-panel [data-note="REPEATED_NAME"]');
  await editor.fill('[{"name":"x","2025":1,"2024":2}]');
  await flatten.click();
  await expect(page.locator('.studio-table thead th')).toHaveText(['name', '2025', '2024']);
  await expect(warning).toHaveCount(0);
  await editor.fill('[{"id":1},\n{"id":2,"id":3}]');
  await flatten.click();
  await expect(warning).toContainText('[1].id (line 2)');
  await expect(page.locator('.studio-table tbody tr').nth(1)).toHaveText('3');
  // Editing clears it with the result.
  await editor.fill('{"id":1}');
  await expect(warning).toHaveCount(0);
});

test('DAT-05 wraps a 70-letter file name in its status line at 320 px (#148)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(path, { waitUntil: 'networkidle' });
  const long = `${'a'.repeat(70)}.json`;
  await page.locator('input[type=file]').setInputFiles({ name: long, mimeType: 'application/json', buffer: Buffer.from('{"a":{"b":1}}') });
  await expect(page.getByRole('status').filter({ hasText: `Loaded ${long}.` })).toHaveText(`Loaded ${long}. Select Flatten to start.`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

test('DAT-05 refuses invalid drops without losing the document or sharing file text', async ({ page }) => {
  await page.goto(path, { waitUntil: 'networkidle' });
  await dropFile(page, '.dat05 .file-picker', 'private.json', Buffer.from('{"file":1}'));
  const text = page.getByLabel('JSON or NDJSON', { exact: true });
  await expect(text).toHaveValue('{"file":1}');
  await dropFile(page, '.dat05 .file-picker', 'bad.json', Buffer.from([255]));
  await expect(page.locator('.dat05')).toContainText('Could not read this file as UTF-8');
  await expect(text).toHaveValue('{"file":1}');
  await text.fill('{"file":2}');
  const include = page.getByLabel('Include input in link');
  await expect(include).toBeDisabled();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(include).toBeEnabled();
});
