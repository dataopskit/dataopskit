import { expect, test } from '@playwright/test';
import { chooseFile, chooseSizedFile, cspViolations, dropFile, expectCleanNetwork, watch } from './data-studio.ts';
import { settleFrames } from './harness/open-tool.ts';

const PAGE = '/tools/parquet-csv-json-viewer/';

/** A CSV of about `bytes` bytes with a sentinel in every label, so the network audit can look for it. */
function csvOfSize(bytes: number): { buffer: Buffer; records: number } {
  const lines = ['id,amount,day,label'];
  let size = lines[0]!.length + 1;
  while (size < bytes) {
    const i = lines.length;
    const line = `${i},${i % 1000}.${String(i % 100).padStart(2, '0')},2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')},"PRIVATE_SCAN ${i % 97}, row"`;
    lines.push(line);
    size += line.length + 1;
  }
  return { buffer: Buffer.from(`${lines.join('\n')}\n`), records: lines.length - 1 };
}

const engineRequests = (w: { requests: Array<{ url: string }> }) => w.requests.filter((r) => new URL(r.url).pathname.startsWith('/duckdb/'));
const scanWorkerRequests = (w: { requests: Array<{ url: string }> }) => w.requests.filter((r) => /\/_astro\/scan\.worker-[\w-]+\.js$/.test(new URL(r.url).pathname));

test.describe('DAT-03 pre-import scan (issue #89)', () => {
  test('refuses empty, oversized and unsupported files before the engine starts', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();
    const status = page.locator('.studio-status');
    const alert = page.locator('.diagnostic-list[role="alert"]');

    await chooseFile(page, 'PRIVATE_EMPTY.csv', Buffer.alloc(0), 'text/csv');
    await expect(status).toContainText('Could not open PRIVATE_EMPTY.csv. No file is active.');
    await expect(alert).toContainText('INVALID_FORMAT');

    await chooseFile(page, 'PRIVATE_BOOK.xlsx', Buffer.from('PK\x03\x04 not a workbook'));
    await expect(status).toContainText('Could not open PRIVATE_BOOK.xlsx.');
    await expect(alert).toContainText('READER_UNAVAILABLE');

    await dropFile(page, '.studio-dropzone', 'PRIVATE_DATA.csv.gz', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]));
    await expect(status).toContainText('Could not open PRIVATE_DATA.csv.gz.');
    await expect(alert).toContainText('Compressed files are not supported.');

    await chooseFile(page, 'PRIVATE_FAKE.parquet', Buffer.from('id,name\n1,a\n'));
    await expect(status).toContainText('Could not open PRIVATE_FAKE.parquet.');
    await expect(alert).toContainText('no PAR1 header');

    await chooseFile(page, 'PRIVATE_RAGGED.csv', Buffer.from('a,b\n1,2\n3\n'), 'text/csv');
    await expect(status).toContainText('Could not open PRIVATE_RAGGED.csv.');
    await expect(alert).toContainText('RAGGED_ROW');

    await chooseFile(page, 'PRIVATE_EMPTY.json', Buffer.alloc(0), 'application/json');
    await expect(status).toContainText('Could not open PRIVATE_EMPTY.json.');
    await expect(alert).toContainText('INVALID_FORMAT');

    await chooseSizedFile(page, '.studio-file-input', 'PRIVATE_HUGE.csv', 256 * 1024 * 1024 + 1, { head: 'a,b\n' });
    await expect(status).toContainText('Could not open PRIVATE_HUGE.csv.');
    await expect(alert).toContainText('FILE_LIMIT');

    // None of them started the engine; the CSV and JSON ones were checked in the scan worker.
    expect(engineRequests(w)).toEqual([]);
    expect(scanWorkerRequests(w).length).toBeGreaterThan(0);

    // A good file still starts it.
    await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
    await expect(status).toContainText('orders.csv: 6 records, 7 columns.');
    expect(engineRequests(w).length).toBeGreaterThan(0);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_EMPTY', 'PRIVATE_BOOK', 'PRIVATE_DATA', 'PRIVATE_FAKE', 'PRIVATE_RAGGED', 'PRIVATE_HUGE']);
  });

  test('scans a few-MiB CSV in a same-origin worker with no CSP violation or request carrying input', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const { buffer, records } = csvOfSize(4 * 1024 * 1024);
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();

    await chooseFile(page, 'PRIVATE_SCAN_BIG.csv', buffer, 'text/csv');
    await expect(page.locator('.studio-status')).toContainText(`PRIVATE_SCAN_BIG.csv: ${records.toLocaleString('en-US')} records, 4 columns.`, {
      timeout: 60_000,
    });
    await expect(page.getByLabel('Type of amount')).toHaveValue('DECIMAL(5,2)');
    await expect(page.getByLabel('Type of day')).toHaveValue('DATE');

    // A delimiter change scans the same bytes again (the worker got a copy, not the page's buffer).
    await page.getByLabel('Delimiter').selectOption(',');
    await expect(page.locator('.studio-status')).toContainText(`PRIVATE_SCAN_BIG.csv: ${records.toLocaleString('en-US')} records`);
    // And so does a type override.
    await page.getByLabel('Type of amount').selectOption('VARCHAR');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="TYPE_OVERRIDE"]') })).toBeVisible();

    const workers = scanWorkerRequests(w);
    expect(workers.length).toBeGreaterThan(0);
    for (const r of workers) expect(new URL(r.url).origin).toBe(new URL(baseURL!).origin);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SCAN', 'PRIVATE_SCAN_BIG']);
  });

  test('a file picked while a large one is being checked replaces it', async ({ page }) => {
    const { buffer } = csvOfSize(8 * 1024 * 1024);
    await page.addInitScript(() => {
      const Original = window.Worker;
      const tracked: { done: boolean }[] = [];
      (window as unknown as { __scanWorkers: typeof tracked }).__scanWorkers = tracked;
      window.Worker = class extends Original {
        constructor(url: string | URL, opts?: WorkerOptions) {
          super(url, opts);
          if (String(url).includes('scan.worker')) {
            const entry = { done: false };
            tracked.push(entry);
            const origTerminate = this.terminate.bind(this);
            this.terminate = () => {
              entry.done = true;
              origTerminate();
            };
            this.addEventListener('message', () => { entry.done = true; });
            this.addEventListener('error', () => { entry.done = true; });
          }
        }
      };
    });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'slow.csv', buffer, 'text/csv');
    await chooseFile(page, 'fast.csv', Buffer.from('x;y\n1;2\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('fast.csv: 1 record, 2 columns.');
    // Wait for the registered superseded scan worker to terminate or reply, then verify it never replaces fast.csv.
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const workers = (window as unknown as { __scanWorkers: { done: boolean }[] }).__scanWorkers;
            return workers.length > 0 && workers.every((w) => w.done);
          }),
        { timeout: 15_000 },
      )
      .toBe(true);
    await settleFrames(page);
    await expect(page.locator('.studio-status')).toContainText('fast.csv: 1 record, 2 columns.');
    await expect(page.locator('.studio-panel:not([hidden])')).not.toContainText('slow.csv');
  });
});
