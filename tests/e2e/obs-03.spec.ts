import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork, cspViolations } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';
const PATH = '/tools/slo-error-budget-calculator/';
test('OBS-03 exact budgets, windows and invalid input stay local', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const w = await watch(page, context);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  w.inputStarted();
  const run = page.getByRole('button', {
    name: 'Calculate budget',
    exact: true,
  });
  await run.click();
  await expect(page.locator('[data-field="budgetPercent"]')).toHaveText('0.1%');
  await expect(page.locator('[data-field="downtime"]')).toHaveText('43m 12s');
  await expect(page.locator('[data-field="badEvents"]')).toHaveText('1000');
  await expect(page.locator('[data-field="exhaustion"]')).toHaveText('15d');
  const table = page.getByRole('region', {
    name: 'Burn-rate reference table',
    exact: true,
  });
  await expect(table).toContainText('14.4×');
  await expect(table).toContainText('Full-budget baseline');
  await page.getByRole('button', { name: '99.99%', exact: true }).click();
  await page
    .getByLabel('Compliance window', { exact: true })
    .selectOption('365d');
  await run.click();
  await expect(page.locator('[data-field="downtime"]')).toHaveText('52m 33.6s');
  await page
    .getByLabel('Compliance window', { exact: true })
    .selectOption('custom');
  await page.getByLabel('Custom days', { exact: true }).fill('0');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('INVALID_WINDOW');
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(page.locator('[data-field="downtime"]')).toHaveText('43m 12s');
  await page
    .getByLabel('SLO target percentage', { exact: true })
    .fill('<img src=https://SLO_PRIVATE.invalid/x>');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('INVALID_TARGET');
  expect(await page.locator('img[src*="SLO_PRIVATE"]').count()).toBe(0);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(
    page.getByLabel('SLO target percentage', { exact: true }),
  ).toHaveValue('');
  await expect(page.locator('[data-field="downtime"]')).toHaveCount(0);
  expect(w.requests.filter((r) => r.afterInput)).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, ['SLO_PRIVATE']);
  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
});
test('OBS-03 copies summaries/JSON and shares only after opt-in without auto-run', async ({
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
    .getByRole('button', { name: 'Calculate budget', exact: true })
    .click();
  await page.getByRole('button', { name: 'Copy JSON', exact: true }).click();
  await expect(
    page.getByText('JSON result copied.', { exact: true }),
  ).toBeVisible();
  expect(
    JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
      .errorBudgetPercent,
  ).toBe('0.1');
  await page.getByRole('button', { name: 'Copy summary', exact: true }).click();
  await expect(
    page.getByText('Summary copied.', { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
    '43m 12s',
  );
  const share = page.getByRole('button', {
    name: 'Copy share link',
    exact: true,
  });
  await share.click();
  await expect(
    page.getByText('Link copied without inputs.', { exact: true }),
  ).toBeVisible();
  const decode = (url: string) =>
    JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString());
  expect(
    decode(await page.evaluate(() => navigator.clipboard.readText())).input,
  ).toBeUndefined();
  await page.getByLabel('Include inputs in link', { exact: true }).check();
  await share.click();
  await expect(
    page.getByText('Link copied with inputs.', { exact: true }),
  ).toBeVisible();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  expect(decode(url).input.totalEvents).toBe('1000000');
  const opened = await context.newPage();
  await opened.goto(url, { waitUntil: 'networkidle' });
  await expect(
    opened.getByLabel('Total events (optional)', { exact: true }),
  ).toHaveValue('1000000');
  await expect(opened.locator('[data-field="downtime"]')).toHaveCount(0);
});
test('OBS-03 works on a first offline visit with keyboard and mobile themes', async ({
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
  const target = page.getByLabel('SLO target percentage', { exact: true });
  await target.fill('99.999');
  await target.press('Enter');
  await expect(page.locator('[data-field="downtime"]')).toHaveText('25.92s');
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

test('OBS-03 opt-in share links omit customDays on preset windows and retain it on custom windows', async ({ page }) => {
  const decodeCopiedHash = (url: string) => {
    const hash = new URL(url).hash;
    expect(hash.startsWith('#state=')).toBe(true);
    return JSON.parse(Buffer.from(hash.slice('#state='.length), 'base64url').toString('utf8')) as {
      v: number;
      options?: Record<string, unknown>;
      input?: Record<string, string>;
    };
  };

  await page.addInitScript(() => {
    const w = window as unknown as { __copiedLinks: string[] };
    w.__copiedLinks = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          w.__copiedLinks.push(text);
        },
      },
    });
  });

  const copyLink = async () => {
    const before = await page.evaluate(() => (window as unknown as { __copiedLinks: string[] }).__copiedLinks.length);
    await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __copiedLinks: string[] }).__copiedLinks.length))
      .toBe(before + 1);
    return page.evaluate(() => (window as unknown as { __copiedLinks: string[] }).__copiedLinks.at(-1)!);
  };

  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.getByLabel('SLO target percentage').fill('99.95');
  await page.getByLabel('Compliance window').selectOption('custom');
  await page.getByLabel('Custom days').fill('2718');
  await page.getByLabel('Total events (optional)').fill('500000');
  await page.getByLabel('Current burn rate (optional)').fill('3');

  // Switch back to a preset window so customDays is hidden.
  await page.getByLabel('Compliance window').selectOption('30d');

  // Default opt-out omits input entirely.
  const optOutUrl = await copyLink();
  expect(decodeCopiedHash(optOutUrl).input).toBeUndefined();

  // Opt-in on preset window empties hidden customDays.
  const includeBox = page.getByLabel('Include inputs in link', { exact: true });
  await includeBox.check();
  const presetUrl = await copyLink();
  const preset = decodeCopiedHash(presetUrl);
  expect(preset.options?.window).toBe('30d');
  expect(preset.input).toEqual({
    target: '99.95',
    customDays: '',
    totalEvents: '500000',
    burnRate: '3',
  });
  expect(JSON.stringify(preset)).not.toContain('2718');

  // Switching back to custom retains customDays in the opt-in link.
  await page.getByLabel('Compliance window').selectOption('custom');
  const customUrl = await copyLink();
  const custom = decodeCopiedHash(customUrl);
  expect(custom.options?.window).toBe('custom');
  expect(custom.input?.customDays).toBe('2718');

  // Opening the custom link restores customDays without running.
  await page.goto(customUrl, { waitUntil: 'networkidle' });
  await expect(page.getByLabel('Compliance window')).toHaveValue('custom');
  await expect(page.getByLabel('Custom days')).toHaveValue('2718');
  await expect(page.locator('[data-field="budgetPercent"]')).toHaveCount(0);
});

test('OBS-03 keeps the Sample data badge when a shared sample link opens', async ({ page }) => {
  const open = async (input: Record<string, string>, window: string) => {
    const state = Buffer.from(JSON.stringify({ v: 1, tool: 'OBS-03', input, options: { window } })).toString('base64url');
    await page.goto('about:blank');
    await page.goto(`${PATH}#state=${state}`, { waitUntil: 'networkidle' });
  };
  const badge = page.getByText('Sample data', { exact: true });
  const sample = { target: '99.9', customDays: '', totalEvents: '1000000', burnRate: '2' };
  // A preset window's link leaves the hidden custom days out, so they can't decide the badge.
  await open(sample, '30d');
  await expect(badge).toBeVisible();
  await open({ ...sample, target: '99.8' }, '30d');
  await expect(page.getByLabel('SLO target percentage')).toHaveValue('99.8');
  await expect(badge).toHaveCount(0);
  // With a custom window the days are on screen, so they count.
  await open({ ...sample, customDays: '45' }, 'custom');
  await expect(page.getByLabel('Custom days')).toHaveValue('45');
  await expect(badge).toHaveCount(0);
});
