/**
 * The home page's universal drop zone (issue #62): drop or choose a file, see the tools
 * that can open it, open one in this tab. The file's name and content are private markers: no
 * request, URL or browser storage may carry them.
 */
import { expect, test, type Page } from '@playwright/test';
import { sample as meteringSample } from '../../packages/tools/SNF-01/sample.ts';
import { chooseSizedFile, cspViolations, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';

const b64url = (s: string) => Buffer.from(s).toString('base64url');
const JWT = `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url('{"sub":"PRIVATE_JWT_SUBJECT","iat":1700000000}')}.c2lnbmF0dXJl`;
const CSV = 'id,PRIVATE_HOME_COLUMN\n1,PRIVATE_HOME_VALUE\n2,second\n';
const SQL = 'SELECT 7 AS PRIVATE_SQL_MARKER';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const MARKERS = [
  'PRIVATE_HOME_FILE',
  'PRIVATE_HOME_COLUMN',
  'PRIVATE_HOME_VALUE',
  'PRIVATE_SQL_MARKER',
  'PRIVATE_JWT_SUBJECT',
  'PRIVATE_TOKEN_FILE',
  'PRIVATE_PICTURE',
  JWT.split('.')[1]!,
];

const status = (page: Page) => page.locator('#home-drop-status');
const offers = (page: Page) => page.getByRole('list', { name: 'Tools that can open this file' });
const workbench = (page: Page) => page.locator('#home-workbench');
const sqlEditor = (page: Page) => page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));

/** Nothing the page can persist holds the file: no Web Storage, IndexedDB database or Cache API entry. */
async function expectNothingStored(page: Page) {
  const stored = await page.evaluate(async () => ({
    local: JSON.stringify({ ...localStorage }),
    session: JSON.stringify({ ...sessionStorage }),
    idb: (await indexedDB.databases()).map((d) => d.name),
    caches: await caches.keys(),
  }));
  for (const marker of MARKERS) {
    expect(stored.local).not.toContain(marker);
    expect(stored.session).not.toContain(marker);
  }
  expect(stored.idb).toEqual([]);
  expect(stored.caches).toEqual([]);
}

