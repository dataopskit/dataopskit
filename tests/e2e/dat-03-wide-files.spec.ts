/**
 * Wide files in the file tools. The Preview draws at most 10,000 values and SQL Studio's table at
 * most 25,000, so a file with hundreds of columns shows fewer rows, says so, and the page stays
 * quick. Profiling, queries and downloads still use every record. While a file opens, no tab says
 * "No file yet"; the status line is the one place that announces it.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { DUCKDB_WASM_PATH } from '../../packages/engines/src/duckdb/pins.ts';

const VIEWER = '/tools/parquet-csv-json-viewer/';
const SQL_STUDIO = '/tools/sql-studio/';
const TABS = ['Preview', 'Profile', 'DDL', 'SQL', 'Rules', 'Convert'] as const;

/** `columns` columns of whole numbers, text and decimals; the first column numbers the records from 0. */
function wideCsv(columns: number, rows: number): Buffer {
  const lines = [Array.from({ length: columns }, (_, c) => `col_${c + 1}`).join(',')];
  for (let r = 0; r < rows; r += 1) {
    lines.push(Array.from({ length: columns }, (_, c) => (c === 0 ? String(r) : c % 3 === 1 ? `PRIVATE_${r}` : c % 3 === 2 ? `${r}.5` : String(c))).join(','));
  }
  return Buffer.from(`${lines.join('\n')}\n`);
}

async function open(page: Page, name: string, bytes: Buffer) {
  await page.locator('.studio-file-input').setInputFiles({ name, mimeType: 'text/csv', buffer: bytes });
}

const status = (page: Page) => page.locator('.studio-status');
const panel = (page: Page) => page.locator('.studio-panel:not([hidden])');
/** The records table of the Preview, named by its caption. */
const records = (page: Page) => page.locator('.studio-preview').getByRole('region', { name: /^(First|All) / });
const sqlResult = (page: Page) => page.locator('[data-field="sql-result"]').getByRole('region');

async function runSql(page: Page, sql: string) {
  const editor = page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(sql);
  await expect(editor).toHaveText(sql);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
}

async function downloadedLines(page: Page, button: Locator): Promise<string[]> {
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  return readFileSync((await download.path())!, 'utf8').trimEnd().split('\n');
}

