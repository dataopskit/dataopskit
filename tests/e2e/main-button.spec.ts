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