test.describe('Home drop zone (issue #62)', () => {
  test('a dropped CSV opens in Data Studio in this tab; .sql, JWT, metering and unknown files too; nothing leaves the page', { tag: '@smoke' }, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    // No tool code and no engine load with the home page.
    expect(w.requests.some((r) => /\/_astro\/home-(drop-zone|open-)/.test(r.url) || r.url.includes('/duckdb/'))).toBe(false);
    w.inputStarted();

    // A CSV dropped anywhere on the page: every Data Studio tool is offered, the viewer first.
    await dropFile(page, 'main', 'PRIVATE_HOME_FILE.csv', Buffer.from(CSV), 'text/csv');
    await expect(status(page)).toHaveText(/^PRIVATE_HOME_FILE\.csv \(CSV, 53 bytes\): 5 tools can open it here\.$/);
    const buttons = offers(page).getByRole('button');
    await expect(buttons).toHaveText([
      'Open in Parquet, CSV and JSON Viewer',
      'Open in Column Profiler',
      'Open in Schema to DDL',
      'Open in SQL Studio',
      'Open in Data Quality Rule Generator',
    ]);
    await buttons.first().click();

    await expect(workbench(page)).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Parquet, CSV and JSON Viewer' })).toBeFocused();
    await expect(page.locator('#home-tool-root .studio-status')).toContainText('PRIVATE_HOME_FILE.csv: 2 records, 2 columns.');
    const records = page.getByRole('region', { name: 'All 2 records' });
    await expect(records.getByRole('cell', { name: 'PRIVATE_HOME_VALUE' })).toBeVisible();
    await expect(status(page)).toHaveText('Opened Parquet, CSV and JSON Viewer below.');
    expect(new URL(page.url()).pathname).toBe('/');
    expect(new URL(page.url()).hash).toBe('');
    // The tool page link carries nothing but the tool, and opens in a new tab so the file stays open here (#44).
    const toolPage = page.getByRole('link', { name: 'Tool page and guide (new tab)' });
    await expect(toolPage).toHaveAttribute('href', '/tools/parquet-csv-json-viewer/');
    await expect(toolPage).toHaveAttribute('target', '_blank');
    await expect(toolPage).toHaveAttribute('rel', 'noopener');

    // A file dropped on the open studio is the studio's, not the home page's.
    await dropFile(page, '#home-tool-root .studio-dropzone', 'orders.parquet', fixture('orders-snappy.parquet'));
    await expect(page.locator('#home-tool-root .studio-status')).toContainText('orders.parquet: 3 records, 7 columns.');
    await expect(status(page)).toHaveText('Opened Parquet, CSV and JSON Viewer below.');

    // A .sql file goes to SQL Studio alone, and opens in its editor.
    await dropFile(page, '#home-drop-zone', 'report.sql', Buffer.from(SQL));
    await expect(status(page)).toHaveText('report.sql (SQL, 30 bytes): 1 tool can open it here.');
    await offers(page).getByRole('button', { name: 'Open in SQL Studio' }).click();
    await expect(sqlEditor(page)).toHaveText(SQL);
    await expect(page.getByRole('tab', { name: 'SQL', exact: true })).toHaveAttribute('aria-selected', 'true');

    // A JWT in a text file goes to the JWT Inspector, which decodes it (and replaces the studio).
    await dropFile(page, 'main', 'PRIVATE_TOKEN_FILE.txt', Buffer.from(`${JWT}\n`), 'text/plain');
    await expect(status(page)).toHaveText(/^PRIVATE_TOKEN_FILE\.txt \(JWT, \d+ bytes\): 1 tool can open it here\.$/);
    await offers(page).getByRole('button', { name: 'Open in JWT Inspector' }).click();
    await expect(page.locator('#home-tool-root [data-field="claims"]')).toContainText('PRIVATE_JWT_SUBJECT');
    await expect(page.locator('#home-tool-root [data-field="signatureVerified"]')).toContainText('NOT VERIFIED');
    await expect(page.locator('#home-tool-root .data-studio')).toHaveCount(0);
    // Its own stylesheet is loaded too, as on its page (#180).
    await expect(page.locator('#home-tool-root .idn01-strip').first()).toHaveCSS('display', 'grid');

    // A Snowflake metering export goes to SNF-01 first.
    await dropFile(page, 'main', 'metering.csv', Buffer.from(meteringSample), 'text/csv');
    await expect(status(page)).toContainText('(Snowflake WAREHOUSE_METERING_HISTORY export,');
    await expect(offers(page).getByRole('button').first()).toHaveText('Open in Snowflake Warehouse Idle Credits');
    await offers(page).getByRole('button').first().click();
    await expect(page.getByText('Partial idle credits: 428.5')).toBeVisible();
    // Styled as on its own page: before #180 its styles lived in that page's <style> block only.
    await expect(page.locator('#home-tool-root .snf-dropzone')).toHaveCSS('border-top-style', 'dashed');
    await expect(page.locator('#home-tool-root .snf-query-box')).toHaveCSS('display', 'flex');
    await expect(page.locator('#home-tool-root .snf-chart-frame')).toHaveCSS('overflow-x', 'auto');

    // An unknown file: no tool yet, and a link to suggest one that carries nothing about the file.
    await dropFile(page, 'main', 'PRIVATE_PICTURE.png', PNG, 'image/png');
    await expect(status(page)).toHaveText('PRIVATE_PICTURE.png (PNG image, 12 bytes): no tool for this file yet.');
    await expect(offers(page)).toBeHidden();
    const suggest = page.locator('#home-drop-unknown').getByRole('link', { name: 'Suggest a tool' });
    await expect(suggest).toBeVisible();
    expect(await suggest.getAttribute('href')).toBe('https://github.com/dataopskit/dataopskit/issues/new?template=tool-idea.md');

    // An empty file.
    await dropFile(page, 'main', 'empty.csv', Buffer.alloc(0), 'text/csv');
    await expect(status(page)).toHaveText('empty.csv is empty. Choose a file with data in it.');

    // Closing the open tool clears it.
    await page.getByRole('button', { name: 'Close file', exact: true }).click();
    await expect(workbench(page)).toBeHidden();
    await expect(page.locator('#home-tool-root')).toBeEmpty();
    await expect(status(page)).toHaveText('File closed. Nothing was kept.');
    await expect(page.getByRole('button', { name: 'Open a file' })).toBeFocused();

    expect(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash).toBe('/');
    await expectNothingStored(page);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, MARKERS);
  });

  test('keyboard: the choose button opens the picker, results are announced, offers are reachable by Tab', async ({ page, context, request, baseURL, browserName }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    w.inputStarted();

    const choose = page.getByRole('button', { name: 'Open a file' });
    await choose.focus();
    await expect(choose).toBeFocused();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Enter')]);
    await chooser.setFiles({ name: 'PRIVATE_HOME_FILE.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });

    // The result is a polite live region, so screen readers announce it without moving focus.
    await expect(status(page)).toHaveAttribute('role', 'status');
    await expect(status(page)).toHaveAttribute('aria-live', 'polite');
    await expect(status(page)).toContainText('5 tools can open it here.');
    await expect(choose).toBeFocused();

    // WebKit's Tab skips buttons unless Option is held, as in Safari.
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(offers(page).getByRole('button', { name: 'Open in Parquet, CSV and JSON Viewer' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 2, name: 'Parquet, CSV and JSON Viewer' })).toBeFocused();
    await expect(page.locator('#home-tool-root .studio-status')).toContainText('PRIVATE_HOME_FILE.csv: 2 records, 2 columns.');

    await expectNothingStored(page);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, MARKERS);
  });

  test('an oversized file is named with the limit and opens nothing', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    // 300 MiB of CSV, past Data Studio's 256 MiB CSV limit (issue #57); detection reads only the first 64 KiB.
    await chooseSizedFile(page, '#home-drop-input', 'big.csv', 300 * 1024 * 1024, { head: 'a,b\n1,2\n' });
    await expect(status(page)).toHaveText('big.csv (CSV, 300.0 MiB) is too large for the tools that read it.');
    await expect(offers(page).getByRole('button')).toHaveCount(0);
    await expect(offers(page)).toContainText('Parquet, CSV and JSON Viewer: files over 256.0 MiB are not read.');
  });

  // #42: the home page says which tool opened; the tool says whether the file loaded. A file that
  // fails to load (here, the engine can't download) is never announced as opened.
  test('a file the tool fails to load is not announced as opened (#42)', async ({ page }) => {
    await page.route('**/duckdb/**', (route) => route.fulfill({ status: 404, body: '' }));
    await page.goto('/', { waitUntil: 'networkidle' });
    await dropFile(page, 'main', 'PRIVATE_HOME_FILE.csv', Buffer.from(CSV), 'text/csv');
    await offers(page).getByRole('button', { name: 'Open in Parquet, CSV and JSON Viewer' }).click();
    await expect(page.locator('#home-tool-root .studio-status')).toContainText('Could not open PRIVATE_HOME_FILE.csv');
    await expect(status(page)).toHaveText('Opened Parquet, CSV and JSON Viewer below.');
    await expect(status(page)).not.toContainText('PRIVATE_HOME_FILE');
  });

  test.describe('a mount still in flight', () => {
    /** Holds the Data Studio stylesheet, which the studio mount awaits, until release() is called. */
    async function holdStudioStyles(page: Page) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let loaded!: () => void;
      const done = new Promise<void>((resolve) => (loaded = resolve));
      await page.route('**/_astro/data-studio.*.css', async (route) => {
        await released;
        await route.continue();
      });
      page.on('requestfinished', (r) => {
        if (/\/_astro\/data-studio\.[^/]+\.css$/.test(r.url())) loaded();
      });
      return {
        release,
        /** Resolves once the stylesheet has arrived and the held mount has had time to finish. */
        settled: async () => {
          await done;
          await page.waitForTimeout(1500);
        },
      };
    }
    const engineWorkers = (page: Page) => page.workers().filter((w) => w.url().includes('/duckdb/')).length;

    test('Close while mounting leaves nothing mounted and no engine running', async ({ page, browserName }) => {
      test.skip(browserName === 'webkit', 'WebKit renders nothing while the held stylesheet is pending, so Close cannot be clicked.');
      await page.goto('/', { waitUntil: 'networkidle' });
      const styles = await holdStudioStyles(page);
      await dropFile(page, 'main', 'PRIVATE_HOME_FILE.csv', Buffer.from(CSV), 'text/csv');
      await offers(page).getByRole('button', { name: 'Open in Parquet, CSV and JSON Viewer' }).click();
      await expect(status(page)).toHaveText('Opening PRIVATE_HOME_FILE.csv in Parquet, CSV and JSON Viewer…');

      await page.getByRole('button', { name: 'Close file', exact: true }).click();
      await expect(workbench(page)).toBeHidden();
      await expect(status(page)).toHaveText('File closed. Nothing was kept.');

      styles.release();
      await styles.settled();
      await expect(workbench(page)).toBeHidden();
      await expect(status(page)).toHaveText('File closed. Nothing was kept.');
      await expect(page.locator('#home-tool-root')).toBeEmpty();
      await expect(page.locator('.data-studio')).toHaveCount(0);
      expect(engineWorkers(page)).toBe(0);
    });

    test('a second open while the first is mounting wins, and Close then stops its engine', async ({ page }) => {
      const w: string[] = [];
      page.on('console', (msg) => msg.type() === 'error' && w.push(msg.text()));
      await page.goto('/', { waitUntil: 'networkidle' });
      const styles = await holdStudioStyles(page);
      await dropFile(page, 'main', 'PRIVATE_HOME_FILE.csv', Buffer.from(CSV), 'text/csv');
      await offers(page).getByRole('button', { name: 'Open in Parquet, CSV and JSON Viewer' }).click();
      await expect(status(page)).toHaveText('Opening PRIVATE_HOME_FILE.csv in Parquet, CSV and JSON Viewer…');
      await offers(page).getByRole('button', { name: 'Open in Column Profiler' }).click();
      await expect(status(page)).toHaveText('Opening PRIVATE_HOME_FILE.csv in Column Profiler…');

      styles.release();
      await expect(status(page)).toHaveText('Opened Column Profiler below.');
      await expect(page.getByRole('heading', { level: 2, name: 'Column Profiler' })).toBeFocused();
      await expect(page.locator('#home-tool-root .studio-status')).toContainText('PRIVATE_HOME_FILE.csv: 2 records, 2 columns.');
      await styles.settled();
      await expect(page.locator('#home-tool-root .data-studio')).toHaveCount(1);
      await expect(page.locator('#home-tool-root').getByRole('tab', { name: 'Profile', exact: true })).toHaveAttribute('aria-selected', 'true');
      expect(engineWorkers(page)).toBe(1);

      await page.getByRole('button', { name: 'Close file', exact: true }).click();
      await expect(page.locator('#home-tool-root')).toBeEmpty();
      await expect.poll(() => engineWorkers(page)).toBe(0);
      expect(w).toEqual([]);
    });
  });
});
