import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

const PAGE = '/tools/join-checker/';
const FIXTURES = new URL('../../packages/tools/DAT-18/fixtures/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES));

const kpi = (page: Page, name: string) => page.locator(`[data-kpi="${name}"] .kpi-value`);
const check = (page: Page) => page.getByRole('button', { name: 'Check join', exact: true }).click();

async function choose(page: Page, side: 'left' | 'right', name: string, buffer: Buffer) {
  await page.locator(`[data-side-input="${side}"]`).setInputFiles({ name, mimeType: 'text/csv', buffer });
}

test.describe('DAT-18 join checker', () => {
  test('requires both keys when column names differ, even for identical IDs', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await choose(page, 'left', 'orders.csv', Buffer.from('order_id,total\n1,50\n2,90\n'));
    await choose(page, 'right', 'categories.csv', Buffer.from('category_id,title\n1,a\n2,b\n'));
    await expect(page.getByText(/These files have no matching column names/)).toBeVisible();
    const button = page.getByRole('button', { name: 'Check join', exact: true });
    await expect(page.getByLabel('Left column')).toHaveValue('');
    await expect(page.getByLabel('Right column')).toHaveValue('');
    await expect(button).toBeDisabled();
    await page.getByLabel('Left column').selectOption('order_id');
    await expect(button).toBeDisabled();
    await page.getByLabel('Right column').selectOption('category_id');
    await check(page);
    await expect(kpi(page, 'inner')).toHaveText('2');
  });

  test('checks two chosen files on differently named keys; nothing leaves the page and no URL holds input', async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    // The engine starts on the first file, never on page load.
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);
    await expect(page.locator('.limits-box')).toContainText('the join itself is never run');
    w.inputStarted();

    // Names and values are sentinels: none may appear in any request or in the URL.
    const left = 'PRIVATE_FK,PRIVATE_COL\nPRIVATE_A,1\nPRIVATE_A,2\nPRIVATE_B,3\nPRIVATE_ORPHAN,4\n';
    const right = 'PRIVATE_PK,PRIVATE_NAME\nPRIVATE_A,x\nPRIVATE_A,y\nPRIVATE_B,z\n';
    await choose(page, 'left', 'PRIVATE_LEFT.csv', Buffer.from(left));
    await choose(page, 'right', 'PRIVATE_RIGHT.csv', Buffer.from(right));
    // The first file starts the engine: on a cold preview its WASM takes a while to arrive.
    await expect(page.locator('.join-side-file').nth(1)).toContainText('3 records', { timeout: 30_000 });
    await page.getByLabel('Left column').selectOption('PRIVATE_FK');
    await page.getByLabel('Right column').selectOption('PRIVATE_PK');
    await check(page);
    await expect(kpi(page, 'cardinality')).toHaveText('N:M');
    // A: 2 × 2, B: 1 × 1.
    await expect(kpi(page, 'inner')).toHaveText('5');
    await expect(kpi(page, 'left')).toHaveText('6');
    await expect(kpi(page, 'right')).toHaveText('5');
    await expect(kpi(page, 'full')).toHaveText('6');
    await expect(page.getByRole('region', { name: 'Repeated keys' })).toContainText('"PRIVATE_A"');
    await expect(page.getByRole('region', { name: 'Left keys with no match' })).toContainText('"PRIVATE_ORPHAN"');

    expect(page.url()).toBe(new URL(PAGE, baseURL).href);
    await expectCleanNetwork(request, baseURL, w, ['PRIVATE_FK', 'PRIVATE_PK', 'PRIVATE_COL', 'PRIVATE_LEFT', 'PRIVATE_RIGHT', 'PRIVATE_ORPHAN']);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('the sample runs at once and shows cardinality, counts, orphans and hygiene; the NULL rule changes nothing it should not', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
    // The first sample also starts DuckDB, as with the first file above.
    await expect(kpi(page, 'cardinality')).toHaveText('N:M', { timeout: 30_000 });
    await expect(kpi(page, 'inner')).toHaveText('9');
    await expect(kpi(page, 'left')).toHaveText('13');
    await expect(kpi(page, 'right')).toHaveText('11');
    await expect(kpi(page, 'full')).toHaveText('15');
    await expect(page.locator('[data-kpi="left"] .kpi-sub')).toHaveText('+3 rows vs 10 left records');
    await expect(page.locator('[data-field="many-to-many"]')).toContainText('1 matched key repeats on both sides');
    const explanation = page.locator('.join-explanation');
    await expect(explanation).toContainText('10 left records into 13 rows (+3 extra rows, +30%)');
    await expect(explanation).toContainText('3 records on the left (orders.csv) each match 2 records on the right (customers.csv)');
    await expect(explanation).toContainText('That produces 6 rows for this key, adding 3 to the total.');
    const rows = page.getByRole('region', { name: 'Repeated keys' }).locator('tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator('td:not(.studio-rownum)')).toHaveText(['"C002"', '3', '2', '6', '3']);
    await expect(rows.nth(1).locator('td:not(.studio-rownum)')).toHaveText(['"C001"', '2', '1', '2', '0']);
    const hygiene = page.getByRole('region', { name: 'Key hygiene' });
    await expect(hygiene).toContainText('Leading or trailing whitespace');
    await expect(hygiene).toContainText('"c003" (left) would match "C003"');
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="NULL_KEYS"]') })).toBeVisible();

    await page.getByRole('radio', { name: /NULL matches NULL/ }).check();
    // Editing an option clears the old result.
    await expect(kpi(page, 'inner')).toHaveCount(0);
    await check(page);
    // customers has no NULL key, so nothing pairs with the order's NULL.
    await expect(kpi(page, 'inner')).toHaveText('9');
    expect(w.consoleErrors).toEqual([]);
  });

  test('explains one-to-many NULL matches on a phone and clears advice when the join stops growing', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await choose(page, 'left', 'export.csv', Buffer.from('area,id\nEU,\nUS,1\n'));
    await choose(page, 'right', 'export.csv', Buffer.from('area,id\nEU,\nEU,\nUS,1\n'));
    await expect(page.locator('.join-side-file').nth(1)).toContainText('3 records', { timeout: 30_000 });
    await page.getByRole('button', { name: 'Add a key column' }).click();
    const hint = page.getByText('Choose both columns for key 2 to check the join.');
    await expect(hint).toBeVisible();
    await expect(page.getByRole('button', { name: 'Check join', exact: true })).toBeDisabled();
    for (const side of ['Left', 'Right']) {
      await page.getByLabel(`${side} column 1`).selectOption('area');
      await page.getByLabel(`${side} column 2`).selectOption('id');
    }
    await expect(hint).toBeHidden();
    await page.getByRole('radio', { name: /NULL matches NULL/ }).check();
    await page.getByRole('button', { name: 'Check join', exact: true }).press('Enter');
    const explanation = page.locator('.join-explanation');
    await expect(explanation).toContainText('"area": "EU", "id": NULL');
    await expect(explanation).toContainText('1 record on the left (export.csv) matches 2 records on the right (export.csv)');
    await expect(explanation).toContainText('How can I fix this?');
    await expect(explanation.locator('p').first()).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('heading', { name: 'Result', exact: true })).toBeInViewport();
    await page.getByRole('radio', { name: /NULL never matches/ }).check();
    await check(page);
    await expect(explanation).toContainText('LEFT JOIN keeps all 2 rows. No key adds extra rows.');
    await expect(explanation).not.toContainText('How can I fix this?');
  });

  test('keeps keyboard focus on the button that ran the check (#220)', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const sample = page.getByRole('button', { name: 'Try a sample', exact: true });
    await sample.press('Enter');
    await expect(kpi(page, 'inner')).toBeVisible();
    await expect(sample).toBeFocused();
    const button = page.getByRole('button', { name: 'Check join', exact: true });
    await button.press('Enter');
    await expect(kpi(page, 'inner')).toBeVisible();
    await expect(button).toBeFocused();
  });

  test('counts a 4.9-billion-row N:M join without running it, and warns about mixed key types', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await choose(page, 'left', 'fanout_nm_left.csv', fixture('fanout_nm_left.csv'));
    await choose(page, 'right', 'fanout_nm_right.csv', fixture('fanout_nm_right.csv'));
    await expect(page.getByLabel('Left column')).toHaveValue('account_id');
    await expect(page.getByText(/Suggested key.*account_id/)).toBeVisible();
    await check(page);
    await expect(kpi(page, 'inner')).toHaveText('4,900,000,001');
    await expect(kpi(page, 'full')).toHaveText('4,900,000,003');
    await expect(page.getByRole('region', { name: 'Repeated keys' })).toContainText('4,900,000,000');

    await choose(page, 'left', 'mixed_types_left.csv', fixture('mixed_types_left.csv'));
    await choose(page, 'right', 'mixed_types_right.csv', fixture('mixed_types_right.csv'));
    await check(page);
    await expect(page.getByRole('status').filter({ has: page.locator('[data-note="KEY_TYPE_MISMATCH"]') })).toContainText('such as 1 and 1.00');
    await expect(kpi(page, 'inner')).toHaveText('0');
  });

  test('an unreadable file shows an error and nothing is checked', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await choose(page, 'left', 'empty.csv', Buffer.from(''));
    await expect(page.locator('[data-side="left"]').getByRole('alert')).toContainText('Left file:');
    await expect(page.getByRole('button', { name: 'Check join', exact: true })).toHaveCount(0);
  });

  test('Data Diff sends repeated keys here', async ({ page }) => {
    await page.goto('/tools/data-diff/', { waitUntil: 'networkidle' });
    const dat07 = new URL('../../packages/tools/DAT-07/fixtures/', import.meta.url);
    await choose(page, 'left', 'dup_left.csv', readFileSync(new URL('duplicate_keys_left.csv', dat07)));
    await choose(page, 'right', 'dup_right.csv', readFileSync(new URL('duplicate_keys_right.csv', dat07)));
    await page.getByRole('button', { name: 'Compare', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Join Checker shows what a join on these keys would return');
    await page.getByRole('link', { name: 'Join Checker', exact: true }).click();
    await expect(page).toHaveURL(/\/tools\/join-checker\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Join Checker');
  });

  test('renders XSS-shaped names and values as text, and reflows at 320 px in light and dark', async ({ page, context }) => {
    const w = await watch(page, context);
    let dialogs = 0;
    page.on('dialog', (d) => {
      dialogs += 1;
      void d.dismiss();
    });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const name = '<img src=x onerror=alert(1)>';
    await choose(page, 'left', '<b>left</b>.csv', Buffer.from(`"${name}",v\n<script>alert(2)</script>,1\n<script>alert(2)</script>,2\n`));
    await choose(page, 'right', 'right.csv', Buffer.from(`"${name}",w\n<script>alert(2)</script>,x\n<svg onload=alert(3)>,y\n`));
    await check(page);
    await expect(kpi(page, 'inner')).toHaveText('2');
    await expect(page.getByRole('region', { name: 'Repeated keys' })).toContainText('<script>alert(2)</script>');
    await expect(page.getByRole('region', { name: 'Right keys with no match' })).toContainText('<svg onload=alert(3)>');
    await expect(page.locator('.join-tool img, .join-tool script, .join-tool svg[onload]')).toHaveCount(0);
    await expect(page.locator('.join-side-file').first()).toContainText('<b>left</b>.csv');

    await page.setViewportSize({ width: 320, height: 640 });
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), theme).toBe(true);
    }
    expect(dialogs).toBe(0);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });
});
