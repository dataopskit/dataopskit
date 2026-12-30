/**
 * SWE-08 API response and pagination inspector (#177): pasted and opened responses only, live
 * results in a worker, corrections to the path and key, exports and the hand-off to DAT-05.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { settleFrames } from './harness/open-tool.ts';
import { cspViolations, downloadFrom, dropFile, expectCleanNetwork, watch } from './data-studio.ts';

const path = '/tools/api-response-inspector/';
const fixture = (name: string) => readFileSync(new URL(`../../packages/tools/SWE-08/fixtures/${name}`, import.meta.url));
const box = (page: Page) => page.getByLabel('API responses', { exact: true });
const field = (page: Page, name: string) => page.locator(`[data-field="${name}"]`);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const row = (page: Page, n: number) => page.getByRole('region', { name: 'Pages table' }).locator(`[data-page="${n}"]`);

test('SWE-08 checks pages with zero input-carrying requests, and renders them as text @smoke', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  await page.goto(path, { waitUntil: 'networkidle' });
  // The page opens with the sample's result.
  await expect(field(page, 'summary')).toHaveText('3 pages, 6 records. Found 1 cursor loop, 1 duplicate key, 2 changed fields.');
  network.inputStarted();

  // URLs in a response are shown, never requested or linked.
  const next = 'https://private-host.example/v1/orders?token=PRIVATE_TOKEN';
  await box(page).fill(`{"items":[{"id":"<img src=x onerror=alert(1)>PRIVATE_ID"}],"next":"${next}"}\n{"items":[{"id":"b"}],"next":"${next}"}`);
  await button(page, 'Inspect responses').click();
  await expect(row(page, 1)).toContainText(next);
  await expect(row(page, 2)).toContainText('Loop: same next page as page 1');
  await expect(field(page, 'ndjson')).toContainText('<img src=x onerror=alert(1)>PRIVATE_ID');
  await expect(page.locator('.swe08 img')).toHaveCount(0);
  await expect(page.locator('.swe08 a[href*="private-host"]')).toHaveCount(0);

  await page.locator('input[type=file]').setInputFiles([
    { name: 'PRIVATE_FILE-10.json', mimeType: 'application/json', buffer: Buffer.from('{"items":[{"id":3}],"next":null}') },
    { name: 'PRIVATE_FILE-2.json', mimeType: 'application/json', buffer: Buffer.from('{"items":[{"id":2}],"next":"/p3"}') },
  ]);
  await expect(row(page, 1)).toContainText('PRIVATE_FILE-2.json');
  await expect(row(page, 2)).toContainText('PRIVATE_FILE-10.json');
  expect((await downloadFrom(page, 'NDJSON')).text).toBe('{"id":2}\n{"id":3}\n');

  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_TOKEN', 'private-host', 'PRIVATE_ID', 'PRIVATE_FILE']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
  // No field that could take a URL to fetch, and nothing to share.
  await expect(page.locator('.swe08 input:not([type=file])')).toHaveCount(0);
  await expect(button(page, 'Copy share link')).toHaveCount(0);
});

test('SWE-08 reports errors: an alert on request, and politely under the field while typing', async ({ page }) => {
  await page.goto(path);
  await expect(field(page, 'summary')).toBeVisible();
  // A live run keeps the last valid result, marked, with its output locked.
  await box(page).fill('{"items": [{"id": 1}]}\n{"items": [');
  await expect(field(page, 'field-error')).toContainText('Page 2 is not valid JSON at line 2, column 12: the text ends too early. INVALID_JSON');
  await expect(field(page, 'stale-notice')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  for (const name of ['Download NDJSON', 'Copy NDJSON', 'Send to JSON Flattener']) await expect(button(page, name)).toBeDisabled();

  await box(page).press('ControlOrMeta+Enter');
  await expect(page.getByRole('alert')).toContainText('INVALID_JSON');
  await expect(field(page, 'summary')).toHaveCount(0);
  await expect(box(page)).toBeFocused();

  await button(page, 'Clear').click();
  await expect(box(page)).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await button(page, 'Inspect responses').click();
  await expect(page.getByRole('alert')).toContainText('EMPTY_INPUT');

  await page.locator('input[type=file]').setInputFiles({ name: 'latin.json', mimeType: 'application/json', buffer: Buffer.from([0x22, 0xe9, 0x22]) });
  await expect(page.getByRole('alert')).toContainText('latin.json could not be read as UTF-8 text. FILE_UNREADABLE');
  await box(page).fill('{"items":[{"id":1}]}');
  await expect(field(page, 'records')).toHaveText('1');
});

test('SWE-08 clears the result when the box is emptied', async ({ page }) => {
  await page.goto(path, { waitUntil: 'networkidle' });
  await expect(field(page, 'summary')).toBeVisible();
  const text = await box(page).inputValue();
  await box(page).fill('');
  await expect(field(page, 'summary')).toHaveCount(0);
  await expect(button(page, 'Copy NDJSON').and(page.locator(':enabled'))).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await box(page).fill(text);
  await expect(field(page, 'summary')).toHaveText('3 pages, 6 records. Found 1 cursor loop, 1 duplicate key, 2 changed fields.');
});

test('SWE-08 lets the records path and key be corrected', async ({ page }) => {
  await page.goto(path);
  await button(page, 'Try a GraphQL sample').click();
  const records = page.getByLabel('Records path');
  const key = page.getByLabel('Key for duplicates');
  await expect(records).toHaveValue('data.orders.edges[].node');
  await expect(field(page, 'paging')).toContainText('GraphQL connection in data.orders.pageInfo.endCursor');
  await expect(row(page, 2)).toContainText('None: the end');

  await key.selectOption('currency');
  await expect(field(page, 'duplicates')).toHaveText('1');
  await expect(page.getByRole('region', { name: 'Duplicates table' })).toContainText('"EUR"');
  // A new path detects its own key again.
  await records.selectOption('data.orders.edges');
  await expect(key).toHaveValue('node.id');

  await records.selectOption({ label: 'Another path…' });
  const typed = page.getByLabel('Path to the records');
  await typed.fill('data.orders.edges[].nope');
  await typed.press('Enter');
  await expect(page.locator('[data-code="PATH_NOT_FOUND"]')).toContainText('Nothing is at “data.orders.edges[].nope” on any page.');
  // Choosing a key keeps the path on screen, not the one that was not found.
  await key.selectOption('currency');
  await expect(key).toHaveValue('currency');
  await expect(page.locator('[data-code="PATH_NOT_FOUND"]')).toHaveCount(0);
  await records.selectOption({ label: 'Another path…' });
  await typed.fill('data.orders.edges[].cursor');
  await button(page, 'Use this path').click();
  await expect(records).toHaveValue('data.orders.edges[].cursor');
  await expect(field(page, 'ndjson')).toHaveText('"b3JkZXI6MQ=="\n"b3JkZXI6Mg=="\n"b3JkZXI6Mw=="');
});

test('SWE-08 reads dropped curl output and waits for Inspect above 64 KiB', async ({ page }) => {
  await page.goto(path);
  await expect(field(page, 'summary')).toBeVisible();
  await dropFile(page, '.swe08-drop', 'curl.txt', fixture('link-header.txt'), 'text/plain');
  await expect(field(page, 'paging')).toContainText('Link header');
  await expect(row(page, 1)).toContainText('https://api.example.com/repos?page=2&q=a,b');
  await expect(row(page, 1)).toContainText('HTTP 200');

  await expect(button(page, 'Send to JSON Flattener')).toBeDisabled();
  await expect(page.locator('.file-picker-selection')).toContainText('curl.txt');
  await box(page).fill('{"items":[{"id":1}]}');
  await expect(field(page, 'records')).toHaveText('1');
  await expect(button(page, 'Send to JSON Flattener')).toBeDisabled();
  await expect(page.getByText(/To send new text, select Clear/)).toBeVisible();
  await button(page, 'Clear').click();
  const items = Array.from({ length: 2_000 }, (_, id) => ({ id, name: 'x'.repeat(40) }));
  await box(page).fill(JSON.stringify({ items }));
  await expect(page.getByText('Over 64 KiB, it runs only when you select Inspect responses.')).toBeVisible();
  await expect(field(page, 'summary')).toHaveCount(0);
  await button(page, 'Inspect responses').click();
  await expect(field(page, 'records')).toHaveText('2,000');
  // 64 KiB is measured in bytes: 40,000 characters that take two bytes each are over it.
  await box(page).fill(JSON.stringify({ items: [{ id: 1, name: 'é'.repeat(40_000) }] }));
  await expect(page.getByText('Over 64 KiB, it runs only when you select Inspect responses.')).toBeVisible();
  await expect(field(page, 'summary')).toHaveCount(0);
  await box(page).fill(JSON.stringify({ items }));
  await button(page, 'Inspect responses').click();
  await expect(field(page, 'records')).toHaveText('2,000');
  // Too large for the 16 KiB hand-off: it says what to do, and stays on the page.
  await button(page, 'Send to JSON Flattener').click();
  await expect(page.locator('.swe08 .toast-status')).toContainText('over 16 KiB');
  expect(new URL(page.url()).pathname).toBe(path);
});

test('SWE-08 sends its combined records to JSON Flattener, which fills in once and runs on request', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  await page.goto(path, { waitUntil: 'networkidle' });
  await expect(field(page, 'summary')).toBeVisible();
  await button(page, 'Send to JSON Flattener').click();
  await page.waitForURL('**/tools/json-flattener/');
  expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');
  expect(await page.evaluate(() => sessionStorage.getItem('dok:handoff'))).toBeNull();
  await expect(page.locator('.toast-status')).toHaveText('Filled in with 6 combined records from API Response and Pagination Inspector. Select Flatten to start.');
  await expect(page.getByLabel('JSON or NDJSON', { exact: true })).toHaveValue(/^\{"id":5001,.*"amount":42\.50/);
  await expect(page.getByRole('region', { name: 'Flattened rows' })).toHaveCount(0);
  await button(page, 'Flatten').click();
  await expect(page.locator('.result-panel').getByText('6 rows × 6 columns', { exact: true })).toBeVisible();
  // One-time: a reload starts empty.
  await page.reload();
  await expect(page.getByLabel('JSON or NDJSON', { exact: true })).toHaveValue('');
  await expectCleanNetwork(request, baseURL, network, ['5001', 'c_5003', 'JUNE']);
  expect(await cspViolations(page)).toEqual([]);
});

