import { expect, test } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

const PAGE = '/tools/airflow-logical-date-explainer/';
const SCHEDULE = '17 3 * * TUE';
const START = '2026-11-03T00:00:00Z';

test.describe('ORC-02 Airflow logical_date explainer', () => {
  test('explains both timetables and DST on an SVG timeline; no CSP violation; nothing leaves the page', { tag: '@smoke' }, async ({ page, context, request, baseURL }) => {
    const w = await watch(page, context);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await expect(page.locator('.limits-box')).toContainText('Five-field cron and Airflow presets only');
    // The synthetic sample is Airflow 2 daily UTC.
    const table = page.getByRole('region', { name: 'DAG run table' });
    await expect(table).toHaveCount(0);
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(table).toContainText('2026-12-06T00:00:00Z');
    await expect(page.locator('svg.orc02-timeline')).toBeVisible();
    w.inputStarted();

    // Monday 2026-12-07: logical_date and the run start differ by a day under CronDataIntervalTimetable…
    const run2 = table.getByRole('row').filter({ has: page.getByRole('button', { name: 'Run 2', exact: true }) });
    await expect(run2.getByRole('cell').nth(0)).toContainText('2026-12-07T00:00:00Z');
    await expect(run2.getByRole('cell').nth(3)).toContainText('2026-12-08T00:00:00Z');
    // …and match under CronTriggerTimetable.
    await page.getByLabel('Timetable').selectOption('CronTriggerTimetable');
    await page.getByRole('button', { name: 'Explain runs' }).click();
    const trigger = table.getByRole('row').filter({ has: page.getByRole('button', { name: 'Run 1', exact: true }) });
    await expect(trigger.getByRole('cell').nth(0)).toContainText('2026-12-07T00:00:00Z');
    await expect(trigger.getByRole('cell').nth(3)).toContainText('2026-12-07T00:00:00Z');
    await expect(trigger.getByRole('cell').nth(4)).toHaveText('0 h');

    // DST scenarios: a 23 h and a 25 h interval, marked on the timeline.
    await page.getByRole('button', { name: 'US spring forward (23 h interval)' }).click();
    await expect(table).toContainText('23 h (DST: clocks forward)');
    await expect(page.locator('.orc02-bar-short')).toHaveCount(1);
    await page.getByRole('button', { name: 'US fall back (25 h interval)' }).click();
    await expect(table).toContainText('25 h (DST: clocks back)');
    await expect(page.locator('.orc02-bar-long')).toHaveCount(1);
    await page.getByRole('button', { name: 'Backfill / catchup' }).click();
    await expect(table.getByText('Due by now')).toHaveCount(4);

    // Template cheat sheet follows the selected run.
    await page.getByRole('button', { name: 'Run 3', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Template values for run 3' })).toContainText('2026-12-03');

    // A typed schedule, and invalid input.
    await page.getByLabel('Schedule (cron or preset)').fill(SCHEDULE);
    await page.getByLabel('start_date (ISO instant with offset)').fill(START);
    await page.getByRole('button', { name: 'Explain runs' }).click();
    await expect(table).toContainText('2026-11-03T03:17:00Z');
    await page.getByLabel('DAG time zone (IANA)').fill('Mars/Olympus');
    await page.getByRole('button', { name: 'Explain runs' }).click();
    await expect(page.getByRole('alert')).toContainText('INVALID_TIMEZONE');

    expect(page.url()).not.toContain('#');
    expect(await cspViolations(page)).toEqual([]);
    expect(await page.locator('#orc-02-root [style]').count()).toBe(0);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, [SCHEDULE, START, 'Mars/Olympus']);
  });

  test('a dense schedule runs in a worker: the page stays responsive, shows it is busy and can cancel (#146)', async ({ page }) => {
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    const workers: string[] = [];
    page.on('worker', (w) => workers.push(new URL(w.url()).pathname));
    await page.getByLabel('Schedule (cron or preset)').fill('* * * * *');
    await page.getByLabel('DAG time zone (IANA)').fill('America/New_York');
    await page.getByLabel(/Runs to preview/).fill('8');
    const status = page.getByRole('status').filter({ hasText: 'Working out the runs' });
    const table = page.getByRole('region', { name: 'DAG run table' });

    await page.getByRole('button', { name: 'Explain runs' }).click();
    await expect(status).toBeVisible();
    // The main thread is free: typing works while the worker runs, and the edit cancels it.
    await page.getByLabel('DAG time zone (IANA)').fill('America/Chicago');
    await expect(status).toHaveCount(0);
    await expect(table).toHaveCount(0);

    await page.getByRole('button', { name: 'Explain runs' }).click();
    await expect(status).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(status).toHaveCount(0);
    await expect(table).toHaveCount(0);

    await page.getByRole('button', { name: 'Explain runs' }).click();
    await expect(table).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: /runs of \* \* \* \* \* in America\/Chicago/ })).toBeVisible();
    expect(workers.some((p) => /^\/_astro\/worker-[\w-]+\.js$/.test(p))).toBe(true);
  });

  test('the share link leaves out the schedule unless asked, and opening it does not run', async ({ page, context, browserName }) => {
    test.skip(browserName !== 'chromium', 'Reading back the clipboard needs Chromium-only Playwright permissions.');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await page.getByLabel('Schedule (cron or preset)').fill(SCHEDULE);
    await page.getByLabel('start_date (ISO instant with offset)').fill(START);
    await page.getByLabel('DAG time zone (IANA)').fill('Europe/London');
    const decode = (link: string) => JSON.parse(Buffer.from(link.split('#state=')[1]!, 'base64url').toString()) as { input?: { schedule: string }; options: { timezone: string } };

    await page.getByRole('button', { name: 'Copy share link' }).click();
    await expect(page.getByText('Link copied.', { exact: true })).toBeVisible();
    const settingsOnly = await page.evaluate(() => navigator.clipboard.readText());
    expect(decode(settingsOnly).input).toBeUndefined();
    expect(decode(settingsOnly).options.timezone).toBe('Europe/London');

    await page.getByLabel('Include schedule and start_date in link').check();
    await page.getByRole('button', { name: 'Copy share link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe(settingsOnly);
    const withInput = await page.evaluate(() => navigator.clipboard.readText());
    expect(decode(withInput).input?.schedule).toBe(SCHEDULE);
    expect(await page.evaluate(() => Object.values(localStorage).join(''))).not.toContain(SCHEDULE);

    const opened = await context.newPage();
    await opened.goto(withInput, { waitUntil: 'networkidle' });
    await expect(opened.getByLabel('Schedule (cron or preset)')).toHaveValue(SCHEDULE);
    await expect(opened.getByRole('region', { name: 'DAG run table' })).toHaveCount(0);
    await expect(opened.getByRole('status').filter({ hasText: 'Settings loaded from the link' })).toBeVisible();

    // Clear empties the schedule and the result, and unticks the include box; the settings stay.
    await page.getByRole('button', { name: 'Explain runs' }).click();
    await expect(page.getByRole('region', { name: 'DAG run table' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByLabel('Include schedule and start_date in link')).not.toBeChecked();
    await expect(page.getByLabel('Schedule (cron or preset)')).toHaveValue('');
    await expect(page.getByLabel('DAG time zone (IANA)')).toHaveValue('Europe/London');
    await expect(page.getByRole('region', { name: 'DAG run table' })).toHaveCount(0);
  });

  test('first visit works offline, by keyboard, at 375px in light and dark themes', async ({ page, context }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 60_000 });
    await context.setOffline(true);

    await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
    const schedule = page.getByLabel('Schedule (cron or preset)');
    await schedule.fill('0 9 * * *');
    await schedule.press('Enter');
    await expect(page.getByRole('region', { name: 'DAG run table' })).toContainText('2026-12-06T09:00:00Z');

    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
        await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), theme).toBe(true);
    }
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('ends the Updating state with an error when the worker cannot start during a live run', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'Worker', {
        configurable: true,
        value: function BrokenWorker() {
          throw new Error('blocked in test');
        },
      });
    });
    await page.goto(PAGE, { waitUntil: 'networkidle' });
    await page.getByLabel('Schedule (cron or preset)').fill('0 10 * * *');
    await expect(page.locator('.toast-status')).toContainText('Could not start the local worker');
    await expect(page.locator('.result-panel')).not.toHaveAttribute('data-live', 'updating');
  });
});
