import { expect, test, type Page } from '@playwright/test';
import { trackCsp, cspViolations, watch, dropFile, expectCleanNetwork } from './data-studio.ts';
import { DUCKDB_WASM_PATH } from '../../packages/engines/src/duckdb/pins.ts';
test('DAT-24 checks history locally', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  w.inputStarted();
  await page.getByRole('button', { name: 'Try a sample' }).click();
  const result = page.locator('.dat24-results');
  await expect(result).toBeVisible({ timeout: 20000 });
  for (const msg of [
    'Overlap: 2',
    'Gap: 1',
    'Multiple current: 1',
    'No current: 1',
    'Inverted or empty: 1',
    'Mixed markers across the file',
    '3 of 4 keys affected',
  ])
    await expect(result).toContainText(msg);
  await page.getByText('DuckDB SQL for all checks').click();
  await expect(page.getByRole('button', { name: 'Copy DuckDB SQL' })).toBeVisible();
  await dropFile(page, '.dat24 .file-picker', 'PRIVATE_FILE.csv',
    Buffer.from('id,valid_from,valid_to\nPRIVATE_KEY,2025-01-01,2025-02-01\nPRIVATE_KEY,2025-02-01,\n'), 'text/csv');
  const run = page.getByRole('button', { name: 'Check history' });
  await expect(page.locator('.dat24')).toContainText('PRIVATE_FILE.csv');
  await run.click();
  await expect(result).toContainText('0 flagged');
  await page.getByLabel('Window convention').selectOption('true');
  await run.click();
  await expect(result).toContainText('Overlap: 1');
  await page.getByLabel('Valid to', { exact: true }).selectOption('id');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('distinct');
  await expectCleanNetwork(request, baseURL, w, ['PRIVATE_KEY', 'PRIVATE_FILE']);
});
test('DAT-24 keeps each key checkbox beside its column name on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  // Firefox crashes measuring labels through a role locator. Check the group separately.
  const keys = page.locator('.dat24-keys');
  const choices = keys.locator('label');
  /** Names of the columns whose checkbox is not on the first line of its name, just left of it. */
  const parted = () =>
    choices.evaluateAll((labels) =>
      labels.flatMap((label) => {
        const box = label.querySelector('input')!.getBoundingClientRect();
        const text = document.createRange();
        const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
        text.selectNodeContents(walker.nextNode()!);
        const lines = [...text.getClientRects()].filter((r) => r.width > 1);
        const top = Math.min(...lines.map((r) => r.top));
        const bottom = Math.max(...lines.map((r) => r.bottom));
        const left = Math.min(...lines.map((r) => r.left));
        const middle = box.top + box.height / 2;
        const gap = left - box.right;
        return gap >= 0 && gap <= 16 && middle > top && middle < bottom ? [] : [label.textContent!.trim()];
      }),
    );
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

  await page.getByRole('button', { name: 'Try a sample' }).click();
  await expect(page.locator('.dat24-results')).toBeVisible({ timeout: 20_000 });
  await expect(keys).toHaveRole('group');
  await expect(keys).toHaveAccessibleName('Business key columns');
  await expect(choices).toHaveCount(4);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await parted(), `sample at ${width}px`).toEqual([]);
    expect(await fits(), `sample at ${width}px`).toBe(true);
  }

  const long = `customer_${'identifier_'.repeat(9)}key`;
  await dropFile(page, '.dat24 .file-picker', 'long.csv',
    Buffer.from(`id,${long},valid_from,valid_to\n1,2,2025-01-01,\n`), 'text/csv');
  await expect(choices).toHaveCount(4, { timeout: 15_000 });
  await expect(keys.getByLabel(long)).toBeVisible();
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await parted(), `long name at ${width}px`).toEqual([]);
    expect(await fits(), `long name at ${width}px`).toBe(true);
  }
});

