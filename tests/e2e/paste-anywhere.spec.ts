/**
 * Paste anywhere (issue #7): paste a snippet on the home page (outside a text field) or into
 * Quick-Open, see the tools that read it, open one. The tool fills its form and waits: nothing runs
 * until the user runs it. The paste travels in one sessionStorage entry the tool deletes on arrival,
 * never in the URL or a request; a JWT never goes into storage at all and opens in place on Home.
 */
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { gotoHome, pasteText as paste } from './paste.ts';

const KEY = 'dok:handoff';
const b64url = (s: string) => Buffer.from(s).toString('base64url');
const JWT = `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url('{"sub":"PRIVATE_PASTE_SUBJECT","exp":1893456000}')}.c2lnbmF0dXJl`;
const CIDR = '10.77.123.45/26';
const INSTANT = '2031-07-09T06:05:04Z';

const status = (page: Page) => page.locator('#home-drop-status');
const homeOffers = (page: Page) => page.getByRole('list', { name: 'Tools that can open this paste' });
const pending = (page: Page) => page.evaluate((key) => sessionStorage.getItem(key), KEY);

/**
 * Opens Quick-Open and waits for its list, which loads on first use: these tests check what a paste
 * does once it has loaded (quick-open-on-demand.spec.ts covers a paste made while it loads).
 */
async function openQuickOpen(page: Page) {
  await page.locator('#quick-open-toggle').click();
  await expect(page.locator('#quick-open-list [role="option"]').first()).toBeAttached();
}

/** After a click opens the tool's page: no request so far carried the paste in its URL or a body. */
function expectNoPasteInRequests(requests: Array<{ url: string; hasBody: boolean }>, markers: string[]) {
  for (const { url, hasBody } of requests) {
    for (const marker of markers) expect(decodeURIComponent(url), url).not.toContain(marker);
    expect(hasBody, url).toBe(false);
  }
}

/** Nothing the page can persist holds the paste. */
async function expectNotStored(page: Page, markers: string[]) {
  const stored = await page.evaluate(async () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  for (const marker of markers) expect(stored).not.toContain(marker);
}

test('a CIDR pasted on Home opens the CIDR calculator filled in, not run, with nothing in the URL', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await gotoHome(page);
  w.inputStarted();

  expect(await paste(page, `  ${CIDR}\n`)).toBe(true);
  await expect(status(page)).toHaveText(
    'Pasted text: IPv4 CIDR. Open it in a tool below; nothing runs until you run it there.',
  );
  const offers = homeOffers(page);
  await expect(offers.getByRole('listitem')).toHaveCount(2);
  await expect(offers.getByRole('listitem').first()).toContainText('An IPv4 CIDR block, to see its range and hosts');
  // Built with text only: the paste itself isn't shown back.
  await expect(page.locator('#home-drop')).not.toContainText(CIDR);
  expect(await pending(page)).toBeNull();
  // Offering loads only pinned code chunks, and nothing that carries the paste.
  await expectCleanNetwork(request, baseURL, w, ['10.77.123', '10.77.123.45%2F26']);

  await offers.getByRole('button', { name: 'Open in IPv4 CIDR Calculator' }).click();
  await page.waitForURL('**/tools/ipv4-cidr-calculator/');
  expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');
  expect(await pending(page)).toBeNull();

  await expect(page.getByLabel('IPv4 address / prefix')).toHaveValue(CIDR);
  await expect(page.getByText('Filled in with the pasted CIDR. Select Calculate to run it.')).toBeVisible();
  await expect(page.locator('[data-field="network"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Calculate', exact: true }).click();
  await expect(page.locator('[data-field="network"]')).toHaveText('10.77.123.0/26');

  // One-time: a reload shows the sample's own output again.
  await page.reload();
  await expect(page.getByLabel('IPv4 address / prefix')).toHaveValue('10.42.5.17/24');
  await expect(page.locator('[data-field="network"]')).toHaveText('10.42.5.0/24');

  expectNoPasteInRequests(w.requests, ['10.77.123']);
  expect(await cspViolations(page)).toEqual([]);
});

