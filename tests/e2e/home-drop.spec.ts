/**
 * The home page's universal drop zone (issue #62): drop or choose a file, see the tools
 * that can open it, open one in this tab. The file's name and content are private markers: no
 * request, URL or browser storage may carry them.
 */
import { expect, test, type Page } from '@playwright/test';
import { sample as meteringSample } from '../../packages/tools/SNF-01/sample.ts';
import { MAX_BYTES as FLATTEN_MAX_BYTES } from '../../packages/tools/DAT-05/logic.ts';
import { chooseSizedFile, cspViolations, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';
import { gotoHome, pasteText } from './paste.ts';
import { settleFrames } from './harness/open-tool.ts';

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
async function expectNothingStored(page: Page, markers: readonly string[] = MARKERS) {
  const stored = await page.evaluate(async () => ({
    local: JSON.stringify({ ...localStorage }),
    session: JSON.stringify({ ...sessionStorage }),
    idb: (await indexedDB.databases()).map((d) => d.name),
    caches: await caches.keys(),
  }));
  for (const marker of markers) {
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
    await gotoHome(page);
    // No tool code and no engine load with the home page.
    expect(w.requests.some((r) => /\/_astro\/home-(drop-zone|open-)/.test(r.url) || r.url.includes('/duckdb/'))).toBe(false);
    w.inputStarted();

    // A CSV dropped anywhere on the page: every Data Studio tool and Duplicate Finder are offered, the viewer first.
    await dropFile(page, 'main', 'PRIVATE_HOME_FILE.csv', Buffer.from(CSV), 'text/csv');
    await expect(status(page)).toHaveText(/^PRIVATE_HOME_FILE\.csv \(CSV, 53 bytes\): 7 tools can open it here\.$/);
    const buttons = offers(page).getByRole('button');
    await expect(buttons).toHaveText([
      'Open in Parquet, CSV and JSON Viewer',
      'Open in Column Profiler',
      'Open in Schema to DDL',
      'Open in SQL Studio',
      'Open in Data Quality Rule Generator',
      'Open in Duplicate Finder',
      'Open in CSV, JSON and Parquet Converter',
    ]);
    await buttons.first().click();

    await expect(workbench(page)).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Parquet, CSV and JSON Viewer' })).toBeFocused();
    await expect(page.locator('#home-tool-root .studio-status')).toContainText('PRIVATE_HOME_FILE.csv: 2 records, 2 columns.', { timeout: 15_000 });
    const records = page.getByRole('region', { name: 'All 2 records' });
    await expect(records.getByRole('cell', { name: 'PRIVATE_HOME_VALUE' })).toBeVisible();
    await expect(status(page)).toHaveText('Opened Parquet, CSV and JSON Viewer below.');
    expect(new URL(page.url()).pathname).toBe('/');
    expect(new URL(page.url()).hash).toBe('');
    // The guide link carries nothing but the tool, and opens in a new tab so the file stays open here (#44),
    // at the tool page's guide rather than its top (#59).
    const toolPage = page.getByRole('link', { name: 'Read the guide (new tab)' });
    await expect(toolPage).toHaveAttribute('href', '/tools/parquet-csv-json-viewer/#guide');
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
    await expect(page.locator('#home-tool-root [data-note="SIGNATURE_NOT_VERIFIED"]')).toContainText('NOT verified');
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
    await gotoHome(page);
    w.inputStarted();

    const choose = page.getByRole('button', { name: 'Open a file' });
    await choose.focus();
    await expect(choose).toBeFocused();
    // Not page.keyboard.press: waitForEvent doesn't wait until Chrome intercepts file choosers, and on a
    // slow runner a bare key press can overtake it, so the real picker opens and no event comes. The
    // locator looks the button up in the page first, which queues behind the interception.
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), choose.press('Enter')]);
    await chooser.setFiles({ name: 'PRIVATE_HOME_FILE.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });

    // The result is a polite live region, so screen readers announce it without moving focus.
    await expect(status(page)).toHaveAttribute('role', 'status');
    await expect(status(page)).toHaveAttribute('aria-live', 'polite');
    await expect(status(page)).toContainText('7 tools can open it here.');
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

  // #43: a CSV no tool can open, such as one in Windows-1252, goes to the CSV File Load Doctor in place.
  test('a CSV that is not UTF-8 is offered to CSV File Load Doctor, which reads it here; nothing leaves the page (#43)', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await gotoHome(page);
    w.inputStarted();
    // "José" in Windows-1252: é is the single byte 0xE9, which is not UTF-8.
    const text = 'id;name\r\n1;PRIVATE_HOME_VALUE\r\n2;José\r\n';
    const bytes = Buffer.from([...text].map((c) => (c === 'é' ? 0xe9 : c.charCodeAt(0))));
    await dropFile(page, 'main', 'PRIVATE_HOME_FILE.csv', bytes, 'text/csv');
    await expect(status(page)).toHaveText(
      /^PRIVATE_HOME_FILE\.csv \(.+, \d+ bytes\): no tool can open it as data\. CSV File Load Doctor can find out why\.$/,
    );
    await expect(offers(page).getByRole('button')).toHaveText(['Diagnose in CSV File Load Doctor']);
    // The Doctor is the answer, so no "Suggest a tool".
    await expect(page.locator('#home-drop-unknown')).toBeHidden();

    await offers(page).getByRole('button', { name: 'Diagnose in CSV File Load Doctor' }).click();
    await expect(workbench(page)).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'CSV File Load Doctor' })).toBeFocused();
    await expect(status(page)).toHaveText(/^Opened .*CSV File Load Doctor,? below\.$/);
    const doctor = page.locator('#home-tool-root');
    await expect(doctor.locator('[data-field="encoding"]')).toHaveText('Windows-1252 (Latin-1)');
    await expect(doctor.getByText('José').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Read the guide (new tab)' })).toHaveAttribute('href', '/tools/csv-file-load-doctor/#guide');

    // A .json file that isn't UTF-8 is not offered to the Doctor.
    await dropFile(page, 'main', 'PRIVATE_HOME_FILE.json', Buffer.from([0x7b, 0xe9, 0x7d]), 'application/json');
    await expect(status(page)).toHaveText(/: no tool for this file yet\.$/);
    await expect(offers(page)).toBeHidden();

    expect(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash).toBe('/');
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, MARKERS);
  });

  // #153: JSON or NDJSON whose records nest is offered to the JSON Flattener, in place, within its limit.
  test('nested JSON opens in JSON Flattener in place, dropped or pasted, within its limit; nothing leaves the page (#153)', { tag: '@smoke' }, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const markers = ['PRIVATE_HOME_FILE', 'PRIVATE_HOME_VALUE', 'PRIVATE_PASTE_VALUE'];
    const w = await watch(page, context);
    await gotoHome(page);
    w.inputStarted();
    const root = page.locator('#home-tool-root');
    const editor = root.getByLabel('JSON or NDJSON', { exact: true });
    const STUDIO_BUTTONS = [
      'Open in Parquet, CSV and JSON Viewer',
      'Open in Column Profiler',
      'Open in Schema to DDL',
      'Open in SQL Studio',
      'Open in Data Quality Rule Generator',
      'Open in Duplicate Finder',
      'Open in CSV, JSON and Parquet Converter',
    ];

    // A nested JSON file: the Flattener first, then every Data Studio tool and Duplicate Finder.
    const json = '[{"order":101,"buyer":{"name":"PRIVATE_HOME_VALUE"},"items":[{"sku":"A"},{"sku":"B"}]}]';
    await dropFile(page, 'main', 'PRIVATE_HOME_FILE.json', Buffer.from(json), 'application/json');
    await expect(status(page)).toHaveText(`PRIVATE_HOME_FILE.json (JSON, ${json.length} bytes): 8 tools can open it here.`);
    await expect(offers(page).getByRole('button')).toHaveText(['Open in JSON Flattener', ...STUDIO_BUTTONS]);
    await offers(page).getByRole('button', { name: 'Open in JSON Flattener' }).click();

    await expect(workbench(page)).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'JSON Flattener' })).toBeFocused();
    await expect(status(page)).toHaveText('Opened JSON Flattener below.');
    await expect(page.getByRole('link', { name: 'Read the guide (new tab)' })).toHaveAttribute('href', '/tools/json-flattener/#guide');
    // Filled in with the file, and nothing runs until Flatten.
    await expect(editor).toHaveValue(json);
    await expect(root.getByRole('status').filter({hasText:'Loaded'})).toHaveText('Loaded PRIVATE_HOME_FILE.json. Select Flatten to start.');
    await expect(root.getByRole('region', { name: 'Flattened rows' })).toHaveCount(0);
    await root.getByRole('button', { name: 'Flatten', exact: true }).click();
    await expect(root.locator('.result-panel').getByText('1 row × 3 columns', { exact: true })).toBeVisible();
    const rows = root.getByRole('region', { name: 'Flattened rows' });
    await expect(rows.getByRole('cell', { name: '"PRIVATE_HOME_VALUE"' })).toBeVisible();
    // The preview table has the stylesheet of the tool's own page.
    await expect(rows.locator('.studio-table')).toHaveCSS('border-collapse', 'collapse');
    expect(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash).toBe('/');

    // Nested NDJSON is offered too; flat records stay with Data Studio and Duplicate Finder.
    await dropFile(page, 'main', 'events.ndjson', Buffer.from('{"id":1,"meta":{"tag":"a"}}\n{"id":2}\n'));
    await expect(offers(page).getByRole('button').first()).toHaveText('Open in JSON Flattener');
    await dropFile(page, 'main', 'flat.ndjson', Buffer.from('{"id":1,"tag":"a"}\n{"id":2}\n'));
    await expect(status(page)).toHaveText(/^flat\.ndjson \(NDJSON, \d+ bytes\): 7 tools can open it here\.$/);
    await expect(offers(page).getByRole('button')).toHaveText(STUDIO_BUTTONS);

    // Up to the Flattener's own input limit; one byte over, it is not offered. Detection reads only the first 64 KiB.
    const head = '[{"id":1,"meta":{"tag":"a"}}]';
    await chooseSizedFile(page, '#home-drop-input', 'at-limit.json', FLATTEN_MAX_BYTES, { head });
    await expect(status(page)).toHaveText('at-limit.json (JSON, 2.0 MiB): 8 tools can open it here.');
    await expect(offers(page).locator('li').first()).toHaveAttribute('data-tool-id', 'DAT-05');
    await chooseSizedFile(page, '#home-drop-input', 'over-limit.json', FLATTEN_MAX_BYTES + 1, { head });
    await expect(status(page)).toHaveText('over-limit.json (JSON, 2.0 MiB): 7 tools can open it here.');
    await expect(offers(page).getByRole('button')).toHaveText(STUDIO_BUTTONS);
    await expect(offers(page).locator('[data-tool-id="DAT-05"]')).toHaveCount(0);

    // Pasted NDJSON opens in place in JSON Flattener alone, never through storage.
    const ndjson = '{"id":1,"meta":{"note":"PRIVATE_PASTE_VALUE"}}\n{"id":2,"meta":{"note":"second"}}';
    expect(await pasteText(page, ndjson)).toBe(true);
    await expect(status(page)).toHaveText('Pasted text: NDJSON. Open it in the tool below; nothing runs until you run it there.');
    const pasteOffers = page.getByRole('list', { name: 'Tools that can open this paste' });
    await expect(pasteOffers.getByRole('button')).toHaveText(['Open in JSON Flattener']);
    await expect(page.locator('#home-drop')).not.toContainText('PRIVATE_PASTE_VALUE');
    await pasteOffers.getByRole('button', { name: 'Open in JSON Flattener' }).click();
    await expect(status(page)).toHaveText('Opened JSON Flattener below.');
    await expect(editor).toHaveValue(ndjson);
    await expect(root.getByText(/This input stays out of links/)).toBeVisible();
    await expect(root.getByLabel('Include input in link')).toBeDisabled();
    await expect(root.getByRole('status').filter({hasText:'Loaded'})).toHaveText('Loaded the pasted NDJSON. Select Flatten to start.');
    await expect(root.getByRole('region', { name: 'Flattened rows' })).toHaveCount(0);
    await root.getByRole('button', { name: 'Flatten', exact: true }).click();
    await expect(root.locator('.result-panel').getByText('2 rows × 2 columns', { exact: true })).toBeVisible();
    await expectNothingStored(page, markers);

    await page.getByRole('button', { name: 'Close file', exact: true }).click();
    await expect(page.locator('#home-tool-root')).toBeEmpty();
    await expect(status(page)).toHaveText('Paste closed. Nothing was kept.');

    expect(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash).toBe('/');
    await expectNothingStored(page, markers);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, markers);
  });

  test('a share link copied from a tool opened on the home page opens that tool, with its settings', async ({ page, context, browserName }) => {
    test.skip(browserName !== 'chromium', 'Reading the clipboard requires Chromium-only Playwright permissions.');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const root = page.locator('#home-tool-root');
    const openLink = async () => {
      const link = await page.evaluate(() => navigator.clipboard.readText());
      const opened = await context.newPage();
      await opened.goto(link, { waitUntil: 'networkidle' });
      return { link, opened };
    };

    await gotoHome(page);
    await pasteText(page, '{"id":1,"meta":{"note":"PRIVATE_PASTE_VALUE"}}\n{"id":2,"meta":{"note":"second"}}');
    await page.getByRole('button', { name: 'Open in JSON Flattener' }).click();
    await root.getByLabel('Path separator', { exact: true }).selectOption('/');
    await root.getByRole('button', { name: 'Copy share link', exact: true }).click();
    await expect(root.getByText('Settings link copied.', { exact: true })).toBeVisible();
    const flattener = await openLink();
    expect(new URL(flattener.link).pathname).toBe('/tools/json-flattener/');
    await expect(flattener.opened.getByLabel('Path separator', { exact: true })).toHaveValue('/');
    await expect(flattener.opened.getByLabel('JSON or NDJSON', { exact: true })).toHaveValue('');

    await gotoHome(page);
    await pasteText(page, '017f22e2-79b0-7cc3-98c4-dc0c0c07398f');
    await page.getByRole('button', { name: 'Open in Hash & UUID Workbench' }).click();
    await root.getByRole('radio', { name: 'Generate IDs' }).check();
    await root.getByLabel('How many', { exact: true }).fill('12');
    await root.getByRole('button', { name: 'Copy share link', exact: true }).click();
    await expect(root.getByText('Link copied with the settings only', { exact: false })).toBeVisible();
    const hash = await openLink();
    expect(new URL(hash.link).pathname).toBe('/tools/hash-uuid-workbench/');
    await expect(hash.opened.getByRole('radio', { name: 'Generate IDs' })).toBeChecked();
    await expect(hash.opened.getByLabel('How many', { exact: true })).toHaveValue('12');

    // SQL Studio opens through the viewer. Both kinds of link must leave Home.
    await gotoHome(page);
    await dropFile(page, '#home-drop-zone', 'report.sql', Buffer.from(SQL));
    await offers(page).getByRole('button', { name: 'Open in SQL Studio' }).click();
    await expect(sqlEditor(page)).toHaveText(SQL);
    const include = root.getByLabel('Include the query in the link', { exact: true });
    const copy = root.getByRole('button', { name: 'Copy share link', exact: true });
    await expect(include).not.toBeChecked();
    await copy.click();
    await expect(root.getByText(/without the query\./)).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(new URL('/tools/sql-studio/', page.url()).href);

    await include.check();
    await copy.click();
    await expect(root.getByText(/Copied a link with the query/)).toBeVisible();
    const studio = await openLink();
    expect(new URL(studio.link).pathname).toBe('/tools/sql-studio/');
    expect(new URL(studio.link).hash).toMatch(/^#state=/);
    await expect(sqlEditor(studio.opened)).toHaveText(SQL);
    await expect(studio.opened.locator('[data-field="sql-result"] table')).toHaveCount(0);
  });

  // #148: the Flattener's status line repeats the file name, which must wrap at 320 px, in both themes.
  test('a 70-letter file name opened in JSON Flattener keeps the page 320 px wide (#153, #148)', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await gotoHome(page);
    const long = `${'a'.repeat(70)}.json`;
    await dropFile(page, 'main', long, Buffer.from('[{"id":1,"meta":{"tag":"a"}}]'), 'application/json');
    await offers(page).getByRole('button', { name: 'Open in JSON Flattener' }).click();
    await expect(page.locator('#home-tool-root').getByRole('status').filter({hasText:'Loaded'})).toHaveText(`Loaded ${long}. Select Flatten to start.`);
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), theme).toBe(0);
    }
  });

  test('an oversized file is named with the limit and opens nothing', async ({ page }) => {
    await gotoHome(page);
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
    await gotoHome(page);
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
        /** Resolves once the stylesheet has arrived and any uncancelled mount work has settled. */
        settled: async () => {
          await done;
          await page.waitForLoadState('networkidle');
          await settleFrames(page);
        },
      };
    }
    // The engine's worker entry (packages/engines/src/duckdb/boot.worker.ts), which runs the pinned DuckDB script.
    const engineWorkers = (page: Page) => page.workers().filter((w) => /\/_astro\/boot\.worker-[^/]+\.js$/.test(w.url())).length;

    test('Close while mounting leaves nothing mounted and no engine running', async ({ page, browserName }) => {
      test.skip(browserName === 'webkit', 'WebKit renders nothing while the held stylesheet is pending, so Close cannot be clicked.');
      await gotoHome(page);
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
      await gotoHome(page);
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

  test('recognises newer tool pastes and files in place without sending input (#206)', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await gotoHome(page);
    w.inputStarted();

    // Pasted TOML opens YAML, JSON & TOML Converter in place, never through sessionStorage.
    const toml = '[tool.private_demo]\nsecret = "PRIVATE_TOML_VALUE"';
    expect(await pasteText(page, toml)).toBe(true);
    await expect(status(page)).toHaveText('Pasted text: TOML. Open it in the tool below; nothing runs until you run it there.');
    const pasteOffers = page.getByRole('list', { name: 'Tools that can open this paste' });
    await pasteOffers.getByRole('button', { name: 'Open in YAML, JSON & TOML Converter' }).click();
    await expect(workbench(page)).toBeVisible();
    await expect(status(page)).toHaveText('Opened YAML, JSON & TOML Converter below.');
    await expect(page.locator('#home-tool-root textarea')).toHaveValue(toml);
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);

    // Dropped YAML file offers SWE-03 and SWE-07, and opening in SWE-07 converts right away.
    const yml = 'version: 2\nmodels:\n  - name: PRIVATE_YML_MODEL\n';
    await dropFile(page, 'main', 'schema.yml', Buffer.from(yml), 'application/x-yaml');
    await expect(status(page)).toHaveText(`schema.yml (YAML, ${yml.length} bytes): 2 tools can open it here.`);
    await expect(offers(page).getByRole('button')).toHaveText([
      'Open in Text, JSON and YAML Diff',
      'Open in YAML, JSON & TOML Converter',
    ]);
    await offers(page).getByRole('button', { name: 'Open in YAML, JSON & TOML Converter' }).click();
    await expect(status(page)).toHaveText('Opened YAML, JSON & TOML Converter below.');
    await expect(page.locator('#home-tool-root .result-panel')).toContainText('"PRIVATE_YML_MODEL"');

    const commit = '{"commitInfo":{"timestamp":1700000000000,"operation":"WRITE"}}\n';
    await dropFile(page, 'main', '00000000000000000000.json', Buffer.from(commit), 'application/json');
    await expect(offers(page).getByRole('button').first()).toHaveText('Open in Delta Lake Transaction Log Explorer');
    await offers(page).getByRole('button', { name: 'Open in Delta Lake Transaction Log Explorer' }).click();
    await expect(status(page)).toHaveText('Opened Delta Lake Transaction Log Explorer below.');
    await expect(page.locator('#home-tool-root [data-field="loaded"]')).toContainText('1 file open.');

    await expectCleanNetwork(request, baseURL, w, [
      'PRIVATE_TOML_VALUE',
      'PRIVATE_YML_MODEL',
    ]);

    // Pasted AWS ARN hands off to CLD-03 without auto-running.
    const arn = 'arn:aws:s3:::private-demo-bucket/key.csv';
    expect(await pasteText(page, arn)).toBe(true);
    await expect(pasteOffers.getByRole('button', { name: 'Open in AWS ARN Builder and Parser' })).toBeVisible();
    await pasteOffers.getByRole('button', { name: 'Open in AWS ARN Builder and Parser' }).click();
    await page.waitForURL('**/tools/aws-arn-builder/');
    await expect(page.getByLabel('AWS ARN', { exact: true })).toHaveValue(arn);
    expect(w.requests.some((r) => r.url.includes('private-demo-bucket'))).toBe(false);
  });

  test('dropping two files on Home says only one was used, and points to Data Diff and Join Checker for two data files (#217)', async ({
    page,
  }) => {
    await gotoHome(page);
    const dropMultiple = (files: Array<{ name: string; content: string; type: string }>) =>
      page.evaluate((items) => {
        const dt = new DataTransfer();
        for (const item of items) dt.items.add(new File([item.content], item.name, { type: item.type }));
        const target = document.querySelector('main')!;
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      }, files);

    await dropMultiple([
      { name: 'left.csv', content: 'id,val\n1,a\n', type: 'text/csv' },
      { name: 'right.csv', content: 'id,val\n1,b\n', type: 'text/csv' },
    ]);
    await expect(status(page)).toContainText('left.csv (CSV, 11 bytes): 7 tools can open it here.');
    await expect(status(page)).toContainText('Only the first of 2 dropped files was used.');
    const extra = page.locator('#home-drop-extra');
    await expect(extra).toBeVisible();
    await expect(extra.getByRole('link', { name: 'Data Diff and Reconciliation' })).toHaveAttribute('href', '/tools/data-diff/');
    await expect(extra.getByRole('link', { name: 'Join Checker' })).toHaveAttribute('href', '/tools/join-checker/');

    // Two non-data files: still says only the first was used, without the data-comparison links.
    await dropMultiple([
      { name: 'a.sql', content: 'SELECT 1;', type: 'text/plain' },
      { name: 'b.sql', content: 'SELECT 2;', type: 'text/plain' },
    ]);
    await expect(status(page)).toContainText('Only the first of 2 dropped files was used.');
    await expect(extra).toBeHidden();

    // A single file clears the multi-file notice.
    await dropFile(page, 'main', 'single.sql', Buffer.from('SELECT 1;'), 'text/plain');
    await expect(status(page)).not.toContainText('Only the first');
    await expect(extra).toBeHidden();
  });
});

test.describe('Read the guide (#59)', () => {
  test('every tool page has the #guide anchor the home page links to', async ({ page, request }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    const paths = await page.locator('a.tool-card-link').evaluateAll((links) => links.map((a) => a.getAttribute('href')!));
    expect(paths.length).toBeGreaterThanOrEqual(16);
    for (const path of paths) {
      const html = await (await request.get(path)).text();
      expect(html.match(/<article class="guide-article" id="guide"/g), path).toHaveLength(1);
    }
  });

  test('the link lands on the guide, not the top of the tool page', async ({ page }) => {
    await page.goto('/tools/csv-file-load-doctor/#guide', { waitUntil: 'networkidle' });
    const guide = page.getByRole('article', { name: 'CSV File Load Doctor guide' });
    await expect(guide).toBeInViewport();
    // Its first heading is in view below the sticky header, not hidden under it.
    const heading = guide.getByRole('heading', { level: 2 }).first();
    await expect(heading).toBeInViewport();
    const top = (await heading.boundingBox())!.y;
    const headerBottom = (await page.locator('header').first().boundingBox())!;
    expect(top).toBeGreaterThanOrEqual(headerBottom.y + headerBottom.height - 1);
  });
});
