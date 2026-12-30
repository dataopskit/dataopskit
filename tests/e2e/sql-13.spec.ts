/**
 * SQL-13 warehouse data type mapper (#116): types are mapped in this tab only. The sample, a pasted
 * CREATE TABLE with a private column name, swap, errors, and the reference matrix search.
 */
import { expect, test, type Page } from '@playwright/test';
import { trackCsp, cspViolations } from './data-studio.ts';

const PATH = '/tools/data-type-mapper/';

test.beforeEach(async ({ page }) => {
  await trackCsp(page);
});

/** Every request after the page settles: there should be none. */
async function settle(page: Page) {
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const requests: string[] = [];
  page.on('request', (req) => requests.push(req.url()));
  return requests;
}

const result = (page: Page) => page.getByRole('region', { name: 'Mapped types' });
const mapped = (page: Page) => page.getByRole('region', { name: 'Mapped types table' });

test('the sample maps a Teradata table to Snowflake with ratings and a column list, with no request', async ({ page }) => {
  const requests = await settle(page);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();

  await expect(result(page).locator('[data-field="count-exact"]')).toHaveText('7');
  await expect(result(page).locator('[data-field="count-precision-check"]')).toHaveText('1');
  await expect(result(page).locator('[data-field="count-behavior-diff"]')).toHaveText('2');
  await expect(page.locator('.toast-status')).toHaveText('Mapped 10 types from Teradata to Snowflake: 7 exact, 3 to check.');

  const name = mapped(page).locator('tr', { has: page.getByRole('rowheader', { name: 'customer_name' }) });
  await expect(name).toHaveAttribute('data-rating', 'behavior-diff');
  await expect(name).toContainText('VARCHAR(200)');
  await expect(name.locator('[data-code="CASE_INSENSITIVE"]')).toContainText('NOT CASESPECIFIC');
  await expect(result(page).locator('[data-field="columnList"]')).toContainText('customer_id NUMBER(10,0),');

  expect(requests).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});

test('a pasted CREATE TABLE is mapped locally: the column names never leave the page', async ({ page }) => {
  const requests = await settle(page);
  await page.getByLabel('From', { exact: true }).selectOption('postgres');
  await page.getByLabel('To', { exact: true }).selectOption('bigquery');
  await page.getByLabel('Types or a column list').fill(`CREATE TABLE t (
  private_sentinel_ssn numeric NOT NULL,
  seen_at timestamptz,
  tags text[][],
  mystery TYPEX,
  PRIMARY KEY (private_sentinel_ssn)
);`);
  await page.getByRole('button', { name: 'Map types', exact: true }).click();

  const rows = mapped(page).locator('tbody tr');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('NUMERIC(38,9)');
  await expect(rows.nth(1)).toContainText('TIMESTAMP');
  await expect(rows.nth(2)).toHaveAttribute('data-rating', 'unsupported');
  await expect(rows.nth(3)).toContainText('Not read: TYPEX is not a PostgreSQL type this tool knows.');
  await expect(result(page).locator('[data-code="UNREADABLE_TYPES"]')).toBeVisible();

  expect(requests).toEqual([]);
  expect(requests.join(' ')).not.toContain('private_sentinel');
  expect(await cspViolations(page)).toEqual([]);
});

test('Swap reverses the platforms, and an empty list asks for types', async ({ page }) => {
  await page.goto(PATH);
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect(page.getByLabel('From', { exact: true })).toHaveValue('snowflake');
  await expect(page.getByLabel('To', { exact: true })).toHaveValue('teradata');
  await page.getByLabel('Types or a column list').fill('BOOLEAN');
  await page.getByRole('button', { name: 'Map types', exact: true }).click();
  await expect(mapped(page).locator('tbody tr').first()).toContainText('BYTEINT');
  await expect(mapped(page).locator('tbody tr').first()).toHaveAttribute('data-rating', 'unsupported');

  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await page.getByRole('button', { name: 'Map types', exact: true }).click();
  await expect(result(page).getByRole('alert')).toContainText('Enter at least one type');
});

test('the reference matrix filters by any platform spelling and explains flagged cells', async ({ page }) => {
  await page.goto(PATH);
  const matrix = page.getByRole('region', { name: 'Type matrix table' });
  await expect(matrix.locator('tbody tr')).toHaveCount(30);
  await page.getByLabel('Search types').fill('datetime');
  await expect(matrix.locator('tbody tr')).toHaveCount(2);
  await expect(page.locator('[data-field="matrixCount"]')).toHaveText('Showing 2 of 30 types.');

  const cell = matrix.locator('tr[data-concept="ts-ns"] td[data-platform="postgres"]');
  await expect(cell).toHaveAttribute('data-rating', 'precision-check');
  await cell.locator('summary').click();
  await expect(cell.locator('[data-code="FRACTION_TRUNCATED"]')).toBeVisible();

  await page.getByLabel('Search types').fill('boolean');
  await expect(matrix.locator('td[data-platform="teradata"]')).toContainText('BYTEINT');
});