test('a bearer token pasted on Home opens the JWT Inspector in place, filled in and not decoded, never stored', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const w = await watch(page, context);
  await gotoHome(page);
  w.inputStarted();
  await paste(page, `Authorization: Bearer ${JWT}`);
  await expect(status(page)).toHaveText('Pasted text: JWT. Open it in the tool below; nothing runs until you run it there.');
  await homeOffers(page).getByRole('button', { name: 'Open in JWT Inspector' }).click();

  const workbench = page.locator('#home-workbench');
  await expect(workbench).toBeVisible();
  await expect(status(page)).toHaveText('Opened JWT Inspector below.');
  await expect(workbench.getByLabel('JWT / JWS token (3-part dot-separated)')).toHaveValue(JWT);
  await expect(workbench.getByText('Filled in with the pasted JWT. Select Decode to inspect it.')).toBeVisible();
  await expect(workbench.locator('#idn01-claims')).toHaveCount(0);
  expect(page.url()).toMatch(/\/$/);
  await expectNotStored(page, ['PRIVATE_PASTE_SUBJECT', JWT.split('.')[1]!]);

  await workbench.getByRole('button', { name: 'Decode', exact: true }).click();
  await expect(workbench.locator('#idn01-claims')).toContainText('PRIVATE_PASTE_SUBJECT');

  await page.getByRole('button', { name: 'Close' }).first().click();
  await expect(status(page)).toHaveText('Paste closed. Nothing was kept.');
  await expectNotStored(page, ['PRIVATE_PASTE_SUBJECT', JWT.split('.')[1]!]);
  await expectCleanNetwork(request, baseURL, w, ['PRIVATE_PASTE_SUBJECT', JWT.split('.')[1]!]);
});

test('Home leaves pastes into fields alone, and says what it reads when nothing matches', async ({ page }) => {
  await gotoHome(page);
  await page.getByLabel('Find a tool').focus();
  expect(await paste(page, CIDR, '#tool-filter')).toBe(false);
  await expect(homeOffers(page)).toBeHidden();
  await expect(status(page)).toHaveText('');

  // Blank pastes (an image, say) are ignored.
  expect(await paste(page, '   ')).toBe(false);
  await expect(status(page)).toHaveText('');

  expect(await paste(page, 'release notes for Tuesday')).toBe(true);
  await expect(status(page)).toHaveText(
    'No tool here recognizes that paste. Try a JWT, AWS ARN, UUID or SHA hash, cron expression, Unix or ISO time, IP address or CIDR, JSON, YAML, TOML, SQL, CSV, table or list of IDs.',
  );
  await expect(homeOffers(page)).toBeHidden();
});

test('Quick-Open offers the tools for a pasted instant and Enter opens the best one, filled in and not run', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const w = await watch(page, context);
  await page.goto('/about/', { waitUntil: 'networkidle' });
  await openQuickOpen(page);
  const input = page.locator('#quick-open-input');
  await expect(input).toBeFocused();
  w.inputStarted();

  expect(await paste(page, INSTANT, '#quick-open-input')).toBe(true);
  await expect(input).toHaveValue('');
  await expect(page.locator('#quick-open-status')).toHaveText(
    'Pasted text: ISO 8601 instant. Open it in a tool below; nothing runs until you run it there.',
  );
  const offers = page.getByRole('list', { name: 'Tools that can open this paste' });
  await expect(offers.getByRole('button')).toHaveText(['Open in UTC & Timezone Converter', 'Open in Unix Epoch Converter']);
  await expect(page.locator('#quick-open-list')).toBeHidden();
  await expectCleanNetwork(request, baseURL, w, ['2031-07-09', '2031-07-09T06%3A05']);
  // Tab moves from the field to the offers, inside the dialog.
  await page.keyboard.press('Tab');
  await expect(offers.getByRole('button').first()).toBeFocused();
  await input.focus();

  await page.keyboard.press('Enter');
  await page.waitForURL('**/tools/utc-timezone-converter/');
  expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');
  await expect(page.getByLabel('Date and time: an ISO 8601 instant, or a wall time')).toHaveValue(INSTANT);
  expect(await pending(page)).toBeNull();
  await expect(page.getByText('Filled in with the pasted time. Select Convert to run it.')).toBeVisible();
  expectNoPasteInRequests(w.requests, ['2031-07-09']);
  expect(await cspViolations(page)).toEqual([]);
});