test('DAT-24 normalizes timestamp offsets before comparing boundaries', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  await page.locator('input[type=file]').setInputFiles({
    name: 'offsets.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'id,valid_from,valid_to\nx,2025-01-01T00:00:00Z,2025-01-01T22:00:00-02:00\nx,2025-01-02T00:00:00Z,\n',
    ),
  });
  await page.getByRole('button', { name: 'Check history' }).click({ timeout: 25000 });
  await expect(page.locator('.dat24-results')).toContainText('0 flagged');
});
test('DAT-24 advances closed timestamps by exactly the selected tick', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const data = [
    'id,valid_from,valid_to',
    ...['58', '59', '59.999', '59.999999'].flatMap((ss, i) => [
      i + ',2025-01-01 00:00:00,2025-01-31 23:59:' + ss,
      i + ',2025-02-01 00:00:00,',
    ]),
  ].join('\n');
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'versions.csv', mimeType: 'text/csv', buffer: Buffer.from(data) });
  const mode = page.getByLabel('Window convention');
  await mode.selectOption('true', { timeout: 25000 });
  for (const [unit, count] of [
    ['second', 1],
    ['millisecond', 2],
    ['microsecond', 3],
  ] as const) {
    await page.getByLabel('Inclusive timestamp precision').selectOption(unit);
    await page.getByRole('button', { name: 'Check history' }).click();
    await expect(page.locator('.dat24-results')).toContainText('Gap: ' + count);
  }
  await mode.selectOption('false');
  await page.getByRole('button', { name: 'Check history' }).click();
  await expect(page.locator('.dat24-results')).toContainText('Gap: 4');
});
test('DAT-24 says that text holding only dates counts in days, instead of offering a timestamp precision', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const pick = (name: string, time: string) =>
    page.locator('input[type=file]').setInputFiles({
      name,
      mimeType: 'text/csv',
      // One unreadable date keeps both columns as text.
      buffer: Buffer.from(`id,valid_from,valid_to\na,2025-01-01${time},2025-01-31${time}\na,2025-02-01${time},\nb,unknown,unknown\n`),
    });
  const mode = page.getByLabel('Window convention');
  const precision = page.getByLabel('Inclusive timestamp precision');
  const days = page.getByText('These columns hold only dates, so consecutive dates are adjacent.');
  const check = page.getByRole('button', { name: 'Check history' });

  await pick('dates.csv', '');
  await mode.selectOption('true', { timeout: 25_000 });
  // Before the check, the page can't know yet, so it says when the choice counts.
  await expect(precision).toHaveAccessibleDescription('Only for values with a time. Dates count in days.');
  await check.click();
  await expect(days).toBeVisible();
  await expect(precision).toHaveCount(0);

  await pick('times.csv', ' 08:00:00');
  await mode.selectOption('true', { timeout: 25_000 });
  await check.click();
  await expect(page.locator('.dat24-results')).toContainText('Gap: 1');
  await expect(precision).toBeVisible();
  await expect(days).toHaveCount(0);
});
test("DAT-24 reads PostgreSQL's infinity dates as open ends", async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const result = page.locator('.dat24-results');
  await page.locator('input[type=file]').setInputFiles({
    name: 'postgres.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'id,valid_from,valid_to,is_current\n1,2024-01-01,2024-06-01,false\n1,2024-06-01,infinity,true\n2,2024-01-01,infinity,true\n',
    ),
  });
  await page.getByRole('button', { name: 'Check history' }).click({ timeout: 25000 });
  await expect(result).toContainText('0 flagged rows · 0 of 2 keys affected');
  await expect(result.getByRole('listitem')).toHaveCount(0);
  // A -infinity start draws from the left edge and an infinity end to the right edge.
  await page.locator('input[type=file]').setInputFiles({
    name: 'overlap.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('id,valid_from,valid_to\n3,-infinity,2024-03-01\n3,2024-02-01,infinity\n'),
  });
  await page.getByRole('button', { name: 'Check history' }).click({ timeout: 25000 });
  await expect(result).toContainText('Overlap: 1');
  const bars = result.locator('article svg rect');
  await expect(bars).toHaveCount(2);
  await expect(bars.first()).toHaveAttribute('x', '0');
  const second = await bars.nth(1).evaluate((r) => Number(r.getAttribute('x')) + Number(r.getAttribute('width')));
  expect(second).toBe(300);
  await expect(result.getByRole('cell', { name: 'infinity (open)' })).toBeVisible();
});

