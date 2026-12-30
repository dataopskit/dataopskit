import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, downloadFrom, expectCleanNetwork, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGE = '/tools/data-diff/';
const FIXTURES = new URL('../../packages/tools/DAT-07/fixtures/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES));

const kpi = (page: Page, name: string) => page.locator(`[data-kpi="${name}"] .kpi-value`);

async function choose(page: Page, side: 'left' | 'right', name: string, buffer: Buffer) {
  await page.locator(`[data-side-input="${side}"]`).setInputFiles({ name, mimeType: 'text/csv', buffer });
}

test.describe('DAT-07 data diff', () => {
  test('the key limit applies across search results and releases a slot by keyboard', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const csv = Buffer.from(['id', ...Array.from({ length: 24 }, (_, i) => 'col' + (i + 1))].join(',') + '\n' + '1,'.repeat(24) + '1\n');
    for (const side of ['left', 'right'] as const) await choose(page, side, side + '.csv', csv);
    const keys = page.getByRole('group', { name: 'Key columns' });
    const key = (name: string) => keys.getByRole('checkbox', { name, exact: true });
    await expect(key('id')).toBeChecked({ timeout: 20_000 });
    for (let i = 1; i <= 7; i++) await key('col' + i).press('Space');
    await expect(key('col8')).toBeDisabled();
    await expect(keys).toContainText('8 of 8 selected. Uncheck a key to choose another.');
    const search = keys.getByRole('searchbox');
    await search.fill('col24');
    await expect(key('col24')).toBeDisabled();
    await key('col7').press('Space');
    await expect(search).toBeFocused();
    await expect(keys).toContainText('7 of 8 selected');
    await expect(key('col24')).toBeEnabled();
    await key('col24').press('Space');
    await expect(key('col24')).toBeChecked();
    await expect(keys).toContainText('8 of 8 selected');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });

  test('wide files keep selected keys visible and limit the preview without losing differences', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 812 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const names = Array.from({ length: 600 }, (_, i) => i ? 'col' + i : 'id');
    for (const side of ['left', 'right'] as const) {
      const rows = Array.from({ length: 60 }, (_, row) =>
        names.map((_, col) => {
          if (!col) return row + 1;
          // Only the last column differs in the first row. Other rows fill the preview.
          const changed = row > 0 || col === names.length - 1;
          return 1000 + row + col + (side === 'right' && changed ? 1 : 0);
        }).join(','),
      );
      await choose(page, side, side + '.csv', Buffer.from([names.join(','), ...rows].join('\n') + '\n'));
    }
    const keys = page.getByRole('group', { name: 'Key columns' });
    const search = keys.getByRole('searchbox', { name: 'Find key columns' });
    const id = keys.getByRole('checkbox', { name: 'id', exact: true });
    await expect(id).toBeChecked({ timeout: 20_000 });
    await expect(keys.getByRole('checkbox')).toHaveCount(20);
    await keys.getByRole('button', { name: 'Next columns' }).click();
    await expect(keys.getByRole('status')).toContainText('Showing 21–40 of 600 columns');
    await expect(id).toBeChecked();
    // At either end the button stays focusable, so the keyboard isn't sent back to the top of the page.
    const previous = keys.getByRole('button', { name: 'Previous columns' });
    await previous.press('Enter');
    await expect(keys.getByRole('status')).toContainText('Showing 1–20 of 600 columns');
    await previous.press('Enter');
    await expect(previous).toBeFocused();
    await search.fill('COL599');
    await search.press('Enter');
    await expect(page.locator('.diff-result')).toHaveCount(0);
    const last = keys.getByRole('checkbox', { name: 'col599' });
    await last.press('Space');
    await search.fill('missing');
    await expect(keys.getByRole('status')).toContainText('No matching columns');
    await expect(id).toBeChecked();
    await expect(last).toBeChecked();
    await last.press('Space');
    await expect(search).toBeFocused();
    await search.fill('');
    await expect(keys.getByRole('status')).toContainText('Showing 1–20 of 600 columns');
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'changed')).toHaveText('60', { timeout: 20_000 });
    const preview = page.locator('.diff-changed-table');
    await expect(preview.locator('tbody tr')).toHaveCount(50);
    const first = preview.locator('tbody tr').first();
    await expect(first.locator('.diff-cell-changed')).toHaveCount(0);
    await first.getByRole('cell').nth(1).scrollIntoViewIfNeeded();
    await expect(first.getByRole('cell', { name: /Changed outside the preview.*changed_columns/ })).toBeInViewport();
    await expect(preview.getByText(/Changed outside the preview/)).toHaveCount(1);
    await expect(preview.locator('td:not(.studio-rownum)')).toHaveCount(1600);
    await expect(page.locator('.diff-result')).toContainText('First 50 of 60 rows in file order. Showing 1–32 of 600 columns.');
    await expect(page.getByRole('table', { name: 'Changed rows per column' })).toContainText('col599');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });

  test('a failed load releases the combined size budget for the other side', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    // Fail the size check without allocating a 257 MiB buffer.
    await page.locator('[data-side-input="left"]').evaluate((input: HTMLInputElement) => {
      const file = new File([], 'oversized.parquet');
      Object.defineProperty(file, 'size', { value: 257 * 1024 * 1024 });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.getByText('oversized.parquet was not opened.')).toBeVisible();
    await choose(page, 'right', 'good.csv', Buffer.from('id,v\n1,2\n'));
    await expect(page.locator('.diff-side-file').filter({ hasText: 'good.csv' })).toContainText('1 record');
  });

  test('measure overflow still allows a row comparison', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const rows = [1, 2, 3].map((id) => id + ',' + '9'.repeat(36) + '.99\n');
    const file = Buffer.from('id,amount\n' + rows.join(''));
    await choose(page, 'left', 'before.csv', file);
    await choose(page, 'right', 'after.csv', file);
    await page.getByLabel('Numeric measure', { exact: true }).selectOption('amount');
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'unchanged')).toHaveText('3');
    await expect(page.getByText(/Measure totals unavailable/)).toBeVisible();
  });

  test('compares two chosen files; nothing leaves the page and no URL holds input', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    // The engine starts on the first file, never on page load.
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
    await expect(page.locator('.limits-box')).toContainText('Keys must be unique on each side');
    w.inputStarted();

    // Names and values are sentinels: none may appear in any request or in the URL.
    const left = 'PRIVATE_KEY,PRIVATE_COL\n1,PRIVATE_A\n2,PRIVATE_B\n3,PRIVATE_C\n';
    const right = 'PRIVATE_KEY,PRIVATE_COL\n1,PRIVATE_A\n2,PRIVATE_CHANGED\n4,PRIVATE_D\n';
    await choose(page, 'left', 'PRIVATE_LEFT.csv', Buffer.from(left));
    await choose(page, 'right', 'PRIVATE_RIGHT.csv', Buffer.from(right));
    await expect(page.getByRole('checkbox', { name: 'PRIVATE_KEY' })).toBeChecked();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'changed')).toHaveText('1');
    await expect(kpi(page, 'removed')).toHaveText('1');
    await expect(kpi(page, 'added')).toHaveText('1');
    await expect(kpi(page, 'unchanged')).toHaveText('1');
    await expect(page.locator('.diff-cell-changed')).toHaveText(/PRIVATE_B\s*→\s*changed to\s*PRIVATE_CHANGED/);
    // #142: the composition strip and the drift chart, with the sentinel column as text.
    const composition = page.getByRole('img', { name: 'Composition of 4 distinct keys' });
    await expect(page.locator('.diff-composition .dok-viz-legend li')).toHaveText(['Unchanged', 'Changed', 'Removed', 'Added']);
    await expect(page.getByRole('heading', { name: 'Columns that differ (% of 2 matched rows)' })).toBeVisible();
    const ticks = page.locator('.diff-drift .dok-viz-tick');
    await expect(ticks.first()).toHaveText('0%');
    expect((await ticks.allTextContents()).every((label) => label.endsWith('%'))).toBe(true);
    await expect(page.locator('.diff-visuals .dok-viz-hint:visible')).toHaveCount(1);
    await composition.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.diff-composition .dok-viz-readout')).toHaveText('Changed: 1 row (25%)');
    const drift = page.getByRole('img', { name: 'Columns that differ, by share of 2 matched rows' });
    await expect(page.locator('.diff-drift .dok-viz-hint')).toBeHidden();
    await drift.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.diff-drift .dok-viz-readout')).toHaveText('PRIVATE_COL: 50%, 1 row');
    await expect(page.locator('.diff-drift .dok-viz-readout')).toBeVisible();
    expect(await page.locator('.diff-visuals [style]').count()).toBe(0);

    expect(page.url()).toBe(new URL(PAGE, baseURL).href);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_KEY', 'PRIVATE_COL', 'PRIVATE_LEFT', 'PRIVATE_RIGHT', 'PRIVATE_CHANGED']);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('the sample runs at once; tolerance and NULL rules change the counts; downloads hold every differing row', { tag: '@smoke' }, async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    await expect(kpi(page, 'changed')).toHaveText('3', { timeout: 15_000 });
    await expect(kpi(page, 'removed')).toHaveText('1');
    await expect(kpi(page, 'added')).toHaveText('2');
    await expect(kpi(page, 'unchanged')).toHaveText('4');
    await expect(page.getByRole('button', { name: 'Copy summary as Markdown', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Schema changes' })).toContainText('currency');
    // Keys past 2^53 print exactly.
    await expect(page.getByRole('region', { name: 'Changed rows', exact: true })).toContainText('9007199254740994');

    await expect(page.locator('.studio-download').getByText('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.')).toBeVisible();
    const csv = await downloadFrom(page, 'CSV');
    expect(csv.fileName).toBe('orders_before-diff.csv');
    const lines = csv.text.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^diff_status,order_id,changed_columns,customer \(left\),customer \(right\)/);
    expect(lines.slice(1).map((l) => l.split(',').slice(0, 2).join(','))).toEqual([
      'changed,9007199254740994',
      'removed,9007199254740996',
      'changed,9007199254740997',
      'changed,9007199254740998',
      'added,9007199254741001',
      'added,9007199254741002',
    ]);
    const json = JSON.parse((await downloadFrom(page, 'JSON')).text) as Array<Record<string, unknown>>;
    expect(json).toHaveLength(6);
    expect(json[2]).toMatchObject({ diff_status: 'changed', changed_columns: 'amount', 'amount (left)': 2210.45, 'amount (right)': 2210.46 });

    await page.getByLabel('Absolute tolerance').fill('0.01');
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'changed')).toHaveText('2');
    await page.getByRole('radio', { name: /NULL never matches/ }).check();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'changed')).toHaveText('3');
    await expect(kpi(page, 'unchanged')).toHaveText('4');
    expect(w.consoleErrors).toEqual([]);
  });

  test('mixed numeric groups warn beside the split totals and clear on regrouping', async ({ page, context, request, baseURL }) => {
    const network = await watch(page, context);
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    network.inputStarted();
    const header = 'id,PRIVATE_BUCKET,amount\n';
    await choose(page, 'left', 'before.csv', Buffer.from(header + '1,1e0,5\n'));
    await choose(page, 'right', 'after.csv', Buffer.from(header + '1,1,6\n'));
    const measure = page.getByLabel('Numeric measure', { exact: true });
    await expect(measure).toBeVisible({ timeout: 30_000 });
    await measure.selectOption('amount');
    const group = page.getByLabel('Group by', { exact: true });
    await group.selectOption('PRIVATE_BUCKET');
    const compare = page.getByRole('button', { name: 'Compare', exact: true });
    await compare.press('Enter');
    const totals = page.getByRole('region', { name: 'Measure results' });
    const warning = totals.locator('.diagnostic-warning');
    await expect(warning).toContainText('"PRIVATE_BUCKET" is DOUBLE on the left and BIGINT on the right');
    await expect(warning).toContainText('separate groups');
    const groups = page.getByRole('region', { name: 'Group totals' });
    await expect(groups.getByRole('row').filter({ hasText: '"1.0"' })).toContainText('-5');
    await expect(groups.getByRole('row').filter({ hasText: '"1"' })).toContainText('+6');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await group.selectOption('');
    await expect(totals).toHaveCount(0);
    await compare.press('Enter');
    await expect(page.getByRole('region', { name: 'Overall totals' })).toContainText('+1');
    await expect(warning).toHaveCount(0);
    await expect(groups).toHaveCount(0);
    await expectCleanNetwork(request, baseURL, network, ['PRIVATE_BUCKET', 'before.csv', 'after.csv']);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('reconciles duplicate keys by group without sending data or losing the row warning @smoke', async ({ page, context, request, baseURL }) => {
    const network = await watch(page, context);
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    network.inputStarted();
    const header = 'id,region,PRIVATE_AMOUNT\n';
    const left = '1,EMEA,1000\n1,AMER,9000\n2,old,0\n3,unknown,\n4,<img src=PRIVATE_GROUP>,0\n';
    const right = '1,EMEA,9000\n1,AMER,1000\n3,unknown,0\n4,<img src=PRIVATE_GROUP>,0\n';
    await choose(page, 'left', 'before.csv', Buffer.from(header + left));
    await choose(page, 'right', 'after.csv', Buffer.from(header + right));
    const measure = page.getByLabel('Numeric measure', { exact: true });
    await expect(measure).toBeVisible({ timeout: 30_000 });
    await measure.selectOption('PRIVATE_AMOUNT');
    await page.getByLabel('Group by', { exact: true }).selectOption('region');
    await page.getByRole('button', { name: 'Compare', exact: true }).press('Enter');
    await expect(page.getByRole('alert')).toContainText('DUPLICATE_KEYS');
    await expect(page.getByRole('link', { name: 'Join Checker', exact: true }).first()).toHaveAttribute('href', '/tools/join-checker/');
    const overall = page.getByRole('region', { name: 'Overall totals' });
    await expect(overall.locator('tbody td:not(.studio-rownum)')).toHaveText(['10000', '10000', '0', '4', '4', '5', '4']);
    const groups = page.getByRole('region', { name: 'Group totals' });
    await expect(groups.getByRole('row').filter({ hasText: 'AMER' })).toContainText('-8000');
    await expect(groups.getByRole('row').filter({ hasText: 'EMEA' })).toContainText('+8000');
    await expect(groups.getByRole('row').filter({ hasText: 'old' })).toContainText('Absent');
    await expect(groups.getByRole('row').filter({ hasText: 'unknown' })).toContainText('All NULL');
    await expect(groups).toContainText('<img src=PRIVATE_GROUP>');
    await expect(groups.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await measure.selectOption('');
    await expect(overall).toHaveCount(0);
    await expect(groups).toHaveCount(0);
    await expectCleanNetwork(request, baseURL, network, ['PRIVATE_AMOUNT', 'PRIVATE_GROUP', 'before.csv', 'after.csv']);
    expect(await cspViolations(page)).toEqual([]);
    expect(network.consoleErrors).toEqual([]);
  });

  test('on a phone, Compare keeps focus and View result goes to the first result (#220)', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const cue = page.locator('[data-field="result-cue"]');
    await choose(page, 'left', 'before.csv', Buffer.from('id,amount\n1,10\n2,20\n'));
    await choose(page, 'right', 'after.csv', Buffer.from('id,amount\n1,10\n2,25\n'));
    // Reading the files isn't a result.
    const compare = page.getByRole('button', { name: 'Compare', exact: true });
    // The first file starts the engine, which can take longer than the usual 5 s.
    await expect(compare).toBeEnabled({ timeout: 30_000 });
    await expect(cue).toHaveCount(0);
    await page.getByLabel('Numeric measure', { exact: true }).selectOption('amount');
    // Compare sits at the bottom of the screen, so the result always starts below it. Without this,
    // focusing Compare scrolls the page smoothly and can stop with the result just in view: no cue.
    await compare.evaluate((el) => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
    await compare.press('Enter');
    await expect(kpi(page, 'changed')).toHaveText('1');
    await expect(compare).toBeFocused();
    // The totals come first, so that is where the cue leads.
    const totals = page.getByRole('region', { name: 'Measure results' });
    await expect(cue).toBeVisible();
    await cue.getByRole('button', { name: 'View result', exact: true }).press('Enter');
    await expect(cue).toHaveCount(0);
    await expect(totals).toBeInViewport();
    // A changed option clears the result, so nothing is left to view.
    await page.getByLabel('Numeric measure', { exact: true }).selectOption('');
    await expect(cue).toHaveCount(0);
  });

  test('refuses duplicate keys and a key missing on one side', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await choose(page, 'left', 'dup_left.csv', fixture('duplicate_keys_left.csv'));
    await choose(page, 'right', 'dup_right.csv', fixture('duplicate_keys_right.csv'));
    await expect(page.getByRole('checkbox', { name: 'id' })).toBeChecked();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('DUPLICATE_KEYS');
    await expect(page.getByRole('alert')).toContainText('"2" ×2; "4" ×3');
    await expect(page.locator('.diff-result')).toHaveCount(0);

    await choose(page, 'left', 'schema_left.csv', fixture('schema_left.csv'));
    await choose(page, 'right', 'schema_right.csv', fixture('schema_right.csv'));
    const schema = page.getByRole('region', { name: 'Schema changes' });
    await expect(schema).toContainText('legacy_code');
    await expect(schema).toContainText('BIGINT → VARCHAR');
    // A column only one file has is never offered as a key.
    await expect(page.getByRole('checkbox', { name: 'legacy_code' })).toHaveCount(0);
  });

  test('says why BIGINT keys against DECIMAL keys match nothing (#5)', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await choose(page, 'left', 'l.csv', Buffer.from('id,v\n1,a\n2,b\n'));
    await choose(page, 'right', 'r.csv', Buffer.from('id,v\n1.00,a\n2.00,b\n'));
    await page.getByRole('checkbox', { name: 'id' }).check();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'removed')).toHaveText('2');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="KEY_TYPE_MISMATCH"]') })).toContainText('such as 1 and 1.00');
  });

  test('keeps long JSON whole numbers exact, and warns where a number is rounded', async ({ page }) => {
    const status = (code: string) => page.getByRole('status').filter({ has: page.locator(`[data-note="${code}"]`) });
    const compare = async (left: string, right: string) => {
      await page.goto(PAGE, { waitUntil: 'networkidle' });
      await choose(page, 'left', 'l.json', Buffer.from(left));
      await choose(page, 'right', 'r.json', Buffer.from(right));
      await page.getByRole('checkbox', { name: 'id' }).check();
      await page.getByRole('button', { name: 'Compare', exact: true }).click();
    };
    await compare('[{"id":1,"v":10000000000000000003},{"id":2,"v":7}]', '[{"id":1,"v":10000000000000000002},{"id":2,"v":7}]');
    await expect(kpi(page, 'changed')).toHaveText('1');
    await expect(page.getByText('10000000000000000003', { exact: true }).first()).toBeVisible();
    await expect(status('PRECISION_LOSS')).toHaveCount(0);

    // Rounded on import, in the left file.
    await compare('[{"id":1,"v":9007199254740993},{"id":2,"v":1.25}]', '[{"id":1,"v":9007199254740992},{"id":2,"v":1.25}]');
    await expect(kpi(page, 'changed')).toHaveText('0');
    await expect(status('PRECISION_LOSS')).toContainText('"v" (9007199254740993 is read as 9007199254740992)');

    // Rounded only by the comparison: BIGINT against DOUBLE.
    await compare('[{"id":1,"v":9007199254740993}]', '[{"id":1,"v":9007199254740992},{"id":2,"v":1.25}]');
    await expect(kpi(page, 'changed')).toHaveText('0');
    await expect(status('COMPARED_AS_DOUBLE')).toContainText('1 value on the left has more digits than that');
  });

  test('shows numbers inside nested values as numbers, and only text in quotes (#146)', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await choose(page, 'left', 'l.json', Buffer.from('[{"id":1,"m":{"n":1,"s":"1"},"l":[9007199254740993]},{"id":2,"m":{"n":5,"s":"5"},"l":[]}]'));
    await choose(page, 'right', 'r.json', Buffer.from('[{"id":1,"m":{"n":2,"s":"1"},"l":[9007199254740995]},{"id":3,"m":{"n":7,"s":"7"},"l":[]}]'));
    await page.getByRole('checkbox', { name: 'id' }).check();
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'changed')).toHaveText('1');
    const changed = page.getByRole('region', { name: 'Changed rows', exact: true });
    await expect(changed.locator('.diff-before .dv-nested')).toHaveText(['{"n":1,"s":"1"}', '[9007199254740993]']);
    await expect(changed.locator('.diff-after .dv-nested')).toHaveText(['{"n":2,"s":"1"}', '[9007199254740995]']);
    await expect(page.getByRole('region', { name: /^Removed rows/ }).locator('.dv-nested')).toHaveText(['{"n":5,"s":"5"}', '[]']);
    await expect(page.getByRole('region', { name: /^Added rows/ }).locator('.dv-nested')).toHaveText(['{"n":7,"s":"7"}', '[]']);
  });

  test('renders XSS-shaped names and values as text', async ({ page, context }) => {
    const w = await watch(page, context);
    let dialogs = 0;
    page.on('dialog', (d) => {
      dialogs += 1;
      void d.dismiss();
    });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const name = '<img src=x onerror=alert(1)>';
    const header = `id,"${name}"`;
    await choose(page, 'left', '<b>left</b>.csv', Buffer.from(`${header}\n1,<script>alert(2)</script>\n`));
    await choose(page, 'right', 'right.csv', Buffer.from(`${header}\n1,"<svg onload=alert(3)>"\n2,x\n`));
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'changed')).toHaveText('1');
    const changed = page.getByRole('region', { name: 'Changed rows', exact: true });
    await expect(changed).toContainText(name);
    await expect(changed).toContainText('<script>alert(2)</script>');
    await expect(changed).toContainText('<svg onload=alert(3)>');
    await expect(page.locator('.diff-tool img, .diff-tool script, .diff-tool svg[onload]')).toHaveCount(0);
    await expect(page.locator('.diff-side-file').first()).toContainText('<b>left</b>.csv');
    // The drift chart names the column as text too.
    await page.getByRole('img', { name: /^Columns that differ/ }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.diff-drift .dok-viz-readout')).toHaveText(`${name}: 100%, 1 row`);

    // Identical files: the strip is all unchanged, and there is no drift chart.
    await choose(page, 'right', 'same.csv', Buffer.from(`${header}\n1,<script>alert(2)</script>\n`));
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(kpi(page, 'unchanged')).toHaveText('1');
    await expect(page.locator('.diff-composition rect.dok-viz-mark')).toHaveCount(1);
    await expect(page.locator('.diff-drift')).toHaveCount(0);
    expect(dialogs).toBe(0);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('first visit works offline, by keyboard, and reflows at 320 px in light and dark', async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    const sample = page.getByRole('button', { name: 'Try a sample', exact: true });
    await sample.focus();
    await page.keyboard.press('Enter');
    await expect(kpi(page, 'changed')).toHaveText('3');
    // Keyboard: the NULL rule changes with the arrow keys, and Compare submits.
    await page.getByRole('radio', { name: 'NULL matches NULL' }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('radio', { name: /NULL never matches/ })).toBeChecked();
    await page.getByRole('button', { name: 'Compare', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(kpi(page, 'changed')).toHaveText('4');

    await page.setViewportSize({ width: 320, height: 640 });
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), theme).toBe(true);
    }
    expect(w.consoleErrors).toEqual([]);
  });
});

