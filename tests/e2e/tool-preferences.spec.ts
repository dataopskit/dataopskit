import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { expectCleanNetwork, watch } from './data-studio.ts';

test('favorites and recents reorder the home list and transfer without sending data', async ({
  page, context, request, baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
  const sqlStar = page.getByRole('button', { name: 'Star SQL Studio' });
  await sqlStar.click();
  await expect(sqlStar).toHaveAttribute('aria-pressed', 'true');

  await page.goto('/tools/json-formatter/', { waitUntil: 'networkidle' });
  await page.goto('/', { waitUntil: 'networkidle' });
  const cards = page.locator('#tool-grid > article');
  await expect(cards.nth(0)).toHaveAttribute('data-tool-id', 'SQL-04');
  await expect(cards.nth(1)).toHaveAttribute('data-tool-id', 'DAT-02');

  const controls = page.locator('#tool-preferences');
  const status = controls.getByRole('status');
  network.inputStarted();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export tool preferences' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('dataopskit-tool-preferences.json');
  expect(file.url()).toMatch(/^blob:/);
  const payload = await readFile(await file.path());
  expect(JSON.parse(payload.toString())).toEqual({ version: 1, favorites: ['SQL-04'], recent: ['DAT-02', 'SQL-04'] });

  const picker = controls.locator('input[type="file"]');
  await picker.setInputFiles({ name: 'PRIVATE_PREFERENCES.json', mimeType: 'application/json', buffer: Buffer.from('{"version":1,"favorites":["PRIVATE_INPUT"],"recent":[]}') });
  await expect(status).toHaveText('Choose a valid DataOpsKit tool preferences file.');
  await expect(cards.first()).toHaveAttribute('data-tool-id', 'SQL-04');

  await page.getByRole('button', { name: 'Clear preferences and offline copy' }).click();
  await expect(page.locator('#clear-local-status')).toHaveText('Cleared local preferences and offline cache.');
  // Back to the default order: the flagship tools first (#125).
  await expect(cards.nth(1)).toHaveAttribute('data-tool-id', 'SNF-01');
  await expect(sqlStar).toHaveAttribute('aria-pressed', 'false');

  await picker.setInputFiles({ name: 'dataopskit-tool-preferences.json', mimeType: 'application/json', buffer: payload });
  await expect(status).toHaveText('Tool preferences imported.');
  await expect(cards.first()).toHaveAttribute('data-tool-id', 'SQL-04');
  await expect(cards.nth(1)).toHaveAttribute('data-tool-id', 'DAT-02');
  await expect(sqlStar).toHaveAttribute('aria-pressed', 'true');
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_PREFERENCES', 'PRIVATE_INPUT']);
});
