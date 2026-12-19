import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork } from './data-studio.ts';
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
    'Mixed markers: 4',
  ])
    await expect(result).toContainText(msg);
  await page.locator('input[type=file]').setInputFiles({
    name: 'PRIVATE_FILE.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('id,valid_from,valid_to\nPRIVATE_KEY,2025-01-01,2025-02-01\nPRIVATE_KEY,2025-02-01,\n'),
  });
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
