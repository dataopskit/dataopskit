import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork, cspViolations } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';
const PATH = '/tools/unix-epoch-converter/';
test('ORC-04 exact conversion, invalid inputs and privacy', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const w = await watch(page, context);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  w.inputStarted();
  const input = page.getByLabel('Epoch integer or ISO instant', {
    exact: true,
  });
  const run = page.getByRole('button', { name: 'Convert epoch', exact: true });
  await input.fill('-1');
  await page.getByLabel('Epoch input unit').selectOption('nanoseconds');
  await run.click();
  await expect(page.locator('[data-field="isoUtc"]')).toHaveText(
    '1969-12-31T23:59:59.999999999Z',
  );
  await expect(page.locator('[data-field="seconds"]')).toHaveText('-1');
  await page.getByLabel('Conversion direction').selectOption('iso-to-epoch');
  await input.fill('2024-02-29T12:34:56.123456789Z');
  await run.click();
  await expect(page.locator('[data-field="nanoseconds"]')).toHaveText(
    '1709210096123456789',
  );
  await input.fill('2023-02-29T12:00:00Z');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('INVALID_CALENDAR');
  await input.fill('<img src=https://EPOCH_PRIVATE.invalid/x>');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('INVALID_ISO');
  expect(await page.locator('img[src*="EPOCH_PRIVATE"]').count()).toBe(0);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(page.locator('[data-field="isoUtc"]')).toHaveText(
    '2038-01-19T03:14:07.000Z',
  );
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(page.locator('[data-field="isoUtc"]')).toHaveCount(0);
  expect(w.requests.filter((r) => r.afterInput)).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, [
    'EPOCH_PRIVATE',
    '1709210096123456789',
  ]);
  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  expect(
    await page.evaluate(() => Object.values(localStorage).join('')),
  ).not.toContain('2024-02-29T12:34:56.123456789Z');
});
test('ORC-04 copies exact units and shares only after opt-in without auto-run', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Clipboard read permissions are Chromium-only.',
  );
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page
    .getByRole('button', { name: 'Convert epoch', exact: true })
    .click();
  await expect(page.locator('[data-field="isoUtc"]')).toBeVisible();
  for (const [label, field] of [
    ['Copy ISO UTC', 'isoUtc'],
    ['Copy seconds', 'seconds'],
    ['Copy milliseconds', 'milliseconds'],
    ['Copy microseconds', 'microseconds'],
    ['Copy nanoseconds', 'nanoseconds'],
  ]) {
    await page.getByRole('button', { name: label!, exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(await page.locator(`[data-field="${field}"]`).textContent());
  }
  const share = page.getByRole('button', {
    name: 'Copy share link',
    exact: true,
  });
  await share.click();
  await expect(
    page.getByText('Link copied without input.', { exact: true }),
  ).toBeVisible();
  const decode = (url: string) =>
    JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString());
  expect(
    decode(await page.evaluate(() => navigator.clipboard.readText())).input,
  ).toBeUndefined();
  await page.getByLabel('Include input in link', { exact: true }).check();
  await share.click();
  await expect(
    page.getByText('Link copied with input.', { exact: true }),
  ).toBeVisible();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  expect(decode(url).input.value).toBe('2147483647');
  const opened = await context.newPage();
  await opened.goto(url, { waitUntil: 'networkidle' });
  await expect(
    opened.getByLabel('Epoch integer or ISO instant', { exact: true }),
  ).toHaveValue('2147483647');
  await expect(opened.locator('[data-field="isoUtc"]')).toHaveCount(0);
});
test('ORC-04 first visit offline, keyboard and mobile themes', async ({
  page,
  context,
}) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await startOfflineCopy(page);
  await expect(page.locator('[data-state="ready"]')).toBeVisible({
    timeout: 30000,
  });
  await context.setOffline(true);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const input = page.getByLabel('Epoch integer or ISO instant', {
    exact: true,
  });
  await input.fill('0');
  await input.press('Enter');
  await expect(page.locator('[data-field="isoUtc"]')).toHaveText(
    '1970-01-01T00:00:00.000Z',
  );
  await page.setViewportSize({ width: 375, height: 812 });
  for (const theme of ['light', 'dark']) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme)
      await page
        .getByRole('button', {
          name: theme === 'dark' ? 'Dark theme' : 'Light theme',
          exact: true,
        })
        .click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
});
