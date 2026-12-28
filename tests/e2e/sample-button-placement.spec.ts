/**
 * Tools with a file picker keep Try a sample grouped with the file button so the whole button is
 * visible without scrolling on both a laptop (1366x768) and a phone (390x844).
 */
import { expect, test, type Locator } from '@playwright/test';

const FILE_TOOLS: ReadonlyArray<{ id: string; slug: string; samples?: readonly string[] }> = [
  { id: 'DAT-05', slug: 'json-flattener' },
  { id: 'DAT-19', slug: 'csv-file-load-doctor' },
  { id: 'DAT-22', slug: 'duplicate-finder' },
  { id: 'DAT-23', slug: 'file-manifest-checker' },
  { id: 'DAT-24', slug: 'scd-type-2-debugger' },
  { id: 'DBX-07', slug: 'delta-log-explorer' },
  { id: 'ORC-11', slug: 'dbt-artifact-analyzer' },
  { id: 'SWE-03', slug: 'text-json-yaml-diff' },
  { id: 'SWE-04', slug: 'hash-uuid-workbench' },
  { id: 'SWE-07', slug: 'yaml-json-toml-converter' },
  { id: 'SWE-08', slug: 'api-response-inspector', samples: ['Try a REST sample', 'Try a GraphQL sample'] },
];

const VIEWPORTS = [
  { name: 'laptop', width: 1366, height: 768 },
  { name: 'phone', width: 390, height: 844 },
] as const;

async function expectFullyInViewport(locator: Locator, width: number, height: number, label: string) {
  await expect(locator, label).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} bounding box`).not.toBeNull();
  expect(box!.y, `${label} top`).toBeGreaterThanOrEqual(0);
  expect(box!.x, `${label} left`).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height, `${label} bottom <= ${height}`).toBeLessThanOrEqual(height);
  expect(box!.x + box!.width, `${label} right <= ${width}`).toBeLessThanOrEqual(width);
}

for (const vp of VIEWPORTS) {
  test(`all 11 file tools show the whole sample button without scrolling at ${vp.width}x${vp.height}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const tool of FILE_TOOLS) {
      await page.goto(`/tools/${tool.slug}/`, { waitUntil: 'networkidle' });
      const labels = tool.samples ?? ['Try a sample'];
      for (const label of labels) {
        const btn = page.locator('main').getByRole('button', { name: label, exact: true });
        await expectFullyInViewport(btn, vp.width, vp.height, `${tool.id} (${vp.name}) ${label}`);
      }
      if (tool.id === 'SWE-04') {
        await page.getByLabel('A local file').check();
        const btn = page.locator('main').getByRole('button', { name: 'Try a sample', exact: true });
        await expectFullyInViewport(btn, vp.width, vp.height, `SWE-04 file mode (${vp.name}) Try a sample`);
      }
    }
  });
}

test('DAT-05 arranges its four options in two columns on a laptop and mentions the sample when empty', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/tools/json-flattener/', { waitUntil: 'networkidle' });
  const first = await page.getByLabel('Nested arrays').boundingBox();
  const second = await page.getByLabel('Path separator').boundingBox();
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(Math.abs(first!.y - second!.y)).toBeLessThan(8);
  expect(second!.x).toBeGreaterThan(first!.x);
  await expect(page.getByRole('region', { name: 'Flattened JSON result' })).toContainText('Or choose Try a sample to see a result immediately.');
});

test('SWE-07 shows converted output before statistics, with conversion warnings above the output', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/tools/yaml-json-toml-converter/', { waitUntil: 'networkidle' });
  const editor = page.getByLabel('Config document (YAML, JSON, or TOML)');
  await editor.fill('huge: 9007199254740993\n');
  await page.getByRole('button', { name: 'Convert locally', exact: true }).click();
  const warning = page.locator('.swe07-warnings');
  const output = page.getByLabel('Converted JSON');
  const stats = page.locator('.result-panel .kv-grid');
  await expect(warning).toBeVisible();
  await expect(output).toBeVisible();
  await expect(stats).toBeVisible();
  const [warnBox, outBox, statsBox] = await Promise.all([warning.boundingBox(), output.boundingBox(), stats.boundingBox()]);
  expect(warnBox!.y).toBeLessThan(outBox!.y);
  expect(outBox!.y).toBeLessThan(statsBox!.y);
});

test('SWE-08 places the file picker above the editor', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/tools/api-response-inspector/', { waitUntil: 'networkidle' });
  const picker = page.locator('.swe08 .file-picker');
  const editor = page.getByLabel('API responses', { exact: true });
  const [pickerBox, editorBox] = await Promise.all([picker.boundingBox(), editor.boundingBox()]);
  expect(pickerBox!.y).toBeLessThan(editorBox!.y);
});

test('all 11 file tools reflow cleanly at 320 px in light, dark, and forced colors', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const modes = [
    { name: 'light', colorScheme: 'light' as const, forcedColors: 'none' as const },
    { name: 'dark', colorScheme: 'dark' as const, forcedColors: 'none' as const },
    { name: 'forced-colors', colorScheme: 'dark' as const, forcedColors: 'active' as const },
  ];
  for (const mode of modes) {
    await page.emulateMedia({ colorScheme: mode.colorScheme, forcedColors: mode.forcedColors });
    for (const tool of FILE_TOOLS) {
      await page.goto(`/tools/${tool.slug}/`, { waitUntil: 'networkidle' });
      const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      expect(fits, `${tool.id} (${mode.name}) horizontal overflow at 320 px`).toBe(true);
      const label = tool.samples?.[0] ?? 'Try a sample';
      const btn = page.locator('main').getByRole('button', { name: label, exact: true });
      await expect(btn, `${tool.id} (${mode.name}) ${label}`).toBeVisible();
      const box = await btn.boundingBox();
      expect(box!.x + box!.width, `${tool.id} (${mode.name}) button fits 320 px`).toBeLessThanOrEqual(320);
    }
  }
});
