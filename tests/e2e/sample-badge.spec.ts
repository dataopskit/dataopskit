/**
 * The Sample data badge on every tool, and the Ctrl/⌘+Enter hint on every tool that runs on it.
 * docs/tool-layout-guide.md, Actions.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { sampleActions, tools } from './harness/tool-samples.ts';

const badge = (page: Page) => page.locator('main [data-field="sample-badge"]').filter({ visible: true });
const hint = (page: Page) => page.locator('main [data-field="run-shortcut"]').filter({ visible: true });
const press = (page: Page, name: string) => page.locator('main').getByRole('button', { name, exact: true }).click();
const open = (page: Page, slug: string) => page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });

/** Tools whose sample goes into a text box: every box it fills, each with a badge of its own. */
const TEXT: Record<string, string[]> = {
  'airflow-logical-date-explainer': ['Schedule (cron or preset)'],
  'api-response-inspector': ['API responses'],
  'aws-arn-builder': ['AWS ARN'],
  'base64-url-encoder': ['Input text'],
  'cidr-overlap-subnet-planner': ['CIDR list'],
  'compare-two-lists': ['List A (one value per line)', 'List B (one value per line)'],
  'data-type-mapper': ['Types or a column list'],
  'date-format-translator': ['Date format string'],
  'dim-date-fiscal-calendar': ['Start date'],
  'file-manifest-checker': ['Listing or manifest CSV'],
  'hash-uuid-workbench': ['Text to hash'],
  'incremental-load-simulator': ['Rows: id, updated_at, visible_at'],
  'ipv4-address-classifier': ['IPv4 address'],
  'ipv4-cidr-calculator': ['IPv4 address / prefix'],
  'json-flattener': ['JSON or NDJSON'],
  'json-formatter': ['JSON document'],
  'jwt-inspector': ['JWT / JWS token (3-part dot-separated)'],
  'paste-to-table': ['Pasted table'],
  'scheduler-cron-lab': ['Cron expression'],
  'slo-error-budget-calculator': ['SLO target percentage'],
  'snowflake-warehouse-idle-credits': ['Paste CSV'],
  'text-json-yaml-diff': ['Before', 'After'],
  'unix-epoch-converter': ['Epoch integer or ISO instant'],
  'utc-timezone-converter': ['Date and time: an ISO 8601 instant, or a wall time'],
  'yaml-json-toml-converter': ['Config document (YAML, JSON, or TOML)'],
};

/** Tools whose sample is a file: the inputs to put the person's own files in. */
const csv = { name: 'mine.csv', mimeType: 'text/csv', buffer: Buffer.from('id,name\n1,a\n2,b\n') };
const json = { name: '00000000000000000000.json', mimeType: 'application/json', buffer: Buffer.from('{"commitInfo":{"timestamp":1,"operation":"WRITE"}}') };
const FILE: Record<string, { inputs: string[]; file: typeof csv }> = {
  'csv-file-load-doctor': { inputs: ['.file-picker input[type="file"]'], file: csv },
  'data-diff': { inputs: ['[data-side-input="left"]', '[data-side-input="right"]'], file: csv },
  'delta-log-explorer': { inputs: ['input[type="file"]:not([webkitdirectory])'], file: json },
  'dbt-artifact-analyzer': { inputs: ['.file-picker input[type="file"]'], file: json },
  'duplicate-finder': { inputs: ['.file-picker input[type="file"]'], file: csv },
  'join-checker': { inputs: ['[data-side-input="left"]', '[data-side-input="right"]'], file: csv },
  'scd-type-2-debugger': { inputs: ['.file-picker input[type="file"]'], file: csv },
  ...Object.fromEntries(
    ['column-profiler', 'csv-json-parquet-converter', 'data-quality-rule-generator', 'parquet-csv-json-viewer', 'schema-to-ddl', 'sql-studio'].map(
      (slug) => [slug, { inputs: ['.studio-dropzone input[type="file"]'], file: csv }],
    ),
  ),
};
/** Also run in Firefox and WebKit on CI. */
const SMOKE = ['yaml-json-toml-converter', 'text-json-yaml-diff'];

test('every tool is listed here', () => {
  expect([...Object.keys(TEXT), ...Object.keys(FILE)].sort()).toEqual(Object.keys(tools).sort());
});

for (const [slug, labels] of Object.entries(TEXT)) {
  test(`${slug} marks its sample until it is edited, undone or cleared${SMOKE.includes(slug) ? ' @smoke' : ''}`, async ({ page, browserName }) => {
    await open(page, slug);
    const fields = labels.map((label) => page.getByLabel(label, { exact: true }));
    // A tool that opens on its example says so at once; one that opens empty doesn't.
    await expect(badge(page)).toHaveCount((await fields[0]!.inputValue()) === '' ? 0 : fields.length);

    for (const [index, field] of fields.entries()) {
      await field.fill('zqmine');
      await expect(badge(page)).toHaveCount(fields.length - index - 1 > 0 && (await fields[index + 1]!.inputValue()) ? fields.length - index - 1 : 0);
    }
    for (const name of sampleActions(tools[slug]!)) await press(page, name);
    await expect(badge(page)).toHaveCount(fields.length);

    // Not in WebKit, whose test build undoes every edit in one step, nor in settings forms (replace-undo.spec.ts).
    const undoes = !['airflow-logical-date-explainer', 'dim-date-fiscal-calendar', 'slo-error-budget-calculator'].includes(slug);
    if (undoes && browserName !== 'webkit') {
      await expect(async () => {
        for (const field of fields) {
          if ((await field.inputValue()) === 'zqmine') continue;
          await field.click();
          await page.keyboard.press('ControlOrMeta+z');
        }
        for (const field of fields) expect(await field.inputValue()).toBe('zqmine');
      }).toPass({ intervals: [100], timeout: 10_000 });
      await expect(badge(page)).toHaveCount(0);
      for (const name of sampleActions(tools[slug]!)) await press(page, name);
      await expect(badge(page)).toHaveCount(fields.length);
    }
    await press(page, 'Clear');
    await expect(badge(page)).toHaveCount(0);
  });
}

