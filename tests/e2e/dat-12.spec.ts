import { expect, test, type Page } from '@playwright/test';
import { chooseFile, cspViolations, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGE = '/tools/data-quality-rule-generator/';
const tab = (page: Page, label: string) => page.getByRole('tab', { name: label, exact: true });
const output = (page: Page) => page.locator('.studio-rules textarea');
const rule = (page: Page, kind: string, column: string) =>
  page.locator('.rules-item').filter({ has: page.locator('.mono', { hasText: new RegExp(`^${kind}$`) }) }).filter({ has: page.locator('.rules-column', { hasText: new RegExp(`^${column}$`) }) }).getByRole('checkbox');

test.describe('DAT-12 data quality rule generator', () => {
  test('drafts rules from a dropped file in every format; nothing leaves the page', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
    await expect(page.locator('.limits-box')).toContainText('Rules are drafts inferred from this file only.');
    await expect(tab(page, 'Rules')).toHaveAttribute('aria-selected', 'true');
    w.inputStarted();

    // The column names and values are sentinels: none may appear in any request or in the URL.
    const csv = 'PRIVATE_ID,PRIVATE_STATUS,qty\n1,PRIVATE_OPEN,5\n2,PRIVATE_SHUT,7\n3,PRIVATE_OPEN,\n';
    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.csv', Buffer.from(csv), 'text/csv');
    await expect(output(page)).toHaveValue(/- name: PRIVATE_ID\n {8}quote: true\n {8}data_tests:\n {10}- not_null\n {10}- unique/);
    await expect(output(page)).toHaveValue(/values: \[PRIVATE_OPEN, PRIVATE_SHUT\]/);
    await expect(output(page)).not.toHaveValue(/accepted_range/);

    // Ranges start off; ticking one adds it, unticking unique removes it.
    await rule(page, 'range', 'qty').check();
    await expect(output(page)).toHaveValue(/- dbt_utils.accepted_range:\n {14}arguments:\n {16}min_value: 5\n {16}max_value: 7/);
    await rule(page, 'unique', 'PRIVATE_ID').uncheck();
    await expect(output(page)).not.toHaveValue(/- unique/);

    await page.getByLabel('dbt version').selectOption('tests');
    await expect(output(page)).toHaveValue(/ {8}tests:\n {10}- not_null/);

    await page.getByRole('radio', { name: 'SodaCL' }).check();
    await expect(output(page)).toHaveValue(/checks for "PRIVATE_SENTINEL":\n {2}- missing_count\("PRIVATE_ID"\) = 0/);
    await expect(output(page)).toHaveValue(/min\(qty\) >= 5\n {2}- max\(qty\) <= 7/);

    await page.getByRole('radio', { name: 'Great Expectations' }).check();
    await page.getByLabel('Suite name').fill('yes');
    const gx = JSON.parse(await output(page).inputValue()) as { name: string; expectations: Array<{ type: string }> };
    expect(gx.name).toBe('yes_suite');
    expect(gx.expectations.map((e) => e.type)).toContain('expect_column_values_to_be_in_set');

    expect(page.url()).not.toContain('PRIVATE');
    expect(page.url()).not.toContain('#');
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL', 'PRIVATE_ID', 'PRIVATE_STATUS', 'PRIVATE_OPEN', 'PRIVATE_SHUT']);
  });

  test('names the rules after the file, as Schema to DDL does, and keeps a typed name for that file (#134)', async ({ page }) => {
    const name = page.locator('.rules-options input.text-input').first();
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'orders.csv', Buffer.from('id,status\n1,open\n2,shut\n3,open\n'), 'text/csv');
    await expect(page.getByLabel('Model name')).toHaveValue('orders');
    await expect(output(page)).toHaveValue(/models:\n {2}- name: orders\n/);
    await page.getByRole('radio', { name: 'SodaCL' }).check();
    await expect(page.getByLabel('Dataset name')).toHaveValue('orders');
    await expect(output(page)).toHaveValue(/checks for orders:\n/);
    await page.getByRole('radio', { name: 'Great Expectations' }).check();
    await expect(page.getByLabel('Suite name')).toHaveValue('orders');
    await expect(output(page)).toHaveValue(/"name": "orders_suite"/);
    await tab(page, 'DDL').click();
    await expect(page.getByLabel('Table name')).toHaveValue('orders');
    await tab(page, 'Rules').click();

    // A cleared field stays empty and says why; it does not snap back to the default.
    await name.fill('');
    await expect(name).toHaveValue('');
    await expect(page.locator('.studio-rules').getByRole('alert')).toContainText('Enter a model or table name.');
    await name.fill('stg_orders');
    await page.getByRole('radio', { name: 'dbt', exact: true }).check();
    await expect(output(page)).toHaveValue(/models:\n {2}- name: stg_orders\n/);

    // A new delimiter or column type imports the same file again: the typed name stays.
    await page.getByLabel('Delimiter').selectOption(';');
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 3 records, 1 column.');
    await expect(output(page)).toHaveValue(/models:\n {2}- name: stg_orders\n/);
    await page.getByLabel('Delimiter').selectOption(',');
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 3 records, 2 columns.');
    await tab(page, 'Preview').click();
    await page.getByLabel('Type of id').selectOption('VARCHAR');
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 3 records, 2 columns.');
    await tab(page, 'Rules').click();
    await expect(name).toHaveValue('stg_orders');
    await expect(output(page)).toHaveValue(/models:\n {2}- name: stg_orders\n/);

    // Another file starts from its own name.
    await chooseFile(page, 'customers.csv', Buffer.from('id\n1\n2\n'), 'text/csv');
    await expect(name).toHaveValue('customers');
    await expect(output(page)).toHaveValue(/models:\n {2}- name: customers\n/);

    // A long file name makes a long suite file name, which wraps on a phone.
    await chooseFile(page, 'daily customer order line items export from warehouse.csv', Buffer.from('id\n1\n2\n'), 'text/csv');
    await expect(name).toHaveValue('daily_customer_order_line_items_export_from_warehouse');
    await page.setViewportSize({ width: 320, height: 800 });
    await page.getByRole('radio', { name: 'Great Expectations' }).check();
    await expect(page.locator('.studio-rules .result-header')).toContainText('from_warehouse_suite.json');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test('DAT-03 → DAT-01 → DAT-12: one file flows through without re-uploading', async ({ page }) => {
    await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
    await chooseFile(page, 'quoted.csv', fixture('quoted.csv'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('quoted.csv: 5 records');
    await tab(page, 'Profile').click();
    await expect(page.getByRole('region', { name: 'Column profile', exact: true })).toContainText('Profile of all 5 records');
    await tab(page, 'Rules').click();
    await expect(page.locator('.studio-rules legend.panel-title')).toContainText('Suggested rules');
    // "select" is a reserved word in SQL, not in YAML; it stays a plain name.
    await expect(output(page)).toHaveValue(/- name: select\n/);
    await expect(page.locator('.studio-status')).toContainText('quoted.csv: 5 records');
  });

  test('first visit works offline, by keyboard, at 375px in light and dark themes', async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    const sample = page.getByRole('button', { name: 'Try a CSV sample', exact: true });
    await sample.focus();
    await page.keyboard.press('Enter');
    await expect(output(page)).toHaveValue(/- name: region\n {8}data_tests:\n {10}- not_null\n {10}- accepted_values:\n {14}arguments:\n {16}values: \[AMER, APAC, EMEA\]/);
    // Keyboard: a rule checkbox toggles with Space.
    const range = rule(page, 'range', 'quantity');
    await range.focus();
    await page.keyboard.press('Space');
    await expect(range).toBeChecked();

    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), theme).toBe(true);
    }
    expect(w.consoleErrors).toEqual([]);
  });
});
