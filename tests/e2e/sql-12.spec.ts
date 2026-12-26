import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork, cspViolations } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';
const PATH = '/tools/date-format-translator/';
const pattern = (page: import('@playwright/test').Page, d: string) =>
  page.locator(`[data-target="${d}"] [data-field="pattern"]`);

test('SQL-12 translates, explains each token and stays local', async ({ page, context, request, baseURL }) => {
  const w = await watch(page, context);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Date Format');
  w.inputStarted();
  const input = page.getByLabel('Date format string', { exact: true });
  const run = page.getByRole('button', { name: 'Translate format', exact: true });

  await page.getByLabel('Source dialect').selectOption('snowflake');
  await input.fill('YYYY-MM-DD HH24:MI:SS.FF3');
  await run.click();
  await expect(pattern(page, 'spark')).toHaveText('yyyy-MM-dd HH:mm:ss.SSS');
  await expect(pattern(page, 'python')).toHaveText('%Y-%m-%d %H:%M:%S.%f');
  await expect(pattern(page, 'bigquery')).toHaveText('%Y-%m-%d %H:%M:%E3S');
  await expect(pattern(page, 'postgresql')).toHaveText('YYYY-MM-DD HH24:MI:SS.MS');
  await expect(page.locator('[data-target="spark"] [data-field="status"]')).toHaveText('Exact');
  await expect(page.locator('[data-target="python"] [data-field="status"]')).toHaveText('Check notes');
  await expect(page.locator('[data-field="sourceSample"]')).toHaveText('2024-03-07·15:04:05.123');
  await expect(page.locator('.result-panel .toast-status')).toContainText('Translated from Snowflake to 6 dialects');

  // Per-token breakdown.
  const table = page.getByRole('table');
  await expect(table.getByRole('columnheader', { name: 'Spark / Databricks' })).toBeVisible();
  const mi = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'MI', exact: true }) });
  await expect(mi).toContainText('Minute, 2 digits');
  await expect(mi).toContainText('mm');
  await expect(mi).toContainText('%M');

  // A Java week-year bug is flagged, and Spark cannot express it.
  await page.getByLabel('Source dialect').selectOption('java');
  await input.fill('YYYY-MM-dd');
  await run.click();
  await expect(page.locator('[data-field="sourceDiagnostics"] [data-note="WEEK_YEAR"]')).toBeVisible();
  await expect(page.locator('[data-target="spark"] [data-field="status"]')).toHaveText('Incomplete');

  // Invalid input is refused and rendered as text.
  await input.fill("yyyy '<img src=https://FMT_PRIVATE.invalid/x>");
  await run.click();
  await expect(page.getByRole('alert')).toContainText('UNTERMINATED_QUOTE');
  await input.fill("<img src=https://FMT_PRIVATE.invalid/x> yyyy");
  await run.click();
  await expect(pattern(page, 'snowflake')).toBeVisible();
  expect(await page.locator('img[src*="FMT_PRIVATE"]').count()).toBe(0);

  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(pattern(page, 'java')).toHaveText("yyyy-MM-dd'T'HH:mm:ss.SSSxxx");
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(pattern(page, 'java')).toHaveCount(0);

  expect(w.requests.filter((r) => r.afterInput)).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, ['FMT_PRIVATE', 'HH24:MI:SS.FF3']);
  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  expect(await page.evaluate(() => Object.values(localStorage).join(''))).not.toContain('FF3');
});

