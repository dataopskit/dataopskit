import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork, cspViolations } from './data-studio.ts';
test('DAT-20 sample, private input, invalid edits and network @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto('/tools/paste-to-table/', { waitUntil: 'networkidle' });
  const shareButton = page.getByRole('button', { name: 'Copy share link' });
  expect(await shareButton.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThan(240);
  network.inputStarted();
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await click('Try a sample');
  const output = page.locator('[data-field="output"]');
  await expect(output).toContainText('007');
  await page.getByLabel('Output format').selectOption('in');
  await click('Convert table');
  await expect(output).toContainText("IN ('007', '008')");
  await page
    .getByLabel('Pasted table', { exact: true })
    .fill(
      '<table><tr><td>name</td></tr><tr><td><img src="https://example.invalid/PRIVATE_TEST">PRIVATE_TEST</td></tr></table>',
    );
  await click('Convert table');
  await expect(output).toContainText('PRIVATE_TEST');
  await page.getByLabel('Pasted table', { exact: true }).fill('a\tb\n1');
  await click('Convert table');
  await expect(page.locator('.result-panel [role="alert"]')).toBeVisible();
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_TEST']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

import { gotoHome, pasteText } from './paste.ts';
test('DAT-20 receives TSV from Home and hands SQL Studio a query without running it', async ({ page }) => {
  await gotoHome(page);
  const raw = 'id\tname\n007\tPRIVATE_TEST';
  await pasteText(page, raw);
  await page.getByRole('button', { name: 'Open in Paste to Table' }).click();
  await expect(page.getByLabel('Pasted table', { exact: true })).toHaveValue(raw);
  await expect(page.locator('[data-field="output"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Convert table' }).click();
  await page.getByRole('button', { name: 'Open table in SQL Studio' }).click();
  await expect(page.locator('.cm-content')).toContainText('PRIVATE_TEST');
  expect(page.url()).not.toContain('PRIVATE_TEST');
  expect(await page.evaluate(() => sessionStorage.getItem('dok:handoff'))).toBeNull();
});

test('DAT-20 settings links preserve pasted input and wait for Convert', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => { document.title = text; } },
    });
  });
  await page.goto('/tools/paste-to-table/', { waitUntil: 'networkidle' });
  const input = page.getByLabel('Pasted table', { exact: true });
  const raw = 'id\tname\n1\tKept';
  await input.fill(raw);
  await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
  await expect(page).toHaveTitle(/#state=/);
  const url = await page.title();
  await page.getByRole('button', { name: 'Convert table' }).click();
  const output = page.locator('[data-field="output"]');
  await expect(output).toContainText('Kept');
  await page.goto(url);
  await expect(output).toHaveCount(0);
  await expect(input).toHaveValue(raw);
});
