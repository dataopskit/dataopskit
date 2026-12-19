import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork } from './data-studio.ts';
test('DAT-23 checks a listing locally', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto('/tools/file-manifest-checker/', { waitUntil: 'networkidle' });
  w.inputStarted();
  const box = page.getByLabel('Listing or manifest CSV');
  await box.fill('PRIVATE_PATH');
  await page.getByText('Check files', { exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Expected');
  await box.fill('path,size\nPRIVATE_PATH,0');
  await page.getByText('Check files', { exact: true }).click();
  await expect(page.locator('.dat23-results')).toContainText('Empty file');
  await expectCleanNetwork(request, baseURL, w, ['PRIVATE_PATH']);
});
test('DAT-23 chooses a folder and exports metadata', async ({ page }) => {
  await page.goto('/tools/file-manifest-checker/', { waitUntil: 'networkidle' });
  await page.locator('input[type=file]').setInputFiles('packages/tools/DAT-23');
  await page.getByRole('button', { name: 'Check files' }).click();
  await expect(page.locator('.dat23-results')).toContainText('DAT-23/logic.ts');
  const file = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download findings CSV' }).click();
  expect((await file).suggestedFilename()).toBe('findings.csv');
});
test('DAT-23 puts missing days before out-of-range files and pages through all findings', async ({ page }) => {
  await page.goto('/tools/file-manifest-checker/', { waitUntil: 'networkidle' });
  await page
    .getByLabel('Listing or manifest CSV')
    .fill(
      'path,size\n' +
        Array.from({ length: 200 }, (_, i) => 'orders/dt=2025-12-31/part-' + i + '.parquet,200').join('\n'),
    );
  await page.getByRole('button', { name: 'Check files' }).click();
  const region = page.getByRole('region', { name: 'File findings' });
  await expect(region.locator('tbody tr').first()).toContainText('Missing partition');
  await expect(region).toContainText('Outside date range');
  await page.getByText('Next findings').click();
  await page.getByText('Next findings').click();
  await expect(region).toContainText('part-199.parquet');
});
test('DAT-23 preserves pasted text after a rejected file drop', async ({ page }) => {
  await page.goto('/tools/file-manifest-checker/', { waitUntil: 'networkidle' });
  const listing = page.getByLabel('Listing or manifest CSV');
  const text = 'path,size\norders/dt=2026-01-01/part-a.parquet,500';
  await listing.fill(text);
  const dataTransfer = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['ignored'], 'manifest.csv'));
    return dt;
  });
  await listing.dispatchEvent('drop', { dataTransfer });
  await expect(page.locator('.dat23 [role=alert]')).toContainText('MANIFEST_CHECK');
  await expect(listing).toHaveValue(text);
});