test('SQL-12 works out the format of an example date, shows every reading and stays local', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const w = await watch(page, context);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  w.inputStarted();
  const source = page.getByLabel('Source dialect');
  const run = page.getByRole('button', { name: 'Translate format', exact: true });

  // A date pasted under a dialect says so and offers to switch (#150).
  await source.selectOption('snowflake');
  await page.getByLabel('Date format string', { exact: true }).fill('2026-12-12');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('LOOKS_LIKE_A_DATE');
  await page.getByRole('button', { name: 'Use An example date', exact: true }).click();
  await expect(source).toHaveValue('example');
  const input = page.getByLabel('Example date or time', { exact: true });
  await expect(input).toHaveValue('2026-12-12');
  await expect(pattern(page, 'snowflake')).toHaveText('YYYY-MM-DD');
  await expect(pattern(page, 'spark')).toHaveText('yyyy-MM-dd');
  await expect(pattern(page, 'python')).toHaveText('%Y-%m-%d');
  await expect(page.locator('[data-target="bigquery"] [data-field="status"]')).toHaveText('Exact');
  await expect(page.locator('[data-field="readAs"]')).toContainText('12 December 2026');
  await expect(page.locator('[data-field="writeOnly"]')).toContainText('TO_DATE');

  // An ambiguous example shows every reading and no formats until one is chosen.
  await input.fill('03/04/2026');
  await run.click();
  const readings = page.locator('[data-field="readings"]');
  await expect(readings.getByRole('radio')).toHaveCount(2);
  await expect(pattern(page, 'java')).toHaveCount(0);
  await readings.getByLabel('Month, day, year: 4 March 2026').check();
  await expect(pattern(page, 'java')).toHaveText('MM/dd/yyyy');
  await readings.getByLabel('Day, month, year: 3 April 2026').check();
  await expect(pattern(page, 'java')).toHaveText('dd/MM/yyyy');

  // A dialect that can't print the example back is flagged.
  await input.fill('2026-12-12T10:30:00Z');
  await run.click();
  await expect(pattern(page, 'java')).toHaveText("yyyy-MM-dd'T'HH:mm:ssXXX");
  await expect(page.locator('[data-target="python"] [data-field="status"]')).toHaveText('Check notes');
  await expect(page.locator('[data-target="python"] [data-note="ROUND_TRIP"]')).toBeVisible();

  // An epoch number links to the epoch converter; unreadable text names the part.
  await input.fill('1765535400');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('EPOCH_NUMBER');
  await expect(page.getByRole('link', { name: 'Unix Epoch Converter', exact: true }).first()).toHaveAttribute(
    'href',
    '/tools/unix-epoch-converter/',
  );
  await input.fill('12/12/2026 at <img src=https://DATE_PRIVATE.invalid/x>');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('UNREADABLE_PART');
  expect(await page.locator('img[src*="DATE_PRIVATE"]').count()).toBe(0);

  // Shared links leave the example out by default.
  await input.fill('Sat, 12 Dec 2026 10:30:00 +0000');
  await run.click();
  await expect(pattern(page, 'spark')).toHaveText('EEE, dd MMM yyyy HH:mm:ss xx');

  expect(w.requests.filter((r) => r.afterInput)).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, ['DATE_PRIVATE', '03/04/2026', '1765535400']);
  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  expect(await page.evaluate(() => Object.values(localStorage).join(''))).not.toContain('2026');
});