test('SWE-08 downloads NDJSON that Schema to DDL opens', async ({ page }) => {
  await page.goto(path);
  await button(page, 'Try a GraphQL sample').click();
  await expect(field(page, 'paging')).toContainText('GraphQL');
  const file = await downloadFrom(page, 'NDJSON');
  expect(file.fileName).toBe('combined-records.ndjson');
  await page.getByRole('link', { name: 'Schema to DDL', exact: true }).first().click();
  await page.waitForURL('**/tools/schema-to-ddl/');
  await dropFile(page, '.studio-dropzone', file.fileName, file.bytes);
  await expect(page.locator('.studio-ddl textarea')).toHaveValue(/CREATE TABLE combined_records[\s\S]*currency/i, { timeout: 30_000 });
});

test('SWE-08 wraps long names, cursors and fields at 320 px (#148)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(path);
  const long = 'a'.repeat(70);
  const body = (id: number, extra: object) => JSON.stringify({ [long]: { items: [{ id, ...extra }] }, next_cursor: 'c'.repeat(400) });
  await page.locator('input[type=file]').setInputFiles([
    { name: `${long}1.json`, mimeType: 'application/json', buffer: Buffer.from(body(1, { [long]: 1 })) },
    { name: `${long}2.json`, mimeType: 'application/json', buffer: Buffer.from(body(1, { [long]: 'x' })) },
  ]);
  await expect(page.getByRole('region', { name: 'Changed fields table' })).toContainText(long);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

test('SWE-08 hides Result ready while a replacement file is being read, then announces the new result (#220)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(path, { waitUntil: 'networkidle' });
  const sample = button(page, 'Try a REST sample');
  await sample.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await sample.click();
  const cue = page.locator('[data-field="result-cue"]');
  await expect(cue).toBeVisible();

  // Delay File.prototype.arrayBuffer so the read stays in flight long enough to verify the old cue is gone.
  await page.evaluate(() => {
    const orig = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function (...args) {
      return new Promise((resolve, reject) => {
        setTimeout(() => orig.apply(this, args).then(resolve, reject), 600);
      });
    };
  });
  await page.locator('input[type=file]').setInputFiles({
    name: 'replacement.json',
    mimeType: 'application/json',
    buffer: Buffer.from('[{"x":1}]'),
  });
  // During the 600 ms read (before replace() starts), the old cue must already be dismissed.
  await expect(cue).toHaveCount(0, { timeout: 250 });
  // Once the replacement finishes, the cue returns for the new result (1 page, 1 record).
  await expect(cue).toBeVisible({ timeout: 10_000 });
  await cue.getByRole('button', { name: 'View result', exact: true }).click();
  await expect(field(page, 'summary')).toContainText('1 page, 1 record');
});

