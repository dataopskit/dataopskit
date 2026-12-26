import { expect, test, type Page } from '@playwright/test';
import { chooseFile, cspViolations, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';

const PAGE = '/tools/schema-to-ddl/';
const tab = (page: Page, label: string) => page.getByRole('tab', { name: label, exact: true });

test.describe('SQL-07 schema to DDL', () => {
  test('generates DDL per target for a dropped Parquet file; no request carries input', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
    await expect(page.locator('.limits-box')).toContainText('Generated DDL is a starting schema.');
    await expect(page.getByRole('tab', { name: 'DDL' })).toHaveAttribute('aria-selected', 'true');
    w.inputStarted();

    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.parquet', fixture('orders-snappy.parquet'));
    const editor = page.getByLabel('Snowflake DDL (editable)');
    const tableName = page.getByLabel('Table name');
    const unquoted = page.getByRole('checkbox', { name: 'Unquoted identifiers when valid' });
    await expect(tableName).toHaveValue('PRIVATE_SENTINEL');
    await expect(unquoted).toBeChecked();
    await expect(editor).toHaveValue(/CREATE TABLE PRIVATE_SENTINEL[\s\S]*  amount NUMBER\(10,2\)/);
    await tableName.fill('PRIVATE_RENAMED');
    await unquoted.uncheck();
    await expect(editor).toHaveValue(/CREATE TABLE "PRIVATE_RENAMED"[\s\S]*"amount" NUMBER\(10,2\)/);
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="QUOTED_CASE"]') })).toBeVisible();

    await page.getByRole('radio', { name: 'Databricks Delta' }).check();
    await expect(page.getByLabel('Databricks Delta DDL (editable)')).toHaveValue(/`detail` STRUCT<`tag`: STRING>\n\) USING DELTA;/);

    await page.getByRole('radio', { name: 'Teradata' }).check();
    await expect(unquoted).toBeChecked();
    const td = page.getByLabel('Teradata DDL (editable)');
    await expect(td).toHaveValue(/CREATE MULTISET TABLE PRIVATE_RENAMED/);
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="SERIALIZE_JSON"]') })).toBeVisible();

    // Editable, and resettable.
    await td.fill('CREATE TABLE edited;');
    await page.getByRole('button', { name: 'Reset to generated DDL' }).click();
    await expect(td).toHaveValue(/NO PRIMARY INDEX;$/);

    // A settings change keeps hand edits and warns instead of overwriting them (#5).
    await td.fill('CREATE TABLE kept_by_hand;');
    await tableName.fill('PRIVATE_AGAIN');
    await expect(td).toHaveValue('CREATE TABLE kept_by_hand;');
    const kept = page.getByRole('status').filter({ has: page.locator('[data-note="DDL_EDITS_KEPT"]') });
    await expect(kept).toContainText('your edits to the earlier DDL');
    await page.getByRole('radio', { name: 'PostgreSQL' }).check();
    await expect(page.getByLabel('Teradata DDL (editable)')).toHaveValue('CREATE TABLE kept_by_hand;');
    await expect(kept).toContainText('your edits to the Teradata DDL');
    await page.getByRole('button', { name: 'Replace with the new DDL' }).click();
    await expect(page.getByLabel('PostgreSQL DDL (editable)')).toHaveValue(/CREATE TABLE "PRIVATE_AGAIN"/);
    await expect(kept).toHaveCount(0);
    await page.getByRole('radio', { name: 'Teradata' }).check();
    await expect(td).toHaveValue(/CREATE MULTISET TABLE PRIVATE_AGAIN/);

    // A new file starts afresh even over hand edits.
    await td.fill('CREATE TABLE old_file;');
    await chooseFile(page, 'orders.csv', fixture('mixed.csv'), 'text/csv');
    await expect(tableName).toHaveValue('orders');
    await expect(td).toHaveValue(/CREATE MULTISET TABLE orders/);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL', 'PRIVATE_RENAMED']);
  });

  test('keeps a typed table name and hand edits while the same file is open (#147)', async ({ page }) => {
    const tableName = page.getByLabel('Table name');
    const editor = page.getByLabel('Snowflake DDL (editable)');
    const status = page.locator('.studio-status');
    const kept = page.getByRole('status').filter({ has: page.locator('[data-note="DDL_EDITS_KEPT"]') });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'orders.csv', Buffer.from('id,status\n1,open\n2,shut\n3,open\n'), 'text/csv');
    await expect(tableName).toHaveValue('orders');
    await tableName.fill('my_table');
    await expect(editor).toHaveValue(/^CREATE TABLE my_table /);

    // A new delimiter imports the same file again: the typed name stays.
    await page.getByLabel('Delimiter').selectOption(';');
    await expect(status).toContainText('orders.csv: 3 records, 1 column.');
    await expect(tableName).toHaveValue('my_table');
    await expect(editor).toHaveValue(/^CREATE TABLE my_table /);
    await page.getByLabel('Delimiter').selectOption(',');
    await expect(status).toContainText('orders.csv: 3 records, 2 columns.');
    await expect(tableName).toHaveValue('my_table');

    // So does a new column type.
    await tab(page, 'Preview').click();
    await page.getByLabel('Type of id').selectOption('VARCHAR');
    await tab(page, 'DDL').click();
    await expect(editor).toHaveValue(/^CREATE TABLE my_table \(\n {2}id VARCHAR,/);
    await expect(tableName).toHaveValue('my_table');

    // Hand edits stay through a new import too, with the warning the page gives for a settings change.
    await editor.fill('CREATE TABLE kept_by_hand;');
    await page.getByLabel('Delimiter').selectOption(';');
    await expect(status).toContainText('orders.csv: 3 records, 1 column.');
    await expect(editor).toHaveValue('CREATE TABLE kept_by_hand;');
    await expect(kept).toContainText('The settings or the columns changed');
    await expect(kept).toContainText('your edits to the earlier DDL');
    await page.getByRole('button', { name: 'Replace with the new DDL' }).click();
    await expect(editor).toHaveValue(/^CREATE TABLE my_table /);
    await expect(kept).toHaveCount(0);
    await page.getByLabel('Delimiter').selectOption(',');
    await expect(status).toContainText('orders.csv: 3 records, 2 columns.');

    // The same file opened again keeps the name, and edits.
    await editor.fill('CREATE TABLE kept_again;');
    await chooseFile(page, 'orders.csv', Buffer.from('id,status\n1,open\n2,shut\n'), 'text/csv');
    await expect(status).toContainText('orders.csv: 2 records, 2 columns.');
    await expect(tableName).toHaveValue('my_table');
    await expect(editor).toHaveValue('CREATE TABLE kept_again;');
    await page.getByRole('button', { name: /Reset to generated DDL|Replace with the new DDL/ }).click();
    await expect(editor).toHaveValue(/^CREATE TABLE my_table /);

    // A file with another name starts from its own name, over hand edits.
    await editor.fill('CREATE TABLE old_file;');
    await chooseFile(page, 'customers.csv', Buffer.from('id\n1\n2\n'), 'text/csv');
    await expect(status).toContainText('customers.csv: 2 records, 1 column.');
    await expect(tableName).toHaveValue('customers');
    await expect(editor).toHaveValue(/^CREATE TABLE customers \(\n {2}id NUMBER\(19,0\)\n\);$/);
    await expect(kept).toHaveCount(0);
  });

  test('refuses only the target that cannot hold the data', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'wide.csv', Buffer.from(`note\n${'x'.repeat(300)}\n`), 'text/csv');
    await page.getByRole('radio', { name: 'Teradata' }).check();
    await expect(page.getByRole('alert')).toContainText('TEXT_TOO_WIDE');
    await expect(page.getByLabel('Teradata DDL (editable)')).toHaveCount(0);
    await page.getByRole('radio', { name: 'PostgreSQL' }).check();
    await expect(page.getByLabel('PostgreSQL DDL (editable)')).toHaveValue(/"note" TEXT/);
  });
});
