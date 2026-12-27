import { expect, test, type Page } from '@playwright/test';
import { z } from 'zod';
import { encodeToolHash } from '../../packages/core/src/url-state.ts';
import { dropFile } from './data-studio.ts';
import { gotoHome, pasteText } from './paste.ts';

// Undo and redo in the SQL editor after the page itself changes the query: History, the sample, a
// shared link, a dropped .sql file and a hand-off from another tool. Each such change is one undo
// step of its own, or, on a new page load, the start of a clean history. Undo never shows text that
// nobody wrote.
const PAGE = '/tools/sql-studio/';
const SAMPLE_QUERY = 'SELECT region, count(*) AS orders, sum(quantity) AS units FROM "input" GROUP BY region ORDER BY orders DESC, region';
const DEFAULT_QUERY = 'SELECT * FROM "input" LIMIT 100';
const sqlEditor = (page: Page) => page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
const history = (page: Page) => page.getByRole('combobox', { name: 'History' });
const results = (page: Page) => page.locator('.studio-sql .studio-table-wrap');

const undo = (page: Page) => sqlEditor(page).press('ControlOrMeta+z');
// Capital Z, as a real keyboard sends with Shift. CodeMirror on Linux and Windows reads a small z as undo.
const redo = (page: Page) => sqlEditor(page).press('ControlOrMeta+Shift+Z');

/** Replaces the whole query, as one edit. */
async function enterSql(page: Page, sql: string) {
  const editor = sqlEditor(page);
  await editor.press('ControlOrMeta+a');
  // Real keystrokes rather than keyboard.insertText, which Firefox collapses into one undo group across edits.
  await page.keyboard.press('Backspace');
  await page.keyboard.type(sql);
  await expect(editor).toHaveText(sql);
}

async function runSql(page: Page, sql: string, column: string) {
  await enterSql(page, sql);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(results(page).getByRole('columnheader', { name: column })).toBeVisible();
}

/** Types at the end of the query, key by key, as a person would. */
async function typeAtEnd(page: Page, text: string) {
  await sqlEditor(page).press('ControlOrMeta+End');
  await page.keyboard.type(text);
}

function sharedLink(sql: string) {
  const link = encodeToolHash(
    { id: 'SQL-04', shareInput: 'opt-in', optionsSchema: z.object({ delimiter: z.string() }), inputSchema: z.object({ sql: z.string() }) },
    { options: { delimiter: 'auto' }, input: { sql } },
    { includeInput: true },
  );
  if (!link.ok) throw new Error(link.message);
  return link.hash;
}