test('a one-line CREATE TABLE keeps every column (#128)', async ({ page }) => {
  await page.goto('/tools/data-type-mapper/');
  await page.getByLabel('Types or a column list').fill('CREATE TABLE a (id integer, name text, odd TYPEX);');
  await page.getByRole('button', { name: 'Map types' }).click();
  await expect(page.locator('tr[data-line="1"]')).toHaveCount(3);
  await expect(page.locator('tr[data-line="1"]').nth(0)).toContainText('id');
  await expect(page.locator('tr[data-line="1"]').nth(1)).toContainText('name');
  await expect(page.locator('tr[data-line="1"]').nth(2)).toContainText('TYPEX');
});

test('a decimal too wide for the target keeps its decimal places, and the note names what is given up', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.getByLabel('From', { exact: true }).selectOption('postgres');
  await page.getByLabel('To', { exact: true }).selectOption('duckdb');
  await page.getByLabel('Types or a column list').fill('amount NUMERIC(40,2)\nrate NUMERIC(60,30)');
  await page.getByRole('button', { name: 'Map types', exact: true }).click();

  const row = (name: string) => mapped(page).locator('tr', { has: page.getByRole('rowheader', { name }) });
  await expect(row('amount')).toHaveAttribute('data-rating', 'precision-check');
  await expect(row('amount')).toContainText('DECIMAL(38,2)');
  await expect(row('amount').locator('[data-code="DECIMAL_TOO_WIDE"]')).toContainText('The 2 decimal places are kept. Digits before the point go from 38 to 36');
  await expect(row('rate')).toContainText('DECIMAL(38,9)');
  await expect(row('rate').locator('[data-code="DECIMAL_TOO_WIDE"]')).toContainText('Decimal places go from 30 to 9 and digits before the point from 30 to 29');
  await expect(result(page).locator('[data-field="columnList"]')).toContainText('amount DECIMAL(38,2)');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('SQL-13 runs immediately on Ctrl/Cmd+Enter in the types text box', async ({ page }) => {
  await page.clock.install();
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  const input = page.getByLabel('Types or a column list', { exact: true });
  await input.fill('BIGINT');
  await input.press('ControlOrMeta+Enter');
  await expect(result(page).locator('[data-field="count-exact"]')).toHaveText('1');
  await expect(mapped(page).locator('tbody tr')).toHaveCount(1);
});

test('Copy uses the resolved names and stays disabled for conflicting columns', async ({ page }) => {
  const requests = await settle(page);
  const copies: string[] = [];
  await page.exposeFunction('recordCopy', (text: string) => { copies.push(text); });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: Reflect.get(window, 'recordCopy') },
    });
  });
  const from = page.getByLabel('From', { exact: true });
  const to = page.getByLabel('To', { exact: true });
  const input = page.getByLabel('Types or a column list');
  const preview = result(page).locator('[data-field="columnList"]');
  const copy = page.getByRole('button', { name: 'Copy column list' });
  const warning = result(page).locator('[data-code="COLUMN_NAME_COLLISION"]');
  await from.selectOption('postgres');
  await input.fill('id int, "ID" int');
  for (const target of ['bigquery', 'delta']) {
    await to.selectOption(target);
    await expect(warning).toContainText(target === 'bigquery' ? 'BigQuery' : 'Databricks Delta');
    await expect(warning).toHaveText(/1 \(id\) and 2 \(ID\).*Rename/);
    await expect(copy).toBeDisabled();
    await expect(mapped(page).locator('tbody tr')).toHaveCount(2);
  }
  await to.selectOption('snowflake');
  await expect(preview).toHaveText('"id" NUMBER(10,0),\n"ID" NUMBER(10,0)');
  await expect(warning).toHaveCount(0);
  await copy.click();
  await expect.poll(() => copies).toEqual(['"id" NUMBER(10,0),\n"ID" NUMBER(10,0)']);
  await to.selectOption('postgres');
  await expect(preview).toHaveText('id INTEGER,\n"ID" INTEGER');
  await copy.click();
  await expect.poll(() => copies[1]).toBe('id INTEGER,\n"ID" INTEGER');
  expect(requests).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});
