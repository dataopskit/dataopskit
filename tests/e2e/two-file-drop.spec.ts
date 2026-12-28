import { expect, test, type Page } from '@playwright/test';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { settleFrames } from './harness/open-tool.ts';

interface DropSpec {
  name: string;
  text?: string;
  base64?: string;
  mime?: string;
}

async function dispatchDropEvent(
  page: Page,
  selector: string,
  eventType: 'dragover' | 'drop',
  files: DropSpec[],
): Promise<boolean> {
  return page.evaluate(
    ({ selector, eventType, files }) => {
      const target = document.querySelector(selector);
      if (!target) throw new Error(`Missing target: ${selector}`);
      const dt = new DataTransfer();
      for (const f of files) {
        let body: BlobPart = f.text ?? '';
        if (f.base64 !== undefined) {
          const raw = atob(f.base64);
          const bytes = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
          body = bytes;
        }
        dt.items.add(new File([body], f.name, { type: f.mime ?? 'text/csv' }));
      }
      const ev = new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: dt });
      if (!ev.dataTransfer || ev.dataTransfer.files.length !== files.length) {
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
      }
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    { selector, eventType, files },
  );
}

const TOOLS = [
  {
    id: 'DAT-07',
    path: '/tools/data-diff/',
    runButton: 'Compare',
    resultSelector: '.diff-result',
    sideFileSelector: (side: 'left' | 'right') => `[data-side="${side}"] .diff-side-file`,
  },
  {
    id: 'DAT-18',
    path: '/tools/join-checker/',
    runButton: 'Check join',
    resultSelector: '.join-result .kpi-grid',
    sideFileSelector: (side: 'left' | 'right') => `[data-side="${side}"] .join-side-file`,
  },
] as const;