test.describe('SQL-04 undo after the page changes the query', () => {
  test('one Undo after picking from History brings the draft back, and redo puts the pick back', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records', { timeout: 25_000 });
    await runSql(page, 'SELECT 1 AS first', 'first');
    await runSql(page, 'SELECT 2 AS second', 'second');
    await enterSql(page, 'SELECT 3 AS my_draft');

    await history(page).selectOption({ label: 'SELECT 1 AS first' });
    await expect(sqlEditor(page)).toHaveText('SELECT 1 AS first');
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 3 AS my_draft');
    await redo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 1 AS first');
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 3 AS my_draft');
    // Further back: the query before the draft, then the one before that.
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 2 AS second');
    await redo(page);
    await redo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 1 AS first');

    // Typing straight after a pick is its own undo step, not merged into the pick.
    await history(page).selectOption({ label: 'SELECT 2 AS second' });
    await expect(sqlEditor(page)).toHaveText('SELECT 2 AS second');
    await typeAtEnd(page, ' LIMIT 1');
    await expect(sqlEditor(page)).toHaveText('SELECT 2 AS second LIMIT 1');
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 2 AS second');
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 1 AS first');
    await redo(page);
    await redo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 2 AS second LIMIT 1');

    // What undo shows is what Run runs and Copy copies: the page's copy of the query kept up.
    await undo(page);
    await undo(page);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 3 AS my_draft');
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(results(page).getByRole('columnheader', { name: 'my_draft' })).toBeVisible();
  });

  test('Load sample data is one undo step, and #sample starts a clean history', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(sqlEditor(page)).toHaveText(DEFAULT_QUERY);
    // An empty editor counts as untouched, so the sample fills in its own query.
    await sqlEditor(page).press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expect(sqlEditor(page)).toHaveText('');
    await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records', { timeout: 25_000 });
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('');
    await redo(page);
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    await undo(page);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(DEFAULT_QUERY);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(DEFAULT_QUERY);

    // A new page load: from SQL Studio itself, #sample would change only the fragment.
    await page.goto('about:blank');
    await page.goto(`${PAGE}#sample`, { waitUntil: 'networkidle' });
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records', { timeout: 25_000 });
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    await typeAtEnd(page, ' LIMIT 2');
    await undo(page);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
  });

  test('a shared link opened in a new page starts a clean history; one pasted into the open page is one undo step', async ({ page }) => {
    await page.goto(`${PAGE}${sharedLink('SELECT 42 AS answer')}`, { waitUntil: 'networkidle' });
    await expect(sqlEditor(page)).toHaveText('SELECT 42 AS answer');
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 42 AS answer');

    await typeAtEnd(page, ', 1 AS my_draft');
    await expect(sqlEditor(page)).toHaveText('SELECT 42 AS answer, 1 AS my_draft');
    // Another link pasted into the address bar changes only the fragment (#172).
    await page.evaluate((hash) => { location.hash = hash; }, sharedLink('SELECT 7 AS other'));
    await expect(sqlEditor(page)).toHaveText('SELECT 7 AS other');
    await expect(page.getByRole('status').filter({ hasText: 'Opened the query from the link' })).toBeVisible();
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 42 AS answer, 1 AS my_draft');
    await redo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 7 AS other');
    await undo(page);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 42 AS answer');
    await undo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 42 AS answer');
  });

  test('a dropped .sql file is one undo step', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await typeAtEnd(page, ' OFFSET 3');
    await expect(sqlEditor(page)).toHaveText(`${DEFAULT_QUERY} OFFSET 3`);
    await dropFile(page, '.studio-dropzone', 'report.sql', Buffer.from('SELECT 7 AS seven'));
    await expect(sqlEditor(page)).toHaveText('SELECT 7 AS seven');
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(`${DEFAULT_QUERY} OFFSET 3`);
    await redo(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 7 AS seven');
  });

  test('a query handed over from another page starts a clean history', async ({ page }) => {
    const sql = 'SELECT region FROM "input"';
    await gotoHome(page);
    await pasteText(page, sql);
    await page.getByRole('list', { name: 'Tools that can open this paste' }).getByRole('button', { name: 'Open in SQL Studio' }).click();
    await page.waitForURL('**/tools/sql-studio/');
    await expect(sqlEditor(page)).toHaveText(sql);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(sql);
    await typeAtEnd(page, ' LIMIT 5');
    await expect(sqlEditor(page)).toHaveText(`${sql} LIMIT 5`);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(sql);
    await undo(page);
    await expect(sqlEditor(page)).toHaveText(sql);
    await redo(page);
    await expect(sqlEditor(page)).toHaveText(`${sql} LIMIT 5`);
  });
});

test('fast typing on a slow computer keeps every letter in its place', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Slowing the processor needs the Chrome DevTools protocol.');
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await expect(sqlEditor(page)).toHaveText(DEFAULT_QUERY);
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('Emulation.setCPUThrottlingRate', { rate: 20 });
  // The page's copy of the query runs behind the editor here. It once went back into the editor, so
  // the first letter ended up last: "ELECT … S".
  const query = 'SELECT region FROM input';
  for (let round = 0; round < 3; round++) {
    await sqlEditor(page).press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(query, { delay: 40 });
    await expect(sqlEditor(page)).toHaveText(query);
  }
  // The page's copy caught up: a pick, a link or Copy starts from what is on screen.
  await devtools.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(sqlEditor(page)).toHaveText(query);
});
