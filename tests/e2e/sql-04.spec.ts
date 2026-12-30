import { expect, test, type Page } from '@playwright/test';
import { z } from 'zod';
import { encodeToolHash } from '../../packages/core/src/url-state.ts';
import { chooseFile, cspViolations, downloadFrom, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';

const PAGE = '/tools/sql-studio/';
const HEAVY = 'SELECT sum(a.range * b.range) FROM range(1000000) a, range(1000000) b';
const sqlEditor = (page: Page) => page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));

async function enterSql(page: Page, sql: string) {
  const editor = sqlEditor(page);
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(sql);
  await expect(editor).toHaveText(sql);
}

async function runSql(page: Page, sql: string) {
  await enterSql(page, sql);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
}

const results = (page: Page) => page.locator('.studio-sql .studio-table-wrap');

/** SQL Studio's one sample action (#34): Load sample data opens the file and its query, then Run runs it. */
async function loadAndRunSample(page: Page) {
  await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
  await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
}

test.describe('SQL-04 SQL Studio', () => {
  test('runs one read-only query at a time on the file; blocks the rest; no request carries input', { tag: '@smoke' }, async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
    await expect(page.locator('.limits-box')).toContainText('One read-only query per Run, 1,000 displayed rows, 30 seconds.');
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
    w.inputStarted();

    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.parquet', fixture('orders-snappy.parquet'));
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.parquet: 3 records', { timeout: 15_000 });

    // Exact HUGEINT with its binder type, via the keyboard shortcut.
    await enterSql(page, `SELECT sum(id) AS total, 'PRIVATE_QUERY' AS tag FROM "input"`);
    await sqlEditor(page).press('ControlOrMeta+Enter');
    await expect(results(page)).toContainText('9007199254740993');
    await expect(results(page)).toContainText('HUGEINT');

    await runSql(page, 'SELECT 1; SELECT 2');
    await expect(page.getByRole('alert')).toContainText('MULTIPLE_STATEMENTS');
    await expect(results(page)).toHaveCount(0); // the previous result is cleared

    await runSql(page, "COPY \"input\" TO '/user/out.csv'");
    await expect(page.getByRole('alert')).toContainText('STATEMENT_BLOCKED');

    await runSql(page, "SELECT * FROM read_csv('https://example.invalid/PRIVATE_QUERY.csv')");
    await expect(page.getByRole('alert')).toContainText('STATEMENT_BLOCKED');

    // #145: /user/./../ steps around allowed_directories, so the gate refuses the reader itself.
    await runSql(page, "SELECT * FROM glob('/user/./../*')");
    await expect(page.getByRole('alert')).toContainText('STATEMENT_BLOCKED');
    await runSql(page, "SELECT * FROM '/user/./../x.csv'");
    await expect(page.getByRole('alert')).toContainText('STATEMENT_BLOCKED');

    await runSql(page, 'SELECT i FROM range(1001) AS t(i) ORDER BY i');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="ROW_LIMIT"]') })).toBeVisible();
    await expect(results(page)).toContainText('1,000 rows shown (more were returned)');

    // An empty valid table is queryable.
    await chooseFile(page, 'header.csv', fixture('header.csv'), 'text/csv');
    await runSql(page, 'SELECT count(*) AS n FROM "input"');
    await expect(results(page).getByRole('cell', { name: '0', exact: true })).toBeVisible();

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL', 'PRIVATE_QUERY', 'example.invalid']);
  });

  test('labels a previous run, exports its query, and warns before sharing a query link', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const share = page.getByRole('checkbox', { name: 'Include the query in the link' });
    await expect(share).not.toBeChecked();
    await expect(share).toHaveAccessibleDescription(/browser history or chat logs/);
    await expect(page.getByText(/Anyone with a link that includes the query/)).toBeVisible();

    await chooseFile(page, 'first.csv', Buffer.from('amount\n17\n'), 'text/csv');
    const previousRun = page.getByText('Previous run', { exact: true });
    const firstQuery = 'SELECT amount AS first FROM "input"';
    const nextQuery = 'SELECT amount + 1 AS second FROM "input"';
    await runSql(page, firstQuery);
    await expect(results(page)).toContainText('17');
    await expect(previousRun).toHaveCount(0);

    await enterSql(page, nextQuery);
    await expect(previousRun).toBeVisible();
    await expect(results(page)).toContainText('17');
    const csv = await downloadFrom(page, 'CSV');
    expect(csv.fileName).toBe('first-query.csv');
    expect(csv.text).toBe('first\n17\n');

    await enterSql(page, firstQuery);
    await expect(previousRun).toHaveCount(0);
    await runSql(page, nextQuery);
    await expect(results(page)).toContainText('18');
    await expect(previousRun).toHaveCount(0);

    await chooseFile(page, 'second.csv', Buffer.from('amount\n29\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('second.csv: 1 record');
    await expect(results(page)).toHaveCount(0);
    await expect(previousRun).toHaveCount(0);
  });

  test('asks for text instead of showing BIGNUM bytes or a TIME_NS engine error', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const time = "'12:34:56.123456789'::TIME_NS";
    await runSql(page, `SELECT 123::BIGNUM::VARCHAR AS n, ${time}::VARCHAR AS t`);
    await expect(results(page)).toContainText('12:34:56.123456789', { timeout: 15_000 });
    await expect(results(page)).toContainText('123');
    for (const [expr, type] of [['[123::BIGNUM]', 'BIGNUM'], [`{'v': ${time}}`, 'TIME_NS']] as const) {
      await runSql(page, `SELECT ${expr} AS v`);
      await expect(page.getByRole('alert')).toContainText(`${type} directly. Cast the value to VARCHAR`);
      await expect(results(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Download (CSV|JSON|NDJSON|Parquet)|^Copy (first .* |as )Markdown/ })).toHaveCount(0);
    }
  });

  test('downloads the full result in every format and copies Markdown; nothing is sent', async ({ page, context, request, baseURL, browserName }) => {
    test.skip(browserName !== 'chromium', 'Reading the clipboard back needs clipboard permissions, which Playwright grants only in Chromium.');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.locator('.limits-box')).toContainText('Downloads hold the full result, not only the rows shown, up to 1,000,000 rows');
    w.inputStarted();
    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.parquet', fixture('orders-snappy.parquet'));
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.parquet: 3 records');

    // 1,500 rows: more than the 1,000 shown. Exact HUGEINT, NULL vs empty text, a line break.
    const query = `SELECT i, i::HUGEINT * 9007199254740993 AS "PRIVATE_QUERY", CASE WHEN i % 2 = 0 THEN NULL WHEN i = 1 THEN 'a,"b"' || chr(10) || 'c' ELSE '' END AS t FROM range(1500) r(i) ORDER BY i; -- trailing comment`;
    await runSql(page, query);
    await expect(results(page)).toContainText('1,000 rows shown (more were returned)');

    const csv = await downloadFrom(page, 'CSV');
    expect(csv.fileName).toBe('PRIVATE_SENTINEL-query.csv');
    expect(csv.text.split('\n').slice(0, 5)).toEqual(['i,PRIVATE_QUERY,t', '0,0,', '1,9007199254740993,"a,""b""', 'c"', '2,18014398509481986,']);
    expect(csv.text).toContain('\n3,27021597764222979,""\n');
    expect(csv.text).toContain('\n1499,13501791682856748507,""\n');
    await expect(page.getByRole('status').filter({ hasText: 'Saved PRIVATE_SENTINEL-query.csv: 1,500 rows' })).toBeVisible();

    const json = await downloadFrom(page, 'JSON');
    expect(json.fileName).toBe('PRIVATE_SENTINEL-query.json');
    expect(json.text).toContain('"PRIVATE_QUERY":9007199254740993');
    const parsed = JSON.parse(json.text) as Array<{ t: unknown }>;
    expect(parsed).toHaveLength(1500);
    expect(parsed.slice(0, 4).map((r) => r.t)).toEqual([null, 'a,"b"\nc', null, '']);

    const ndjson = await downloadFrom(page, 'NDJSON');
    expect(ndjson.text.trimEnd().split('\n')).toHaveLength(1500);
    expect(ndjson.text.trimEnd().split('\n').map((line) => JSON.parse(line) as unknown)).toHaveLength(1500);
    expect(ndjson.text.split('\n')[1]).toBe('{"i":1,"PRIVATE_QUERY":9007199254740993,"t":"a,\\"b\\"\\nc"}');

    const parquet = await downloadFrom(page, 'Parquet');
    expect(parquet.fileName).toBe('PRIVATE_SENTINEL-query.parquet');
    expect(parquet.bytes.subarray(0, 4).toString()).toBe('PAR1');

    // Markdown of the first 20 rows, for a ticket.
    await page.getByRole('button', { name: 'Copy first 20 rows as Markdown' }).click();
    const markdown = await page.evaluate(() => navigator.clipboard.readText());
    expect(markdown.split('\n').slice(0, 4)).toEqual(['| i | PRIVATE\\_QUERY | t |', '| --- | --- | --- |', '| 0 | 0 | *NULL* |', '| 1 | 9007199254740993 | a,"b"<br>c |']);
    expect(markdown.trimEnd().split('\n')).toHaveLength(22);

    // The Parquet file opens again with exact, typed values: HUGEINT became DECIMAL(38,0).
    await chooseFile(page, 'PRIVATE_SENTINEL-query.parquet', parquet.bytes);
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL-query.parquet: 1,500 records, 3 columns.');
    await runSql(page, 'SELECT any_value(typeof("PRIVATE_QUERY")) AS ty, max("PRIVATE_QUERY")::VARCHAR AS top FROM "input"');
    await expect(results(page)).toContainText('DECIMAL(38,0)');
    await expect(results(page)).toContainText('13501791682856748507');

    await runSql(page, "SELECT '123456789012345678901234567890'::BIGNUM::VARCHAR AS n, '12:34:56.123456789'::TIME_NS::VARCHAR AS t");
    await expect(results(page)).toContainText('12:34:56.123456789');
    await page.getByRole('button', { name: 'Copy as Markdown', exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('| 123456789012345678901234567890 | 12:34:56.123456789 |');

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL', 'PRIVATE_QUERY']);
  });

  test('refuses a download over 1,000,000 rows or JSON holding NaN, and COPY in the editor stays blocked', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await loadAndRunSample(page);
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();
    await runSql(page, 'SELECT * FROM range(1000001)');
    await page.getByRole('button', { name: 'Download CSV', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('EXPORT_LIMIT');
    // JSON has no NaN: refused with the column named, while CSV keeps it.
    await runSql(page, 'SELECT 0.0 / 0.0 AS ratio FROM "input"');
    await page.getByRole('button', { name: 'Download JSON', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('JSON_NONFINITE');
    await expect(page.getByRole('alert')).toContainText('Column "ratio" holds NaN or Infinity');
    await expect(page.locator('.studio-download').getByText('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.')).toBeVisible();
    expect((await downloadFrom(page, 'CSV')).text).toMatch(/^ratio\n(-?nan\n){6}$/); // NaN's sign depends on the CPU
    await runSql(page, "COPY (SELECT 1) TO '/user/export-1.csv'");
    await expect(page.getByRole('alert')).toContainText('STATEMENT_BLOCKED');
    await expect(page.getByRole('button', { name: 'Download CSV', exact: true })).toHaveCount(0);
  });

  test('cancels a running query from outside the engine, and the next Run works', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await loadAndRunSample(page);
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();
    await runSql(page, HEAVY);
    await expect(page.getByRole('button', { name: 'Running…' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alert')).toContainText('CANCELLED');
    await runSql(page, 'SELECT count(*) AS n FROM "input"');
    await expect(results(page).getByRole('cell', { name: '6', exact: true })).toBeVisible();
  });

  test('stops a query at the 30-second deadline, and the next Run works', async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await loadAndRunSample(page);
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();
    const started = Date.now();
    await runSql(page, HEAVY);
    await expect(page.getByRole('alert')).toContainText('TIME_LIMIT', { timeout: 60_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(29_000);
    await runSql(page, 'SELECT count(*) AS n FROM "input"');
    await expect(results(page).getByRole('cell', { name: '6', exact: true })).toBeVisible();
  });

  test('a shared link or a dropped .sql file fills the editor and runs nothing', { tag: '@smoke' }, async ({ page, context }) => {
    const w = await watch(page, context);
    const link = encodeToolHash({ id: 'SQL-04', shareInput: 'opt-in', optionsSchema: z.object({ delimiter: z.string() }), inputSchema: z.object({ sql: z.string() }) }, { options: { delimiter: 'auto' }, input: { sql: 'SELECT 42 AS answer' } }, { includeInput: true });
    if (!link.ok) throw new Error(link.message);
    await page.goto(`${PAGE}${link.hash}`, { waitUntil: 'networkidle' });
    await expect(sqlEditor(page)).toHaveText('SELECT 42 AS answer');
    await expect(page.getByRole('status').filter({ hasText: 'Opened the query from the link' })).toBeVisible();

    await dropFile(page, '.studio-dropzone', 'report.sql', Buffer.from('SELECT 7 AS seven'));
    await expect(sqlEditor(page)).toHaveText('SELECT 7 AS seven');
    await expect(page.getByRole('tab', { name: 'SQL', exact: true })).toHaveAttribute('aria-selected', 'true');

    // Negative observation window: confirm no delayed DuckDB fetch or auto-run starts before opening ordinary.csv.
    await page.waitForTimeout(500);
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false); // the engine never started
    await expect(results(page)).toHaveCount(0);

    await chooseFile(page, 'ordinary.csv', Buffer.from('amount\n17\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('ordinary.csv: 1 record', { timeout: 15_000 });
    await expect(results(page)).toHaveCount(0);
    // The dropped .sql query is the user's: the sample keeps it, and Run runs it on the sample.
    await page.getByRole('button', { name: 'Close file and clear results' }).click();
    await loadAndRunSample(page);
    await expect(sqlEditor(page)).toHaveText('SELECT 7 AS seven');
    await expect(results(page).getByRole('columnheader', { name: 'seven' })).toBeVisible();
  });

  test('a .sql file that is not UTF-8 is refused with a reason, not garbled (#5)', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await enterSql(page, 'SELECT 1');
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('SELECT 2', 'utf16le')]);
    await dropFile(page, '.studio-dropzone', 'wide.sql', utf16);
    await expect(page.getByRole('alert')).toContainText('INVALID_FORMAT');
    await expect(page.getByRole('alert')).toContainText('wide.sql is UTF-16 text');
    await dropFile(page, '.studio-dropzone', 'latin.sql', Buffer.from([0x53, 0x45, 0x4c, 0x45, 0x43, 0x54, 0x20, 0x27, 0xe9, 0x27]));
    await expect(page.getByRole('alert')).toContainText('latin.sql is not UTF-8 text');
    await expect(sqlEditor(page)).toHaveText('SELECT 1');
  });

  test('a paste past 100,000 characters is refused whole, and the page says so (#5)', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await enterSql(page, 'SELECT 1');
    const warning = page.locator('[data-field="sql-too-long"]');
    await expect(warning).toHaveCount(0);
    await sqlEditor(page).press('ControlOrMeta+a');
    await page.keyboard.insertText('SELECT ' + 'x'.repeat(100_000));
    await expect(warning).toHaveAttribute('role', 'alert');
    await expect(warning).toContainText('100,007 characters long. The editor holds up to 100,000, so nothing was pasted.');
    await expect(sqlEditor(page)).toHaveText('SELECT 1');
    // The next edit that fits clears the warning.
    await sqlEditor(page).press('ControlOrMeta+a');
    await page.keyboard.insertText('SELECT 2');
    await expect(sqlEditor(page)).toHaveText('SELECT 2');
    await expect(warning).toHaveCount(0);
  });

  test('displays ENUM labels in scalar and list columns instead of NULL', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'one.csv', Buffer.from('x\n1\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('one.csv: 1 record');

    await runSql(page, `SELECT 'b'::ENUM('a','b') AS e, NULL::ENUM('a','b') AS n, ['a','b','a']::ENUM('a','b')[] AS es`);
    await expect(results(page).getByRole('cell', { name: 'b', exact: true })).toBeVisible();
    await expect(results(page).getByRole('cell', { name: 'NULL', exact: true })).toBeVisible();
    await expect(results(page).getByRole('cell', { name: '["a","b","a"]', exact: true })).toBeVisible();
  });
});


const SAMPLE_QUERY = 'SELECT region, count(*) AS orders, sum(quantity) AS units FROM "input" GROUP BY region ORDER BY orders DESC, region';

/**
 * Counts messages to the engine's worker that carry `text`, so a test can show the sample query was
 * never sent to DuckDB, not only that no result is on screen. AsyncDuckDB posts each query's SQL.
 */
async function countQueriesSent(page: Page, text: string): Promise<() => Promise<number>> {
  await page.addInitScript((needle) => {
    const w = window as unknown as { __sentQueries?: number };
    w.__sentQueries = 0;
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
      try {
        if (JSON.stringify(message)?.includes(needle)) w.__sentQueries! += 1;
      } catch {
        // Transferables that JSON cannot hold carry no SQL.
      }
      return (post as (...args: unknown[]) => void).call(this, message, ...rest);
    } as typeof Worker.prototype.postMessage;
  }, text);
  return () => page.evaluate(() => (window as unknown as { __sentQueries?: number }).__sentQueries ?? 0);
}

test.describe('SQL-04 empty state, #sample and SQL Crack (#25)', () => {
  test('adding a table preserves the edited viewer sample and does not rerun it', async ({ page }) => {
    const sent = await countQueriesSent(page, 'count(*) AS orders');
    await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
    await page.getByRole('tab', { name: 'SQL', exact: true }).click();
    const sample = page.getByRole('button', { name: 'Try a CSV sample' });
    await sample.click();
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible({ timeout: 15_000 });
    const first = await sent();
    expect(first).toBeGreaterThan(0);

    const draft = 'SELECT id FROM customers';
    await enterSql(page, draft);
    await expect(sqlEditor(page)).toHaveText(draft);
    await page.locator('.sql04-table-input').setInputFiles({
      name: 'customers.csv', mimeType: 'text/csv', buffer: Buffer.from('id,name\n42,Ana\n'),
    });
    await expect(page.locator('[data-field="sql-tables"] [role="status"]')).toContainText('Opened customers.csv');
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
    expect.soft(await sent()).toBe(first);
    await expect(sqlEditor(page)).toHaveText(draft);
    // An automatic run could also start late. The user's own Run queues behind it, so check again after.
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(results(page)).toContainText('42');
    expect(await sent()).toBe(first);
    await expect(sqlEditor(page)).toHaveText(draft);

    // Only another explicit sample import should run the sample again.
    await sample.click();
    await expect.poll(sent).toBeGreaterThan(first);
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    await enterSql(page, draft);
    await chooseFile(page, 'other.csv', Buffer.from('x\n7\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('other.csv: 1 record');
    await expect(sqlEditor(page)).toHaveText(draft);
    await expect(results(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Close file and clear results' }).click();
    await expect(page.locator('.studio-status')).not.toContainText('other.csv');
    await expect(sqlEditor(page)).toHaveText(draft);
  });

  for (const edited of [false, true]) {
    test(`a sample opened while another table is still being read ${edited ? 'keeps an edit made meanwhile' : 'runs once that table is open'}`, async ({ page }) => {
      // Holds the file check of slow.csv, so the sample always opens first.
      await page.addInitScript(() => {
        const w = window as unknown as { __release?: () => void };
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
          const send = () => (post as (...a: unknown[]) => void).apply(this, args);
          if ((args[0] as { file?: unknown } | null)?.file instanceof File && ((args[0] as { file: File }).file.name === 'slow.csv')) w.__release = send;
          else send();
        } as typeof Worker.prototype.postMessage;
      });
      const sent = await countQueriesSent(page, 'count(*) AS orders');
      await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
      await chooseFile(page, 'first.csv', Buffer.from('x\n7\n'), 'text/csv');
      await expect(page.locator('.studio-status')).toContainText('first.csv: 1 record');
      await page.getByRole('tab', { name: 'SQL', exact: true }).click();
      await page.locator('.sql04-table-input').setInputFiles({ name: 'slow.csv', mimeType: 'text/csv', buffer: Buffer.from('id\n42\n') });
      await page.waitForFunction(() => Boolean((window as unknown as { __release?: () => void }).__release));

      await page.getByRole('button', { name: 'Try a CSV sample' }).click();
      await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');
      await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
      expect(await sent()).toBe(0);
      if (edited) await enterSql(page, 'SELECT id FROM slow');

      await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
      await expect(page.locator('[data-field="sql-tables"] [role="status"]')).toContainText('Opened slow.csv');
      if (edited) {
        await expect(sqlEditor(page)).toHaveText('SELECT id FROM slow');
        // The user's own Run comes after any automatic one would have, and its result is what shows.
        await page.getByRole('button', { name: 'Run', exact: true }).click();
        await expect(results(page)).toContainText('42');
        expect(await sent()).toBe(0);
      } else {
        await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();
      }
    });
  }

  test('#sample loads the sample and fills its query, and nothing runs until Run', { tag: '@smoke' }, async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    const sent = await countQueriesSent(page, 'count(*) AS orders');
    await page.goto(`${PAGE}#sample`, { waitUntil: 'networkidle' });

    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records', { timeout: 15_000 });
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    await expect(sqlEditor(page)).toBeFocused();
    await expect(page.getByRole('status').filter({ hasText: 'Loaded the sample orders file and its query. Review it, then press Run.' })).toBeVisible();
    await expect(page.locator('[data-field="sql-empty-state"]')).toHaveCount(0);
    const run = page.getByRole('button', { name: 'Run', exact: true });
    await expect(run).toBeEnabled();

    // Negative observation window: give any unintended delayed auto-run time to fire, then check the engine never got the query.
    await page.waitForTimeout(500);
    await expect(results(page)).toHaveCount(0);
    await expect(page.getByText('Running…')).toHaveCount(0);
    expect(await sent()).toBe(0);
    expect(new URL(page.url()).search).toBe('');

    await run.press('Enter');
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();
    expect(await sent()).toBeGreaterThan(0);
    // Run stays focused: it isn't disabled while the query runs (#220).
    await expect(run).toBeFocused();

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['sample', 'region', 'quantity']);
  });

  test('the page has one sample action and one way to choose a file, and nothing runs until Run (#34)', { tag: '@smoke' }, async ({ page }) => {
    const sent = await countQueriesSent(page, 'count(*) AS orders');
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const sampleButtons = page.getByRole('button', { name: /sample/i });
    // SQL Studio only loads data. The other pages offer separate CSV and Parquet samples.
    await expect(sampleButtons).toHaveText(['Load sample data']);
    await expect(page.locator('#data-studio-root').getByRole('button', { name: /file/i })).toHaveText(['Choose a file']);

    await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records', { timeout: 15_000 });
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    const run = page.getByRole('button', { name: 'Run', exact: true });
    await expect(run).toBeEnabled();
    // Negative observation window: confirm clicking Load sample data schedules no delayed auto-run.
    await page.waitForTimeout(500);
    await expect(results(page)).toHaveCount(0);
    expect(await sent()).toBe(0);
    // With a file open there is still no one-click run of the sample.
    await expect(sampleButtons).toHaveText(['Load sample data']);

    await run.click();
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();
    expect(await sent()).toBeGreaterThan(0);

    // The other Data Studio pages keep their own Try a CSV sample.
    await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
    await expect(page.getByRole('button', { name: /sample/i })).toHaveText(['Try a CSV sample', 'Try a Parquet sample']);
  });

  // #40: the "Loaded…" note waits for the sample to open. If the engine can't start, the studio's
  // error stands alone: no success note, and no "Loading…" left behind.
  test('a sample that fails to load shows its error and no Loaded note (#40)', async ({ page }) => {
    await page.route('**/duckdb/**', (route) => route.fulfill({ status: 404, body: '' }));
    const status = page.getByRole('status');
    const loadedNote = status.filter({ hasText: 'Loaded the sample orders file' });
    const loadingNote = status.filter({ hasText: 'Loading the sample orders file' });

    for (const start of ['link', 'button'] as const) {
      if (start === 'link') await page.goto(`${PAGE}#sample`, { waitUntil: 'networkidle' });
      else await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
      await expect(page.locator('.studio-status'), start).toContainText('Could not open orders.csv');
      await expect(loadedNote, start).toHaveCount(0);
      await expect(loadingNote, start).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Run', exact: true }), start).toBeEnabled();
    }
  });

  // #40: the Loaded note describes the sample file, so it goes when that file is closed or replaced.
  test('the sample note clears when the file is closed or replaced (#40)', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const loadedNote = page.getByRole('status').filter({ hasText: 'Loaded the sample orders file' });
    const loadSample = () =>
      page.getByRole('button', { name: 'Load sample data', exact: true }).click();

    await loadSample();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');
    await expect(loadedNote).toBeVisible();
    await page.getByRole('button', { name: 'Close file and clear results' }).click();
    await expect(page.locator('.studio-status')).toContainText('File closed');
    await expect(loadedNote).toHaveCount(0);

    await loadSample();
    await expect(loadedNote).toBeVisible();
    await chooseFile(page, 'other.csv', Buffer.from('amount\n17\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('other.csv: 1 record');
    await expect(loadedNote).toHaveCount(0);
  });

  test('#sample on another Data Studio page opens nothing', async ({ page }) => {
    await page.goto('/tools/parquet-csv-json-viewer/#sample', { waitUntil: 'networkidle' });
    await page.getByRole('tab', { name: 'SQL', exact: true }).click();
    await expect(page.locator('[data-field="sql-empty-state"]')).toBeVisible();
    // Negative observation window: confirm #sample on another Data Studio page schedules no delayed sample load.
    await page.waitForTimeout(500);
    await expect(page.locator('.studio-status')).toHaveText('');
    await expect(sqlEditor(page)).not.toHaveText(SAMPLE_QUERY);
  });

  test('a chosen file or the sample puts the cursor in the editor', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const empty = page.locator('[data-field="sql-empty-state"]');
    await expect(empty).toBeVisible();
    await expect(empty).toContainText('No file is open yet.');
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
    w.inputStarted();

    const choose = page.getByRole('button', { name: 'Choose a file', exact: true });
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
    await chooser.setFiles({ name: 'PRIVATE_SENTINEL.csv', mimeType: 'text/csv', buffer: Buffer.from('amount\n17\n') });
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.csv: 1 record');
    await expect(empty).toHaveCount(0);
    await expect(sqlEditor(page)).toBeFocused();
    await sqlEditor(page).press('ControlOrMeta+Enter');
    await expect(results(page)).toContainText('17');

    // Closing the file brings the empty state back.
    await page.getByRole('button', { name: 'Close file and clear results' }).click();
    await expect(empty).toBeVisible();

    // Load sample data: the file and its query, not run.
    await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');
    await expect(sqlEditor(page)).toHaveText(SAMPLE_QUERY);
    await expect(sqlEditor(page)).toBeFocused();
    await expect(results(page)).toHaveCount(0);
    await sqlEditor(page).press('ControlOrMeta+Enter');
    await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeVisible();

    // A query the user typed is kept when they load the sample afterwards.
    await page.getByRole('button', { name: 'Close file and clear results' }).click();
    await enterSql(page, 'SELECT count(*) AS PRIVATE_QUERY FROM "input"');
    await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');
    await expect(sqlEditor(page)).toHaveText('SELECT count(*) AS PRIVATE_QUERY FROM "input"');

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL', 'PRIVATE_QUERY']);
  });

  for (const reducedMotion of ['reduce', 'no-preference'] as const) {
    test(`on a phone, #sample shows the editor and Run, and a Run shows its result or error (#85, ${reducedMotion} motion)`, async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.emulateMedia({ reducedMotion });
      const sent = await countQueriesSent(page, 'count(*) AS orders');
      await page.goto(`${PAGE}#sample`, { waitUntil: 'networkidle' });
      await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');

      // Once loaded, the editor and the whole Run button are on screen, with focus in the editor.
      const run = page.getByRole('button', { name: 'Run', exact: true });
      await expect(run).toBeInViewport({ ratio: 1 });
      await expect(sqlEditor(page)).toBeInViewport();
      await expect(sqlEditor(page)).toBeFocused();
      // Negative observation window: still nothing runs on its own (no delayed auto-run).
      await page.waitForTimeout(300);
      await expect(results(page)).toHaveCount(0);
      expect(await sent()).toBe(0);

      // Ctrl/⌘ + Enter from the editor (no click to scroll anything): the result and its
      // Table | Chart choice come into view, and focus stays in the editor.
      await page.keyboard.press('ControlOrMeta+Enter');
      const result = page.locator('[data-field="sql-result"]');
      await expect(results(page).getByRole('columnheader', { name: /orders/ })).toBeAttached();
      await expect(page.getByRole('group', { name: 'Result view' })).toBeInViewport();
      await expect(page.getByRole('button', { name: 'Table', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(sqlEditor(page)).toBeFocused();

      // A failing Run, started with the page scrolled away, brings its error into view.
      await enterSql(page, 'SELECT no_such_column FROM "input"');
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(result).not.toBeInViewport();
      await page.keyboard.press('ControlOrMeta+Enter');
      await expect(result.getByRole('alert')).toBeInViewport();
      await expect(sqlEditor(page)).toBeFocused();

      // Scrolling back up afterwards stays put: only a new result moves the page. Wait for the
      // smooth scroll to arrive first, then check that nothing moves the page again.
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      // Negative observation window: confirm no delayed layout/effect scrolls the page back down.
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    });
  }

  for (const size of [{ width: 412, height: 823 }, { width: 1366, height: 820 }]) {
    test(`nothing moves when the page's scripts arrive, at ${size.width} px`, async ({ page }) => {
      await page.setViewportSize(size);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      // All but the small script in <head> that the browser waits for before it draws anything.
      await page.route(/\/_astro\/(?!header-boot\.)[^/]+\.js$/, async (route) => {
        await held;
        await route.continue();
      });
      const tops = () =>
        page.evaluate(() =>
          ['.tool-meta .badge', '.tool-summary', '.studio-dropzone', '.sql-editor-box', '.sql04-run-row', '.sql04-foot'].map((s) => [
            s,
            Math.round(document.querySelector(s)!.getBoundingClientRect().top + scrollY),
          ]),
        );
      await page.goto(PAGE, { waitUntil: 'commit' });
      await expect(page.locator('.sql04-foot')).toBeAttached();
      // On a busy machine the elements can arrive before the stylesheet. The browser draws nothing until
      // it has it, so positions measured earlier are ones nobody sees.
      await page.waitForFunction(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].every((link) => link.sheet));
      // The self-hosted fonts, not document.fonts.ready: Firefox and WebKit hold that back until the
      // page's scripts have loaded, and they are held here on purpose.
      await page.evaluate(() => Promise.all([document.fonts.load('16px Inter'), document.fonts.load('16px "JetBrains Mono"')]).then(() => undefined));
      await expect(page.locator('.cm-editor')).toHaveCount(0);
      const before = await tops();
      release();
      await expect(page.locator('.cm-editor')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Star SQL Studio' })).toBeVisible();
      expect(await tops()).toEqual(before);
    });
  }

  test('a short query stays whole above its result after a Run', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 820 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await loadAndRunSample(page);
    await expect(results(page)).toBeInViewport();
    const editor = (await page.locator('.sql-editor-box').boundingBox())!;
    expect(editor.y).toBeGreaterThanOrEqual(72);
    expect((await page.locator('[data-field="sql-result"]').boundingBox())!.y + 160).toBeLessThan(820);
  });

  test('on a laptop, a Run shows the end of the query and the start of its result together', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 820 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${PAGE}#sample`, { waitUntil: 'networkidle' });
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');
    // A long query and a side panel much taller than the editor.
    await sqlEditor(page).press('ControlOrMeta+a');
    await page.keyboard.insertText(`SELECT region,\n${Array.from({ length: 24 }, (_, i) => `  ${i} AS n${i},`).join('\n')}\n  quantity\nFROM "input"`);
    await expect(sqlEditor(page)).toContainText('23 AS n23');
    await expect(sqlEditor(page)).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(results(page)).toBeVisible();
    const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
    const [editor, run, result, side] = [await box('.sql-editor-box'), await box('.sql04-run-row'), await box('[data-field="sql-result"]'), await box('.sql04-side')];
    // Straight under the query: only the Run row and a gap between them, whatever the side's height.
    expect(result.y).toBeGreaterThan(run.y);
    expect(result.y - (editor.y + editor.height)).toBeLessThan(100);
    expect(side.x).toBeGreaterThan(editor.x + editor.width - 1);
    // Both on screen, clear of the header, with the result's first rows.
    expect(editor.y + editor.height).toBeGreaterThan(72 + 60);
    expect(result.y + 160).toBeLessThan(820);
    await expect(page.getByRole('button', { name: /^Tables/ })).toBeHidden();
  });

  test('on a phone, the tables, columns and history fold away between the query and the result', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`${PAGE}#sample`, { waitUntil: 'networkidle' });
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records');
    const fold = page.getByRole('button', { name: 'Tables and columns', exact: true });
    const columns = page.locator('[data-field="sql-columns"]');
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(columns).toBeHidden();
    // Keyboard only: open it, then insert a column.
    await fold.press('Enter');
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await enterSql(page, 'SELECT  FROM "input"');
    await page.keyboard.press('Home');
    for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight');
    await columns.getByRole('button', { name: /^region/ }).press('Enter');
    await expect(sqlEditor(page)).toHaveText('SELECT "region" FROM "input"');
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(results(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Tables, columns and history', exact: true })).toHaveAttribute('aria-expanded', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });

  test('links to SQL Crack without the query', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const link = page.getByRole('link', { name: /Visualize query flow in SQL Crack/ });
    await expect(link).toHaveAttribute('href', 'https://sqlcrack.com/');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await chooseFile(page, 'first.csv', Buffer.from('amount\n17\n'), 'text/csv');
    await enterSql(page, 'SELECT amount AS PRIVATE_QUERY FROM "input"');
    await expect(link).toHaveAttribute('href', 'https://sqlcrack.com/');
  });
});

test('SQL editor loads on demand and completes DuckDB keywords and local schema under CSP', async ({
  page, context, request, baseURL,
}) => {
  const w = await watch(page, context);
  await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
  const editor = sqlEditor(page);
  const editorRequests = () => w.requests.filter((r) => /\/_astro\/editor\.[^/]+\.js$/.test(new URL(r.url).pathname));
  expect(editorRequests()).toHaveLength(0);
  w.inputStarted();
  await chooseFile(page, 'PRIVATE_SCHEMA.csv', Buffer.from('qty,order total\n3,10\n4,20\n'), 'text/csv');
  await expect(page.locator('.studio-status')).toContainText('2 records, 2 columns');
  await page.getByRole('tab', { name: 'SQL', exact: true }).click();
  await expect(editor).toBeVisible();
  expect(editorRequests()).toHaveLength(1);

  await enterSql(page, 'SELECT qty FROM inp');
  await editor.press('Control+Space');
  await page.getByRole('option', { name: 'input', exact: true }).click();
  await expect(editor).toHaveText('SELECT qty FROM "input"');

  await enterSql(page, 'SELECT "input".ord');
  await editor.press('Control+Space');
  await page.getByRole('option', { name: 'order total', exact: true }).click();
  await expect(editor).toHaveText('SELECT "input"."order total"');

  await enterSql(page, 'QUALI');
  await editor.press('Control+Space');
  await page.getByRole('option', { name: 'QUALIFY', exact: true }).click();
  await expect(editor).toHaveText('QUALIFY');
  await enterSql(page, 'SELECT qty FROM input ORD');
  await editor.press('Control+Space');
  await page.getByRole('option', { name: 'ORDER', exact: true }).click();
  await expect(editor).toHaveText('SELECT qty FROM input ORDER');
  await enterSql(page, 'SELECT i.qty FROM input i LEFT JOIN input j USING (qty) ORDER BY 1');
  await expect.poll(() => page.evaluate(() => [...(CSS.highlights.get('dok-sql-keyword') ?? [])].map(String)))
    .toEqual(['SELECT', 'FROM', 'LEFT', 'JOIN', 'USING', 'ORDER', 'BY']);

  await enterSql(page, 'SELECT (qty)');
  await editor.press('End');
  await expect(page.locator('.cm-matchingBracket')).toHaveCount(2);

  await enterSql(page, 'SELECT qty FROM "input"');
  await editor.press('End');
  await page.keyboard.insertText('x'.repeat(100_001));
  await expect(editor).toHaveText('SELECT qty FROM "input"');
  await editor.press('ControlOrMeta+Enter');
  await expect(results(page)).toContainText('4');
  await editor.press('Tab');
  await expect(editor).not.toBeFocused();

  await chooseFile(page, 'refresh.csv', Buffer.from('updated_qty\n8\n9\n'), 'text/csv');
  await expect(page.locator('.studio-status')).toContainText('refresh.csv: 2 records');
  await enterSql(page, 'SELECT updated_');
  await editor.press('Control+Space');
  await expect(page.getByRole('option', { name: 'updated_qty', exact: true })).toBeVisible();

  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SCHEMA']);
});

// #143: the Table | Chart view of a result.
test.describe('SQL-04 Chart view', () => {
  const chart = (page: Page) => page.locator('.sql04-chart');
  const readout = (page: Page) => chart(page).locator('.dok-viz-readout');

  test('charts the sample, follows the controls, downloads an SVG, and keeps labels as text', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();
    await loadAndRunSample(page);
    await expect(results(page)).toContainText('3 rows');
    const view = page.getByRole('group', { name: 'Result view' });
    await expect(view.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true');
    await expect(chart(page)).toHaveCount(0);

    // The sample groups by region: bars of orders.
    await view.getByRole('button', { name: 'Chart' }).click();
    await expect(results(page)).toHaveCount(0);
    await expect(chart(page).getByRole('img', { name: 'orders by region' })).toBeVisible();
    await expect(chart(page).locator('.dok-viz-bargroup')).toHaveCount(3);
    await chart(page).getByRole('img').focus();
    await page.keyboard.press('ArrowRight');
    await expect(readout(page)).toHaveText(/^(AMER|APAC|EMEA): orders \d+$/);

    await page.getByLabel('Y column').selectOption('units');
    await expect(chart(page).getByRole('img', { name: 'units by region' })).toBeVisible();
    await page.getByLabel('Chart type').selectOption('hbar');
    await expect(chart(page).locator('.dok-viz-bargroup')).toHaveCount(3);
    await page.getByLabel('Chart type').selectOption('scatter');
    await expect(chart(page).getByRole('img', { name: /against/ })).toBeVisible();
    await expect(chart(page).locator('circle.dok-viz-scatter')).toHaveCount(3);
    await expect(page.getByLabel('X column')).toHaveValue('1');
    // Each chart type is drawn to the frame's width (#163), also after the chart remounts.
    const fit = await chart(page).locator('figure').evaluate((f) => ({
      content: f.clientWidth - parseFloat(getComputedStyle(f).paddingLeft) - parseFloat(getComputedStyle(f).paddingRight),
      svg: Number(f.querySelector('svg')!.getAttribute('width')),
    }));
    expect(Math.abs(fit.svg - Math.floor(fit.content))).toBeLessThanOrEqual(1);

    const svg = await downloadFrom(page, 'SVG');
    expect(svg.fileName).toMatch(/-against-.*\.svg$/);
    expect(svg.text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg.text).not.toMatch(/<script|<foreignObject|javascript:/i);

    // A date and two numbers: a line per number, readouts in the table's exact text.
    await runSql(page, `SELECT DATE '2026-11-01' + i::INTEGER AS day, i * 1.25 AS revenue, i AS orders FROM range(5) r(i) ORDER BY day DESC`);
    await expect(chart(page).getByRole('img', { name: 'revenue and orders by day' })).toBeVisible();
    await expect(chart(page).locator('.dok-viz-line')).toHaveCount(2);
    await chart(page).getByRole('img').focus();
    await page.keyboard.press('Home');
    await expect(readout(page)).toHaveText('day 2026-11-01, revenue 0.00');
    await page.getByRole('checkbox', { name: 'orders' }).uncheck();
    await expect(chart(page).locator('.dok-viz-line')).toHaveCount(1);
    expect(await chart(page).locator('[style]').count()).toBe(0);

    // Labels from the data render as text, never as markup.
    await runSql(page, `SELECT '<img src=x onerror=alert(1)>' AS PRIVATE_LABEL, 2 AS n UNION ALL SELECT NULL, NULL`);
    await expect(chart(page).locator('.dok-viz-label')).toHaveText('<img src=x oner…');
    await chart(page).getByRole('img').focus();
    await page.keyboard.press('ArrowRight');
    await expect(readout(page)).toHaveText('<img src=x onerror=alert(1)>: n 2');
    await expect(chart(page).locator('img')).toHaveCount(0);
    await expect(chart(page)).toContainText('1 value was left out');

    // Nothing to chart: the reason, and Table is one click away.
    await runSql(page, `SELECT 'a' AS t`);
    await expect(page.locator('.sql04-chart-none')).toContainText('needs a numeric column');
    await view.getByRole('button', { name: 'Table' }).click();
    await expect(results(page)).toContainText('1 row');

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_LABEL']);
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`reflows at 320 px (${colorScheme})`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 320, height: 900 });
      await page.goto(PAGE, { waitUntil: 'networkidle' });
      await loadAndRunSample(page);
      await page.getByRole('group', { name: 'Result view' }).getByRole('button', { name: 'Chart' }).click();
      await expect(chart(page).getByRole('img')).toBeVisible();
      const { width, scrollWidth } = await page.evaluate(async () => {
        await document.fonts.ready;
        return { width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth };
      });
      expect(scrollWidth, `SQL-04 chart overflows at ${width}px`).toBeLessThanOrEqual(width);
      await chart(page).screenshot({ path: info.outputPath(`sql04-chart-${colorScheme}.png`) });
    });
  }
});