test('SWE-08 still shows Result ready after a manual run interrupts an in-flight file read (#220)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(path, { waitUntil: 'networkidle' });
  const sample = button(page, 'Try a REST sample');
  await sample.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await sample.click();
  const cue = page.locator('[data-field="result-cue"]');
  await expect(cue).toBeVisible();

  // Hold File.prototype.arrayBuffer open until we explicitly release it after interrupting with a sample run.
  await page.evaluate(() => {
    const orig = File.prototype.arrayBuffer;
    const w = window as unknown as { __releaseRead?: () => Promise<ArrayBuffer> };
    File.prototype.arrayBuffer = function (...args) {
      return new Promise((resolve, reject) => {
        w.__releaseRead = () => {
          const p = orig.apply(this, args);
          p.then(resolve, reject);
          return p;
        };
      });
    };
  });
  await page.locator('input[type=file]').setInputFiles({
    name: 'slow.json',
    mimeType: 'application/json',
    buffer: Buffer.from('[{"x":1}]'),
  });
  await expect(cue).toHaveCount(0, { timeout: 250 });

  // Interrupt the in-flight read with Try a GraphQL sample.
  await button(page, 'Try a GraphQL sample').click();
  await expect(cue).toBeVisible();
  // Release the superseded read and wait for its promise + effects to settle, then confirm the cue still appears.
  await page.evaluate(() => (window as unknown as { __releaseRead?: () => Promise<ArrayBuffer> }).__releaseRead?.());
  await settleFrames(page);
  await sample.click();
  await expect(cue).toBeVisible();
});