test.describe('Data Diff charts on a phone', () => {
  test.use({ viewport: { width: 320, height: 720 }, hasTouch: true });

  test('one tap hint and a persistent percentage readout on the second chart', async ({ page }, info) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    const charts = page.locator('.diff-visuals');
    await expect(charts.locator('.dok-viz-tap:visible')).toHaveCount(1, { timeout: 15_000 });
    await expect(charts.locator('.dok-viz-hover:visible')).toHaveCount(0);
    const drift = charts.locator('.diff-drift');
    await drift.locator('rect.dok-viz-mark').first().tap();
    await expect(drift.locator('.dok-viz-readout')).toHaveText(/: 14\.3%, 1 row$/);
    await expect(drift.locator('.dok-viz-readout')).toBeVisible();
    await charts.screenshot({ path: info.outputPath('diff-phone.png') });
  });
});

test('DAT-07 file buttons align even when one hint wraps', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  for (const width of [1440, 1366, 1024]) {
    await page.setViewportSize({ width, height: 800 });
    const tops = await page.locator('.diff-side button').evaluateAll((buttons) =>
      buttons.map((button) => Math.round(button.getBoundingClientRect().top)),
    );
    expect(tops).toHaveLength(2);
    expect(tops[0]).toBe(tops[1]);
  }
});
