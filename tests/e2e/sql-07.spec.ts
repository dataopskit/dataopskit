import { expect, test } from '@playwright/test';
import { chooseFile, cspViolations, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';

const PAGE = '/tools/schema-to-ddl/';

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
    await expect(page.getByRole('status').filter({ hasText: 'QUOTED_CASE' })).toBeVisible();

    await page.getByRole('radio', { name: 'Databricks Delta' }).check();
    await expect(page.getByLabel('Databricks Delta DDL (editable)')).toHaveValue(/`detail` STRUCT<`tag`: STRING>\n\) USING DELTA;/);

    await page.getByRole('radio', { name: 'Teradata' }).check();
    await expect(unquoted).toBeChecked();
    const td = page.getByLabel('Teradata DDL (editable)');
    await expect(td).toHaveValue(/CREATE MULTISET TABLE PRIVATE_RENAMED/);
    await expect(page.getByRole('status').filter({ hasText: 'SERIALIZE_JSON' })).toBeVisible();

    // Editable, and resettable.
    await td.fill('CREATE TABLE edited;');
    await page.getByRole('button', { name: 'Reset to generated DDL' }).click();
    await expect(td).toHaveValue(/NO PRIMARY INDEX;$/);

    await chooseFile(page, 'orders.csv', fixture('mixed.csv'), 'text/csv');
    await expect(tableName).toHaveValue('orders');
    await expect(td).toHaveValue(/CREATE MULTISET TABLE orders/);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL', 'PRIVATE_RENAMED']);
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
