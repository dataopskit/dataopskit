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

/**
 * ORC-04 and OBS-03 used to fill the form from a link and say nothing on load. The notice names the
 * button to press, goes once the form is edited, cleared or run, and never stands beside an error.
 * After an edit, live runs stay off until that button is pressed, so the empty result still names it.
 */
const NOTICE_TOOLS = [
  {
    id: 'ORC-04',
    path: '/tools/unix-epoch-converter/',
    field: 'Epoch integer or ISO instant',
    value: '1700000000',
    edited: '1700000001',
    input: { value: '1700000000' },
    options: { direction: 'epoch-to-iso', unit: 'seconds' },
    what: 'value',
    run: 'Convert epoch',
    region: 'Epoch conversion result',
    output: 'isoUtc',
    expected: '2023-11-14T22:13:20.000Z',
    select: ['Epoch input unit', 'milliseconds'],
  },
  {
    id: 'OBS-03',
    path: '/tools/slo-error-budget-calculator/',
    field: 'SLO target percentage',
    value: '99.5',
    edited: '99.7',
    input: { target: '99.5', customDays: '', totalEvents: '', burnRate: '' },
    options: { window: '7d' },
    what: 'inputs',
    run: 'Calculate budget',
    region: 'SLO budget result',
    output: 'budgetPercent',
    expected: '0.5%',
    select: ['Compliance window', '90d'],
  },
] as const;

for (const tool of NOTICE_TOOLS) {
  test.describe(`${tool.id} says what to do after a link opens`, () => {
    const full = link({ v: 1, tool: tool.id, input: tool.input, options: tool.options });
    const settings = link({ v: 1, tool: tool.id, options: tool.options });
    const parts = (page: Page) => {
      const region = page.getByRole('region', { name: tool.region, exact: true });
      return {
        region,
        field: page.getByLabel(tool.field, { exact: true }),
        notice: region.getByRole('status').filter({ hasText: /^Loaded/ }),
        output: region.locator(`[data-field="${tool.output}"]`),
        run: page.getByRole('button', { name: tool.run, exact: true }),
      };
    };
    const text = (what: string) => `Loaded the ${what} from the link. Nothing ran: select ${tool.run} to run it.`;
    const paste = (page: Page, hash: string) =>
      page.evaluate((next) => {
        window.location.hash = next;
      }, hash);

    test('on page load, until the button is pressed', async ({ page }) => {
      await page.clock.install();
      await page.goto(tool.path + full, { waitUntil: 'networkidle' });
      const { field, notice, output, run } = parts(page);
      await expect(field).toHaveValue(tool.value);
      await expect(notice).toHaveText(text(tool.what));
      // Past the live-run delay, so a late run would show.
      await page.clock.runFor(2_000);
      await expect(output).toHaveCount(0);
      await run.click();
      await expect(output).toHaveText(tool.expected);
      await expect(notice).toHaveCount(0);
    });

    test('for a link that holds only settings', async ({ page }) => {
      await page.goto(tool.path + settings, { waitUntil: 'networkidle' });
      const { notice, output } = parts(page);
      await expect(notice).toHaveText(text('settings'));
      await expect(output).toHaveCount(0);
    });

    test('for a link pasted into the open tab, which replaces the old result', async ({ page }) => {
      await page.clock.install();
      await page.goto(tool.path, { waitUntil: 'networkidle' });
      const { field, notice, output } = parts(page);
      await expect(output).toBeVisible();
      await expect(notice).toHaveCount(0);
      // An edit still waiting for its live run must not run after the link arrives.
      await field.fill(tool.edited);
      await paste(page, full);
      await expect(notice).toHaveText(text(tool.what));
      await expect(field).toHaveValue(tool.value);
      await page.clock.runFor(2_000);
      await expect(output).toHaveCount(0);
    });

    test('and the notice goes after an edit, while the next step stays on the page', async ({ page }) => {
      await page.clock.install();
      await page.goto(tool.path + full, { waitUntil: 'networkidle' });
      const { region, field, notice, output, run } = parts(page);
      await expect(notice).toHaveCount(1);
      await page.getByLabel(tool.select[0], { exact: true }).selectOption(tool.select[1]);
      await expect(notice).toHaveCount(0);
      await paste(page, settings);
      await expect(notice).toHaveCount(1);
      await field.fill(tool.edited);
      await expect(notice).toHaveCount(0);
      await page.clock.runFor(2_000);
      await expect(output).toHaveCount(0);
      await expect(region).toContainText(`Select ${tool.run} to see the result.`);
      await expect(region).not.toContainText('as you type');
      // One run turns live results back on.
      await run.click();
      await expect(output).toBeVisible();
      const before = await output.textContent();
      await field.fill(tool.value);
      await page.clock.runFor(2_000);
      await expect(output).not.toHaveText(before!);
    });

    test('and Clear removes the notice, or the error from a link that cannot be read', async ({ page }) => {
      await page.goto(tool.path + full, { waitUntil: 'networkidle' });
      const { region, field, notice } = parts(page);
      const clear = page.getByRole('button', { name: 'Clear', exact: true });
      await expect(notice).toHaveCount(1);
      await clear.click();
      await expect(field).toHaveValue('');
      await expect(notice).toHaveCount(0);
      await expect(region).not.toContainText(`Select ${tool.run} to see the result.`);

      await paste(page, settings);
      await expect(notice).toHaveCount(1);
      await paste(page, '#state=not-base64-json');
      await expect(region.getByRole('alert')).toContainText('INVALID_HASH');
      await expect(notice).toHaveCount(0);
      await clear.click();
      await expect(region.getByRole('alert')).toHaveCount(0);
    });
  });
}