type WorkerWindow = Window & { __workers: { worker: Worker; ended: boolean }[] };

/** Logs the inspector workers the page starts, and whether the page has ended each one. */
async function recordWorkers(page: Page) {
  await page.addInitScript(() => {
    const log: WorkerWindow['__workers'] = ((window as unknown as WorkerWindow).__workers = []);
    const Real = window.Worker;
    window.Worker = class extends Real {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        log.push({ worker: this, ended: false });
      }
      override terminate() {
        for (const entry of log) if (entry.worker === this) entry.ended = true;
        super.terminate();
      }
    };
  });
}
const workersEnded = (page: Page) => page.evaluate(() => (window as unknown as WorkerWindow).__workers.map((w) => w.ended));

/** Makes the real worker take `ms` longer to inspect the GraphQL sample with `currency` as the key. */
async function slowCurrencyKey(page: Page, ms: number) {
  await page.route(/\/_astro\/worker-[^/]+\.js$/, async (route) => {
    const response = await route.fetch();
    // Inspecting ends by encoding the records, so this delays the work itself.
    const slow = `{
      let slow = false;
      self.addEventListener('message', ({ data }) => { slow = data.options?.key === 'currency' && data.input.text.includes('orders'); });
      const encode = TextEncoder.prototype.encode;
      TextEncoder.prototype.encode = function (text) { if (slow) for (const t = Date.now(); Date.now() - t < ${ms};); return encode.call(this, text); };
    }\n`;
    await route.fulfill({ response, body: slow + (await response.text()) });
  });
}

test('SWE-08 starts newer work at once instead of behind work it replaces', async ({ page }) => {
  await recordWorkers(page);
  await slowCurrencyKey(page, 12_000);
  await page.goto(path);
  await expect(field(page, 'summary')).toBeVisible();
  const key = page.getByLabel('Key for duplicates');
  const updating = page.locator('.swe08 .result-panel[data-live="updating"]');

  // Another key while the first one is still being checked.
  await button(page, 'Try a GraphQL sample').click();
  await expect(key).toHaveValue('id');
  await key.selectOption('currency');
  await expect(updating).toBeVisible();
  await key.selectOption('');
  await expect(key).toHaveValue('', { timeout: 3_000 });
  expect(await workersEnded(page)).toEqual([true, false]);

  // A sample, then an edit.
  await key.selectOption('currency');
  await expect(updating).toBeVisible();
  await button(page, 'Try a REST sample').click();
  await expect(field(page, 'records')).toHaveText('6', { timeout: 3_000 });
  await button(page, 'Try a GraphQL sample').click();
  await expect(key).toHaveValue('id');
  await key.selectOption('currency');
  await expect(updating).toBeVisible();
  await box(page).fill('{"items":[{"id":1}]}');
  await expect(field(page, 'records')).toHaveText('1', { timeout: 3_000 });
  expect(await workersEnded(page)).toEqual([true, true, true, false]);
});