test('Quick-Open searches for pasted text no tool reads, and editing the field brings the list back', async ({ page }) => {
  await page.goto('/about/');
  await openQuickOpen(page);
  const input = page.locator('#quick-open-input');
  expect(await paste(page, 'epoch', '#quick-open-input')).toBe(false);

  expect(await paste(page, '1700000000', '#quick-open-input')).toBe(true);
  await expect(page.getByRole('list', { name: 'Tools that can open this paste' }).getByRole('listitem')).toContainText(
    '10 digits: a Unix time in seconds, if it is a timestamp',
  );
  await input.fill('cidr');
  await expect(page.getByRole('list', { name: 'Tools that can open this paste' })).toBeHidden();
  await expect(page.locator('#quick-open-list')).toBeVisible();
});

test('Quick-Open links to the JWT Inspector without the token, which never goes into storage', async ({ page }) => {
  await page.goto('/about/');
  await openQuickOpen(page);
  await paste(page, JWT, '#quick-open-input');
  const offer = page.getByRole('list', { name: 'Tools that can open this paste' }).getByRole('listitem');
  await expect(offer).toContainText('Paste it there: tokens are never passed between pages.');
  await offer.getByRole('link', { name: 'Open JWT Inspector' }).click();
  await page.waitForURL('**/tools/jwt-inspector/');
  expect(new URL(page.url()).hash).toBe('');
  await expect(page.getByLabel('JWT / JWS token (3-part dot-separated)')).not.toHaveValue(JWT);
  await expectNotStored(page, ['PRIVATE_PASTE_SUBJECT', JWT.split('.')[1]!]);
});

test('Quick-Open explains where to open pasted CSV instead of showing No tools match (#217)', async ({ page }) => {
  await page.goto('/about/');
  await openQuickOpen(page);
  expect(await paste(page, 'id,name,amount\n1,Alice,12.5\n2,Bob,9.0', '#quick-open-input')).toBe(true);
  await expect(page.locator('#quick-open-empty')).toBeHidden();
  await expect(page.locator('#quick-open-status')).toContainText('Paste CSV on the home page, or save it as a file');
  const offers = page.getByRole('list', { name: 'Tools that can open this paste' });
  await expect(offers).toBeVisible();
  await expect(offers.getByRole('link', { name: 'Go to home page' })).toHaveAttribute('href', '/');
});

