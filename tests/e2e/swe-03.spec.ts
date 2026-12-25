import { expect, test } from '@playwright/test';
import { watch, dropFile, expectCleanNetwork, cspViolations } from './data-studio.ts';
test('SWE-03 sample, private input, invalid edits and network @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto('/tools/text-json-yaml-diff/', { waitUntil: 'networkidle' });
  network.inputStarted();
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await click('Try a sample');
  const report = page.locator('[data-field="diff"]');
  await expect(report).toContainText('$.regions[1]');
  const after = page.getByLabel('After', { exact: true });
  await after.fill('service: PRIVATE_TEST');
  await expect(report).toHaveCount(0);
  await click('Compare');
  await expect(report).toContainText('PRIVATE_TEST');
  await after.fill('x: 1\nx: 2');
  await click('Compare');
  await expect(page.locator('.result-panel [role="alert"]')).toBeVisible();
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_TEST']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('SWE-03 accepts independent file inputs and preserves both on refusal', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  await page.goto('/tools/text-json-yaml-diff/', { waitUntil: 'networkidle' });
  network.inputStarted();
  const left = page.locator('.swe03 input[type=file]').first();
  const right = '.swe03 .fields > :nth-child(2) textarea';
  await expect(page.getByRole('button', { name: 'Choose a file for Before file' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose a file for After file' })).toBeVisible();
  const choose = (buffer: Buffer) => left.setInputFiles({ name: 'PRIVATE_LEFT.yaml', mimeType: 'text/plain', buffer });
  await choose(Buffer.from('n: 1'));
  await dropFile(page, right, 'PRIVATE_RIGHT.yaml', Buffer.from('n: 2'));
  const before = page.getByLabel('Before', { exact: true });
  const after = page.getByLabel('After', { exact: true });
  await expect(before).toHaveValue('n: 1');
  await expect(after).toHaveValue('n: 2');
  await page.getByRole('button', { name: 'Compare', exact: true }).click();
  await expect(page.locator('[data-field="diff"]')).toContainText('$.n');
  await dropFile(page, '.swe03 .fields > :first-child textarea', 'new.yaml', Buffer.from('n: 3'));
  await expect(before).toHaveValue('n: 3');
  await choose(Buffer.alloc(128 * 1024 + 1));
  await dropFile(page, right, 'bad.yaml', Buffer.from([255]));
  await expect(page.locator('.swe03 .fields')).toContainText('128 KiB per side');
  await expect(page.locator('.swe03 .fields')).toContainText('Could not read the file as UTF-8');
  await expect(before).toHaveValue('n: 3');
  await expect(after).toHaveValue('n: 2');
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_LEFT', 'PRIVATE_RIGHT']);
});

test('SWE-03 keeps keyboard focus on Compare after a run', async ({ page }) => {
  await page.goto('/tools/text-json-yaml-diff/', { waitUntil: 'networkidle' });
  const compare = page.getByRole('button', { name: 'Compare', exact: true });
  await compare.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-field="diff"]')).toContainText('$.regions[1]');
  await expect(compare).toBeFocused();
  await expect(compare).not.toHaveAttribute('disabled');
});
