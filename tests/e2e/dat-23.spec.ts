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