for (const [slug, { inputs, file }] of Object.entries(FILE)) {
  test(`${slug} marks its sample file until another is opened`, async ({ page }) => {
    await open(page, slug);
    await expect(badge(page)).toHaveCount(0);
    await press(page, sampleActions(tools[slug]!)[0]!);
    const count = slug === 'dbt-artifact-analyzer' ? 2 : inputs.length;
    await expect(badge(page)).toHaveCount(count, { timeout: 30_000 });
    for (const [index, input] of inputs.entries()) {
      const fileInput = page.locator('main').locator(input).first();
      // A tool whose picker disables while checking the sample ignores files until it finishes.
      await expect(fileInput).toBeEnabled({ timeout: 30_000 });
      await fileInput.setInputFiles(file);
      await expect(badge(page)).toHaveCount(count - index - 1, { timeout: 30_000 });
    }
    if (slug === 'dbt-artifact-analyzer') return; // Its run_results.json is still the sample.
    await expect(page.locator('main')).toContainText(file.name, { timeout: 30_000 });
    await expect(badge(page)).toHaveCount(0);
  });
}

test('a label keeps its name, and removing the badge moves nothing', async ({ page }) => {
  await open(page, 'yaml-json-toml-converter');
  const field = page.getByLabel('Config document (YAML, JSON, or TOML)', { exact: true });
  await expect(badge(page)).toBeVisible();
  // Its place on the page, not in the window: focusing a box taller than the window scrolls it into view.
  const top = () => field.evaluate((element) => element.getBoundingClientRect().y + window.scrollY);
  const before = await top();
  await field.fill('a: 1');
  await expect(badge(page)).toHaveCount(0);
  expect(await top()).toBeCloseTo(before, 0);
});

test('the badge adds no height to the line that names the open file', async ({ page }) => {
  await open(page, 'sql-studio');
  await press(page, 'Load sample data');
  await expect(badge(page)).toBeVisible({ timeout: 30_000 });
  const height = () => badge(page).locator('..').evaluate((line) => line.getBoundingClientRect().height);
  const marked = await height();
  await page.locator('main .studio-dropzone input[type="file"]').setInputFiles(csv);
  await expect(badge(page)).toHaveCount(0);
  const line = page.locator('.studio-panel:not([hidden]) > .field-hint').first();
  await expect(line).toContainText('mine.csv', { timeout: 30_000 });
  expect(await line.evaluate((element) => element.getBoundingClientRect().height)).toBeCloseTo(marked, 1);
});

const dir = new URL('../../packages/tools/', import.meta.url);
const slugOf = (id: string) => /slug: '([^']+)'/.exec(readFileSync(new URL(`${id}/tool.ts`, dir), 'utf8'))![1]!;
const SHORTCUT = readdirSync(dir)
  .filter((id) => /^[A-Z]+-\d+$/.test(id))
  .filter((id) => id === 'SQL-04' || /(ctrlKey|metaKey)/.test(readFileSync(new URL(`${id}/ui.tsx`, dir), 'utf8')));

for (const [platform, keys] of [['MacIntel', '⌘+Enter runs'], ['Win32', 'Ctrl+Enter runs']] as const) {
  test(`all 16 tools that run on the shortcut show ${keys}`, async ({ page }) => {
    test.setTimeout(120_000);
    expect(SHORTCUT).toHaveLength(16);
    const errors: string[] = [];
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.addInitScript((value) => Object.defineProperty(navigator, 'platform', { get: () => value }), platform);
    const widths = new Set<number>();
    for (const id of SHORTCUT) {
      await open(page, slugOf(id));
      await expect(hint(page), id).toHaveText(keys);
      widths.add(Math.round((await hint(page).locator('kbd').first().boundingBox())!.width));
    }
    // One fixed width for either key, so the page doesn't move when ⌘ replaces Ctrl.
    expect([...widths]).toHaveLength(1);
    expect(errors).toEqual([]);
  });
}

test('⌘ takes the same room as Ctrl', async ({ page }) => {
  await open(page, 'json-flattener');
  const key = hint(page).locator('kbd').first();
  const width = (text: string) => key.evaluate((element, value) => {
    element.textContent = value;
    return element.getBoundingClientRect().width;
  }, text);
  expect(await width('⌘')).toBe(await width('Ctrl'));
});

test('Base64 & URL Encoder names its button for the direction, and no main button says locally', async ({ page }) => {
  await open(page, 'base64-url-encoder');
  const main = page.locator('main form .btn-primary');
  await expect(main).toHaveText('Encode');
  await page.getByLabel('Codec direction', { exact: true }).selectOption('decode');
  await expect(main).toHaveText('Decode');
  for (const slug of ['hash-uuid-workbench', 'ipv4-cidr-calculator', 'jwt-inspector', 'utc-timezone-converter', 'yaml-json-toml-converter']) {
    await open(page, slug);
    await expect(page.locator('main form .btn-primary').first(), slug).not.toContainText(/locally/i);
  }
});

test('Join Checker lines up its two file buttons', async ({ page }) => {
  await open(page, 'join-checker');
  for (const width of [820, 1024, 1366]) {
    await page.setViewportSize({ width, height: 800 });
    const top = async (side: string) => (await page.getByRole('button', { name: `Choose the ${side} file`, exact: true }).boundingBox())!.y;
    expect(Math.abs((await top('left')) - (await top('right'))), `${width}px`).toBeLessThan(1);
  }
});