test.describe('Wide files (Preview and SQL Studio)', () => {
  test('the Preview shows 100 records up to 100 columns, then fewer, and says so', { tag: '@smoke' }, async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(VIEWER, { waitUntil: 'networkidle' });
    w.inputStarted();
    for (const [columns, shown] of [
      [10, 100],
      [100, 100],
      [600, 16],
      [1000, 10],
    ] as const) {
      await test.step(`${columns} columns`, async () => {
        await open(page, `wide-${columns}.csv`, wideCsv(columns, 150));
        await expect(status(page)).toContainText(`wide-${columns}.csv: 150 records, ${columns.toLocaleString('en-US')} columns.`, { timeout: 20_000 });
        await expect(records(page)).toHaveAccessibleName(`First ${shown} of 150 records`);
        await expect(records(page).locator('tbody tr')).toHaveCount(shown);
        // The row numbers aside, never more than 10,000 values on the page.
        expect(await records(page).locator('tbody td:not(.studio-rownum)').count()).toBeLessThanOrEqual(10_000);
        await expect(records(page).locator('tbody tr').last().locator('td').nth(1)).toHaveText(String(shown - 1));
        const note = page.locator('[data-field="preview-narrowed"]');
        if (shown < 100) {
          await expect(note).toHaveText(
            `This file has ${columns.toLocaleString('en-US')} columns, so the preview shows its first ${shown} records instead of 100, to keep the page quick. The other tabs and the downloads use all 150 records.`,
          );
          await expect(note).not.toHaveAttribute('role');
        } else {
          await expect(note).toHaveCount(0);
        }
        // Copy as Markdown copies the records on screen, never more.
        await expect(page.getByRole('button', { name: shown > 20 ? 'Copy first 20 rows as Markdown' : 'Copy as Markdown', exact: true })).toBeVisible();
      });
    }
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_1', 'wide-600.csv']);
  });

  test('a 600-column file still downloads, profiles and queries every record', async ({ page }) => {
    await page.goto(VIEWER, { waitUntil: 'networkidle' });
    await open(page, 'wide.csv', wideCsv(600, 150));
    await expect(records(page)).toHaveAccessibleName('First 16 of 150 records', { timeout: 20_000 });

    const lines = await downloadedLines(page, page.getByRole('button', { name: 'Download CSV' }));
    expect(lines).toHaveLength(151);
    expect(lines[150]!.startsWith('149,PRIVATE_149,149.5,')).toBe(true);

    await page.getByRole('tab', { name: 'Profile', exact: true }).click();
    const profile = page.getByRole('region', { name: 'Column profile' });
    await expect(profile).toBeVisible({ timeout: 30_000 });
    await expect(profile.getByRole('row').filter({ hasText: 'col_600' })).toHaveCount(1);

    await page.getByRole('tab', { name: 'SQL', exact: true }).click();
    await runSql(page, 'SELECT count(*) AS n, max(col_1) AS last FROM "input"');
    await expect(sqlResult(page).getByRole('cell', { name: '150', exact: true })).toBeVisible();
    await expect(sqlResult(page).getByRole('cell', { name: '149', exact: true })).toBeVisible();
  });

  test('SQL Studio draws at most 25,000 values of a wide result; downloads hold all of it', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(SQL_STUDIO, { waitUntil: 'networkidle' });
    w.inputStarted();

    await open(page, 'narrow.csv', wideCsv(25, 1200));
    await expect(status(page)).toContainText('narrow.csv: 1,200 records', { timeout: 20_000 });
    await runSql(page, 'SELECT * FROM "input"');
    // 25 columns: all 1,000 rows, as before, and the row limit says the page keeps 1,000.
    await expect(sqlResult(page)).toHaveAccessibleName(/^1,000 rows shown \(more were returned\) · [\d,]+ ms$/);
    await expect(sqlResult(page).locator('tbody tr')).toHaveCount(1000);
    await expect(page.locator('[data-field="sql-narrowed"]')).toHaveCount(0);
    await expect(page.locator('[data-field="sql-result"] .diagnostic-list')).toContainText('The query returned more than 1,000 rows. This page keeps the first 1,000');

    await open(page, 'wide.csv', wideCsv(600, 300));
    await expect(status(page)).toContainText('wide.csv: 300 records, 600 columns.', { timeout: 20_000 });
    await runSql(page, 'SELECT * FROM "input"');
    await expect(sqlResult(page)).toHaveAccessibleName(/^First 41 of 300 rows · [\d,]+ ms$/);
    await expect(sqlResult(page).locator('tbody tr')).toHaveCount(41);
    expect(await sqlResult(page).locator('tbody td:not(.studio-rownum)').count()).toBeLessThanOrEqual(25_000);
    await expect(page.locator('[data-field="sql-narrowed"]')).toHaveText(
      'This result has 600 columns, so the table shows its first 41 of 300 rows, to keep the page quick. The chart uses all 300, and downloads hold the full result.',
    );
    await expect(page.getByRole('button', { name: 'Copy first 20 rows as Markdown', exact: true })).toBeVisible();
    const lines = await downloadedLines(page, page.getByRole('button', { name: 'Download CSV' }));
    expect(lines).toHaveLength(301);

    // The default LIMIT 100 is cut the same way.
    await runSql(page, 'SELECT * FROM "input" LIMIT 100');
    await expect(sqlResult(page)).toHaveAccessibleName(/^First 41 of 100 rows · [\d,]+ ms$/);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_1', 'wide.csv', 'narrow.csv']);
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`at 320 px (${colorScheme}), the notes fit and the page never scrolls sideways`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 320, height: 800 });
      await page.goto(VIEWER, { waitUntil: 'networkidle' });
      await open(page, 'wide.csv', wideCsv(600, 150));
      await expect(page.locator('[data-field="preview-narrowed"]')).toBeVisible({ timeout: 20_000 });
      await page.getByRole('tab', { name: 'SQL', exact: true }).click();
      await runSql(page, 'SELECT * FROM "input"');
      await expect(page.locator('[data-field="sql-narrowed"]')).toBeVisible();
      const { width, scrollWidth } = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(width);
    });
  }
});

