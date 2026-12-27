import { expect, test, type Page } from '@playwright/test';

// One main button at a time (docs/tool-layout-guide.md, Actions), on every tool with a file picker.

// The View result bar (ResultCue) floats above the page on its own, so it isn't counted.
const mainButtons = (page: Page) =>
  page.locator('main .tool-workbench-section .btn-primary:not(.result-cue *)').filter({ visible: true }).evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? el.textContent!.trim()));

const file = (name: string, text: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });

/** The tools that take text or a file: the button that runs them is the main one from the start. */
const RUN: [slug: string, main: string][] = [
  ['json-flattener', 'Flatten'],
  ['file-manifest-checker', 'Check files'],
  ['text-json-yaml-diff', 'Compare'],
  ['hash-uuid-workbench', 'Hash locally'],
  ['yaml-json-toml-converter', 'Convert locally'],
  ['api-response-inspector', 'Inspect responses'],
];

for (const [slug, main] of RUN) {
  test(`${slug}: only the run button is the main button`, async ({ page }) => {
    await page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });
    await expect.poll(() => mainButtons(page)).toEqual([main]);
  });
}

test('hash-uuid-workbench: choosing a file keeps one main button', async ({ page }) => {
  await page.goto('/tools/hash-uuid-workbench/', { waitUntil: 'networkidle' });
  await page.getByLabel('A local file').check();
  await expect(page.getByRole('button', { name: 'Choose a file for File to hash' })).toBeVisible();
  await expect.poll(() => mainButtons(page)).toEqual(['Hash locally']);
});

test('duplicate-finder: the picker leads until a file is open, then the run button does', async ({ page }) => {
  await page.goto('/tools/duplicate-finder/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file for Open a CSV, Parquet or JSON file']);
  await page.locator('.dat22 input[type="file"]').setInputFiles(file('ids.csv', 'id\n1\n1\n'));
  await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual(['Find duplicates']);
});

test('delta-log-explorer: the picker leads until a file is open, then the run button does', async ({ page }) => {
  await page.goto('/tools/delta-log-explorer/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose files for Commit files']);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect.poll(() => mainButtons(page)).toEqual(['Explore log']);
});

test('dbt-artifact-analyzer: the next file to choose leads', async ({ page }) => {
  await page.goto('/tools/dbt-artifact-analyzer/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose files for manifest.json']);
  await page.getByRole('button', { name: 'Compare two manifests' }).click();
  await expect.poll(() => mainButtons(page)).toEqual([expect.stringMatching(/ for Baseline manifest$/)]);
});

test('csv-file-load-doctor: the picker leads until a file is open, then the download does', async ({ page }) => {
  await page.goto('/tools/csv-file-load-doctor/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file for CSV or text file']);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  // Its download waits for these choices.
  await page.getByLabel('Short records').selectOption('pad');
  await page.getByLabel('Long records').selectOption('truncate');
  await expect.poll(() => mainButtons(page)).toEqual([expect.stringMatching(/^Download /)]);
});

test('scd-type-2-debugger: the picker leads until a file is open, then the run button does', async ({ page }) => {
  await page.goto('/tools/scd-type-2-debugger/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file for History file (CSV, Parquet or JSON)']);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual(['Check history']);
});

test('data-diff: left file, then right file, then Compare leads', async ({ page }) => {
  await page.goto('/tools/data-diff/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose the left file']);
  await page.locator('[data-side-input="left"]').setInputFiles(file('left.csv', 'id,v\n1,a\n'));
  await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual(['Choose the right file']);
  await page.locator('[data-side-input="right"]').setInputFiles(file('right.csv', 'id,v\n1,b\n'));
  await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual(['Compare']);
});

test('join-checker: left file, then right file, then Check join leads', async ({ page }) => {
  await page.goto('/tools/join-checker/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose the left file']);
  await page.locator('[data-side-input="left"]').setInputFiles(file('left.csv', 'id,v\n1,a\n'));
  await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual(['Choose the right file']);
  await page.locator('[data-side-input="right"]').setInputFiles(file('right.csv', 'id,v\n1,b\n'));
  await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual(['Check join']);
});

test('sql-studio: Run leads from the start, after a failed file, and after a file is open', async ({ page }) => {
  await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Run']);
  await page.locator('.studio-file-input').setInputFiles(file('empty.csv', ''));
  await expect(page.locator('.data-studio')).toHaveAttribute('data-phase', 'failed', { timeout: 20_000 });
  await expect.poll(() => mainButtons(page)).toEqual(['Run']);
  await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
  await expect(page.locator('.studio-status')).toContainText('orders.csv: 6 records', { timeout: 25_000 });
  await expect.poll(() => mainButtons(page)).toEqual(['Run']);
});

test('csv-json-parquet-converter: Choose a file leads when empty or failed, then Convert leads', async ({ page }) => {
  await page.goto('/tools/csv-json-parquet-converter/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
  await page.locator('.studio-file-input').setInputFiles(file('empty.csv', ''));
  await expect(page.locator('.data-studio')).toHaveAttribute('data-phase', 'failed', { timeout: 20_000 });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
  await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
  await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual([expect.stringMatching(/^Convert/)]);
});

for (const slug of ['parquet-csv-json-viewer', 'column-profiler', 'schema-to-ddl', 'data-quality-rule-generator'] as const) {
  test(`${slug}: Choose a file leads when empty or failed, then steps back`, async ({ page }) => {
    await page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });
    await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
    if (slug === 'parquet-csv-json-viewer') {
      await page.locator('.studio-file-input').setInputFiles(file('empty.csv', ''));
      await expect(page.locator('.data-studio')).toHaveAttribute('data-phase', 'failed', { timeout: 20_000 });
      await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
    }
    await page.getByRole('button', { name: 'Try a CSV sample', exact: true }).click();
    await expect.poll(() => mainButtons(page), { timeout: 20_000 }).toEqual([]);
  });
}

test('Snowflake highlights file selection unless pasted CSV can be analyzed', async ({ page }) => {
  await page.goto('/tools/snowflake-warehouse-idle-credits/', { waitUntil: 'networkidle' });
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
  await page.getByLabel('Paste CSV').fill('warehouse,credits\nexample,1');
  await expect.poll(() => mainButtons(page)).toEqual(['Analyze CSV']);
  await page.getByLabel('Paste CSV').clear();
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect.poll(() => mainButtons(page)).toEqual(['Analyze CSV']);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
  await page.locator('main input[type=file]').setInputFiles('packages/tools/SNF-01/fixtures/partial.csv');
  await expect(page.getByRole('region', { name: 'Report' })).toBeVisible();
  await expect.poll(() => mainButtons(page)).toEqual(['Choose a file']);
  await expect(page.getByRole('button', { name: 'Analyze CSV' })).toBeDisabled();
});
