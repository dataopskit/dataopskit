/**
 * Shared #state= links never run a tool on their own (D-012, issue #146): NET-01 and ORC-03 fill
 * the form and say so, and a link that can't be read shows an error instead of the sample. The
 * tools that show their sample already run on a page opened with no link don't run it for a link.
 * Pasting another link into an open tab changes only the fragment: the form follows it, the old
 * result goes, and still nothing runs (#172).
 */
import { expect, test, type Page } from '@playwright/test';

const link = (record: unknown) => `#state=${Buffer.from(JSON.stringify(record)).toString('base64url')}`;

const TOOLS = [
  {
    id: 'NET-01',
    path: '/tools/ipv4-cidr-calculator/',
    field: 'IPv4 address / prefix',
    value: '172.20.4.0/22',
    state: { input: { cidr: '172.20.4.0/22' }, options: { includeBinary: true } },
    run: 'Calculate',
    result: 'Calculation result',
    expected: '172.20.7.255',
  },
  {
    id: 'ORC-03',
    path: '/tools/utc-timezone-converter/',
    field: 'Date and time: an ISO 8601 instant, or a wall time',
    value: '2026-03-08T07:30:00Z',
    state: { input: { instant: '2026-03-08T07:30:00Z' }, options: { timezone: 'America/New_York' } },
    run: 'Convert',
    result: 'Timezone conversion result',
    expected: '2026-03-08T03:30:00-04:00',
  },
] as const;

const resultContent = (page: Page, name: string) => page.getByRole('region', { name }).locator('.result-content');

for (const tool of TOOLS) {
  test.describe(`${tool.id} shared links`, () => {
    test('a link fills the form without running, and Run shows the result', async ({ page }) => {
      await page.goto(tool.path + link({ tool: tool.id, ...tool.state }), { waitUntil: 'networkidle' });
      await expect(page.getByLabel(tool.field, { exact: true })).toHaveValue(tool.value);
      await expect(page.getByRole('status').filter({ hasText: `Loaded from a shared link. Select ${tool.run} to run it.` })).toBeVisible();
      await expect(resultContent(page, tool.result)).toHaveCount(0);

      await page.getByRole('button', { name: tool.run, exact: true }).click();
      await expect(resultContent(page, tool.result)).toContainText(tool.expected);
      await expect(page.getByText('Loaded from a shared link.')).toHaveCount(0);
    });

    test('a link that cannot be read shows an error and runs nothing', async ({ page }) => {
      for (const hash of ['#state=not-base64-json', link({ tool: 'SOME-OTHER', input: {} })]) {
        await page.goto(tool.path + hash, { waitUntil: 'networkidle' });
        await page.reload({ waitUntil: 'networkidle' });
        const alert = page.getByRole('region', { name: tool.result }).getByRole('alert');
        await expect(alert, hash).toContainText('INVALID_HASH');
        await expect(alert, hash).toContainText('Nothing was run.');
        await expect(resultContent(page, tool.result)).toHaveCount(0);
      }
    });

    test('another link pasted into the open tab fills the form without running (#172)', async ({ page }) => {
      await page.goto(tool.path, { waitUntil: 'networkidle' });
      await expect(resultContent(page, tool.result)).toBeVisible();
      const field = page.getByLabel(tool.field, { exact: true });
      await expect(field).not.toHaveValue(tool.value);

      // A fragment-only change: the page doesn't reload, so the mount-time restore can't see it.
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, link({ tool: tool.id, ...tool.state }));
      await expect(field).toHaveValue(tool.value);
      await expect(page.getByRole('status').filter({ hasText: `Loaded from a shared link. Select ${tool.run} to run it.` })).toBeVisible();
      await expect(resultContent(page, tool.result)).toHaveCount(0);

      // Other anchors (the skip link, guide sections) leave the form alone.
      await field.fill('edited by hand');
      await page.evaluate(() => {
        window.location.hash = '#main-content';
      });
      await expect(field).toHaveValue('edited by hand');

      await field.fill(tool.value);
      await page.getByRole('button', { name: tool.run, exact: true }).click();
      await expect(resultContent(page, tool.result)).toContainText(tool.expected);
    });

    test('without a link the sample result still shows on load', async ({ page }) => {
      await page.goto(tool.path, { waitUntil: 'networkidle' });
      await expect(resultContent(page, tool.result)).toBeVisible();
    });
  });
}

