import { expect, test } from '@playwright/test';
import {
  classifyRequests,
  type RecordedRequest,
} from '../../packages/core/src/netcheck.ts';
import { startOfflineCopy } from './harness/offline.ts';
const PATH = '/tools/json-formatter/';
test('DAT-02 formats, validates and sorts safely with no requests after input', async ({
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
    'JSON Formatter & Validator',
  );
  const run = page.getByRole('button', { name: 'Format JSON', exact: true });
  await expect(run).toBeEnabled(); // the worker is already loaded before input
  afterInput = true;
  const input = page.getByLabel('JSON document', { exact: true });
  await input.fill(
    '{"z":{"b":2,"a":1},"PRIVATE_JSON_SENTINEL":"<img src=https://example.invalid/x onerror=alert(1)>"}',
  );
  await page.getByLabel('Output style').selectOption('compact');
  await page.getByLabel('Sort object keys recursively').check();
  await run.click();
  const output = page.getByLabel('Formatted JSON', { exact: true });
  await expect(output).toHaveValue(
    '{"PRIVATE_JSON_SENTINEL":"<img src=https://example.invalid/x onerror=alert(1)>","z":{"a":1,"b":2}}',
  );
  await expect(page.locator('[data-field="Parsed keys"]')).toHaveText('4');
  expect(await page.locator('img[src*="example.invalid"]').count()).toBe(0);
  await input.fill('{"bad":1,}');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('INVALID_JSON');
  await expect(output).toHaveCount(0);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(output).toHaveValue(/daily_orders/);
  // The secret warning is local and non-blocking.
  const warning = page
    .getByRole('note')
    .filter({ hasText: 'may hold a secret' });
  await expect(warning).toHaveCount(0);
  await input.fill(
    '{"db":{"password":"PRIVATE_JSON_SENTINEL"},"value":"eyJhbGciOiJub25lIn0.eyJzdWIiOiJzeW50aGV0aWMifQ."}',
  );
  await expect(warning).toContainText(
    'key names containing “password”; and a JWT-shaped value',
  );
  await expect(
    page.getByLabel('Include my JSON in link'),
  ).toHaveAccessibleDescription(/may hold a secret/);
  await expect(page.getByLabel('Include my JSON in link')).toBeEnabled();
  await run.click();
  await expect(output).toHaveValue(/PRIVATE_JSON_SENTINEL/);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(output).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  expect(requests.filter((r) => r.afterInput)).toEqual([]);
  expect(
    classifyRequests({
      origin: new URL(baseURL!).origin,
      requests,
      allowedPaths: manifest.assets.map((a) => a.url),
      allowedLazyAssetPaths: [],
      disallowQueryStrings: true,
      inputTokens: ['PRIVATE_JSON_SENTINEL', 'example.invalid'],
    }).passed,
  ).toBe(true);
  expect(
    await page.evaluate(
      () => (window as unknown as { violations: string[] }).violations,
    ),
  ).toEqual([]);
  expect(
    await page.evaluate(() => Object.values(localStorage).join('')),
  ).not.toContain('PRIVATE_JSON_SENTINEL');
  expect(errors).toEqual([]);
});
test('DAT-02 keeps exact numbers and warns above the output (#218)', async ({ page }) => {
  await page.goto(PATH, { waitUntil: 'networkidle' });
  const input = page.getByLabel('JSON document', { exact: true });
  const output = page.getByLabel('Formatted JSON', { exact: true });
  const result = page.getByRole('region', { name: 'JSON formatting result' });
  await page.getByLabel('Output style').selectOption('compact');
  await input.fill('{"id":9007199254740993,"price":1.10,"id":9007199254740995}');
  await expect(output).toHaveValue('{"id":9007199254740995,"price":1.10}');
  await expect(result.getByText('Valid JSON, with 2 warnings.', { exact: true })).toBeVisible();
  const duplicate = result.locator('[data-warning-code="DUPLICATE_KEY"]');
  await expect(duplicate).toContainText('"id" on line 1');
  await expect(result.locator('[data-warning-code="NUMBER_ROUND_TRIP"]')).toContainText('9007199254740993');
  const [warningBox, outputBox] = [await duplicate.boundingBox(), await output.boundingBox()];
  expect(warningBox!.y + warningBox!.height).toBeLessThan(outputBox!.y);
  await input.fill('{"id":1}');
  await expect(result.getByText('Valid JSON.', { exact: true })).toBeVisible();
  await expect(duplicate).toHaveCount(0);
});
test('DAT-02 copies output and shares only with explicit opt-in, without auto-run', async ({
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
  await expect(
    page.getByRole('button', { name: 'Format JSON', exact: true }),
  ).toBeEnabled();
  await page
    .getByLabel('JSON document', { exact: true })
    .fill('{"private":"LINK_SENTINEL"}');
  await page.getByRole('button', { name: 'Format JSON', exact: true }).click();
  await expect(page.getByLabel('Formatted JSON', { exact: true })).toHaveValue(
    /LINK_SENTINEL/,
  );
  await page.getByRole('button', { name: 'Copy formatted output' }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('LINK_SENTINEL');
  const share = page.getByRole('button', { name: 'Copy share link' });
  await share.click();
  await expect(
    page.getByText('Link copied without your JSON.', { exact: true }),
  ).toBeVisible();
  const normal = await page.evaluate(() => navigator.clipboard.readText());
  const decode = (url: string) =>
    JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString());
  expect(decode(normal).input).toBeUndefined();
  await page.getByLabel('Include my JSON in link').check();
  await share.click();
  await expect(
    page.getByText('Link copied with your JSON.', { exact: true }),
  ).toBeVisible();
  const included = await page.evaluate(() => navigator.clipboard.readText());
  expect(decode(included).input.text).toContain('LINK_SENTINEL');
  // A possible secret is warned about, and the opted-in link still copies.
  await page
    .getByLabel('JSON document', { exact: true })
    .fill('{"api_key":"LINK_SENTINEL"}');
  await expect(
    page.getByRole('note').filter({ hasText: '“api_key”' }),
  ).toBeVisible();
  // Another document needs its own tick.
  await expect(page.getByLabel('Include my JSON in link')).not.toBeChecked();
  await page.getByLabel('Include my JSON in link').check();
  await share.click();
  await expect
    .poll(
      async () =>
        decode(await page.evaluate(() => navigator.clipboard.readText())).input
          ?.text,
    )
    .toBe('{"api_key":"LINK_SENTINEL"}');
  const opened = await context.newPage();
  await opened.goto(included, { waitUntil: 'networkidle' });
  await expect(opened.getByLabel('JSON document', { exact: true })).toHaveValue(
    '{"private":"LINK_SENTINEL"}',
  );
  await expect(
    opened.getByLabel('Formatted JSON', { exact: true }),
  ).toHaveCount(0);
});
test('DAT-02 first visit works offline, is keyboard reachable and fits 375px in both themes', async ({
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
  const input = page.getByLabel('JSON document', { exact: true });
  await expect(
    page.getByRole('button', { name: 'Format JSON', exact: true }),
  ).toBeEnabled();
  await input.fill('{"offline":[1,2,3]}');
  await input.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Output style')).toBeFocused();
  await page.getByRole('button', { name: 'Format JSON', exact: true }).click();
  await expect(page.getByLabel('Formatted JSON', { exact: true })).toHaveValue(
    /"offline"/,
  );
  // Include the secret warning in the narrow layout, with a key too long to wrap.
  await input.fill('{"' + 'W'.repeat(80) + '_token":1,"client_secret":2}');
  await expect(
    page.getByRole('note').filter({ hasText: 'may hold a secret' }),
  ).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  for (const scheme of ['light', 'dark'] as const) {
    if ((await page.locator('html').getAttribute('data-theme')) !== scheme) {
      await page
        .getByRole('button', {
          name: scheme === 'dark' ? 'Dark theme' : 'Light theme',
          exact: true,
        })
        .click();
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
});

test('DAT-02 runs immediately on Ctrl/Cmd+Enter in the JSON text box', async ({ page }) => {
  await page.clock.install();
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await expect(page.getByRole('button', { name: 'Format JSON', exact: true })).toBeEnabled();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  const input = page.getByLabel('JSON document', { exact: true });
  await input.fill('{"shortcut":true}');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByLabel('Formatted JSON', { exact: true })).toHaveValue(/"shortcut": true/);
  await expect(input).toBeFocused();
});

test('DAT-02 puts the formatted JSON before its statistics, and warnings before both', async ({ page }) => {
  await page.goto(PATH, { waitUntil: 'networkidle' });
  await page.getByLabel('JSON document').fill('{"id":1,"id":2,"big":9007199254740993}');
  const panel = page.getByRole('region', { name: 'JSON formatting result' });
  const top = async (selector: string) => (await panel.locator(selector).boundingBox())!.y;
  await expect(panel.locator('[data-warning-code="DUPLICATE_KEY"]')).toBeVisible();
  await expect(panel.locator('[data-warning-code="NUMBER_ROUND_TRIP"]')).toBeVisible();
  const output = await top('textarea');
  expect(await top('[data-warning-code="DUPLICATE_KEY"]')).toBeLessThan(output);
  expect(await top('[data-warning-code="NUMBER_ROUND_TRIP"]')).toBeLessThan(output);
  expect(await top('[data-field="Root type"]')).toBeGreaterThan(output);
  await expect(panel.locator('[data-field="Parsed keys"]')).toHaveText('2');
});
