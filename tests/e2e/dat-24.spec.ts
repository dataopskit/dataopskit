import { expect, test } from '@playwright/test';
import { watch, dropFile, expectCleanNetwork } from './data-studio.ts';
test('DAT-24 checks history locally', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  w.inputStarted();
  await page.getByRole('button', { name: 'Try a sample' }).click();
  const result = page.locator('.dat24-results');
  await expect(result).toBeVisible({ timeout: 20000 });
  for (const msg of [
    'Overlap: 2',
    'Gap: 1',
    'Multiple current: 1',
    'No current: 1',
    'Inverted or empty: 1',
    'Mixed markers across the file',
    '3 of 4 keys affected',
  ])
    await expect(result).toContainText(msg);
  await page.getByText('DuckDB SQL for all checks').click();
  await expect(page.getByRole('button', { name: 'Copy DuckDB SQL' })).toBeVisible();
  await dropFile(page, '.dat24 .file-picker', 'PRIVATE_FILE.csv',
    Buffer.from('id,valid_from,valid_to\nPRIVATE_KEY,2025-01-01,2025-02-01\nPRIVATE_KEY,2025-02-01,\n'), 'text/csv');
  const run = page.getByRole('button', { name: 'Check history' });
  await expect(page.locator('.dat24')).toContainText('PRIVATE_FILE.csv');
  await run.click();
  await expect(result).toContainText('0 flagged');
  await page.getByLabel('Window convention').selectOption('true');
  await run.click();
  await expect(result).toContainText('Overlap: 1');
  await page.getByLabel('Valid to', { exact: true }).selectOption('id');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('distinct');
  await expectCleanNetwork(request, baseURL, w, ['PRIVATE_KEY', 'PRIVATE_FILE']);
});
test('DAT-24 normalizes timestamp offsets before comparing boundaries', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  await page.locator('input[type=file]').setInputFiles({
    name: 'offsets.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'id,valid_from,valid_to\nx,2025-01-01T00:00:00Z,2025-01-01T22:00:00-02:00\nx,2025-01-02T00:00:00Z,\n',
    ),
  });
  await page.getByRole('button', { name: 'Check history' }).click({ timeout: 25000 });
  await expect(page.locator('.dat24-results')).toContainText('0 flagged');
});
test('DAT-24 advances closed timestamps by exactly the selected tick', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const data = [
    'id,valid_from,valid_to',
    ...['58', '59', '59.999', '59.999999'].flatMap((ss, i) => [
      i + ',2025-01-01 00:00:00,2025-01-31 23:59:' + ss,
      i + ',2025-02-01 00:00:00,',
    ]),
  ].join('\n');
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'versions.csv', mimeType: 'text/csv', buffer: Buffer.from(data) });
  const mode = page.getByLabel('Window convention');
  await mode.selectOption('true', { timeout: 25000 });
  for (const [unit, count] of [
    ['second', 1],
    ['millisecond', 2],
    ['microsecond', 3],
  ] as const) {
    await page.getByLabel('Inclusive timestamp precision').selectOption(unit);
    await page.getByRole('button', { name: 'Check history' }).click();
    await expect(page.locator('.dat24-results')).toContainText('Gap: ' + count);
  }
  await mode.selectOption('false');
  await page.getByRole('button', { name: 'Check history' }).click();
  await expect(page.locator('.dat24-results')).toContainText('Gap: 4');
});
test("DAT-24 reads PostgreSQL's infinity dates as open ends", async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const result = page.locator('.dat24-results');
  await page.locator('input[type=file]').setInputFiles({
    name: 'postgres.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'id,valid_from,valid_to,is_current\n1,2024-01-01,2024-06-01,false\n1,2024-06-01,infinity,true\n2,2024-01-01,infinity,true\n',
    ),
  });
  await page.getByRole('button', { name: 'Check history' }).click({ timeout: 25000 });
  await expect(result).toContainText('0 flagged rows · 0 of 2 keys affected');
  await expect(result.getByRole('listitem')).toHaveCount(0);
  // A -infinity start draws from the left edge and an infinity end to the right edge.
  await page.locator('input[type=file]').setInputFiles({
    name: 'overlap.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('id,valid_from,valid_to\n3,-infinity,2024-03-01\n3,2024-02-01,infinity\n'),
  });
  await page.getByRole('button', { name: 'Check history' }).click({ timeout: 25000 });
  await expect(result).toContainText('Overlap: 1');
  const bars = result.locator('article svg rect');
  await expect(bars).toHaveCount(2);
  await expect(bars.first()).toHaveAttribute('x', '0');
  const second = await bars.nth(1).evaluate((r) => Number(r.getAttribute('x')) + Number(r.getAttribute('width')));
  expect(second).toBe(300);
  await expect(result.getByRole('cell', { name: 'infinity (open)' })).toBeVisible();
});

test('DAT-24 keeps keyboard focus on FilePicker button while loading a chosen file', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const pick = page.getByRole('button', { name: /Choose a file for History file/ });
  await pick.focus();
  // Pressed on the button, not with page.keyboard: a bare key can overtake Chrome's interception of
  // file choosers, and then no event comes (see home-drop.spec.ts).
  const waiting = page.waitForEvent('filechooser');
  await pick.press('Enter');
  await (await waiting).setFiles({
    name: 'focus-check.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('id,valid_from,valid_to\n1,2025-01-01,2025-02-01\n1,2025-02-01,\n'),
  });
  await expect(pick).not.toHaveAttribute('disabled');
  await expect(pick).toBeFocused();
  await expect(page.locator('.dat24')).toContainText('focus-check.csv', { timeout: 25000 });
  await expect(pick).toBeFocused();
});
