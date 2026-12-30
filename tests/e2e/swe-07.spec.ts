import { expect, test } from '@playwright/test';
import { cspViolations, dropFile, expectCleanNetwork, watch } from './data-studio.ts';

const PAGE = '/tools/yaml-json-toml-converter/';

test('SWE-07 converts YAML/JSON/TOML with lossy warnings, exact bigints, error handling, and clean network @smoke', async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const network = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  network.inputStarted();

  // Sample loads and runs automatically with all expected warnings and exact 19-digit integer.
  await expect(page.locator('[data-field="sourceFormat"]')).toHaveText('YAML');
  await expect(page.locator('[data-field="targetFormat"]')).toHaveText('JSON');
  await expect(page.getByLabel('Converted JSON', { exact: true })).toHaveValue(/9007199254740993123/);
  await expect(page.locator('[data-warning-code="COMMENTS_DROPPED"]')).toBeVisible();
  await expect(page.locator('[data-warning-code="ANCHORS_EXPANDED"]')).toBeVisible();
  await expect(page.locator('[data-warning-code="NON_STRING_KEYS"]')).toBeVisible();
  await expect(page.locator('[data-warning-code="YAML_11_BOOLEANS"]')).toBeVisible();
  await expect(page.locator('[data-warning-code="LARGE_INTEGER_JSON"]')).toBeVisible();

  // Convert TOML with dates and a private token to JSON and verify TOML_DATES_TO_STRINGS warning.
  const input = page.getByLabel('Config document (YAML, JSON, or TOML)', { exact: true });
  await input.fill('secret = "PRIVATE_CFG_TOKEN"\ncreated = 2026-12-19T00:00:00Z\nid = 9007199254740993123\n');
  await page.getByRole('button', { name: 'Convert', exact: true }).click();
  await expect(page.locator('[data-field="sourceFormat"]')).toHaveText('TOML');
  await expect(page.locator('[data-warning-code="TOML_DATES_TO_STRINGS"]')).toBeVisible();
  await expect(page.getByLabel('Converted JSON', { exact: true })).toHaveValue(/PRIVATE_CFG_TOKEN/);
  await expect(page.getByLabel('Converted JSON', { exact: true })).toHaveValue(/9007199254740993123/);

  // Reject null when target is TOML.
  await input.fill('{"host": "db.internal", "replica": null}');
  await page.getByLabel('Target format', { exact: true }).selectOption('toml');
  await page.getByRole('button', { name: 'Convert', exact: true }).click();
  await expect(page.getByRole('alert').first()).toContainText('TOML_NULL_UNSUPPORTED');

  // Verify no share link button exists (shareInput: 'never').
  await expect(page.getByRole('button', { name: /share link/i })).toHaveCount(0);

  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_CFG_TOKEN']);
  expect(await cspViolations(page)).toEqual([]);
  expect(network.consoleErrors).toEqual([]);
});

