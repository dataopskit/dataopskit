import { expect, test, type Page } from '@playwright/test';
import { chooseFile, chooseSizedFile, cspViolations, downloadFrom, expectCleanNetwork, watch } from './data-studio.ts';

// SQL-04 several files (issue #8): up to 3 more files as named tables beside "input", within one
// combined data budget (256 MiB) across every open file.
const PAGE = '/tools/sql-studio/';
const MiB = 1024 * 1024;
const sqlEditor = (page: Page) => page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
const results = (page: Page) => page.locator('.studio-sql .studio-table-wrap');
const tablesBox = (page: Page) => page.locator('[data-field="sql-tables"]');
const tableRows = (page: Page) => tablesBox(page).locator('.sql04-table-list > li');
const budget = (page: Page) => page.locator('[data-field="sql-tables-budget"]');
const addTable = (page: Page) => page.getByRole('button', { name: 'Add a table', exact: true });
const TABLE_INPUT = '.sql04-table-input';

async function enterSql(page: Page, sql: string) {
  const editor = sqlEditor(page);
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(sql);
  await expect(editor).toHaveText(sql.replaceAll('\n', ''));
}

async function run(page: Page, sql: string) {
  await enterSql(page, sql);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
}

async function openTable(page: Page, name: string, text: string) {
  await page.locator(TABLE_INPUT).setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
}

async function openInput(page: Page) {
  await chooseFile(page, 'PRIVATE_ORDERS.csv', Buffer.from('order_id,customer_id,total\n1,10,5\n2,20,7\n3,10,9\n'), 'text/csv');
  await expect(page.locator('.studio-status')).toContainText('PRIVATE_ORDERS.csv: 3 records');
}

