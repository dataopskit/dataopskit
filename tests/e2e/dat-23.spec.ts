import { resolve } from 'node:path';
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
  // Dispatch inside the page rather than passing a File-bearing DataTransfer handle, which crashes Playwright Firefox.
  await listing.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['ignored'], 'manifest.csv'));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(page.locator('.dat23 [role=alert]')).toContainText('MANIFEST_CHECK');
  await expect(listing).toHaveValue(text);
});

test('DAT-23 walks a dropped local folder and keeps the root in paths', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Native directory drag needs CDP.');
  await page.goto('/tools/file-manifest-checker/', { waitUntil: 'networkidle' });
  const zone = page.locator('.dat23 .file-picker');
  await zone.scrollIntoViewIfNeeded();
  const box = await zone.boundingBox();
  const session = await page.context().newCDPSession(page);
  const data = { items: [], files: [resolve('packages/tools/DAT-23')], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
    await session.send('Input.dispatchDragEvent', { type, x: box!.x + 20, y: box!.y + 12, data });
  }
  await expect(page.locator('.dat23')).toContainText('First path: DAT-23/');
  await page.getByRole('button', { name: 'Check files' }).click();
  await expect(page.locator('.dat23-results')).toContainText('DAT-23/logic.ts');
});

test('DAT-23 uses singular counts for a single undated file and finding', async ({ page }) => {
  await page.goto('/tools/file-manifest-checker/', { waitUntil: 'networkidle' });
  await page.getByLabel('Listing or manifest CSV').fill('path,size\norders/dt=2026-01-01/part-1.parquet,250');
  await page.getByLabel('Last partition').fill('2026-01-02');
  await page.getByRole('button', { name: 'Check files' }).click();
  const result = page.locator('.dat23-results');
  await expect(result.getByRole('status')).toHaveText('1 of 2 partitions present · 1 file · 1 finding');
  await expect(result).toContainText('Arrival checks skipped for 1 undated file.');
});

test('DAT-23 keeps keyboard focus on Check files after a run', async ({ page }) => {
  await page.goto('/tools/file-manifest-checker/', { waitUntil: 'networkidle' });
  await page.getByLabel('Listing or manifest CSV').fill('path,size\norders/dt=2026-01-01/part-1.parquet,250');
  const check = page.getByRole('button', { name: 'Check files', exact: true });
  await check.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.dat23-results')).toBeVisible();
  await expect(check).toBeFocused();
  await expect(check).not.toHaveAttribute('disabled');
});
