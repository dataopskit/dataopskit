import { expect, test } from '@playwright/test';
import {
  classifyRequests,
  type RecordedRequest,
} from '../../packages/core/src/netcheck.ts';
import { startOfflineCopy } from './harness/offline.ts';
const PATH = '/tools/ipv4-address-classifier/';
test('NET-02 strict classifications make zero post-input requests and render input safely', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const manifest = (await (
    await request.get('/offline-manifest.json')
  ).json()) as { assets: { url: string }[] };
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
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    (window as unknown as { violations: string[] }).violations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { violations: string[] }).violations.push(
        e.violatedDirective,
      );
    });
  });
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'IPv4 Address Classifier',
  );
  const address = page.getByLabel('IPv4 address', { exact: true });
  const run = page.getByRole('button', { name: 'Classify IPv4', exact: true });
  afterInput = true;
  await address.fill('100.64.1.20');
  await run.click();
  await expect(page.locator('[data-field="scope"]')).toHaveText(
    'Shared Address Space',
  );
  await expect(page.locator('[data-field="matchedCidr"]')).toHaveText(
    '100.64.0.0/10',
  );
  await expect(page.locator('[data-field="unsignedInteger"]')).toHaveText(
    '1681916180',
  );
  await address.fill('192.0.0.9');
  await run.click();
  await expect(page.locator('[data-field="matchedCidr"]')).toHaveText(
    '192.0.0.9/32',
  );
  await expect(page.locator('[data-field="globallyReachable"]')).toHaveText(
    'Yes',
  );
  await address.fill('192.88.99.1');
  await run.click();
  await expect(page.locator('[data-field="globallyReachable"]')).toHaveText(
    'Unspecified',
  );
  await address.fill('169.254.169.254');
  await run.click();
  await expect(page.locator('[data-field="note"]')).toContainText(
    'AWS EC2 IMDS',
  );
  await address.fill('255.255.255.255');
  await run.click();
  await expect(page.locator('[data-field="matchedCidr"]')).toHaveText(
    '255.255.255.255/32',
  );
  await expect(page.locator('[data-field="unsignedInteger"]')).toHaveText(
    '4294967295',
  );
  await address.fill('010.0.0.1');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('INVALID_IPV4_FORMAT');
  await address.fill('10.0.0.1/24');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('CIDR_NOT_ADDRESS');
  await address.fill(
    '<img src=https://PRIVATE_IP_SENTINEL.invalid/x onerror=alert(1)>',
  );
  await run.click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(await page.locator('img[src*="PRIVATE_IP_SENTINEL"]').count()).toBe(0);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(page.locator('[data-field="matchedCidr"]')).toHaveText(
    '100.64.0.0/10',
  );
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(address).toHaveValue('');
  await expect(page.locator('[data-field="scope"]')).toHaveCount(0);
  expect(requests.filter((r) => r.afterInput)).toEqual([]);
  expect(
    classifyRequests({
      origin: new URL(baseURL!).origin,
      requests,
      allowedPaths: manifest.assets.map((a) => a.url),
      allowedLazyAssetPaths: [],
      disallowQueryStrings: true,
      inputTokens: ['100.64.1.20', '169.254.169.254', 'PRIVATE_IP_SENTINEL'],
    }).passed,
  ).toBe(true);
  expect(
    await page.evaluate(
      () => (window as unknown as { violations: string[] }).violations,
    ),
  ).toEqual([]);
  expect(
    await page.evaluate(() => Object.values(localStorage).join('')),
  ).not.toContain('100.64.1.20');
  expect(errors).toEqual([]);
});
test('NET-02 copies JSON and shares an address only after opt-in, without auto-run', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Reading the clipboard requires Chromium-only Playwright permissions.',
  );
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.getByLabel('IPv4 address', { exact: true }).fill('203.0.113.7');
  await page
    .getByRole('button', { name: 'Classify IPv4', exact: true })
    .click();
  await page.getByRole('button', { name: 'Copy JSON', exact: true }).click();
  await expect(
    page.getByText('JSON result copied.', { exact: true }),
  ).toBeVisible();
  expect(
    JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
      .address,
  ).toBe('203.0.113.7');
  const share = page.getByRole('button', { name: 'Copy share link' });
  await share.click();
  await expect(
    page.getByText('Link copied without your address.', { exact: true }),
  ).toBeVisible();
  const decode = (url: string) =>
    JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString());
  expect(
    decode(await page.evaluate(() => navigator.clipboard.readText())).input,
  ).toBeUndefined();
  await page.getByLabel('Include my address in link').check();
  await share.click();
  await expect(
    page.getByText('Link copied with your address.', { exact: true }),
  ).toBeVisible();
  const included = await page.evaluate(() => navigator.clipboard.readText());
  expect(decode(included).input.address).toBe('203.0.113.7');
  const opened = await context.newPage();
  await opened.goto(included, { waitUntil: 'networkidle' });
  await expect(opened.getByLabel('IPv4 address', { exact: true })).toHaveValue(
    '203.0.113.7',
  );
  await expect(opened.locator('[data-field="scope"]')).toHaveCount(0);
});
test('NET-02 first visit works offline with keyboard access and 375px light/dark layout', async ({
  page,
  context,
}) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await startOfflineCopy(page);
  await expect(page.locator('[data-state="ready"]')).toBeVisible({
    timeout: 30_000,
  });
  await context.setOffline(true);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const input = page.getByLabel('IPv4 address', { exact: true });
  await input.fill('8.8.8.8');
  await input.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-field="scope"]')).toHaveText(
    'Public unicast candidate',
  );
  await expect(page.locator('[data-field="reachabilityBasis"]')).toHaveText(
    'ordinary-unicast-assumption',
  );
  await page.setViewportSize({ width: 375, height: 812 });
  for (const theme of ['light', 'dark'] as const) {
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
