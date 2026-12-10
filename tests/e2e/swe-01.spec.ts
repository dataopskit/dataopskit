import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork, cspViolations } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';
const PATH = '/tools/base64-url-encoder/';
test('SWE-01 UTF-8, strict decode and safe output make zero post-input requests', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const w = await watch(page, context);
  await page.goto(PATH, { waitUntil: 'networkidle' });
  w.inputStarted();
  const input = page.getByLabel('Input text', { exact: true }),
    output = page.getByLabel('Output text', { exact: true }),
    run = page.getByRole('button', { name: 'Run codec', exact: true });
  await input.fill('😀中文');
  await run.click();
  await expect(output).toHaveValue(Buffer.from('😀中文').toString('base64'));
  await expect(page.locator('[data-field="inputBytes"]')).toHaveText('10');
  await page
    .getByRole('button', { name: 'Swap output → input', exact: true })
    .click();
  await expect(page.getByLabel('Codec direction', { exact: true })).toHaveValue(
    'decode',
  );
  // The swapped input decodes on its own after the pause; Run does it now.
  await run.click();
  await expect(output).toHaveValue('😀中文');
  await page
    .getByLabel('Encoding variant', { exact: true })
    .selectOption('url');
  await page
    .getByLabel('Codec direction', { exact: true })
    .selectOption('encode');
  await input.fill('a b+c');
  await run.click();
  await expect(output).toHaveValue('a%20b%2Bc');
  await page
    .getByLabel('Encoding variant', { exact: true })
    .selectOption('form');
  await run.click();
  await expect(output).toHaveValue('a+b%2Bc');
  await page
    .getByLabel('Codec direction', { exact: true })
    .selectOption('decode');
  await input.fill('%FF');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('INVALID_UTF8');
  await input.fill('%ZZ');
  await run.click();
  await expect(page.getByRole('alert')).toContainText(
    'INVALID_PERCENT_ENCODING',
  );
  await page
    .getByLabel('Encoding variant', { exact: true })
    .selectOption('base64');
  await input.fill('Zh==');
  await run.click();
  await expect(page.getByRole('alert')).toContainText('NON_CANONICAL_BASE64');
  const unsafe = '<img src=https://CODEC_PRIVATE.invalid/x onerror=alert(1)>';
  await input.fill(Buffer.from(unsafe).toString('base64'));
  await run.click();
  await expect(output).toHaveValue(unsafe);
  expect(await page.locator('img[src*="CODEC_PRIVATE"]').count()).toBe(0);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(output).toHaveCount(0);
  expect(w.requests.filter((r) => r.afterInput)).toEqual([]);
  await expectCleanNetwork(request, baseURL, w, ['CODEC_PRIVATE']);
  expect(await cspViolations(page)).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  expect(
    await page.evaluate(() => Object.values(localStorage).join('')),
  ).not.toContain('CODEC_PRIVATE');
});
const decodeLink = (url: string) =>
  JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString());
test('SWE-01 copies output, and share links carry options only', async ({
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
  await page.getByLabel('Input text', { exact: true }).fill('codec-private😀');
  await page.getByRole('button', { name: 'Run codec', exact: true }).click();
  await page.getByRole('button', { name: 'Copy output', exact: true }).click();
  await expect(page.getByText('Output copied.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    Buffer.from('codec-private😀').toString('base64'),
  );
  await expect(page.getByLabel(/include .*input/i)).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Copy share link', exact: true })
    .click();
  await expect(
    page.getByText('Link copied without input.', { exact: true }),
  ).toBeVisible();
  const link = decodeLink(
    await page.evaluate(() => navigator.clipboard.readText()),
  );
  expect(link.input).toBeUndefined();
  expect(link.options.variant).toBe('base64');
  expect(JSON.stringify(link)).not.toContain('codec-private');
});
test('SWE-01 ignores input in an older link and never auto-runs', async ({
  page,
}) => {
  const state = {
    v: 1,
    tool: 'SWE-01',
    options: {
      direction: 'decode',
      variant: 'url',
      padding: false,
      stripWhitespace: false,
      rfc3986: true,
    },
    input: { text: 'LEGACY_LINK_SENTINEL' },
  };
  await page.goto(
    PATH + '#state=' + Buffer.from(JSON.stringify(state)).toString('base64url'),
    { waitUntil: 'networkidle' },
  );
  // The options prove the link was read; the input stays the built-in sample.
  await expect(page.getByLabel('Encoding variant', { exact: true })).toHaveValue(
    'url',
  );
  await expect(page.getByLabel('Codec direction', { exact: true })).toHaveValue(
    'decode',
  );
  await expect(page.getByLabel('Input text', { exact: true })).toHaveValue(
    'DataOpsKit 🌍 / 数据',
  );
  await expect(page.getByLabel('Output text', { exact: true })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('LEGACY_LINK_SENTINEL');
});
test('SWE-01 first offline visit, keyboard shortcut and mobile themes', async ({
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
  const input = page.getByLabel('Input text', { exact: true });
  await input.fill('offline 🌍');
  await input.press('Control+Enter');
  await expect(page.getByLabel('Output text', { exact: true })).toHaveValue(
    Buffer.from('offline 🌍').toString('base64'),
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