test('SQL-12 example dates and their errors fit a 320 px screen in both themes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const fits = async (what: string) =>
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      what,
    ).toBe(true);
  const source = page.getByLabel('Source dialect');
  const run = page.getByRole('button', { name: 'Translate format', exact: true });
  const fieldError = page.locator('[data-field="field-error"]');
  const longWord = 'x'.repeat(70);
  for (const theme of ['light', 'dark']) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme)
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    // A date under a dialect: the live error under the field, then the alert with its button.
    await source.selectOption('snowflake');
    const format = page.getByLabel('Date format string', { exact: true });
    await format.fill('2026-12-12');
    await expect(fieldError).toContainText('LOOKS_LIKE_A_DATE');
    // The switch sits under the field's error, beside the input.
    await expect(page.getByRole('button', { name: 'Use An example date', exact: true })).toHaveCount(1);
    await fits(`${theme}: live LOOKS_LIKE_A_DATE`);
    await run.click();
    await expect(page.getByRole('alert')).toContainText('LOOKS_LIKE_A_DATE');
    await fits(`${theme}: LOOKS_LIKE_A_DATE alert`);
    await page.getByRole('alert').getByRole('button', { name: 'Use An example date', exact: true }).click();
    await expect(source).toHaveValue('example');
    const input = page.getByLabel('Example date or time', { exact: true });

    // An ambiguous example: the readings picker, then a chosen reading with its table.
    await input.fill('03/04/2026 15:04');
    await run.click();
    const readings = page.locator('[data-field="readings"]');
    await expect(readings.getByRole('radio')).toHaveCount(2);
    await fits(`${theme}: readings picker`);
    await readings.getByLabel('Day, month, year: 3 April 2026, 15:04').check();
    await expect(pattern(page, 'java')).toHaveText('dd/MM/yyyy HH:mm');
    await expect(page.getByRole('table')).toBeVisible();
    await fits(`${theme}: chosen reading`);

    // Errors that quote a long run of letters or digits, live and after a run (#148).
    for (const [text, code] of [
      [`2026-12-12 ${longWord}`, 'UNREADABLE_PART'],
      [`2026-12-${'1'.repeat(70)}`, 'NOT_A_DATE'],
    ] as const) {
      await input.fill(text);
      await expect(fieldError).toContainText(code);
      await fits(`${theme}: live ${code}`);
      await run.click();
      await expect(page.getByRole('alert')).toContainText(code);
      await fits(`${theme}: ${code} alert`);
    }
  }
});

test('SQL-12 copies a pattern and shares input only after opt-in, without auto-run', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Clipboard read permissions are Chromium-only.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Translate format', exact: true }).click();
  await page.getByRole('button', { name: 'Copy Spark / Databricks', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("yyyy-MM-dd'T'HH:mm:ss.SSSxxx");

  const share = page.getByRole('button', { name: 'Copy share link', exact: true });
  const decode = (url: string) => JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString());
  await page.getByLabel('Source dialect').selectOption('python');
  await share.click();
  await expect(page.getByText('Link copied without input.', { exact: true })).toBeVisible();
  const withoutInput = decode(await page.evaluate(() => navigator.clipboard.readText()));
  expect(withoutInput.input).toBeUndefined();
  expect(withoutInput.options.from).toBe('python');

  // An example date is input too: left out unless ticked (#150).
  await page.getByLabel('Source dialect').selectOption('example');
  await page.getByLabel('Example date or time', { exact: true }).fill('2026-12-12');
  await share.click();
  await expect(page.getByText('Link copied without input.', { exact: true })).toBeVisible();
  const example = decode(await page.evaluate(() => navigator.clipboard.readText()));
  expect(example.input).toBeUndefined();
  expect(example.options.from).toBe('example');
  await page.getByLabel('Source dialect').selectOption('python');

  await page.getByLabel('Date format string', { exact: true }).fill('%d/%m/%Y');
  await page.getByLabel('Include input in link', { exact: true }).check();
  await share.click();
  await expect(page.getByText('Link copied with input.', { exact: true })).toBeVisible();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  expect(decode(url).input.pattern).toBe('%d/%m/%Y');
  const opened = await context.newPage();
  await opened.goto(url, { waitUntil: 'networkidle' });
  await expect(opened.getByLabel('Date format string', { exact: true })).toHaveValue('%d/%m/%Y');
  await expect(opened.getByLabel('Source dialect')).toHaveValue('python');
  await expect(opened.locator('[data-target]')).toHaveCount(0);
});

test('SQL-12 works offline, by keyboard and on a phone in both themes', async ({ page, context }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await startOfflineCopy(page);
  await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 30000 });
  await context.setOffline(true);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.getByLabel('Source dialect').selectOption('spark');
  const input = page.getByLabel('Date format string', { exact: true });
  await input.fill('yyyy-MM-dd');
  await input.press('Enter');
  await expect(pattern(page, 'snowflake')).toHaveText('YYYY-MM-DD');
  await page.setViewportSize({ width: 375, height: 812 });
  for (const theme of ['light', 'dark']) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme)
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});