/**
 * Every tool that reads #state= links reports one it can't read the same way: an INVALID_HASH
 * alert, and no "Loaded…" status, on page load and when the link is pasted into an open tab (#5).
 * A tool that shows its sample already run when opened with no link (the third entry: its result
 * region and the data-field its sample fills) runs nothing for such a link, not even the sample.
 */
const LINK_TOOLS: ReadonlyArray<readonly [string, string, { region: string; field: string }?]> = [
  ['DAT-02', 'json-formatter', { region: 'JSON formatting result', field: 'Parsed keys' }],
  ['NET-01', 'ipv4-cidr-calculator', { region: 'Calculation result', field: 'network' }],
  ['NET-02', 'ipv4-address-classifier', { region: 'IPv4 classification result', field: 'address' }],
  ['NET-03', 'cidr-overlap-subnet-planner', { region: 'CIDR planner result', field: 'pairCount' }],
  ['OBS-03', 'slo-error-budget-calculator', { region: 'SLO budget result', field: 'budgetPercent' }],
  ['ORC-01', 'scheduler-cron-lab'],
  ['ORC-02', 'airflow-logical-date-explainer'],
  ['ORC-03', 'utc-timezone-converter', { region: 'Timezone conversion result', field: 'localIso' }],
  ['ORC-04', 'unix-epoch-converter', { region: 'Epoch conversion result', field: 'isoUtc' }],
  ['ORC-14', 'incremental-load-simulator', { region: 'Simulated runs', field: 'verdict' }],
  ['SQL-04', 'sql-studio'],
  ['SQL-12', 'date-format-translator', { region: 'Translated date formats', field: 'sourceSample' }],
  ['SQL-13', 'data-type-mapper', { region: 'Mapped types', field: 'count-exact' }],
  ['SQL-24', 'dim-date-fiscal-calendar', { region: 'Generated calendar result', field: 'totalDays' }],
  ['SWE-01', 'base64-url-encoder', { region: 'Codec result', field: 'text' }],
];

test.describe('links that cannot be read', () => {
  for (const [id, slug, sample] of LINK_TOOLS) {
    test(`${id} shows an INVALID_HASH alert and never says Loaded`, async ({ page }) => {
      const invalidAlert = page.getByRole('alert').filter({ hasText: 'INVALID_HASH' });
      const loaded = page.getByRole('status').filter({ hasText: /Loaded|Opened the query/ });
      const sampleResult = sample
        ? page.getByRole('region', { name: sample.region, exact: true }).locator(`[data-field="${sample.field}"]`)
        : null;

      await page.goto(`/tools/${slug}/#state=not-base64-json`, { waitUntil: 'networkidle' });
      await expect(invalidAlert).toHaveCount(1);
      await expect(invalidAlert).toContainText(/nothing was run|nothing ran/i);
      await expect(loaded).toHaveCount(0);
      if (sampleResult) await expect(sampleResult).toHaveCount(0);

      // Pasted into the open tab: the fragment changes, the page doesn't reload.
      await page.goto(`/tools/${slug}/`, { waitUntil: 'networkidle' });
      await expect(invalidAlert).toHaveCount(0);
      // With no link, the sample has run.
      if (sampleResult) await expect(sampleResult).toBeVisible();
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, link({ tool: 'SOME-OTHER-TOOL' }));
      await expect(invalidAlert).toContainText('different tool');
      await expect(loaded).toHaveCount(0);
    });
  }
});
