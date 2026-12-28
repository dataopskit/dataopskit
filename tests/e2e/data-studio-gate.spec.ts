/**
 * The Data Studio lite "done when" gate (issue #15): one file goes through every panel,
 * offline in a fresh profile and online with a dropped Parquet file, and every Data Studio page
 * passes the network check.
 */
import { expect, test, type Page } from '@playwright/test';
import { chooseFile, cspViolations, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGES = ['/tools/parquet-csv-json-viewer/', '/tools/column-profiler/', '/tools/schema-to-ddl/', '/tools/data-quality-rule-generator/', '/tools/csv-json-parquet-converter/', '/tools/sql-studio/'];

const tab = (page: Page, label: string) => page.getByRole('tab', { name: label, exact: true });

async function profileThenDdl(page: Page, column: string, expected: { distinct: string; ddl: RegExp }) {
  await tab(page, 'Profile').click();
  const profile = page.getByRole('region', { name: 'Column profile', exact: true });
  const row = profile.getByRole('row').filter({ has: page.getByRole('rowheader', { name: column, exact: true }) });
  await expect(row.getByRole('cell').nth(3)).toHaveText(expected.distinct);
  await tab(page, 'DDL').click();
  await page.getByRole('radio', { name: 'PostgreSQL' }).check();
  await expect(page.getByLabel('PostgreSQL DDL (editable)')).toHaveValue(expected.ddl);
}

test.describe('Data Studio lite gate', () => {
  test('fresh profile: Make available offline → Ready → offline → open Data Studio → CSV → profile → DDL', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGES[0]!, { waitUntil: 'domcontentloaded' });
    await chooseFile(page, 'mixed.csv', fixture('mixed.csv'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('mixed.csv: 2 records, 2 columns.');
    await profileThenDdl(page, 'qty', { distinct: '2', ddl: /"code" TEXT,\n {2}"qty" BIGINT\n\);/ });

    // The CSV sample's money and timestamps are typed (#55), and a wrong guess is one change away.
    await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
    await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records, 7 columns.');
    await profileThenDdl(page, 'amount', {
      distinct: '5',
      ddl: /"amount" NUMERIC\(6,2\),\n {2}"quantity" BIGINT,\n {2}"ordered_at" TIMESTAMP\(6\) WITH TIME ZONE,/,
    });
    await tab(page, 'Preview').click();
    await page.getByLabel('Type of amount').selectOption('VARCHAR');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="TYPE_OVERRIDE"]') })).toContainText('"amount" VARCHAR (inferred DECIMAL(6,2))');
    await profileThenDdl(page, 'amount', { distinct: '5', ddl: /"amount" TEXT,\n {2}"quantity" BIGINT,/ });

    // Every Data Studio page opens and runs offline. SQL Studio's one sample action loads the
    // sample without running it (#34), so its query runs on Run.
    for (const path of PAGES.slice(1)) {
      await page.goto(path, { waitUntil: 'domcontentloaded' });
      const sqlStudio = path === '/tools/sql-studio/';
      await page.getByRole('button', { name: sqlStudio ? 'Load sample data' : 'Try a CSV sample', exact: true }).click();
      await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records, 7 columns.');
      if (sqlStudio) await page.getByRole('button', { name: 'Run', exact: true }).click();
    }
    const sampleResult = page.locator('.studio-sql .studio-table-wrap');
    await expect(sampleResult.getByRole('columnheader', { name: /orders/ })).toBeVisible();
    await expect(sampleResult.getByRole('cell', { name: 'EMEA', exact: true })).toBeVisible();
    expect(w.consoleErrors).toEqual([]);
  });

  test('a dropped Parquet file → profile → DDL; every Data Studio page passes the network check', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    for (const path of PAGES) await page.goto(path, { waitUntil: 'networkidle' });
    w.inputStarted();

    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.parquet', fixture('orders-zstd.parquet'));
    await expect(page.locator('.studio-status')).toContainText('PRIVATE_SENTINEL.parquet: 3 records, 7 columns.');
    await profileThenDdl(page, 'amount', { distinct: '2', ddl: /"amount" NUMERIC\(10,2\),[\s\S]*"detail" JSONB\n\);/ });

    // A CSV dropped next goes the same way (the audit stays strict: no page loads after input).
    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.csv', fixture('quoted.csv'), 'text/csv');
    await profileThenDdl(page, 'select', { distinct: '3', ddl: /"étiquette" TEXT,\n {2}"select" BIGINT/ });

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL']);
  });
});

for (const path of PAGES) {
  test(`${path} keeps phone tabs balanced and keyboard accessible`, async ({ page }) => {
    await page.goto(path, { waitUntil: 'networkidle' });
    const sql = path === '/tools/sql-studio/';
    await expect(page.getByRole('button', { name: /sample/i })).toHaveText(
      sql ? ['Load sample data'] : ['Try a CSV sample', 'Try a Parquet sample'],
    );
    const tabs = page.getByRole('tablist', { name: 'File tools' }).getByRole('tab');
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 700 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const rows = await tabs.evaluateAll((els) => els.map((el) => {
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth ? Math.round(box.top) : -1;
      }));
      expect(rows).not.toContain(-1);
      expect(new Set(rows).size).toBe(2);
      expect(rows).toEqual([rows[0], rows[0], rows[0], rows[3], rows[3], rows[3]]);
      await page.getByRole('tab', { selected: true }).press('Home');
      for (let i = 0; i < 6; i++) {
        await expect(tabs.nth(i)).toBeFocused();
        await expect(tabs.nth(i)).toHaveAttribute('aria-selected', 'true');
        await page.keyboard.press('ArrowRight');
      }
      await expect(tabs.first()).toBeFocused();
    }
  });
}