test.describe('Messages while a file opens', () => {
  test('no tab says "No file yet" while the engine starts or a file is read; Close stops it', async ({ page, context }) => {
    // Hold the engine's first download until the tabs have been checked.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await context.route(`**${DUCKDB_WASM_PATH}`, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(VIEWER, { waitUntil: 'networkidle' });
    for (const name of TABS) {
      await page.getByRole('tab', { name, exact: true }).click();
      if (name !== 'SQL') await expect(panel(page)).toContainText('No file yet.');
    }

    await page.getByRole('tab', { name: 'Preview', exact: true }).click();
    await open(page, 'first.csv', Buffer.from('id,name\n1,PRIVATE_A\n'));
    await expect(status(page)).toContainText(/Starting the local engine|Downloading the local query engine/);
    for (const name of TABS) {
      await page.getByRole('tab', { name, exact: true }).click();
      await expect(panel(page)).not.toContainText('No file');
      if (name !== 'SQL') await expect(panel(page).locator('[data-field="studio-no-file"]')).toHaveText('Opening the file…');
    }
    // Only the status line is a live region for this.
    await expect(page.locator('[data-field="studio-no-file"][role], [data-field="studio-no-file"][aria-live]')).toHaveCount(0);
    release();
    await expect(status(page)).toContainText('first.csv: 1 record', { timeout: 30_000 });
    await expect(panel(page).locator('[data-field="studio-no-file"]')).toHaveCount(0);

    // A file whose read is held: every tab says it is opening, and Close stops it.
    await page.evaluate(() => {
      const slice = Blob.prototype.slice;
      Blob.prototype.slice = function (this: Blob, ...args: Parameters<Blob['slice']>) {
        const part = slice.apply(this, args);
        if (this instanceof File && this.name === 'slow.csv') part.arrayBuffer = () => new Promise<ArrayBuffer>(() => {});
        return part;
      };
    });
    await open(page, 'slow.csv', Buffer.from('id\n1\n'));
    await expect(status(page)).toHaveText('Reading slow.csv…');
    for (const name of TABS) {
      await page.getByRole('tab', { name, exact: true }).click();
      await expect(panel(page)).not.toContainText('No file');
      if (name !== 'SQL') await expect(panel(page).locator('[data-field="studio-no-file"]')).toHaveText('Opening the file…');
    }
    await page.getByRole('button', { name: 'Close file and clear results' }).click();
    await expect(status(page)).toHaveText('Stopped opening slow.csv. No file is active.');
    await page.getByRole('tab', { name: 'Preview', exact: true }).click();
    await expect(panel(page).locator('[data-field="studio-no-file"]')).toHaveText(/^No file yet\./);
  });

  test('after a file fails to open, the tabs say no file is open, not "yet"', async ({ page }) => {
    await page.goto(VIEWER, { waitUntil: 'networkidle' });
    await open(page, 'ragged.csv', Buffer.from('a,b\n1,2\n3\n'));
    await expect(status(page)).toHaveText('Could not open ragged.csv. No file is active.', { timeout: 20_000 });
    for (const name of TABS) {
      await page.getByRole('tab', { name, exact: true }).click();
      await expect(panel(page)).not.toContainText('No file yet');
      if (name !== 'SQL') await expect(panel(page).locator('[data-field="studio-no-file"]')).toHaveText(/^No file is open\. Choose another file or try a sample to .+\.$/);
    }
  });
});
