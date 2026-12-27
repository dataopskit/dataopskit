import { expect, test } from '@playwright/test';
import { watch, expectCleanNetwork, cspViolations } from './data-studio.ts';
test('CLD-03 sample, private input, invalid edits and network @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto('/tools/aws-arn-builder/', { waitUntil: 'networkidle' });
  const shareButton = page.getByRole('button', { name: 'Copy share link' });
  expect(await shareButton.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThan(240);
  network.inputStarted();
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await click('Try a sample');
  const arn = page.locator('[data-field="arn"]');
  await expect(arn).toContainText('function:orders:prod');
  await page.getByLabel('Mode', { exact: true }).selectOption('build');
  await page.getByLabel('Resource', { exact: true }).fill('function:PRIVATE_TEST');
  await click('Build ARN');
  await expect(arn).toContainText('function:PRIVATE_TEST');
  await expect(page.getByLabel('Include input in link')).not.toBeChecked();
  await page.getByLabel('Account ID', { exact: true }).fill('12');
  await click('Build ARN');
  await expect(page.locator('.result-panel [role="alert"]')).toBeVisible();
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_TEST']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('CLD-03 shares only the visible fields after opt-in and waits before running', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (value: string) => {
          document.title = value;
          return Promise.resolve();
        },
      },
    }),
  );
  await page.goto('/tools/aws-arn-builder/', { waitUntil: 'networkidle' });
  await page.getByLabel('AWS ARN', { exact: true }).fill('arn:aws:s3:::private-test/old');
  await page.getByLabel('Mode', { exact: true }).selectOption('build');
  await page.getByLabel('Resource', { exact: true }).fill('public-demo/new');
  const share = page.getByRole('button', { name: 'Copy share link' });
  const read = async () => {
    await share.click();
    const url = await page.title();
    return { url, state: JSON.parse(Buffer.from(url.split('#state=')[1]!, 'base64url').toString()) };
  };
  expect((await read()).state.input).toBeUndefined();
  await page.getByLabel('Include input in link').check();
  const { url, state } = await read();
  expect(state.input).toMatchObject({ arn: '', resource: 'public-demo/new' });
  expect(JSON.stringify(state)).not.toContain('private-test');
  await page.goto(url);
  await expect(page.locator('[data-field="arn"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Build ARN' }).click();
  await expect(page.locator('[data-field="arn"]')).toHaveText('arn:aws:s3:::public-demo/new');
});

test('CLD-03 keeps Include input ticked while typing and reports unreadable handoffs', async ({ page }) => {
  await page.goto('/tools/aws-arn-builder/', { waitUntil: 'networkidle' });
  const include = page.getByLabel('Include input in link');
  await include.check();
  await page.getByLabel('AWS ARN', { exact: true }).press('End');
  await page.keyboard.type('-2');
  await expect(page.getByLabel('AWS ARN', { exact: true })).toHaveValue(/-2/);
  await expect(include).toBeChecked();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(include).not.toBeChecked();

  // An unreadable hand-off shows its error message instead of silently showing the sample.
  await page.evaluate(() => sessionStorage.setItem('dok:handoff', '{not-json'));
  await page.goto('/tools/aws-arn-builder/', { waitUntil: 'networkidle' });
  await expect(page.locator('.toast-status')).toHaveText(/\(INVALID_HANDOFF\)$/);
  await expect(page.locator('[data-field="arn"]')).toHaveCount(0);
});