test('SWE-07 keeps 320 px layout without horizontal overflow in light and dark themes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await expect(page.locator('[data-field="sourceFormat"]')).toHaveText('YAML');

  for (const theme of ['light', 'dark'] as const) {
    if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
      await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click();
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${theme} theme overflow`).toBe(0);
  }
});

test('SWE-07 keeps every digit of a decimal, and a warning about a long one fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const input = page.getByLabel('Config document (YAML, JSON, or TOML)');
  await input.fill('n: 9007199254740993.0\nm: 1e-400\n');
  await page.getByRole('button', { name: 'Convert', exact: true }).click();
  await expect(page.locator('.result-panel textarea')).toHaveValue('{\n  "n": 9007199254740993.0,\n  "m": 1e-400\n}\n');
  await expect(page.locator('[data-warning-code="LONG_DECIMAL"]')).toContainText('9007199254740993.0, 1e-400');

  const digits = '123456789'.repeat(12);
  await input.fill(`n: ${digits}\nm: 0.${digits}\n`);
  await page.getByRole('button', { name: 'Convert', exact: true }).click();
  await expect(page.locator('[data-warning-code="LARGE_INTEGER_JSON"]')).toContainText(digits);
  await expect(page.locator('[data-warning-code="LONG_DECIMAL"]')).toContainText('…');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('SWE-07 says when Auto-detect read broken JSON as YAML, and either format settles it', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const input = page.getByLabel('Config document (YAML, JSON, or TOML)', { exact: true });
  const source = page.getByLabel('Source format', { exact: true });
  const output = page.getByLabel('Converted JSON', { exact: true });
  const warning = page.locator('[data-warning-code="JSON_READ_AS_YAML"]');
  const convert = page.getByRole('button', { name: 'Convert', exact: true });

  await input.fill('{\n  // note\n  "a": tru\n}');
  await convert.click();
  await expect(output).toHaveValue('{\n  "// note \\"a\\"": "tru"\n}\n');
  await expect(warning).toContainText('Line 2, column 3');
  await expect(page.locator('[data-field="sourceFormat"]')).toHaveText('YAML');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  // Strict JSON refuses it, and leaves nothing to copy.
  await source.selectOption('json');
  await convert.click();
  await expect(page.locator('.result-panel').getByRole('alert')).toContainText('INVALID_JSON');
  await expect(page.getByRole('button', { name: 'Copy output' })).toBeDisabled();

  // Asking for YAML converts it with no warning. So does fixing the JSON.
  await source.selectOption('yaml');
  await convert.click();
  await expect(output).toHaveValue(/tru/);
  await expect(warning).toHaveCount(0);
  await source.selectOption('auto');
  await expect(warning).toBeVisible();
  await input.fill('{"a": true}');
  await convert.click();
  await expect(page.locator('[data-field="sourceFormat"]')).toHaveText('JSON');
  await expect(warning).toHaveCount(0);
});

test('SWE-07 reads UTF-8 files, rejects invalid bytes and holds large input for Convert', async ({ page, context, request, baseURL }) => {
  const network = await watch(page, context);
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  network.inputStarted();
  const choose = (buffer: Buffer) => page.locator('input[type=file]').setInputFiles({
    name: 'PRIVATE_CONFIG.yaml', mimeType: 'text/plain', buffer,
  });
  const input = page.getByLabel('Config document (YAML, JSON, or TOML)');
  await expect(page.locator('.file-picker')).toContainText('1 MiB');
  await dropFile(page, 'form textarea', 'PRIVATE_CONFIG.yaml', Buffer.from('name: PRIVATE_VALUE'));
  await expect(input).toHaveValue('name: PRIVATE_VALUE');
  await expect(page.locator('.result-panel textarea')).toHaveValue(/PRIVATE_VALUE/);
  await choose(Buffer.alloc(1024 * 1024 + 1));
  await expect(page.locator('form [role=alert]').filter({ hasText: 'FILE_INPUT' })).toContainText('1 MiB');
  await choose(Buffer.from([255]));
  await expect(page.locator('form [role=alert]').filter({ hasText: 'FILE_INPUT' })).toContainText('UTF-8');
  await expect(input).toHaveValue('name: PRIVATE_VALUE');
  await choose(Buffer.from('n: 1\n#' + 'x'.repeat(65536)));
  await expect(page.locator('form')).toContainText('Over 64 KiB');
  await expect(page.locator('.result-panel textarea')).toHaveCount(0);
  await page.getByRole('button', { name: 'Convert', exact: true }).click();
  await expect(page.locator('.result-panel textarea')).toHaveValue(/"n": 1/);
  await expectCleanNetwork(request, baseURL, network, ['PRIVATE_CONFIG', 'PRIVATE_VALUE']);
});

test('SWE-07 dismisses Result ready when an unreadable file is chosen (#220)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const sample = page.getByRole('button', { name: 'Try a sample', exact: true });
  await sample.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await sample.click();
  const cue = page.locator('[data-field="result-cue"]');
  await expect(cue).toBeVisible();

  await page.locator('input[type=file]').setInputFiles({
    name: 'bad.json',
    mimeType: 'application/json',
    buffer: Buffer.from([0xff]),
  });
  await expect(page.locator('form [role=alert]').filter({ hasText: 'FILE_INPUT' })).toContainText('UTF-8');
  // Wait two frames for IntersectionObserver to settle so a lingering cue would have reappeared.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(cue).toHaveCount(0);
});

test('SWE-07 announces Result ready when a valid file is chosen (#220)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const cue = page.locator('[data-field="result-cue"]');
  await expect(cue).toHaveCount(0);

  await page.locator('input[type=file]').setInputFiles({
    name: 'ok.yaml',
    mimeType: 'application/yaml',
    buffer: Buffer.from('name: chosen\n'),
  });
  await expect(cue).toBeVisible();
  await cue.getByRole('button', { name: 'View result', exact: true }).click();
  await expect(page.getByLabel('Converted JSON', { exact: true })).toHaveValue(/"name": "chosen"/);
});

test('SWE-07 runs immediately on Ctrl/Cmd+Enter in the config text box', async ({ page }) => {
  await page.clock.install();
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  const input = page.getByLabel('Config document (YAML, JSON, or TOML)', { exact: true });
  await input.fill('shortcut: true\n');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByLabel('Converted JSON', { exact: true })).toHaveValue(/"shortcut": true/);
});

test('SWE-07 refuses a small file that would grow past 8 MiB, and converts the next one', async ({ page }) => {
  await page.goto(PAGE, { waitUntil: 'networkidle' });
  const input = page.getByLabel('Config document (YAML, JSON, or TOML)', { exact: true });
  const convert = page.getByRole('button', { name: 'Convert', exact: true });
  const aliases = `- &a ${'x'.repeat(900 * 1024)}\n${Array(99).fill('- *a').join('\n')}`;
  const nested = '['.repeat(120) + Array(190_000).fill('1').join(',') + ']'.repeat(120);
  for (const [text, code] of [[aliases, 'EXPANSION_LIMIT'], [nested, 'OUTPUT_LIMIT']] as const) {
    await input.fill(text);
    await convert.click();
    await expect(page.getByRole('alert').first()).toContainText(code);
    await expect(page.getByLabel('Converted JSON', { exact: true })).toHaveCount(0);
  }
  await input.fill('a: &a hello\nb: *a\n');
  await convert.click();
  await expect(page.getByLabel('Converted JSON', { exact: true })).toHaveValue(/"b": "hello"/);
});
