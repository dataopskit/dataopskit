import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork, cspViolations } from './data-studio.ts';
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