test.describe('SQL-04 runs without an open file', () => {
  test('Paste to Table hands off to SQL Studio and runs with no file open', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto('/tools/paste-to-table/', { waitUntil: 'networkidle' });
    await page.getByLabel('Pasted table', { exact: true }).fill('region\tunits\nAMER\t12\nEMEA\t34');
    await page.getByRole('button', { name: 'Convert table', exact: true }).click();
    await page.getByRole('button', { name: 'Open table in SQL Studio', exact: true }).click();
    await page.waitForURL('**/tools/sql-studio/');
    await page.waitForLoadState('networkidle');
    w.inputStarted();

    await expect(sqlEditor(page)).toContainText('AMER');
    await expect(sqlEditor(page)).toContainText('EMEA');
    // Negative observation window: handoff never auto-runs and never starts DuckDB before Run is pressed.
    await page.waitForTimeout(400);
    await expect(results(page)).toHaveCount(0);
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);

    const run = page.getByRole('button', { name: 'Run', exact: true });
    await expect(run).toBeEnabled();
    await run.click();
    await expect(results(page).getByRole('cell', { name: 'AMER', exact: true })).toBeVisible();
    await expect(results(page).getByRole('cell', { name: '34', exact: true })).toBeVisible();

    // Downloads, Chart, and History work with no file open.
    const csv = await downloadFrom(page, 'CSV');
    expect(csv.fileName).toBe('query.csv');
    expect(csv.text).toContain('AMER,12');
    await expect(page.getByLabel('History')).toBeVisible();

    await runSql(page, "SELECT * FROM (VALUES ('AMER', 12), ('EMEA', 34)) AS t(region, units)");
    await page.getByRole('group', { name: 'Result view' }).getByRole('button', { name: 'Chart' }).click();
    await expect(page.locator('.sql04-chart').getByRole('img', { name: 'units by region' })).toBeVisible();

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['AMER', 'EMEA']);
  });

  test('explains missing "input" plainly, blocks file readers, cancels, and opens a file afterwards', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);

    // Query referencing "input" with no file open says so plainly and keeps the query intact.
    const inputQuery = 'SELECT * FROM "input" LIMIT 5';
    await runSql(page, inputQuery);
    await expect(page.getByRole('alert')).toContainText('NO_FILE');
    await expect(page.getByRole('alert')).toContainText('No file is open');
    await expect(sqlEditor(page)).toHaveText(inputQuery);
    await expect(results(page)).toHaveCount(0);

    // File-reading functions are still blocked with no file open.
    await runSql(page, "SELECT * FROM read_csv('x.csv')");
    await expect(page.getByRole('alert')).toContainText('STATEMENT_BLOCKED');
    await runSql(page, "SELECT * FROM glob('/user/*')");
    await expect(page.getByRole('alert')).toContainText('STATEMENT_BLOCKED');

    // Cancel works with no file open, and the next Run works.
    await runSql(page, HEAVY);
    await expect(page.getByRole('button', { name: 'Running…' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('CANCELLED');
    await runSql(page, 'SELECT 1 + 1 AS two');
    await expect(results(page).getByRole('cell', { name: '2', exact: true })).toBeVisible();

    // Opening a file afterwards clears the standalone result and queries "input" cleanly.
    await chooseFile(page, 'after.csv', Buffer.from('amount\n42\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('after.csv: 1 record');
    await expect(results(page)).toHaveCount(0);
    await runSql(page, 'SELECT amount FROM "input"');
    await expect(results(page).getByRole('cell', { name: '42', exact: true })).toBeVisible();
    expect(w.consoleErrors).toEqual([]);
  });

  for (const width of [320, 1366] as const) {
    for (const colorScheme of ['light', 'dark'] as const) {
      test(`standalone run works by keyboard with zero overflow at ${width} px (${colorScheme})`, async ({ page }) => {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await page.setViewportSize({ width, height: 820 });
        await page.goto(PAGE, { waitUntil: 'networkidle' });

        await enterSql(page, 'SELECT 21 * 2 AS answer');
        await sqlEditor(page).press('ControlOrMeta+Enter');
        await expect(results(page).getByRole('cell', { name: '42', exact: true })).toBeVisible();

        const { clientWidth, scrollWidth } = await page.evaluate(async () => {
          await document.fonts.ready;
          return {
            clientWidth: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
          };
        });
        expect(scrollWidth, `SQL-04 standalone result overflows at ${width}px (${colorScheme})`).toBeLessThanOrEqual(clientWidth);
      });
    }
  }
});
