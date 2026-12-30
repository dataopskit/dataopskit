import { expect, test } from '@playwright/test';
import { cspViolations, downloadFrom, expectCleanNetwork, watch } from './data-studio.ts';

const PAGE = '/tools/dim-date-fiscal-calendar/';

test('SQL-24 shows the NRF 4-5-4 sample on load, exports CSV and SQL, handles errors, and sends nothing @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  network.inputStarted();

  // Sample runs on load: 2023-01-01..2029-12-31 NRF 4-5-4 with two 53-week years.
  await expect(page.locator('[data-field="totalDays"]')).toHaveText('2,557');
  await expect(page.locator('[data-field="fiftyThreeWeekYears"]')).toHaveText('FY2023, FY2028');
  await expect(page.locator('tr[data-fiscal-year="2023"][data-53-week="true"]')).toContainText('53-week year');
  await expect(page.locator('tr[data-fiscal-year="2028"][data-53-week="true"]')).toContainText('53-week year');
  await expect(page.locator('[data-field="sql"]')).toContainText('TABLE(GENERATOR(ROWCOUNT => 2557))');

  // Switch to DuckDB, custom table name and mid-month calendar fiscal year (April 6).
  await page.getByLabel('Start date').fill('2025-04-05');
  await page.getByLabel('End date').fill('2025-04-07');
  await page.getByLabel('SQL dialect').selectOption('duckdb');
  await page.getByLabel('Table name').fill('PRIVATE_SCHEMA.dim_uk_tax');
  await page.getByLabel('Fiscal pattern').selectOption('calendar');
  await page.getByLabel('Fiscal start month').selectOption('4');
  await page.getByLabel('Fiscal start day').selectOption('6');
  await page.getByRole('button', { name: 'Generate calendar', exact: true }).click();

  await expect(page.locator('[data-field="totalDays"]')).toHaveText('3');
  await expect(page.locator('[data-field="sql"]')).toContainText('CREATE TABLE "PRIVATE_SCHEMA"."dim_uk_tax"');
  await expect(page.locator('[data-field="sql"]')).toContainText('WHERE NOT EXISTS (SELECT 1 FROM "PRIVATE_SCHEMA"."dim_uk_tax")');
  await expect(page.locator('[data-field="sql"]')).toContainText('generate_series');

  // Opt-in destructive SQL toggle warns visibly and switches to CREATE OR REPLACE TABLE.
  const replaceBox = page.getByLabel('Replace existing table in generated SQL (destructive)');
  await replaceBox.check();
  await expect(page.locator('[data-field="sql"]')).toContainText('CREATE OR REPLACE TABLE "PRIVATE_SCHEMA"."dim_uk_tax"');
  await expect(page.locator('.result-panel [data-note="REPLACE_EXISTING_TABLE"]')).toBeVisible();
  await replaceBox.uncheck();
  await expect(page.locator('[data-field="sql"]')).not.toContainText('CREATE OR REPLACE');

  const csv = await downloadFrom(page, 'CSV (3 rows)');
  expect(csv.text).toContain('2025-04-05');
  expect(csv.text).toContain('2025-04-06');

  // Invalid date: live run keeps last valid result marked stale and disables CSV download; manual submit shows alert.
  await page.getByLabel('Start date').fill('2025-02-29');
  await expect(page.locator('.result-panel')).toHaveAttribute('data-live', 'stale');
  await expect(page.getByRole('button', { name: /Download CSV/ })).toBeDisabled();
  await page.getByRole('button', { name: 'Generate calendar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('INVALID_START_DATE');

  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_SCHEMA', 'dim_uk_tax']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('SQL-24 refuses a year before 1900 under the date it is in, and offers no download', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const start = page.getByLabel('Start date');
  const end = page.getByLabel('End date');
  // Both dates used to read as 1996 and build a calendar for it.
  await start.fill('0096-01-01');
  await end.fill('0096-12-31');
  await expect(start).toHaveAccessibleDescription(/0096-01-01.*1900-01-01 and 2199-12-31.*YEAR_OUT_OF_RANGE/);
  await expect(end).toHaveAccessibleDescription(/0096-12-31.*YEAR_OUT_OF_RANGE/);
  await expect(page.getByRole('button', { name: /Download CSV/ })).toBeDisabled();

  await page.getByRole('button', { name: 'Generate calendar', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('YEAR_OUT_OF_RANGE');
  await expect(page.locator('[data-field="totalDays"]')).toHaveCount(0);

  // Only the end date is wrong now, so only it is named. With no result to keep, the panel says so.
  await start.fill('1996-01-01');
  await expect(page.getByRole('alert')).not.toContainText('Start date');
  await expect(page.getByRole('alert')).toContainText('End date "0096-12-31"');
  await end.fill('1996-12-31');
  await expect(page.locator('[data-field="totalDays"]')).toContainText('366');
});

test('SQL-24 clears stale output instead of re-enabling downloads when both date fields are emptied', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await expect(page.locator('[data-field="totalDays"]')).toHaveText('2,557');

  // Emptying Start date marks the sample result stale and locks output actions.
  await page.getByLabel('Start date').fill('');
  await expect(page.locator('.result-panel')).toHaveAttribute('data-live', 'stale');
  await expect(page.getByRole('button', { name: /Download CSV/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Copy SQL', exact: true })).toBeDisabled();

  // Emptying End date too must clear the stale result rather than re-enabling downloads.
  await page.getByLabel('End date').fill('');
  await expect(page.locator('[data-field="totalDays"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Download CSV/ })).toHaveCount(0);
  await expect(page.locator('.result-panel')).not.toHaveAttribute('data-live', 'stale');
});

test('SQL-24 shares full calendar settings in the URL hash without auto-running', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Clipboard permissions require Chromium.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.getByLabel('Start date').fill('2026-01-01');
  await page.getByLabel('End date').fill('2026-12-31');
  await page.getByLabel('SQL dialect').selectOption('bigquery');
  await page.getByLabel('Fiscal pattern').selectOption('4-4-5');
  await page.getByRole('button', { name: 'Generate calendar', exact: true }).click();
  await expect(page.locator('[data-field="totalDays"]')).toHaveText('365');

  await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
  const sharedUrl = await page.evaluate(() => navigator.clipboard.readText());
  expect(sharedUrl).toContain('#state=');

  // Navigate to a blank page first so the shared link opens as a fresh load.
  await page.goto('about:blank');
  await page.goto(sharedUrl, { waitUntil: 'networkidle' });
  await expect(page.getByLabel('Start date')).toHaveValue('2026-01-01');
  await expect(page.getByLabel('End date')).toHaveValue('2026-12-31');
  await expect(page.getByLabel('SQL dialect')).toHaveValue('bigquery');
  await expect(page.getByLabel('Fiscal pattern')).toHaveValue('4-4-5');
  await expect(page.locator('[data-field="totalDays"]')).toHaveCount(0);
  await expect(page.locator('.toast-status')).toContainText('Loaded settings from a shared link');

  await page.getByRole('button', { name: 'Generate calendar', exact: true }).click();
  await expect(page.locator('[data-field="totalDays"]')).toHaveText('365');
  await expect(page.locator('[data-field="sql"]')).toContainText('GENERATE_DATE_ARRAY');
});

test('SQL-24 keeps "Link copied" through a live run that has no valid result to show', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
  });
  await page.clock.install();
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  const toast = page.locator('.toast-status');
  const copyLink = page.getByRole('button', { name: 'Copy share link', exact: true });

  // Both dates emptied: the live run only clears the result.
  await page.getByLabel('Start date').fill('');
  await page.getByLabel('End date').fill('');
  await copyLink.click();
  await expect(toast).toHaveText('Link copied.');
  await page.clock.runFor(1000);
  await expect(page.locator('[data-field="totalDays"]')).toHaveCount(0);
  await expect(toast).toHaveText('Link copied.');

  // One date typed after Clear: the live run fails, with no earlier result to keep.
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(toast).toHaveText('');
  await page.getByLabel('Start date').fill('2026-01-01');
  await copyLink.click();
  await page.clock.runFor(1000);
  await expect(page.locator('.result-panel')).toContainText('INVALID_END_DATE');
  await expect(toast).toHaveText('Link copied.');
});

test('SQL-24 keeps calendar rows readable and scrolls wide tables by keyboard in both themes', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.getByLabel('Table name').fill('a'.repeat(64));
  await page.getByRole('button', { name: 'Generate calendar', exact: true }).click();
  await expect(page.locator('[data-field="totalDays"]')).toHaveText('2,557');

  for (const theme of ['light', 'dark'] as const) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
    }
    for (const width of [320, 1366]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(() => document.fonts.ready);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, [theme, width].join(' ')).toBe(0);

      for (const name of ['Fiscal year summary table', 'Calendar preview table']) {
        const region = page.getByRole('region', { name, exact: true });
        const metrics = await region.evaluate((el) => {
          el.scrollLeft = 0;
          const rows = Array.from(el.querySelectorAll('tr'));
          return { tallest: Math.max(...rows.map((row) => row.offsetHeight)), wide: el.scrollWidth > el.clientWidth };
        });
        // One line including padding and the 53-week badge. Broken dates used to reach 237 px.
        expect(metrics.tallest, [name, theme, width].join(' ')).toBeLessThan(50);
        if (width === 320 || name === 'Calendar preview table') expect(metrics.wide).toBe(true);
        if (metrics.wide) {
          await region.scrollIntoViewIfNeeded();
          await region.focus();
          if (browserName === 'chromium') {
            await region.press('ArrowRight');
            await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
          } else {
            // Playwright's WebKit and Firefox builds need ArrowRight held briefly to scroll a focused container.
            await page.keyboard.down('ArrowRight');
            try {
              await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
            } finally {
              await page.keyboard.up('ArrowRight');
            }
          }
        }
      }
    }
  }
});
