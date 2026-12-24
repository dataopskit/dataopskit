import { expect, test, type Page } from '@playwright/test';
import { chooseFile, cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

// SQL-04 editor depth (issue #8): run the selection, in-memory query history, and the column list.
const PAGE = '/tools/sql-studio/';
const sqlEditor = (page: Page) => page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
const results = (page: Page) => page.locator('.studio-sql .studio-table-wrap');
const history = (page: Page) => page.getByRole('combobox', { name: 'History' });
const columns = (page: Page) => page.locator('[data-field="sql-columns"]');

async function enterSql(page: Page, sql: string) {
  const editor = sqlEditor(page);
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(sql);
  // CodeMirror renders each line as its own element, so the text has no line breaks.
  await expect(editor).toHaveText(sql.replaceAll('\n', ''));
}

/** Every value saved in this origin's Web Storage, to prove the history never lands there. */
const storedText = (page: Page) =>
  page.evaluate(() => [localStorage, sessionStorage]
    .flatMap((store) => Object.keys(store).map((key) => `${key}=${store.getItem(key)}`))
    .join('\n'));

test.describe('SQL-04 editor depth (#8)', () => {
  test('runs only the selection, keeps an in-memory history, and inserts quoted column names', async ({
    page, context, request, baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(history(page)).toHaveCount(0);
    w.inputStarted();
    await chooseFile(page, 'PRIVATE_FILE.csv', Buffer.from('region,order total,"say ""hi"""\nEU,10,a\nUS,20,b\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_FILE.csv: 2 records');

    // The column list names every column with its type.
    await expect(columns(page).getByRole('button')).toHaveText([/^region\s*VARCHAR$/, /^order total\s*BIGINT$/, /^say "hi"\s*VARCHAR$/]);

    // Two lines that are not one valid statement together: Run with nothing selected runs it all.
    const editor = sqlEditor(page);
    await enterSql(page, "SELECT 1 AS one\nSELECT 'PRIVATE_SEL' AS picked");
    const run = page.getByRole('button', { name: 'Run', exact: true });
    await expect(run).toBeEnabled();
    await run.click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(results(page)).toHaveCount(0);

    // Select the second line: Run says so, and runs only that.
    await editor.press('ControlOrMeta+End');
    await editor.press('Shift+Home');
    const runSelection = page.getByRole('button', { name: 'Run selection', exact: true });
    await expect(runSelection).toBeVisible();
    await runSelection.click();
    await expect(results(page)).toContainText('PRIVATE_SEL');
    await expect(page.locator('[data-field="sql-ran-selection"]')).toContainText("SELECT 'PRIVATE_SEL' AS picked");
    await expect(page.getByRole('alert')).toHaveCount(0);

    // Ctrl/⌘ + Enter runs the selection too: the first line this time.
    await editor.press('ControlOrMeta+Home');
    await editor.press('Shift+End');
    await editor.press('ControlOrMeta+Enter');
    await expect(results(page).getByRole('columnheader', { name: /one/ })).toBeVisible();
    await expect(page.locator('[data-field="sql-ran-selection"]')).toContainText('SELECT 1 AS one');

    // Collapsing the selection brings back the plain Run.
    await editor.press('End');
    await expect(run).toBeVisible();
    await expect(runSelection).toHaveCount(0);

    // A column click inserts its quoted name at the cursor.
    await enterSql(page, 'SELECT  FROM "input"');
    await editor.press('ControlOrMeta+Home');
    for (let i = 0; i < 'SELECT '.length; i += 1) await editor.press('ArrowRight');
    await columns(page).getByRole('button', { name: /^say "hi"/ }).click();
    await expect(editor).toHaveText('SELECT "say ""hi""" FROM "input"');
    await expect(editor).toBeFocused();
    await page.keyboard.insertText(', ');
    await columns(page).getByRole('button', { name: /^order total/ }).click();
    await expect(editor).toHaveText('SELECT "say ""hi""", "order total" FROM "input"');
    await run.click();
    await expect(results(page)).toContainText('a');
    await expect(results(page).getByRole('columnheader', { name: /order total/ })).toBeVisible();

    // History: newest first, and the full run (the invalid one) is kept too.
    await expect(history(page).locator('option')).toHaveText([
      '4 recent queries',
      'SELECT "say ""hi""", "order total" FROM "input"',
      'SELECT 1 AS one',
      "SELECT 'PRIVATE_SEL' AS picked",
      "SELECT 1 AS one SELECT 'PRIVATE_SEL' AS picked",
    ]);
    // Running one again moves it to the front instead of adding it twice.
    await enterSql(page, "SELECT 'PRIVATE_SEL' AS picked");
    await run.click();
    await expect(results(page)).toContainText('PRIVATE_SEL');
    await expect(history(page).locator('option')).toHaveText([
      '4 recent queries',
      "SELECT 'PRIVATE_SEL' AS picked",
      'SELECT "say ""hi""", "order total" FROM "input"',
      'SELECT 1 AS one',
      "SELECT 1 AS one SELECT 'PRIVATE_SEL' AS picked",
    ]);

    // Picking one fills the editor and runs nothing.
    await history(page).selectOption({ label: 'SELECT 1 AS one' });
    await expect(editor).toHaveText('SELECT 1 AS one');
    await expect(history(page)).toHaveValue('');
    await expect(results(page)).toContainText('PRIVATE_SEL');
    await expect(page.getByText('Previous run')).toBeVisible();

    // In memory only: never in Web Storage, and gone after a reload or Clear history.
    expect(await storedText(page)).not.toContain('PRIVATE');
    expect(await storedText(page)).not.toContain('SELECT');
    await page.getByRole('button', { name: 'Clear history' }).click();
    await expect(history(page)).toHaveCount(0);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_FILE', 'PRIVATE_SEL']);
  });

  test('keeps the last 20 queries and none after a reload', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'n.csv', Buffer.from('n\n1\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText(/n\.csv: 1 records?/);
    for (let i = 1; i <= 22; i += 1) {
      await enterSql(page, `SELECT ${i} AS n${i}`);
      await sqlEditor(page).press('ControlOrMeta+Enter');
      await expect(results(page).getByRole('columnheader', { name: new RegExp(`^n${i}\\b`) })).toBeVisible();
    }
    const options = history(page).locator('option');
    await expect(options).toHaveCount(21);
    await expect(options.nth(0)).toHaveText('20 recent queries');
    await expect(options.nth(1)).toHaveText('SELECT 22 AS n22');
    await expect(options.nth(20)).toHaveText('SELECT 3 AS n3');

    await page.reload({ waitUntil: 'networkidle' });
    await chooseFile(page, 'n.csv', Buffer.from('n\n1\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText(/n\.csv: 1 records?/);
    await expect(history(page)).toHaveCount(0);
  });

  test('the column list folds away on a phone, and reflows at 320 px once open', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'wide.csv', Buffer.from(`${Array.from({ length: 40 }, (_, i) => `a_rather_long_column_name_${i}`).join(',')}\n${'1,'.repeat(39)}1\n`), 'text/csv');
    await page.getByRole('button', { name: 'Tables and columns', exact: true }).click();
    await expect(columns(page).getByRole('button')).toHaveCount(40);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