test('SWE-08 keeps an idle worker through edits, Clear and files it cannot read', async ({ page }) => {
  await recordWorkers(page);
  await page.goto(path);
  await expect(field(page, 'summary')).toBeVisible();
  await box(page).fill('{"items":[{"id":1}]}');
  await expect(field(page, 'records')).toHaveText('1');
  await page.locator('input[type=file]').setInputFiles({ name: 'latin.json', mimeType: 'application/json', buffer: Buffer.from([0x22, 0xe9, 0x22]) });
  await expect(page.getByRole('alert')).toContainText('FILE_UNREADABLE');
  await button(page, 'Clear').click();
  await button(page, 'Try a REST sample').click();
  await expect(field(page, 'records')).toHaveText('6');
  expect(await workersEnded(page)).toEqual([false]);
});

test('SWE-08 counts its 8 seconds from when the work starts, not while the worker loads', async ({ page }) => {
  await recordWorkers(page);
  await page.clock.install();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/_astro\/worker-[^/]+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(path);
  await expect(page.getByText('Reading the responses…')).toBeVisible();
  // The worker is still downloading after 10 seconds.
  await page.clock.runFor(10_000);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('Reading the responses…')).toBeVisible();
  release();
  await expect(field(page, 'summary')).toBeVisible();
  expect(await workersEnded(page)).toEqual([false]);
});

test('SWE-08 stops work after 8 seconds, and the next run works', async ({ page }) => {
  await recordWorkers(page);
  await slowCurrencyKey(page, 60_000);
  await page.clock.install();
  await page.goto(path);
  await expect(field(page, 'summary')).toBeVisible();
  await button(page, 'Try a GraphQL sample').click();
  const key = page.getByLabel('Key for duplicates');
  await expect(key).toHaveValue('id');
  await key.selectOption('currency');
  await expect(page.locator('.swe08 .result-panel[data-live="updating"]')).toBeVisible();
  await page.clock.runFor(9_000);
  await expect(page.getByRole('alert')).toContainText('Stopped after 8 seconds. Use fewer pages. TIME_LIMIT');
  expect(await workersEnded(page)).toEqual([true]);
  await button(page, 'Try a REST sample').click();
  await expect(field(page, 'records')).toHaveText('6');
  expect(await workersEnded(page)).toEqual([true, false]);
});

test('SWE-08 says when its worker never starts', async ({ page }) => {
  await page.clock.install();
  await page.route(/\/_astro\/worker-[^/]+\.js$/, () => {}); // never answered
  await page.goto(path);
  await expect(page.getByText('Reading the responses…')).toBeVisible();
  await page.clock.runFor(61_000);
  await expect(page.getByRole('alert')).toContainText('The local worker did not start. Check your connection, then try again. WORKER_FAILED');
  await page.unroute(/\/_astro\/worker-[^/]+\.js$/);
  await button(page, 'Try a REST sample').click();
  await expect(field(page, 'records')).toHaveText('6');
});

test('SWE-08 says at once when an answer from its worker cannot be read, and recovers', async ({ page }) => {
  await recordWorkers(page);
  await slowCurrencyKey(page, 12_000);
  await page.goto(path);
  // Before the first run ends, the next sample would replace its worker and add a second one.
  await expect(field(page, 'summary')).toBeVisible();
  await button(page, 'Try a GraphQL sample').click();
  const key = page.getByLabel('Key for duplicates');
  await expect(key).toHaveValue('id');
  await key.selectOption('currency');
  await expect(page.locator('.swe08 .result-panel[data-live="updating"]')).toBeVisible();
  // Browsers send this event instead of a message they can't decode; no input is known to cause it.
  await page.evaluate(() => void (window as unknown as WorkerWindow).__workers.at(-1)!.worker.dispatchEvent(new MessageEvent('messageerror')));
  await expect(page.getByRole('alert')).toContainText('WORKER_FAILED', { timeout: 3_000 });
  expect(await workersEnded(page)).toEqual([true]);
  await button(page, 'Try a REST sample').click();
  await expect(field(page, 'records')).toHaveText('6');
});
