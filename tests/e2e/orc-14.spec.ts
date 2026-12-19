/** ORC-14 incremental load simulator: the runs, the timeline, errors, sharing and the network check. */
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

const PATH = '/tools/incremental-load-simulator/';
const result = (page: Page) => page.getByRole('region', { name: 'Simulated runs', exact: true });
const field = (page: Page, name: string) => result(page).locator(`[data-field="${name}"]`);
const rows = (page: Page) => page.getByLabel('Rows: id, updated_at, visible_at', { exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('ORC-14 shows misses and repeats, refuses bad input and sends nothing @smoke', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await expect(field(page, 'missed')).toHaveText('2');
  w.inputStarted();

  // The same rows under each filter.
  await button(page, 'Filter with >=').click();
  await expect(field(page, 'missed')).toHaveText('1');
  await expect(field(page, 'repeatReads')).toHaveText('3');
  await button(page, 'Cursor on (updated_at, id)').click();
  await expect(field(page, 'where')).toHaveText('WHERE (updated_at, id) > (:last_updated_at, :last_id)');
  await page.getByLabel('SQL dialect', { exact: true }).selectOption('sqlserver');
  await expect(field(page, 'where')).toContainText('OR id > @last_id');

  // A changed setting runs live.
  await button(page, 'Try a sample').click();
  await expect(field(page, 'missed')).toHaveText('2');
  await page.getByLabel('Lookback (minutes)', { exact: true }).fill('11');
  await expect(field(page, 'missed')).toHaveText('0');

  // Errors: under the field while typing, in an alert after a manual run.
  await page.getByLabel('Lookback (minutes)', { exact: true }).fill('');
  await expect(page.getByText('The lookback must be a whole number of minutes')).toBeVisible();
  await page.getByLabel('Lookback (minutes)', { exact: true }).fill('0');
  await page.getByLabel('Run times', { exact: true }).fill('11:00, 10:00');
  await button(page, 'Simulate runs').click();
  await expect(page.getByRole('alert')).toContainText('RUNS_OUT_OF_ORDER');
  await page.getByLabel('Run times', { exact: true }).fill('10:00, 11:00');
  await rows(page).fill('<img src=https://ORC14_PRIVATE.invalid/x>, 10:00');
  await rows(page).press('ControlOrMeta+Enter');
  await expect(page.getByRole('alert')).toContainText('INVALID_ROW');
  expect(await page.locator('img[src*="ORC14_PRIVATE"]').count()).toBe(0);

  await rows(page).fill('424242, 09:17:31\n424243, 09:17:31, 10:05');
  await rows(page).press('ControlOrMeta+Enter');
  await expect(field(page, 'missed')).toHaveText('1');

  expect(w.requests.filter((r) => r.afterInput)).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, ['ORC14_PRIVATE', '424242', '09:17:31']);
  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  expect(await page.evaluate(() => Object.values(localStorage).join(''))).not.toContain('424242');
});

test('ORC-14 timeline runs are buttons that move with the arrow keys', async ({ page }) => {
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const timeline = page.getByRole('region', { name: 'Timeline', exact: true });
  const run = (n: number) => timeline.locator(`[data-run="${n}"]`);
  // Opens on the first run that misses a row.
  await expect(run(2)).toHaveAttribute('aria-pressed', 'true');
  await expect(field(page, 'run-detail')).toContainText('updated_at > 10:00');
  await expect(run(2)).toHaveAccessibleName('Run 2 at 11:00: 2 new, 0 again, 1 missed');

  await run(2).focus();
  await page.keyboard.press('ArrowRight');
  await expect(run(3)).toBeFocused();
  await expect(run(3)).toHaveAttribute('aria-pressed', 'true');
  await expect(field(page, 'run-detail')).toContainText('updated_at > 10:50');
  await page.keyboard.press('Home');
  await expect(field(page, 'run-detail')).toContainText('reads every row');

  await run(4).click();
  await expect(page.getByRole('heading', { name: 'Run 4 at 13:00', exact: true })).toBeVisible();
  await button(page, 'Run 1').click();
  await expect(run(1)).toHaveAttribute('aria-pressed', 'true');
});

test('ORC-14 links carry the rows only when asked, and never run', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Clipboard read permissions are Chromium-only.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await rows(page).fill('7, 09:00');
  const copied = async () => {
    const url = await page.evaluate(() => navigator.clipboard.readText());
    return { url, state: JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString()) };
  };
  await button(page, 'Copy share link').click();
  await expect(page.getByText('Link copied without the rows.', { exact: true })).toBeVisible();
  expect((await copied()).state.input).toBeUndefined();
  await page.getByLabel('Include rows in link', { exact: true }).check();
  await button(page, 'Copy share link').click();
  await expect(page.getByText('Link copied with the rows.', { exact: true })).toBeVisible();
  const { url, state } = await copied();
  expect(state.input).toEqual({ rows: '7, 09:00' });

  const opened = await context.newPage();
  await opened.goto(url, { waitUntil: 'networkidle' });
  await expect(rows(opened)).toHaveValue('7, 09:00');
  await expect(field(opened, 'verdict')).toHaveCount(0);
  await button(opened, 'Simulate runs').click();
  await expect(field(opened, 'missed')).toHaveText('0');
});

test('ORC-14 keeps the copy message when a live run follows it', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Clipboard permissions are Chromium-only.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.clock.install();
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  const copied = page.getByText('Link copied without the rows.', { exact: true });
  await rows(page).fill('7, 09:00');
  await button(page, 'Copy share link').click();
  await expect(copied).toBeVisible();
  // The edit's live run comes 200 ms after typing, so after the copy.
  await page.clock.runFor(250);
  await expect(field(page, 'missed')).toHaveText('0');
  await expect(copied).toBeVisible();
});
