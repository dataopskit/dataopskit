import { expect, test, type ElementHandle, type Locator } from '@playwright/test';
import { cspViolations, downloadFrom, expectCleanNetwork, watch } from './data-studio.ts';

const PAGE = '/tools/duplicate-finder/';

test('DAT-22 finds repeated keys, highlights conflicts, exports deduplicated CSV, and sends nothing @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  network.inputStarted();

  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('10', { timeout: 30_000 });
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('3');
  await expect(page.locator('[data-field="extraRows"]')).toHaveText('3');
  await expect(page.locator('[data-field="conflictingGroups"]')).toHaveText('2');
  await expect(page.locator('[data-field="dedup-plan"]')).toContainText('Keeps 7 rows and removes 3 extra rows');

  await expect(page.locator('.result-panel').getByText('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.')).toBeVisible();
  // Download deduplicated CSV and verify latest row for order_id=1002 is kept.
  const dedup = await downloadFrom(page, 'deduplicated CSV');
  expect(dedup.text).toContain('1002,CUST-10,paid,18.00,2026-12-03');
  expect(dedup.text).not.toContain('1002,CUST-10,pending,18.00,2026-12-01');

  // Switch NULL handling to distinct: stale NULL_KEYS warning and status clear immediately before rerun.
  await expect(page.locator('.result-panel [data-note="NULL_KEYS"]')).toBeVisible();
  await page.getByLabel('NULL key values', { exact: true }).selectOption('distinct');
  await expect(page.locator('.result-panel [data-note="NULL_KEYS"]')).toHaveCount(0);
  await expect(page.locator('.toast-status')).toHaveText('');
  await page.getByRole('button', { name: 'Find duplicates', exact: true }).click();
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('2');

  // Upload a JSON file with PRECISION_LOSS on key id: keep warning visible and disable deduplicated download.
  const roundedJson = '[{"id":9007199254740992},{"id":9007199254740993},{"id":1.5}]';
  await page.locator('input[type="file"]').setInputFiles({
    name: 'rounded.json',
    mimeType: 'application/json',
    buffer: Buffer.from(roundedJson),
  });
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('3', { timeout: 15_000 });
  await expect(page.locator('.result-panel [data-note="PRECISION_LOSS"]')).toBeVisible();
  await expect(page.locator('.result-panel [data-note="PRECISION_LOSS_KEY"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download deduplicated CSV', exact: true })).toBeDisabled();
  // Changing a setting clears analysis warnings while retaining the file-level PRECISION_LOSS warning.
  await page.getByLabel('NULL key values', { exact: true }).selectOption('distinct');
  await expect(page.locator('.result-panel [data-note="PRECISION_LOSS"]')).toBeVisible();
  await expect(page.locator('.result-panel [data-note="PRECISION_LOSS_KEY"]')).toHaveCount(0);

  // Upload a custom CSV with private token & case/space near-matches; verify near-match warning and clean network.
  const privateCsv = 'code,amount\nPRIVATE_KEY,10\nprivate_key,20\nPRIVATE_KEY ,30\n';
  await page.locator('input[type="file"]').setInputFiles({
    name: 'PRIVATE_FILE.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(privateCsv),
  });
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('3', { timeout: 15_000 });
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('0');
  await expect(page.locator('[data-field="nearMatchGroups"]')).toHaveText('1');
  await expect(page.getByRole('region', { name: 'Near-match keys table' })).toContainText('PRIVATE_KEY');

  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_KEY', 'PRIVATE_FILE']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('DAT-22 keeps 320 px layout without horizontal overflow in light and dark themes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('10', { timeout: 30_000 });

  for (const theme of ['light', 'dark'] as const) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${theme} theme overflow`).toBe(0);
  }
});

/**
 * Presses `start`, then interrupts the work it began: presses Cancel or, given a `select`, changes
 * that setting. It does so inside the page, right after the engine is sent its first message, so the
 * work is always under way. A check here can take 50 ms, less than a click from the test needs.
 */
async function interrupt(start: Locator, change?: { select: ElementHandle | null; value: string }): Promise<void> {
  await start.evaluate((button, setting) => new Promise<void>((resolve, reject) => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, ...message: unknown[]) {
      Worker.prototype.postMessage = send;
      Reflect.apply(send, this, message);
      queueMicrotask(() => {
        if (setting) {
          const select = setting.select as HTMLSelectElement;
          select.value = setting.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
          return resolve();
        }
        const cancel = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Cancel');
        if (!cancel) return reject(new Error('Work began, but the page shows no Cancel button.'));
        cancel.click();
        resolve();
      });
    };
    (button as HTMLButtonElement).click();
  }), change);
}

function buildLargeCsv(rows: number): Buffer {
  const lines = new Array<string>(rows + 1);
  lines[0] = 'id,code,region,status,amount,updated_at';
  lines[1] = 'dup-1,C1,west,pending,10,2026-01-01';
  lines[2] = 'dup-1,C1,west,paid,10,2026-01-05';
  for (let i = 3; i <= rows; i += 1) {
    lines[i] = `id-${i},C${i % 50},east,paid,${i},2026-01-02`;
  }
  return Buffer.from(lines.join('\n') + '\n');
}

test('DAT-22 cancels a real run and a download, then succeeds without choosing the file again', { tag: '@smoke' }, async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(PAGE, { waitUntil: 'networkidle' });

  const csv = buildLargeCsv(350_000);
  await page.locator('input[type="file"]').setInputFiles({
    name: 'large-350k.csv',
    mimeType: 'text/csv',
    buffer: csv,
  });

  // Wait for the initial import & run to finish, then cancel a Whole-row run.
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('350,000', { timeout: 45_000 });

  // 1. Cancel a real run via the Cancel button; keep file & options and say it was cancelled.
  await page.getByLabel('Check uniqueness on', { exact: true }).selectOption('whole-row');
  const findBtn = page.getByRole('button', { name: 'Find duplicates', exact: true });
  await interrupt(findBtn);

  await expect(page.locator('.result-panel')).toContainText(/cancelled/i, { timeout: 15_000 });
  await expect(page.locator('.dat22-file-meta')).toContainText('350,000 rows');
  await expect(page.getByLabel('Check uniqueness on', { exact: true })).toHaveValue('whole-row');
  await expect(findBtn).toBeFocused();

  // Re-run without choosing the file again: must succeed cleanly (no Catalog Error / INVALID_FORMAT).
  await page.getByLabel('Check uniqueness on', { exact: true }).selectOption('columns');
  await findBtn.click();
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('350,000', { timeout: 45_000 });
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('1');
  await expect(page.locator('.result-panel')).not.toContainText('INVALID_FORMAT');

  // 2. Change an option while a check runs (triggers mid-run cancel & engine restart), then re-run.
  const keepRule = page.getByLabel('Row to keep when deduplicating', { exact: true });
  await interrupt(findBtn, { select: await keepRule.elementHandle(), value: 'max' });
  await expect(keepRule).toHaveValue('max');
  await page.getByLabel('Order column', { exact: false }).selectOption('updated_at');
  await findBtn.click();
  await expect(page.locator('[data-field="totalRows"]')).toHaveText('350,000', { timeout: 45_000 });
  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('1');

  // 3. Cancel an in-progress download, then download again without re-choosing the file or re-running.
  const dedupBtn = page.getByRole('button', { name: 'Download deduplicated CSV', exact: true });
  await interrupt(dedupBtn);
  await expect(page.locator('.result-panel')).toContainText(/cancelled/i, { timeout: 15_000 });
  await expect(dedupBtn).toBeFocused();
  await expect(page.locator('.dat22-file-meta')).toContainText('350,000 rows');

  const dedup = await downloadFrom(page, 'deduplicated CSV');
  expect(dedup.text).toContain('dup-1,C1,west,paid,10,2026-01-05');
  expect(dedup.text).not.toContain('dup-1,C1,west,pending,10,2026-01-01');
  expect(dedup.text).toContain('id-350000,C0,east,paid,350000,2026-01-02');
});

test('DAT-22 preserves columns named __proto__, constructor and toString in the page and downloads', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });

  const csv = [
    '__proto__,constructor,toString,amount',
    'proto-dup,ctor-dup,val-a,10',
    'proto-dup,ctor-dup,val-b,25',
    'proto-uniq,ctor-uniq,val-c,5',
  ].join('\n');

  await page.locator('input[type="file"]').setInputFiles({
    name: 'proto-cols.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csv),
  });

  await expect(page.locator('[data-field="totalRows"]')).toHaveText('3', { timeout: 30_000 });
  await page.locator('.dat22-key-chip', { hasText: 'constructor' }).locator('input[type="checkbox"]').check();
  await page.getByLabel('Row to keep when deduplicating', { exact: true }).selectOption('max');
  await page.getByLabel('Order column', { exact: false }).selectOption('amount');
  await page.getByRole('button', { name: 'Find duplicates', exact: true }).click();

  await expect(page.locator('[data-field="duplicateGroups"]')).toHaveText('1', { timeout: 15_000 });
  await expect(page.locator('.dat22-group-key')).toContainText('__proto__=proto-dup, constructor=ctor-dup');
  const groupTable = page.locator('.dat22-group-card table');
  await expect(groupTable).toContainText('proto-dup');
  await expect(groupTable).toContainText('ctor-dup');
  await expect(groupTable).toContainText('val-a');
  await expect(groupTable).toContainText('val-b');

  const dedup = await downloadFrom(page, 'deduplicated CSV');
  expect(dedup.text.trim().split(/\r?\n/)).toEqual([
    '__proto__,constructor,toString,amount',
    'proto-dup,ctor-dup,val-b,25',
    'proto-uniq,ctor-uniq,val-c,5',
  ]);

  const repeated = await downloadFrom(page, 'repeated CSV');
  expect(repeated.text.trim().split(/\r?\n/)).toEqual([
    '__proto__,constructor,toString,amount',
    'proto-dup,ctor-dup,val-a,10',
    'proto-dup,ctor-dup,val-b,25',
  ]);
});

test('DAT-22 keeps tie count and report warnings when a rerun is cancelled, and download still works', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(PAGE, { waitUntil: 'networkidle' });

  const extra = 200_000;
  const lines = new Array<string>(extra + 3);
  lines[0] = 'id,version,amount';
  lines[1] = '1,old,10';
  lines[2] = '1,new,10';
  for (let i = 2; i <= extra + 1; i += 1) {
    lines[i + 1] = `${i},v1,${i}`;
  }

  await page.locator('input[type="file"]').setInputFiles({
    name: 'tied-200k.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(lines.join('\n') + '\n'),
  });

  await expect(page.locator('[data-field="totalRows"]')).toHaveText('200,002', { timeout: 45_000 });
  await page.getByLabel('Row to keep when deduplicating', { exact: true }).selectOption('max');
  await page.getByLabel('Order column', { exact: false }).selectOption('amount');

  const findBtn = page.getByRole('button', { name: 'Find duplicates', exact: true });
  await findBtn.click();
  const tieWarning = '1 duplicate group ties on "amount" for largest value.';
  await expect(page.locator('.result-panel [data-note="KEEP_RULE_TIES"]')).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('.result-panel')).toContainText(tieWarning);
  await expect(page.locator('.result-panel [data-note="CONFLICTING_DUPLICATES"]')).toBeVisible();

  // Rerun with unchanged settings and cancel mid-run: retained warnings and tie count must stay visible.
  await interrupt(findBtn);

  await expect(page.locator('.result-panel .diagnostic', { hasText: 'CANCELLED' })).toHaveCount(1);
  await expect(page.locator('.result-panel [data-note="KEEP_RULE_TIES"]')).toBeVisible();
  await expect(page.locator('.result-panel')).toContainText(tieWarning);
  await expect(page.locator('.result-panel [data-note="CONFLICTING_DUPLICATES"]')).toBeVisible();
  await expect(findBtn).toBeFocused();

  // Download deduplicated CSV still works without re-running or re-choosing the file, keeping first row on tie.
  const dedup = await downloadFrom(page, 'deduplicated CSV');
  expect(dedup.text).toContain('1,old,10');
  expect(dedup.text).not.toContain('1,new,10');
});