for (const tool of TOOLS) {
  test(`${tool.id}: supports Left/Right drop targets, two-file drop, refusals, replacement notice, outside drop, and keyboard picker`, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(tool.path, { waitUntil: 'networkidle' });
    w.inputStarted();

    const leftTarget = page.locator('[data-drop-target="left"]');
    const rightTarget = page.locator('[data-drop-target="right"]');
    const status = page.locator('.studio-status');

    // 1. Dragging over Left and Right highlights the exact target that will take the file.
    expect(await dispatchDropEvent(page, '[data-drop-target="left"]', 'dragover', [{ name: 'private-left.csv', text: 'id,v\n1,a\n' }])).toBe(true);
    await expect(leftTarget).toHaveAttribute('data-drop-active', 'true');
    await expect(rightTarget).not.toHaveAttribute('data-drop-active', 'true');

    expect(await dispatchDropEvent(page, '[data-drop-target="right"]', 'dragover', [{ name: 'private-right.csv', text: 'id,v\n1,b\n' }])).toBe(true);
    await expect(rightTarget).toHaveAttribute('data-drop-active', 'true');
    await expect(leftTarget).not.toHaveAttribute('data-drop-active', 'true');

    // 2. Dropping beside the targets (on h1) cancels the browser's default action and never navigates away.
    expect(await dispatchDropEvent(page, 'h1', 'dragover', [{ name: 'beside.csv', text: 'id\n1\n' }])).toBe(true);
    expect(await dispatchDropEvent(page, 'h1', 'drop', [{ name: 'beside.csv', text: 'id\n1\n' }])).toBe(true);
    await expect(page).toHaveURL(new RegExp(`${tool.path}$`));
    await expect(status).toContainText('Drop files onto Left or Right');

    // 3. Dropping two files together fills Left, then Right, in order.
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [
      { name: 'private-first.csv', text: 'id,v\n1,a\n2,b\n' },
      { name: 'private-second.csv', text: 'id,v\n1,a\n2,c\n' },
    ]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-first.csv', { timeout: 25_000 });
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('private-second.csv', { timeout: 25_000 });

    // Run once so we can verify a later drop clears the old result.
    await page.getByRole('button', { name: tool.runButton, exact: true }).click();
    await expect(page.locator(tool.resultSelector)).toBeVisible({ timeout: 25_000 });

    // 4. More than two files or an unsupported type is refused with a reason and leaves existing files intact.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [
      { name: 'one.csv', text: 'id\n1\n' },
      { name: 'two.csv', text: 'id\n2\n' },
      { name: 'three.csv', text: 'id\n3\n' },
    ]);
    await expect(page.getByRole('alert')).toContainText('TOO_MANY_FILES');
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-first.csv');

    await dispatchDropEvent(page, '[data-drop-target="right"]', 'drop', [
      { name: 'photo.png', text: 'not a csv', mime: 'image/png' },
    ]);
    await expect(page.getByRole('alert')).toContainText('UNSUPPORTED_FILE');
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('private-second.csv');

    // Dropping one file onto the outer zone when both sides are filled refuses to guess.
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [{ name: 'third.csv', text: 'id,v\n1,x\n' }]);
    await expect(page.getByRole('alert')).toContainText('BOTH_SIDES_FILLED');
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-first.csv');
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('private-second.csv');

    // 5. Dropping onto a filled side replaces it, explicitly says so, and clears the old result.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [
      { name: 'private-replaced.csv', text: 'id,v\n1,z\n2,b\n' },
    ]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-replaced.csv', { timeout: 25_000 });
    await expect(status).toContainText('Replaced Left (private-first.csv) with private-replaced.csv');
    await expect(page.locator(tool.resultSelector)).toHaveCount(0);

    // 6. Keyboard file button still opens the file chooser and announces the change.
    const leftBtn = page.getByRole('button', { name: 'Choose another left file', exact: true });
    await leftBtn.focus();
    const chooserPromise = page.waitForEvent('filechooser');
    await leftBtn.press('Enter');
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: 'private-kb.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('id,v\n1,k\n'),
    });
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('private-kb.csv', { timeout: 25_000 });
    await expect(status).toContainText('private-kb.csv');

    await expectCleanNetwork(request, baseURL, w, ['private-first', 'private-second', 'private-replaced', 'private-kb']);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test(`${tool.id}: announces removal on failed replacement and ignores failed names in partial pairs`, async ({ page }) => {
    await page.goto(tool.path, { waitUntil: 'networkidle' });
    const status = page.locator('.studio-status');

    // Load Left, then drop an empty file on Left: must explicitly announce removing the old file.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [{ name: 'good-left.csv', text: 'id,v\n1,a\n' }]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('good-left.csv · 1 record', { timeout: 25_000 });

    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [{ name: 'empty.csv', text: '' }]);
    await expect(page.getByRole('alert')).toContainText('INVALID_FORMAT');
    await expect(page.locator('[data-note="PREVIOUS_REMOVED"]')).toContainText('Removed previous Left file (good-left.csv).');
    await expect(status).toContainText('Could not open empty.csv. Removed previous Left file (good-left.csv).');

    // Load Left, fail Right, then drop a partial pair [empty-pair.csv, fresh-right.csv]:
    // must report removing loaded-left.csv, must NOT claim it replaced bad-right.csv.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [{ name: 'loaded-left.csv', text: 'id,v\n1,a\n' }]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('loaded-left.csv · 1 record', { timeout: 25_000 });
    await dispatchDropEvent(page, '[data-drop-target="right"]', 'drop', [{ name: 'bad-right.csv', text: '' }]);
    await expect(page.getByRole('alert')).toContainText('INVALID_FORMAT');

    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [
      { name: 'empty-pair.csv', text: '' },
      { name: 'fresh-right.csv', text: 'id,v\n1,b\n' },
    ]);
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('fresh-right.csv · 1 record', { timeout: 25_000 });
    await expect(status).toContainText('Could not open empty-pair.csv (removed previous Left file loaded-left.csv). Loaded Right: fresh-right.csv.');
    await expect(status).not.toContainText('bad-right.csv');
    await expect(page.locator('[data-note="PREVIOUS_REMOVED"]')).toContainText('Removed previous Left file (loaded-left.csv).');

    // Outer-zone single drop fills the open Left side without claiming it replaced the failed empty-pair.csv.
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [{ name: 'fill-open-left.csv', text: 'id,v\n1,c\n' }]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('fill-open-left.csv · 1 record', { timeout: 25_000 });
    await expect(status).not.toContainText('empty-pair.csv');
  });

  test(`${tool.id}: closing files mid-pair keeps the cleared status`, async ({ page }) => {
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
    await page.goto(tool.path, { waitUntil: 'networkidle' });
    const status = page.locator('.studio-status');
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [{ name: 'seed.csv', text: 'id,v\n1,a\n' }]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('seed.csv · 1 record', { timeout: 25_000 });

    // Large Right CSV (~24 MiB) stays busy long enough to click Close while Left already finished.
    const row = '1,' + 'a'.repeat(1024) + '\n';
    const bigCsv = 'id,v\n' + row.repeat(24_000);
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [
      { name: 'small.csv', text: 'id,v\n1,b\n' },
      { name: 'big.csv', text: bigCsv },
    ]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('small.csv · 1 record', { timeout: 25_000 });
    await page.getByRole('button', { name: 'Close files and clear results', exact: true }).click();
    await expect(page.locator(tool.sideFileSelector('left'))).toHaveText('No file yet.');
    await expect(page.locator(tool.sideFileSelector('right'))).toHaveText('No file yet.');
    await expect(status).toHaveText('Files closed. Results cleared.');
    // Wait for any registered superseded scan worker to finish/terminate, then verify it never overwrites the cleared status.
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
    await expect(status).toHaveText('Files closed. Results cleared.');
  });

  test(`${tool.id}: handles drops while a file is still opening`, async ({ page }) => {
    // Pause the next DuckDB-WASM download so the first drop stays in the opening (busy) state deterministically.
    let hold: Promise<void> | null = null;
    let release: () => void = () => {};
    let hit: () => void = () => {};
    const armWasmPause = () => {
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      return new Promise<void>((resolve) => {
        hit = resolve;
      });
    };
    await page.route('**/duckdb/**/*.wasm', async (route) => {
      if (hold) {
        const gate = hold;
        hold = null;
        hit();
        await gate;
      }
      await route.continue();
    });

    await page.goto(tool.path, { waitUntil: 'networkidle' });
    const status = page.locator('.studio-status');

    // 1. Drop first file on outer zone -> Left starts opening.
    const wasmWaiting = armWasmPause();
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [{ name: 'first-opening.csv', text: 'id,v\n1,a\n' }]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('first-opening.csv');
    await wasmWaiting;

    // 2. While Left is still opening, drop a second file between the sides -> must go to Right.
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [{ name: 'second-while-busy.csv', text: 'id,v\n1,b\n' }]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('first-opening.csv');
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('second-while-busy.csv');

    // 3. With both sides opening, a third drop between them is refused without disturbing either side.
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [{ name: 'third-refused.csv', text: 'id,v\n1,c\n' }]);
    await expect(page.getByRole('alert')).toContainText('BOTH_SIDES_FILLED');
    await expect(page.getByRole('alert')).toContainText('first-opening.csv');
    await expect(page.getByRole('alert')).toContainText('second-while-busy.csv');

    // Let DuckDB finish loading; both files must open cleanly.
    release();
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('first-opening.csv · 1 record', { timeout: 25_000 });
    await expect(page.locator(tool.sideFileSelector('right'))).toContainText('second-while-busy.csv · 1 record', { timeout: 25_000 });

    // 4. Reload with WASM paused again to test replacing a side that is still opening (both success and failure).
    await page.reload({ waitUntil: 'networkidle' });
    const wasmWaiting2 = armWasmPause();
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [{ name: 'still-opening.csv', text: 'id,v\n1,a\n' }]);
    await wasmWaiting2;

    // Drop straight onto Left while it is still opening with a valid file -> announces which file it replaced.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [{ name: 'valid-replacement.csv', text: 'id,v\n1,z\n' }]);
    await expect(status).toContainText('Replaced Left (still-opening.csv) with valid-replacement.csv');

    // Drop an empty file straight onto Left while valid-replacement.csv is still opening -> says stopped opening, and leaves Left empty.
    await dispatchDropEvent(page, '[data-drop-target="left"]', 'drop', [{ name: 'empty-replacement.csv', text: '' }]);
    await expect(page.getByRole('alert')).toContainText('INVALID_FORMAT');
    await expect(page.locator('[data-note="PREVIOUS_REMOVED"]')).toContainText('Stopped opening Left file (valid-replacement.csv).');
    await expect(status).toContainText('Could not open empty-replacement.csv. Stopped opening Left file (valid-replacement.csv).');

    // Release WASM; Left failed so it counts as empty and a drop on the outer zone fills Left cleanly.
    release();
    await dispatchDropEvent(page, '.studio-dropzone', 'drop', [{ name: 'after-failed-busy.csv', text: 'id,v\n1,ok\n' }]);
    await expect(page.locator(tool.sideFileSelector('left'))).toContainText('after-failed-busy.csv · 1 record', { timeout: 25_000 });
    await expect(status).not.toContainText('empty-replacement.csv');
    await expect(status).not.toContainText('valid-replacement.csv');
  });
}