test('Home preserves pasted whitespace and opens > 16 KiB CSV and flat NDJSON in place (#217)', async ({ page }) => {
  await gotoHome(page);

  // Leading/trailing spaces survive handoff to List Comparator (DAT-21).
  const spaced = ' A100\nA200\nA300 ';
  expect(await paste(page, spaced)).toBe(true);
  await homeOffers(page).getByRole('button', { name: 'Open in List Comparator' }).click();
  await expect(page.locator('#home-workbench')).toBeVisible();
  await expect(page.locator('#home-tool-root').getByLabel('List A (one value per line)', { exact: true })).toHaveValue(spaced);
  await page.getByRole('button', { name: 'Close' }).first().click();

  // Flat NDJSON goes to JSON Flattener, not JSON Formatter.
  expect(await paste(page, '{"id":1}\n{"id":2}')).toBe(true);
  await expect(status(page)).toHaveText('Pasted text: NDJSON. Open it in the tool below; nothing runs until you run it there.');
  await expect(homeOffers(page).getByRole('button')).toHaveText(['Open in JSON Flattener']);

  // A > 16 KiB CSV opens in place using the CSV tools' own limits (never "paste it there").
  const bigCsv = 'id,label\n' + '1,"quoted,value,for,size"\n'.repeat(800);
  expect(bigCsv.length).toBeGreaterThan(16384);
  expect(await paste(page, bigCsv)).toBe(true);
  await expect(status(page)).toHaveText('Pasted text: CSV. Open it in a tool below, which reads it right away.');
  await expect(homeOffers(page).getByRole('button')).toHaveText([
    'Open in Parquet, CSV and JSON Viewer',
    'Open in CSV File Load Doctor',
  ]);
  await homeOffers(page).getByRole('button', { name: 'Open in Parquet, CSV and JSON Viewer' }).click();
  await expect(page.locator('#home-tool-root .studio-status')).toContainText('pasted.csv: 800 records, 2 columns.');
});

test('Home opens large valid JWTs (16,352 and 16,699 chars) in place without storing them (#226)', async ({ page }) => {
  const makeJwt = (repeat: number) =>
    [{ alg: 'none' }, { sub: 'PRIVATE_LARGE_JWT', x: 'a'.repeat(repeat) }]
      .map((o) => Buffer.from(JSON.stringify(o)).toString('base64url'))
      .join('.') + '.';

  await gotoHome(page);
  const workbench = page.locator('#home-workbench');

  for (const [label, raw, expected] of [
    ['16,352-char boundary JWT', makeJwt(12220), makeJwt(12220)],
    ['16,699-char Bearer JWT', `Bearer ${makeJwt(12500)}`, makeJwt(12500)],
  ] as const) {
    expect(await paste(page, raw), label).toBe(true);
    await expect(status(page)).toHaveText('Pasted text: JWT. Open it in the tool below; nothing runs until you run it there.');
    await homeOffers(page).getByRole('button', { name: 'Open in JWT Inspector' }).click();
    await expect(workbench).toBeVisible();
    await expect(workbench.getByLabel('JWT / JWS token (3-part dot-separated)')).toHaveValue(expected);
    await workbench.getByRole('button', { name: 'Decode', exact: true }).click();
    await expect(workbench.locator('#idn01-claims')).toContainText('PRIVATE_LARGE_JWT');
    await expectNotStored(page, ['PRIVATE_LARGE_JWT', expected.split('.')[1]!.slice(0, 40)]);
    await page.getByRole('button', { name: 'Close' }).first().click();
  }
});

test('a #state= link wins over a pending paste, which is deleted unread', async ({ page }) => {
  await page.goto('/');
  // A paste hand-off left pending, as a click writes it; then a link with its own state opens instead.
  await page.evaluate(
    ({ key, cidr }) => sessionStorage.setItem(key, JSON.stringify({ v: 1, from: 'paste', to: 'NET-01', at: Date.now(), input: { cidr } })),
    { key: KEY, cidr: CIDR },
  );
  await page.goto('/tools/ipv4-cidr-calculator/#state=not-a-valid-state');
  await expect(page.getByRole('alert')).toContainText('INVALID_HASH');
  await expect(page.getByLabel('IPv4 address / prefix')).not.toHaveValue(CIDR);
  expect(await pending(page)).toBeNull();
});