test.describe('SQL-04 several files (#8)', () => {
  test('a download never holds rows from another file that took a renamed table\'s name', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await openInput(page);
    await openTable(page, 'b.csv', 'v\nFIRST\n');
    await expect(tablesBox(page).getByRole('status')).toContainText('Opened b.csv as "b"');
    await run(page, 'SELECT v FROM b');
    await expect(results(page)).toContainText('FIRST');

    // Adding a table keeps the result on screen.
    await openTable(page, 'other.csv', 'v\nOTHER\n');
    await expect(tablesBox(page).getByRole('status')).toContainText('Opened other.csv');
    await expect(results(page)).toContainText('FIRST');

    await page.getByRole('button', { name: 'Rename "b"' }).click();
    await page.getByRole('textbox', { name: 'New name for "b"' }).fill('c');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(tablesBox(page).getByRole('status')).toHaveText('Renamed "b" to "c".');
    await openTable(page, 'b.csv', 'v\nSECOND\n');
    await expect(tablesBox(page).getByRole('status')).toContainText('Opened b.csv as "b"');

    // The old result and its downloads are gone, with the reason. The query stays.
    await expect(results(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Download CSV', exact: true })).toHaveCount(0);
    await expect(page.getByText('Cleared the last result, because a table it could use was renamed or removed.')).toBeVisible();
    await expect(sqlEditor(page)).toHaveText('SELECT v FROM b');

    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(results(page)).toContainText('SECOND');
    expect((await downloadFrom(page, 'CSV')).text).toBe('v\nSECOND\n');
    await expect(page.getByText('Cleared the last result')).toHaveCount(0);
  });

  test('joins and unions named tables, renames and removes them, and stays local', async ({
    page, context, request, baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();
    await openInput(page);
    await expect(tableRows(page)).toHaveCount(1);
    await expect(budget(page)).toHaveText(/^1 of 4 tables · .+ of 256 MiB$/);

    // A second file becomes a named table, derived from its file name.
    await openTable(page, 'PRIVATE Customers.csv', 'customer_id,name\n10,PRIVATE_ANN\n20,PRIVATE_BO\n');
    await expect(tablesBox(page).getByRole('status')).toHaveText('Opened PRIVATE Customers.csv as "private_customers": 2 records.');
    await expect(tablesBox(page).locator('[data-table="private_customers"]')).toContainText('PRIVATE Customers.csv · 2 records');
    await expect(budget(page)).toContainText('2 of 4 tables');

    await run(page, 'SELECT c.name, sum(o.total) AS spent FROM "input" o JOIN private_customers c USING (customer_id) GROUP BY ALL ORDER BY spent DESC');
    await expect(results(page)).toContainText('PRIVATE_ANN');
    await expect(results(page).getByRole('row')).toHaveCount(3);

    // The column list groups by table; a click on an extra table's column inserts a qualified name.
    const columns = page.locator('[data-field="sql-columns"]');
    await expect(columns.locator('.sql04-column-table')).toHaveText(['"input"', '"private_customers"']);
    await enterSql(page, 'SELECT  FROM private_customers');
    const editor = sqlEditor(page);
    await editor.press('ControlOrMeta+Home');
    for (let i = 0; i < 'SELECT '.length; i += 1) await editor.press('ArrowRight');
    await columns.locator('ul[data-table="private_customers"]').getByRole('button', { name: /^name/ }).click();
    await expect(editor).toHaveText('SELECT "private_customers"."name" FROM private_customers');

    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(results(page)).toContainText('PRIVATE_ANN');

    // Rename: an invalid name is refused in place; a valid one renames the table in the engine.
    await page.getByRole('button', { name: 'Rename "private_customers"' }).click();
    const newName = page.getByRole('textbox', { name: 'New name for "private_customers"' });
    await newName.fill('input');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(tablesBox(page).getByRole('alert')).toHaveText('"input" is the main file.');
    await newName.fill('Bad Name');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(tablesBox(page).getByRole('alert')).toContainText('lower-case letters');
    await expect(results(page)).toContainText('PRIVATE_ANN');
    await newName.fill('customers');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect(tablesBox(page).getByRole('status')).toHaveText('Renamed "private_customers" to "customers".');
    await expect(results(page)).toHaveCount(0);
    await expect(editor).toHaveText('SELECT "private_customers"."name" FROM private_customers');
    await run(page, 'SELECT count(*) AS n FROM "input" JOIN customers USING (customer_id)');
    await expect(results(page)).toContainText('3');

    // A third and fourth file: UNION ALL across them, then the cap.
    await openTable(page, 'orders_b.csv', 'order_id,customer_id,total\n4,20,PRIVATE_11\n');
    await expect(tablesBox(page).getByRole('status')).toContainText('as "orders_b"');
    await openTable(page, 'orders_b.csv', 'order_id,customer_id,total\n5,10,13\n6,20,17\n');
    await expect(tablesBox(page).getByRole('status')).toContainText('as "orders_b_2"');
    await expect(budget(page)).toContainText('4 of 4 tables');
    await expect(addTable(page)).toBeDisabled();
    await expect(tablesBox(page)).toContainText('Remove one to add another.');
    await run(page, 'SELECT order_id FROM "input" UNION ALL SELECT order_id FROM orders_b UNION ALL SELECT order_id FROM orders_b_2 ORDER BY 1');
    await expect(results(page).getByRole('row')).toHaveCount(7);

    // The same SQL rules still apply: no file readers, even with several tables open.
    await run(page, "SELECT * FROM read_csv('orders_b.csv')");
    await expect(page.getByRole('alert').filter({ hasText: 'STATEMENT_BLOCKED' })).toBeVisible();

    await run(page, 'SELECT order_id FROM orders_b');
    await expect(results(page).getByRole('cell', { name: '4', exact: true })).toBeVisible();

    // Remove frees a slot, and the table is gone from the engine.
    await page.getByRole('button', { name: 'Remove "orders_b"', exact: true }).click();
    await expect(tablesBox(page).getByRole('status')).toHaveText('Removed "orders_b".');
    await expect(addTable(page)).toBeEnabled();
    await expect(results(page)).toHaveCount(0);
    await run(page, 'SELECT * FROM orders_b');
    await expect(page.getByRole('alert')).toContainText(/orders_b/);

    // Closing the main file clears every table.
    await page.getByRole('button', { name: 'Close file and clear results' }).click();
    await expect(tablesBox(page)).toHaveCount(0);
    await openInput(page);
    await expect(tableRows(page)).toHaveCount(1);
    await expect(budget(page)).toContainText('1 of 4 tables');

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_ORDERS', 'PRIVATE_ANN', 'PRIVATE_BO', 'PRIVATE_11']);
  });

  test('refuses a file that would pass the combined budget, before reading it', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await openInput(page);

    // An extra table that would take the open files past 256 MiB is refused up front.
    await chooseSizedFile(page, TABLE_INPUT, 'huge.csv', 256 * MiB, { head: 'a,b\n', tail: '\n1,2\n' });
    await expect(tablesBox(page).getByRole('alert')).toContainText('FILE_LIMIT');
    await expect(tablesBox(page).getByRole('alert')).toContainText('The file tools hold up to 256 MiB across all open files');
    await expect(tablesBox(page).getByRole('status')).toHaveText('huge.csv was not opened.');
    await expect(tableRows(page)).toHaveCount(1);

    // With a table open, a new main file that would not fit beside it is refused, and the current
    // file stays open.
    await openTable(page, 'small.csv', 'x\n1\n');
    await expect(tablesBox(page).getByRole('status')).toContainText('as "small"');
    await chooseSizedFile(page, '.studio-file-input', 'big_main.csv', 256 * MiB, { head: 'a,b\n', tail: '\n1,2\n' });
    await expect(page.locator('.studio-status')).toContainText('big_main.csv was not opened, so PRIVATE_ORDERS.csv is still the active file.');
    await expect(page.getByRole('alert').filter({ hasText: 'across all open files' })).toBeVisible();
    await expect(tablesBox(page).locator('[data-table="small"]')).toBeVisible();
    await run(page, 'SELECT count(*) AS n FROM "input", small');
    await expect(results(page)).toContainText('3');
  });

  test('the Tables box reflows at 320 px', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await openInput(page);
    await page.getByRole('button', { name: 'Tables and columns', exact: true }).click();
    await openTable(page, 'a_rather_long_file_name_for_a_table.csv', 'x\n1\n');
    await expect(tablesBox(page).getByRole('status')).toContainText('Opened');
    await page.getByRole('button', { name: /^Rename "/ }).click();
    const wide = await page.evaluate(() => [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5)
      .map((el) => `${el.tagName}.${el.className}`));
    expect(wide).toEqual([]);
  });
});
