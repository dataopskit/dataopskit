import { expect, test } from '@playwright/test';
import {
  classifyRequests,
  type RecordedRequest,
} from '../../packages/core/src/netcheck.ts';
import { startOfflineCopy } from './harness/offline.ts';

const path = '/tools/scheduler-cron-lab/';
test('cron profile rules and sharing keep input local', async ({
  page,
  context,
  request,
  baseURL,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Reading back the clipboard requires Chromium-only Playwright permissions.');
  const manifest = (await (
    await request.get('/offline-manifest.json')
  ).json()) as { assets: { url: string }[] };
  const paths = manifest.assets.map((a) => a.url);
  const requests: RecordedRequest[] = [];
  const errors: string[] = [];
  let afterInput = false;
  context.on('request', (r) =>
    requests.push({
      url: r.url(),
      method: r.method(),
      type: r.resourceType(),
      hasBody: !!r.postDataBuffer(),
      afterInput,
    }),
  );
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(path, { waitUntil: 'networkidle' });
  afterInput = true;
  await page.getByLabel('IANA timezone').fill('UTC');
  await page.getByLabel('After (ISO instant with offset)').fill('2026-12-04T00:00:00Z');
  await page
    .getByLabel('Cron expression', { exact: true })
    .fill('13 9 * * MON-FRI');
  await page.getByRole('button', { name: 'Explain and preview' }).click();
  await expect(
    page.getByRole('heading', { name: 'Next schedule matches' }),
  ).toBeVisible();
  await expect(
    page.getByText('2026-12-04T09:13:00Z', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Copy share link' }).click();
  await expect(page.getByText('Link copied.', {exact:true})).toContainText('Link copied.');
  let copied = await page.evaluate(() => navigator.clipboard.readText());
  const payload = JSON.parse(
    Buffer.from(copied.split('#state=')[1]!, 'base64url').toString(),
  );
  expect(payload.input).toBeUndefined();
  await page.getByLabel('Include cron expression in link').check();
  await page.getByRole('button', { name: 'Copy share link' }).click();
  const previous = copied;
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe(previous);
  copied = await page.evaluate(() => navigator.clipboard.readText());
  const withInput = JSON.parse(
    Buffer.from(copied.split('#state=')[1]!, 'base64url').toString(),
  );
  expect(withInput.input.expression).toBe('13 9 * * MON-FRI');
  expect(
    await page.evaluate(() => Object.values(localStorage).join('')),
  ).not.toContain('13 9 * * MON-FRI');
  // Clear empties the expression and the result, and unticks the include box.
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(page.getByLabel('Include cron expression in link')).not.toBeChecked();
  await expect(page.getByLabel('Cron expression', { exact: true })).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Next schedule matches' })).toHaveCount(0);
  await page.getByLabel('Cron expression', { exact: true }).fill('13 9 * * MON-FRI');
  await page.getByLabel('Scheduler profile').selectOption('quartz');
  await page.getByRole('button', { name: 'Explain and preview' }).click();
  await expect(page.getByRole('alert')).toContainText('seconds first');
  expect(
    classifyRequests({
      origin: new URL(baseURL!).origin,
      requests,
      allowedPaths: paths,
      allowedLazyAssetPaths: paths.filter((p) => p.includes('worker')),
      disallowQueryStrings: true,
      inputTokens: ['13 9 * * MON-FRI'],
    }).passed,
  ).toBe(true);
  expect(errors).toEqual([]);
  await page.goto(copied);
  await expect(page.getByLabel('Cron expression', { exact: true })).toHaveValue(
    '13 9 * * MON-FRI',
  );
  await expect(
    page.getByRole('heading', { name: 'Next schedule matches' }),
  ).toHaveCount(0);
});
test('cron lab opens for the first time offline and handles repeated local times', async ({
  page,
  context,
}) => {
  await page.goto('/');
  await startOfflineCopy(page);
  await expect(page.locator('[data-state=ready]')).toBeVisible({
    timeout: 30000,
  });
  await context.setOffline(true);
  await page.goto(path);
  await page.getByLabel('Cron expression', { exact: true }).fill('30 1 * * *');
  await page.getByLabel('IANA timezone').fill('America/New_York');
  await page
    .getByLabel('After (ISO instant with offset)')
    .fill('2026-11-01T00:00:00Z');
  await page.getByRole('button', { name: 'Explain and preview' }).click();
  await expect(
    page.getByText('2026-11-01T05:30:00Z', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('2026-11-01T06:30:00Z', { exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  const width = await page.evaluate(() => ({
    body: document.documentElement.scrollWidth,
    viewport: innerWidth,
  }));
  expect(width.body).toBeLessThanOrEqual(width.viewport);
});

test.describe('Cron Lab live defaults', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });

  test('starts at browser time with its own example already explained', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-04T16:00:00.000Z'));
    await page.goto(path, { waitUntil: 'networkidle' });
    await expect(page.getByLabel('IANA timezone')).toHaveValue('America/Los_Angeles');
    await expect(page.getByLabel('After (ISO instant with offset)')).toHaveValue('2026-12-04T16:00:00.000Z');
    const output = page.getByRole('region', { name: 'Cron explanation' });
    await expect(output.locator('[data-field="fields"]')).toBeVisible();
    await expect(output).toContainText('2026-12-04T17:00:00Z');
    await expect(output).toContainText('2026-12-04T09:00:00-08:00');
  });
});

test.describe('Cron Lab when the preview worker cannot start (#5)', () => {
  for (const [label, init] of [
    // new Worker throws, as it does when a policy or the browser refuses it.
    ['is refused', () => {
      (window as unknown as { Worker: unknown }).Worker = class {
        constructor() {
          throw new TypeError('Worker refused (test)');
        }
      };
    }],
    // The worker exists but its script fails to load.
    ['fails to load', () => {
      (window as unknown as { Worker: unknown }).Worker = class {
        onmessage: unknown = null;
        onmessageerror: unknown = null;
        onerror: ((e: Event) => void) | null = null;
        postMessage() {
          setTimeout(() => this.onerror?.(new Event('error')), 50);
        }
        terminate() {}
      };
    }],
  ] as const) {
    test(`clears the busy state when the worker ${label}`, async ({ page }) => {
      await page.addInitScript(init);
      await page.goto(path, { waitUntil: 'networkidle' });
      await page.getByLabel('Cron expression', { exact: true }).fill('0 9 * * *');
      const button = page.getByRole('button', { name: 'Explain and preview' });
      await button.click();
      await expect(page.getByRole('status').filter({ hasText: 'Could not start the local preview worker' })).toBeVisible();
      await expect(page.getByText('Calculating locally…')).toHaveCount(0);
      await expect(button).toBeEnabled();
      // A second try is possible and fails the same way, rather than hanging.
      await button.click();
      await expect(page.getByRole('status').filter({ hasText: 'Could not start the local preview worker' })).toBeVisible();
      await expect(button).toBeEnabled();
    });
  }

  test('keeps the shown timezone and start time while an edit is invalid', async ({ page }) => {
    await page.goto('/tools/scheduler-cron-lab/', { waitUntil: 'networkidle' });
    await page.getByLabel('IANA timezone').fill('UTC');
    await page.getByLabel('After (ISO instant with offset)').fill('2026-06-01T00:00:00Z');
    await page.getByRole('button', { name: 'Explain and preview' }).click();
    const result = page.getByRole('region', { name: 'Cron explanation' });
    await expect(result).toContainText('Strictly after 2026-06-01T00:00:00Z');
    await expect(result).toContainText('UTC');

    // Now enter an invalid timezone and a different start time: the kept stale result must keep the values it was made with.
    await page.getByLabel('IANA timezone').fill('Mars/Olympus');
    await page.getByLabel('After (ISO instant with offset)').fill('2027-01-01T00:00:00Z');
    await expect(result).toHaveAttribute('data-live', 'stale');
    await expect(result).toContainText('Strictly after 2026-06-01T00:00:00Z');
    await expect(result).not.toContainText('2027-01-01T00:00:00Z');
    await expect(result).not.toContainText('Mars/Olympus');
  });
});
