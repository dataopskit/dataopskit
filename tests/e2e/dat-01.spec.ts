import { expect, test, type Page } from '@playwright/test';
import { chooseFile, cspViolations, downloadFrom, dropFile, expectCleanNetwork, fixture, watch } from './data-studio.ts';

const PAGE = '/tools/column-profiler/';

test.describe('DAT-01 column profiler', () => {
  test('profiles the sample and a dropped Parquet file over every record; no request carries input', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
    await expect(page.locator('.limits-box')).toContainText('NULL and empty text are counted separately.');
    await expect(page.getByRole('tab', { name: 'Profile' })).toHaveAttribute('aria-selected', 'true');
    w.inputStarted();

    await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
    const profile = page.getByRole('region', { name: 'Column profile', exact: true });
    await expect(profile).toContainText('Profile of all 6 records');

    await dropFile(page, '.studio-dropzone', 'PRIVATE_SENTINEL.parquet', fixture('orders-snappy.parquet'));
    await expect(profile).toContainText('Profile of all 3 records');
    const amount = profile.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'amount', exact: true }) });
    await expect(amount).toContainText('DECIMAL(10,2)');
    await expect(amount).toContainText('0.50');
    await expect(amount).toContainText('12.50');
    await expect(amount).toContainText('8.485281');
    const id = profile.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'id', exact: true }) });
    // Exact beyond 2^53 in the top value, min, max, mean and median.
    await expect(id.locator('.dv-text, .mono').filter({ hasText: /^9007199254740993$/ })).toHaveCount(5);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_SENTINEL']);
  });

  test('counts NULL and empty text separately and keeps text as text', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await chooseFile(page, 'quoted.csv', fixture('quoted.csv'), 'text/csv');
    const profile = page.getByRole('region', { name: 'Column profile', exact: true });
    await expect(profile).toContainText('Profile of all 5 records');
    const label = profile.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'étiquette' }) });
    const cells = label.getByRole('cell');
    await expect(cells.nth(1)).toHaveText('1'); // missing
    await expect(cells.nth(2)).toHaveText('1'); // empty
    await expect(cells.nth(3)).toHaveText('4'); // distinct
    await expect(label.locator('.dv-empty').first()).toBeVisible();
  });

  test('finishes a profile that was running when you switched tabs', async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    // 80,000 rows × 30 number columns (about 14 MiB): exact statistics take several queries per
    // column, so the profile is still running when the tab changes.
    const header = Array.from({ length: 30 }, (_, c) => `c${c}`).join(',');
    const lines = [header];
    for (let i = 0; i < 80_000; i += 1) lines.push(Array.from({ length: 30 }, (_, c) => (i * (c + 7)) % 100_003).join(','));
    await chooseFile(page, 'big.csv', Buffer.from(`${lines.join('\n')}\n`), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('big.csv: 80,000 records', { timeout: 30_000 });
    // Leave while the profile is still computing, then come back.
    await page.getByRole('tab', { name: 'Preview', exact: true }).click();
    await expect(page.getByRole('region', { name: /^First 100 of 80,000 records/ })).toBeVisible();
    await page.getByRole('tab', { name: 'Profile', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Column profile', exact: true })).toContainText('Profile of all 80,000 records', {
      timeout: 60_000,
    });
  });

  test('profiles 1,500 columns with progress; Cancel keeps the file, and Profile again finishes', { tag: '@smoke' }, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const row = (r: number) => Array.from({ length: 1500 }, (_, c) => (c % 2 ? c + r : `v${r % 2}`)).join(',');
    const text = [Array.from({ length: 1500 }, (_, c) => `c${c}`).join(','), row(0), row(1), row(2)].join('\n');
    await chooseFile(page, 'wide.csv', Buffer.from(`${text}\n`), 'text/csv');
    const panel = page.getByRole('tabpanel', { name: 'Profile', exact: true });
    const profile = page.getByRole('region', { name: 'Column profile', exact: true });
    const progress = panel.getByRole('progressbar', { name: 'Columns profiled' });
    const cancel = panel.getByRole('button', { name: 'Cancel', exact: true });
    const again = panel.getByRole('button', { name: 'Profile again', exact: true });

    await expect(progress).toHaveAttribute('max', '1500', { timeout: 30_000 });
    await expect.poll(async () => Number(await progress.getAttribute('value'))).toBeGreaterThan(0);
    // The count beside the bar fits on a phone.
    await expect(panel.locator('.engine-download')).toContainText('of 1,500 columns');
    const right = (el: Element) => el.getBoundingClientRect().right;
    expect(await panel.locator('.engine-download-percent').evaluate(right)).toBeLessThanOrEqual(await panel.evaluate(right));
    await cancel.press('Enter');
    await expect(panel.getByRole('status')).toHaveText('Profile cancelled. Your file is still open.');
    await expect(progress).toHaveCount(0);
    // Nothing half done is shown, now or once the last query has finished.
    await expect(again).toBeFocused();
    await expect(page.locator('.studio-status')).toContainText('wide.csv: 3 records, 1,500 columns');
    await expect(profile).toHaveCount(0);

    // The same button starts it again, from the start, without choosing the file again.
    await again.press('Enter');
    await expect(cancel).toBeFocused();
    await expect(profile).toContainText('Profile of all 3 records', { timeout: 60_000 });
    await expect(profile).toBeFocused();
    await expect(profile.locator('tbody tr')).toHaveCount(1500);
    const last = profile.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'c1499', exact: true }) });
    await expect(last.getByRole('cell')).toContainText(['BIGINT', '0', '0', '3', '1499', '1499', '1501', '1500', '1500', '1']);
    await expect(page.getByText('Shapes for the first 100 of 1,500 columns.')).toBeVisible();
    await expect(panel.getByRole('alert')).toHaveCount(0);
  });

  test('a new file takes over from a wide one that is still being profiled', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const text = [Array.from({ length: 1500 }, (_, c) => `c${c}`).join(','), Array.from({ length: 1500 }, (_, c) => c).join(',')].join('\n');
    await chooseFile(page, 'wide.csv', Buffer.from(`${text}\n`), 'text/csv');
    await expect(page.getByRole('progressbar', { name: 'Columns profiled' })).toBeVisible({ timeout: 30_000 });
    await chooseFile(page, 'small.csv', Buffer.from('c0,c1\n7,8\n7,9\n'), 'text/csv');
    const profile = page.getByRole('region', { name: 'Column profile', exact: true });
    await expect(profile).toContainText('Profile of all 2 records', { timeout: 15_000 });
    await expect(profile.locator('tbody tr')).toHaveCount(2);
    // A file this narrow never shows the bar.
    await expect(page.getByRole('progressbar', { name: 'Columns profiled' })).toHaveCount(0);
  });

  // #142: a card per column with completeness, and a histogram or the top values.
  test('draws column shapes; names and values stay text; no request carries input', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    w.inputStarted();
    const csv = [
      'PRIVATE_NUM,<img src=x onerror=alert(1)>,day',
      '1,<b>PRIVATE_VALUE</b>,2026-01-01',
      '2,<b>PRIVATE_VALUE</b>,2026-01-02',
      '3,other,2026-01-03',
      ',other,2026-01-04',
      '5,third,2026-01-05',
    ].join('\n');
    await chooseFile(page, 'PRIVATE_SHAPES.csv', Buffer.from(`${csv}\n`), 'text/csv');
    const card = (name: string) => page.locator('.dat01-shape').filter({ has: page.locator('.dat01-shape-name .dv-text', { hasText: name }) });
    await expect(page.locator('.dat01-shape')).toHaveCount(3);

    // Integers 1 to 5: one bin per value, 4 of them filled.
    const num = card('PRIVATE_NUM');
    await expect(num.locator('.dat01-histogram rect.dok-viz-mark')).toHaveCount(4);
    await num.locator('.dat01-histogram svg').focus();
    await page.keyboard.press('ArrowRight');
    await expect(num.locator('.dat01-histogram .dok-viz-readout')).toHaveText('1 to 2: 1');
    await expect(num.locator('.dat01-histogram .dok-viz-readout')).toBeVisible();
    await num.locator('.dat01-complete svg').focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(num.locator('.dat01-complete .dok-viz-readout')).toHaveText('NULL: 1 row (20%)');

    // An XSS-shaped column name and values render as text in the heading and the top-values bars.
    const xss = card('<img src=x onerror=alert(1)>');
    await expect(xss.locator('.dat01-top .dok-viz-label').first()).toHaveText('<b>PRIVATE_VALU…');
    await xss.locator('.dat01-top svg').focus();
    await page.keyboard.press('ArrowRight');
    await expect(xss.locator('.dat01-top .dok-viz-readout')).toHaveText('<b>PRIVATE_VALUE</b>: 2 (40%)');
    await expect(page.locator('.dat01-shapes img, .dat01-shapes b')).toHaveCount(0);

    await expect(card('day').locator('.dat01-histogram')).toBeVisible();
    expect(await page.locator('.dat01-shapes [style]').count()).toBe(0);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_NUM', 'PRIVATE_VALUE', 'PRIVATE_SHAPES']);
  });

  test('writes numbers inside nested values as numbers in the shapes and the downloads (#146)', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const json = '[{"id":1,"m":{"n":1,"s":"1"},"l":[9007199254740993]},{"id":2,"m":{"n":1,"s":"1"},"l":[9007199254740993]}]';
    await chooseFile(page, 'nested.json', Buffer.from(json), 'application/json');
    await expect(page.getByRole('region', { name: 'Column profile', exact: true })).toContainText('Profile of all 2 records');

    const m = page.locator('.dat01-shape[data-column="m"]');
    await m.locator('.dat01-top svg').focus();
    await page.keyboard.press('ArrowRight');
    await expect(m.locator('.dat01-top .dok-viz-readout')).toHaveText('{"n":1,"s":"1"}: 2 (100%)');

    const profile = await downloadFrom(page, 'JSON');
    expect(profile.text).toContain('"top_values":[{"value":{"n":1,"s":"1"},"count":2}]');
    expect(profile.text).toContain('"top_values":[{"value":[9007199254740993],"count":2}]');
    const dictionary = await downloadFrom(page, 'the data dictionary as CSV');
    expect(dictionary.text).toContain('m,"STRUCT<n BIGINT, s VARCHAR>",0,1,"[{""n"":1,""s"":""1""}]",""');
    expect(dictionary.text).toContain('l,LIST<BIGINT>,0,1,[[9007199254740993]],""');
    await expect(page.getByText('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.')).toBeVisible();
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`column shapes reflow at 320 px (${colorScheme})`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 320, height: 900 });
      await page.goto(PAGE, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
      await expect(page.locator('.dat01-histogram').first()).toBeVisible();
      await noOverflow(page);
      await page.locator('.dat01-shapes').screenshot({ path: info.outputPath(`dat01-shapes-${colorScheme}.png`) });
    });
  }
});

async function noOverflow(page: Page) {
  const { width, scrollWidth } = await page.evaluate(async () => {
    await document.fonts.ready;
    return { width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth };
  });
  expect(scrollWidth, `overflows at ${width}px`).toBeLessThanOrEqual(width);
}
