import { expect, test, type Page } from '@playwright/test';
import { chooseFile, downloadFrom, dropFile } from './data-studio.ts';

// #148: a file name with no spaces must not widen a phone's page. Data Studio repeats the name in
// its status line, in every tab's "Active file" hint and in messages such as "Saved …" and "Copied …".
const LONG = `${'a'.repeat(66)}.csv`;
const CSV = Buffer.from('id,status\n1,ok\n2,late\n');

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
    await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

test.describe('a long file name at 320 px (#148)', () => {
  test.use({ viewport: { width: 320, height: 800 } });

  test('every Data Studio tab stays 320 px wide, in light and dark', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => undefined } });
    });
    await page.goto('/tools/data-quality-rule-generator/', { waitUntil: 'networkidle' });
    await chooseFile(page, LONG, CSV, 'text/csv');
    await expect(page.locator('.studio-status')).toContainText(`${LONG}: 2 records, 2 columns.`);
    const tabs = page.getByRole('tablist', { name: 'Data Studio tools' }).getByRole('tab');
    const names = await tabs.allTextContents();
    expect(names).toEqual(['Preview', 'Profile', 'DDL', 'SQL', 'Rules', 'Convert']);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme);
      for (const name of names) {
        await page.getByRole('tab', { name, exact: true }).click();
        await expect(page.locator('[role="tabpanel"]:not([hidden]) .field-hint').first()).toContainText(`Active file ${LONG}`);
        expect(await overflow(page), `${name} (${theme})`).toBe(0);
      }
    }
    // A download's message names the saved file.
    await page.getByRole('tab', { name: 'Profile', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Column profile', exact: true })).toContainText('Profile of all 2 records');
    await downloadFrom(page, 'CSV');
    await expect(page.locator('[role="tabpanel"]:not([hidden]) .studio-download-status').first()).toContainText(`Saved ${'a'.repeat(66)}-profile.csv`);
    expect(await overflow(page), 'Profile after a download').toBe(0);

    // The Rules tab names the copied suite file, made from the file name.
    await page.getByRole('tab', { name: 'Rules', exact: true }).click();
    await page.getByRole('radio', { name: 'Great Expectations' }).check();
    await page.getByRole('button', { name: 'Copy rules', exact: true }).click();
    // The suite name is cut to 63 characters, an identifier's limit.
    await expect(page.getByRole('status').filter({ hasText: /^Copied a{63}_suite\.json to the clipboard\.$/ })).toBeVisible();
    expect(await overflow(page), 'Rules after a copy').toBe(0);

    // A query file opens in the SQL tab, which names it.
    const query = `${'q'.repeat(66)}.sql`;
    await dropFile(page, '.studio-dropzone', query, Buffer.from('SELECT 1'));
    await expect(page.getByRole('status').filter({ hasText: `Opened ${query} in the editor` })).toBeVisible();
    expect(await overflow(page), 'SQL after opening a query file').toBe(0);
  });

  for (const [tool, path, button, result] of [
    ['Data Diff', '/tools/data-diff/', 'Compare', 'changed'],
    ['Join Checker', '/tools/join-checker/', 'Check join', 'cardinality'],
  ] as const) {
    test(`${tool} stays 320 px wide, in light and dark`, async ({ page }) => {
      await page.goto(path, { waitUntil: 'networkidle' });
      await page.locator('[data-side-input="left"]').setInputFiles({ name: LONG, mimeType: 'text/csv', buffer: CSV });
      await page.locator('[data-side-input="right"]').setInputFiles({ name: `${'b'.repeat(66)}.csv`, mimeType: 'text/csv', buffer: Buffer.from('id,status\n1,ok\n3,new\n') });
      // The first file starts the engine: on a cold preview its WASM takes a while to arrive.
      await expect(page.locator('.diff-side-file, .join-side-file').nth(1)).toContainText('2 records', { timeout: 30_000 });
      await expect(page.locator('.diff-side-file, .join-side-file').first()).toContainText(LONG);
      const key = page.getByRole('checkbox', { name: 'id', exact: true });
      if ((await key.count()) > 0 && !(await key.isChecked())) await key.check();
      await page.getByRole('button', { name: button, exact: true }).click();
      await expect(page.locator(`[data-kpi="${result}"] .kpi-value`)).toBeVisible();
      if (tool === 'Data Diff') {
        // The download's message names the saved file.
        await downloadFrom(page, 'CSV');
        await expect(page.locator('.studio-download-status').first()).toContainText(`Saved ${'a'.repeat(66)}-diff.csv`);
      }
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        expect(await overflow(page), theme).toBe(0);
      }
    });
  }
});