test('DAT-24 keeps keyboard focus on FilePicker button while loading a chosen file', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const pick = page.getByRole('button', { name: /Choose a file for History file/ });
  await pick.focus();
  // Pressed on the button, not with page.keyboard: a bare key can overtake Chrome's interception of
  // file choosers, and then no event comes (see home-drop.spec.ts).
  const waiting = page.waitForEvent('filechooser');
  await pick.press('Enter');
  await (await waiting).setFiles({
    name: 'focus-check.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('id,valid_from,valid_to\n1,2025-01-01,2025-02-01\n1,2025-02-01,\n'),
  });
  await expect(pick).not.toHaveAttribute('disabled');
  await expect(pick).toBeFocused();
  await expect(page.locator('.dat24')).toContainText('focus-check.csv', { timeout: 25000 });
  await expect(pick).toBeFocused();
});

type EngineLog = { ended: boolean; sent: string[] };
type EngineWindow = Window & { __engines: EngineLog[]; __stall?: boolean };

/**
 * Logs each engine worker the page starts: whether the page has ended it, and what it was sent.
 * While `__stall` is true a query never reaches the engine, so it looks busy until it is ended.
 */
async function recordEngines(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as EngineWindow;
    w.__engines = [];
    const Real = window.Worker;
    window.Worker = class extends Real {
      #log: EngineLog | null = null;
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!String(url).includes('/boot.worker')) return;
        this.#log = { ended: false, sent: [] };
        w.__engines.push(this.#log);
      }
      override postMessage(message: unknown, transfer?: unknown) {
        const { type, data } = (message ?? {}) as { type?: string; data?: unknown };
        const text = [type, ...(Array.isArray(data) ? data : [data]).filter((part) => typeof part === 'string')].join(' ');
        this.#log?.sent.push(text);
        if (this.#log && w.__stall && /QUERY/.test(text)) return;
        super.postMessage(message, transfer as Transferable[]);
      }
      override terminate() {
        if (this.#log) this.#log.ended = true;
        super.terminate();
      }
    };
  });
}
/** For each engine started so far: true once it has been ended. */
const enginesEnded = (page: Page) => page.evaluate(() => (window as unknown as EngineWindow).__engines.map((e) => e.ended));
const openHistory = (page: Page, name: string, text: string) =>
  page.locator('.dat24 input[type=file]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
const versions = (page: Page, count: number) => page.locator('.dat24').getByText(`${count} versions`, { exact: true });
const healthy = (key: string) => `id,valid_from,valid_to\n${key},2025-01-01,2025-02-01\n${key},2025-02-01,\n`;

test('DAT-24 opens the next file in the engine it already has, and drops the old table', async ({ page }) => {
  await recordEngines(page);
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  expect(await enginesEnded(page)).toEqual([]);
  const result = page.locator('.dat24-results');
  await page.getByRole('button', { name: 'Try a sample' }).click();
  await expect(result).toContainText('3 of 4 keys affected', { timeout: 20_000 });

  await openHistory(page, 'second.csv', healthy('OK'));
  await expect(versions(page, 2)).toBeVisible();
  await expect(result).toHaveCount(0);
  await page.getByRole('button', { name: 'Check history' }).click();
  await expect(result).toContainText('0 flagged rows · 0 of 1 keys affected');

  // A file that can't be opened leaves nothing of the last one, and the next file still opens.
  await openHistory(page, 'broken.csv', 'id,valid_from,valid_to\n1,2025-01-01\n');
  await expect(page.getByRole('alert')).toContainText('HISTORY_CHECK');
  await expect(versions(page, 2)).toHaveCount(0);
  await expect(page.locator('.dat24')).not.toContainText('second.csv');
  await expect(page.getByRole('button', { name: 'Check history' })).toBeDisabled();
  // Nor one that fails inside the engine.
  await openHistory(page, 'damaged.parquet', 'PAR1 not really Parquet PAR1');
  await expect(page.getByRole('alert')).toContainText('Reading the file failed');
  await openHistory(page, 'third.csv', `${healthy('A')}B,2025-01-01,2024-01-01\n`);
  await expect(versions(page, 3)).toBeVisible();
  await page.getByRole('button', { name: 'Check history' }).click();
  await expect(result).toContainText('Inverted or empty: 1');

  expect(await enginesEnded(page)).toEqual([false]);
  // Every file but the last was dropped, table and bytes: the sample, second.csv and damaged.parquet.
  const sent = await page.evaluate(() => (window as unknown as EngineWindow).__engines[0]!.sent);
  expect(sent.filter((text) => /DROP TABLE/.test(text))).toHaveLength(3);
  expect(sent.filter((text) => /^DROP_FILE /.test(text))).toHaveLength(3);
});

test('DAT-24 Cancel ends a running check at once, Clear leaves no engine, and the next file opens after each', async ({ page }) => {
  await recordEngines(page);
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const tool = page.locator('.dat24');
  const result = page.locator('.dat24-results');
  const check = page.getByRole('button', { name: 'Check history' });
  await openHistory(page, 'first.csv', healthy('A'));
  await expect(versions(page, 2)).toBeVisible({ timeout: 20_000 });

  await page.evaluate(() => void ((window as unknown as EngineWindow).__stall = true));
  await check.click();
  await expect(page.getByText('Checking versions…')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(await enginesEnded(page)).toEqual([true]);
  await expect(tool).not.toContainText('first.csv');
  await expect(versions(page, 2)).toHaveCount(0);
  await page.evaluate(() => void ((window as unknown as EngineWindow).__stall = false));

  await openHistory(page, 'second.csv', `${healthy('B')}C,2025-01-01,\n`);
  await expect(versions(page, 3)).toBeVisible({ timeout: 20_000 });
  await check.click();
  await expect(result).toContainText('0 of 2 keys affected');

  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  // Ending the worker frees its memory, with every table and file in it.
  expect(await enginesEnded(page)).toEqual([true, true]);
  await expect(tool).not.toContainText('second.csv');
  await expect(result).toHaveCount(0);
  await expect(check).toBeDisabled();

  await openHistory(page, 'third.csv', healthy('D'));
  await expect(versions(page, 2)).toBeVisible({ timeout: 20_000 });
  await check.click();
  await expect(result).toContainText('0 of 1 keys affected');
  expect(await enginesEnded(page)).toEqual([true, true, false]);
});

test('DAT-24 shows the first engine download, which Cancel stops', async ({ page, context }) => {
  await recordEngines(page);
  await trackCsp(page);
  // Hold the engine file, as a slow connection would.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await context.route(`**${DUCKDB_WASM_PATH}`, async (route) => {
    await held;
    await route.continue().catch(() => undefined); // the cancelled request is gone by now
  });
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  const bar = page.getByRole('progressbar', { name: 'Query engine download' });
  const message = page.getByText('Downloading the local query engine (about 6 MB)…');
  await expect(bar).toHaveCount(0);
  await openHistory(page, 'first.csv', healthy('A'));
  await expect(message).toBeVisible();
  await expect(bar).toBeVisible();

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(bar).toHaveCount(0);
  await expect(message).toHaveCount(0);
  expect(await enginesEnded(page)).toEqual([true]);

  await openHistory(page, 'second.csv', healthy('B'));
  await expect(bar).toBeVisible();
  release();
  await expect(versions(page, 2)).toBeVisible({ timeout: 20_000 });
  await expect(bar).toHaveCount(0);
  await expect(message).toHaveCount(0);
  // Only the first start downloads: the next file says nothing about it.
  await openHistory(page, 'third.csv', `${healthy('C')}D,2025-01-01,\n`);
  await expect(versions(page, 3)).toBeVisible();
  expect(await enginesEnded(page)).toEqual([true, false]);
  expect(await cspViolations(page)).toEqual([]);
});

test('DAT-24 says when the engine could not be downloaded, and the next try works', async ({ page, context }) => {
  await context.route(`**${DUCKDB_WASM_PATH}`, (route) => route.abort('failed'));
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  await openHistory(page, 'first.csv', healthy('A'));
  await expect(page.getByRole('alert')).toContainText('The query engine could not be downloaded. Check your connection, then try again.');
  await expect(page.getByRole('progressbar', { name: 'Query engine download' })).toHaveCount(0);
  await context.unroute(`**${DUCKDB_WASM_PATH}`);
  await openHistory(page, 'first.csv', healthy('A'));
  await expect(versions(page, 2)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
});