test.describe('paired drop combined size limit', () => {
  let heavyParquetBase64 = '';
  let nearLimitParquetBase64 = '';

  test.beforeAll(async () => {
    // Zstd-compressed Parquets whose footers report ~136 MiB and ~254 MiB uncompressed, kept tiny
    // on the wire (and sent as base64 rather than a JSON number[]) so CDP transfer is instant.
    const engine = new NodeDuckDBEngine();
    try {
      await engine.ready();
      const heavy = await engine.exportQuery(
        "SELECT i AS id, repeat('a', 1000) || i AS v FROM range(140000) t(i)",
        'parquet',
        { file: { compression: 'zstd' } },
      );
      heavyParquetBase64 = Buffer.from(heavy.bytes).toString('base64');
      const nearLimit = await engine.exportQuery(
        "SELECT i AS id, repeat('a', 1000) || i AS v FROM range(262000) t(i)",
        'parquet',
        { file: { compression: 'zstd' } },
      );
      nearLimitParquetBase64 = Buffer.from(nearLimit.bytes).toString('base64');
    } finally {
      await engine.close();
    }
  });

  for (const tool of TOOLS) {
    test(`${tool.id}: paired Parquet drop enforces the combined 256 MiB uncompressed limit`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.goto(tool.path, { waitUntil: 'networkidle' });
      await dispatchDropEvent(page, '.studio-dropzone', 'drop', [
        { name: 'a.parquet', base64: heavyParquetBase64, mime: 'application/octet-stream' },
        { name: 'b.parquet', base64: heavyParquetBase64, mime: 'application/octet-stream' },
      ]);
      await expect(page.getByRole('alert')).toContainText('FILE_LIMIT', { timeout: 45_000 });
      await expect(page.getByRole('alert')).toContainText('The two files together hold');
      // Exactly one side loaded; the second was refused.
      const loaded = await page
        .locator(`${tool.sideFileSelector('left')}, ${tool.sideFileSelector('right')}`)
        .filter({ hasText: 'records' })
        .count();
      expect(loaded).toBe(1);
    });

    test(`${tool.id}: paired drop replacing a ~254 MiB Right file does not count the old Right against the new Left`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.goto(tool.path, { waitUntil: 'networkidle' });
      await dispatchDropEvent(page, '[data-drop-target="right"]', 'drop', [
        { name: 'huge-right.parquet', base64: nearLimitParquetBase64, mime: 'application/octet-stream' },
      ]);
      await expect(page.locator(tool.sideFileSelector('right'))).toContainText('huge-right.parquet · 262,000 records', { timeout: 45_000 });

      const twoMiBCsv = 'id,v\n' + ('1,' + 'a'.repeat(1024) + '\n').repeat(2_048);
      await dispatchDropEvent(page, '.studio-dropzone', 'drop', [
        { name: 'new-left.csv', text: twoMiBCsv },
        { name: 'new-right.csv', text: 'id,v\n1,b\n' },
      ]);
      await expect(page.locator(tool.sideFileSelector('left'))).toContainText('new-left.csv · 2,048 records', { timeout: 25_000 });
      await expect(page.locator(tool.sideFileSelector('right'))).toContainText('new-right.csv · 1 record', { timeout: 25_000 });
      await expect(page.getByRole('alert')).toHaveCount(0);
    });
  }
});