test('a cron expression pasted on Home is offered to Cron Lab and the Airflow explainer, and opens filled in', async ({ page }) => {
  await gotoHome(page);
  await paste(page, '*/7 4 * * MON-FRI');
  await expect(status(page)).toHaveText(
    'Pasted text: Cron expression (5 fields). Open it in a tool below; nothing runs until you run it there.',
  );
  await expect(homeOffers(page).getByRole('button')).toHaveText(['Open in Scheduler-aware Cron Lab', 'Open in Airflow logical_date Explainer']);
  await homeOffers(page).getByRole('button', { name: 'Open in Scheduler-aware Cron Lab' }).click();
  await page.waitForURL('**/tools/scheduler-cron-lab/');
  expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');
  await expect(page.getByLabel('Cron expression', { exact: true })).toHaveValue('*/7 4 * * MON-FRI');
  expect(await pending(page)).toBeNull();
  await expect(page.getByLabel('Scheduler profile')).toHaveValue('unix');
  await expect(page.getByText('Filled in with the pasted cron expression. Select Explain and preview to run it.')).toBeVisible();
  await expect(page.locator('[data-field="cadence"]')).toHaveCount(0);
});

test('an IPv4 address pasted on Home opens the classifier filled in, not run', async ({ page }) => {
  await gotoHome(page);
  await paste(page, '192.0.2.77');
  await homeOffers(page).getByRole('button', { name: 'Open in IPv4 Address Classifier' }).click();
  await page.waitForURL('**/tools/ipv4-address-classifier/');
  expect(new URL(page.url()).hash).toBe('');
  await expect(page.getByLabel('IPv4 address', { exact: true })).toHaveValue('192.0.2.77');
  await expect(page.getByText('Filled in with the pasted address. Select Classify IPv4 to run it.')).toBeVisible();
  await expect(page.locator('[data-field="scope"]')).toHaveCount(0);
});

test('JSON pasted into Quick-Open opens the formatter filled in, not run', async ({ page }) => {
  const json = '{"PRIVATE_PASTE_JSON":[1,2,3]}';
  await page.goto('/about/');
  await openQuickOpen(page);
  expect(await paste(page, json, '#quick-open-input')).toBe(true);
  await page.keyboard.press('Enter');
  await page.waitForURL('**/tools/json-formatter/');
  expect(new URL(page.url()).hash).toBe('');
  await expect(page.getByLabel('JSON document', { exact: true })).toHaveValue(json);
  expect(await pending(page)).toBeNull();
  await expect(page.getByText('Filled in with the pasted JSON. Select Format JSON to run it.')).toBeVisible();
  await expect(page.getByLabel('Formatted JSON', { exact: true })).toHaveCount(0);
});

test('SQL pasted on Home opens SQL Studio with the query in the editor, and the engine never starts', async ({ page, context }) => {
  const sql = 'SELECT region, count(*) AS PRIVATE_PASTE_SQL FROM "input" GROUP BY region';
  const w = await watch(page, context);
  await gotoHome(page);
  await paste(page, `-- weekly report\n${sql}`);
  await expect(status(page)).toHaveText('Pasted text: SQL (SELECT …). Open it in the tool below; nothing runs until you run it there.');
  await homeOffers(page).getByRole('button', { name: 'Open in SQL Studio' }).click();
  await page.waitForURL('**/tools/sql-studio/');
  expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');
  const editor = page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
  await expect(editor).toHaveText(`-- weekly report${sql}`);
  expect(await pending(page)).toBeNull();
  await expect(page.getByRole('status').filter({ hasText: 'Filled in with the pasted SQL.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
  await expect(page.locator('.studio-sql .studio-table-wrap')).toHaveCount(0);
  // Negative observation window: confirm Home SQL paste handoff starts no delayed DuckDB request.
  await page.waitForTimeout(500);
  expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
  expectNoPasteInRequests(w.requests, ['PRIVATE_PASTE_SQL']);
});

test('large spreadsheet TSV (> 16 KiB) opens in Paste to Table in place with exact cells, honors 256 KiB limit, and guides Quick-Open', async ({
  page,
  context,
  request,
  baseURL,
  browserName,
}) => {
  const w = await watch(page, context);
  await gotoHome(page);
  w.inputStarted();

  const row = '1001\t"PRIVATE_TSV_CELL\r\nsecond line"\t\r\n';
  const bigTsv = 'id\tnote\tempty\r\n' + row.repeat(550);
  expect(bigTsv.length).toBeGreaterThan(16_384);
  expect(bigTsv.length).toBeLessThan(256 * 1024);

  expect(await paste(page, bigTsv)).toBe(true);
  await expect(status(page)).toHaveText('Pasted text: Pasted table. Open it in the tool below; nothing runs until you run it there.');
  await homeOffers(page).getByRole('button', { name: 'Open in Paste to Table' }).click();

  const workbench = page.locator('#home-workbench');
  await expect(workbench).toBeVisible();
  await expect(status(page)).toHaveText('Opened Paste to Table below.');
  const input = workbench.getByLabel('Pasted table', { exact: true });
  // HTML textarea normalizes CRLF to LF; tabs, empty cells, trailing empty column and quoted line breaks stay intact.
  await expect(input).toHaveValue(bigTsv.replace(/\r\n/g, '\n'));
  await workbench.getByRole('button', { name: 'Convert table' }).click();
  await expect(workbench.locator('[data-field="output"]')).toContainText('"PRIVATE_TSV_CELL\nsecond line",');
  await expectNotStored(page, ['PRIVATE_TSV_CELL']);
  await expectCleanNetwork(request, baseURL, w, ['PRIVATE_TSV_CELL']);
  await page.getByRole('button', { name: 'Close' }).first().click();

  // Over 256 KiB: says so and gives the 256.0 KiB limit.
  const hugeTsv = 'id\tval\n' + ('1\t' + 'x'.repeat(200) + '\n').repeat(1350);
  expect(hugeTsv.length).toBeGreaterThan(256 * 1024);
  expect(await paste(page, hugeTsv)).toBe(true);
  await expect(status(page)).toContainText('256.0 KiB');
  await expect(homeOffers(page).getByRole('button')).toHaveCount(0);
  await expect(homeOffers(page).getByRole('listitem')).toContainText('256.0 KiB');

  // Tab-indented code over 16 KiB is not mistaken for a table.
  expect(await paste(page, '\tconst x = 1;\n'.repeat(1400))).toBe(true);
  await expect(status(page)).toContainText('No tool here recognizes that paste');

  // Wide first data row (> 16 KiB, no trailing newline) opens in place and converts cleanly.
  const wideTsv = 'id\tnote\n1\t' + 'a'.repeat(17_000);
  expect(await paste(page, wideTsv)).toBe(true);
  await expect(status(page)).toHaveText('Pasted text: Pasted table. Open it in the tool below; nothing runs until you run it there.');
  await homeOffers(page).getByRole('button', { name: 'Open in Paste to Table' }).click();
  await expect(workbench.getByLabel('Pasted table', { exact: true })).toHaveValue(wideTsv);
  await workbench.getByRole('button', { name: 'Convert table' }).click();
  await expect(workbench.locator('[data-field="output"]')).toContainText('id,note');
  await page.getByRole('button', { name: 'Close' }).first().click();

  // Wide over-limit row (> 256 KiB) still shows the 256.0 KiB limit guidance.
  const wideHugeTsv = 'id\tnote\n1\t' + 'a'.repeat(267_000);
  expect(await paste(page, wideHugeTsv)).toBe(true);
  await expect(status(page)).toContainText('256.0 KiB');
  await expect(homeOffers(page).getByRole('listitem')).toContainText('256.0 KiB');

  // Share links copied from Home's in-place DAT-20 point to /tools/paste-to-table/ and restore in a fresh tab.
  // Firefox and WebKit reject Playwright's clipboard-read/write permissions; intercept writeText there so the full URL and tab checks still run.
  if (browserName === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  } else {
    await page.evaluate(() => {
      const store = { text: '' };
      (window as unknown as { __copiedText?: { text: string } }).__copiedText = store;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            store.text = value;
          },
          readText: async () => store.text,
        },
      });
    });
  }
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const smallTsv = 'id\tname\n1\tAbby\n2\tEve';
  expect(await paste(page, smallTsv)).toBe(true);
  await homeOffers(page).getByRole('button', { name: 'Open in Paste to Table' }).click();
  await expect(workbench.getByLabel('Pasted table', { exact: true })).toHaveValue(smallTsv);
  await workbench.getByLabel('Output format').selectOption('markdown');

  await workbench.getByRole('button', { name: 'Copy share link' }).click();
  await expect(workbench.locator('.toast-status')).toContainText(/Copied|Link copied/);
  const settingsOnlyUrl = await readClipboard();
  expect(new URL(settingsOnlyUrl).pathname).toBe('/tools/paste-to-table/');
  expect(new URL(settingsOnlyUrl).hash).toMatch(/^#state=/);
  const settingsTab = await context.newPage();
  await settingsTab.goto(settingsOnlyUrl, { waitUntil: 'networkidle' });
  await expect(settingsTab.getByLabel('Output format')).toHaveValue('markdown');
  await expect(settingsTab.getByLabel('Pasted table', { exact: true })).not.toHaveValue(smallTsv);
  await settingsTab.close();

  await workbench.getByLabel('Include input in link').check();
  await workbench.getByRole('button', { name: 'Copy share link' }).click();
  await expect(workbench.locator('.toast-status')).toContainText(/Copied|Link copied/);
  const withInputUrl = await readClipboard();
  expect(new URL(withInputUrl).pathname).toBe('/tools/paste-to-table/');
  const inputTab = await context.newPage();
  await inputTab.goto(withInputUrl, { waitUntil: 'networkidle' });
  await expect(inputTab.getByLabel('Output format')).toHaveValue('markdown');
  await expect(inputTab.getByLabel('Pasted table', { exact: true })).toHaveValue(smallTsv);
  await inputTab.close();
  await page.getByRole('button', { name: 'Close' }).first().click();

  // Quick-Open tells the user where a > 16 KiB TSV paste can be opened.
  await page.goto('/about/', { waitUntil: 'networkidle' });
  await openQuickOpen(page);
  expect(await paste(page, bigTsv, '#quick-open-input')).toBe(true);
  await expect(page.locator('#quick-open-status')).toContainText('paste it on the home page');
  await expect(page.getByRole('list', { name: 'Tools that can open this paste' }).getByRole('link', { name: 'Open Paste to Table' })).toHaveAttribute(
    'href',
    '/tools/paste-to-table/',
  );

  // Quick-Open still transfers small TSV pastes via bounded sessionStorage handoff to Paste to Table.
  expect(await paste(page, smallTsv, '#quick-open-input')).toBe(true);
  await page.getByRole('list', { name: 'Tools that can open this paste' }).getByRole('button', { name: 'Open in Paste to Table' }).click();
  await page.waitForURL('**/tools/paste-to-table/');
  await expect(page.getByLabel('Pasted table', { exact: true })).toHaveValue(smallTsv);
  expect(await pending(page)).toBeNull();
  await expect(page.getByRole('status').filter({ hasText: 'Pasted table loaded.' })).toBeVisible();

  // Quick-Open also transfers a small TSV whose first cell has a quoted line break (fallback scanner path).
  const multilineFirstCell = '"a\nb"\tc\n1\t2\n';
  await page.goto('/about/', { waitUntil: 'networkidle' });
  await openQuickOpen(page);
  expect(await paste(page, multilineFirstCell, '#quick-open-input')).toBe(true);
  await page.getByRole('list', { name: 'Tools that can open this paste' }).getByRole('button', { name: 'Open in Paste to Table' }).click();
  await page.waitForURL('**/tools/paste-to-table/');
  await expect(page.getByLabel('Pasted table', { exact: true })).toHaveValue(multilineFirstCell);
  expect(await pending(page)).toBeNull();
  await expect(page.getByRole('status').filter({ hasText: 'Pasted table loaded.' })).toBeVisible();
  expect(await cspViolations(page)).toEqual([]);
});
