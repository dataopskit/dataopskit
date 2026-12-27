/**
 * Live results as you type (#6): small tools run once typing pauses for about 200 ms, keep the
 * last valid result (marked) while a change waits or has errors, and show those errors under the
 * field. A page opened with no link shows its sample already run. A #state= link, on load or
 * pasted into the open tab, still fills the form and waits for one explicit run (D-012): neither
 * the wait nor an edit runs it, and the sample doesn't run either. So does a hand-off (#7, #128). The page clock is faked, so
 * "the pause" is exact rather than a sleep. DAT-02 also stops running live above 64 KiB.
 *
 * A kept result says in words that the input is invalid, and nothing in it can be copied while it
 * is updating or stale (#81).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';

const link = (record: unknown) => `#state=${Buffer.from(JSON.stringify(record)).toString('base64url')}`;

interface LiveTool {
  id: string;
  path: string;
  /** The field's label, exact. */
  field: string;
  run: string;
  /** The result region's name. */
  result: string;
  /** The data-field in the result that the checks read; without one, the whole region. */
  shown?: string;
  /** Text the result shows after Try a sample. */
  sample: string;
  valid: { value: string; expected: string };
  /** A value whose live run fails, and the code shown under the field. */
  invalid?: { value: string; code: string };
  /**
   * A shared link for the tool, what Run shows for it, and what the valid value shows under the
   * link's options (`typed`).
   */
  link?: { state: Record<string, unknown>; value: string; expected: string; typed: string };
  /** A link that carries only settings, for a tool with no `link` above: it waits all the same. */
  settingsLink?: Record<string, unknown>;
  /**
   * What an emptied field shows, for a tool that still has something to work on: SWE-01 encodes
   * empty text, DAT-21 still has List B, and SQL-24 still has an end date. Every other tool clears.
   */
  emptied?: 'result' | 'stale';
  /** False for a tool with no Copy share link button. */
  shareLink?: boolean;
  /** False for a tool that opens with an empty result instead of running its sample. */
  sampleOnLoad?: boolean;
  /**
   * A value sent from another tool or pasted on Home (#7, #128): the input it carries, what the
   * field then holds, and what the run shows for it.
   */
  handoff?: { input: Record<string, unknown>; value: string; expected: string };
}

const LIVE_TOOLS: LiveTool[] = [
  {
    id: 'NET-01',
    path: '/tools/ipv4-cidr-calculator/',
    field: 'IPv4 address / prefix',
    run: 'Calculate locally',
    result: 'Calculation result',
    shown: 'network',
    sample: '10.42.5.0/24',
    valid: { value: '192.168.1.77/26', expected: '192.168.1.64/26' },
    invalid: { value: '192.168.1.77/33', code: 'INVALID_CIDR_FORMAT' },
    link: {
      state: { input: { cidr: '172.20.4.0/22' }, options: { includeBinary: true } },
      value: '172.20.4.0/22',
      expected: '172.20.4.0/22',
      typed: '192.168.1.64/26',
    },
    handoff: { input: { cidr: '10.77.123.45/26' }, value: '10.77.123.45/26', expected: '10.77.123.0/26' },
  },
  {
    id: 'NET-02',
    path: '/tools/ipv4-address-classifier/',
    field: 'IPv4 address',
    run: 'Classify IPv4',
    result: 'IPv4 classification result',
    shown: 'address',
    sample: '100.64.1.20',
    valid: { value: '192.168.1.10', expected: '192.168.1.10' },
    invalid: { value: '192.168.1.300', code: 'OCTET_OUT_OF_RANGE' },
    link: { state: { input: { address: '10.1.2.3' }, options: {} }, value: '10.1.2.3', expected: '10.1.2.3', typed: '192.168.1.10' },
    handoff: { input: { address: '192.0.2.77' }, value: '192.0.2.77', expected: '192.0.2.77' },
  },
  {
    id: 'NET-03',
    path: '/tools/cidr-overlap-subnet-planner/',
    field: 'CIDR list',
    run: 'Find overlaps',
    result: 'CIDR planner result',
    shown: 'pairCount',
    sample: '9',
    valid: { value: '10.0.0.0/16 live-a\n10.0.1.0/24 live-b', expected: '1' },
    invalid: { value: '10.0.0.0/33', code: 'INVALID_LINE' },
    link: {
      state: {
        input: { list: '10.0.0.0/8 a\n10.1.0.0/16 b\n10.1.2.0/24 c', block: '10.20.0.0/16', hosts: '' },
        options: { mode: 'overlap', splitBy: 'hosts', count: 4, prefix: 24, cloud: 'aws', strictHostBits: false },
      },
      value: '10.0.0.0/8 a\n10.1.0.0/16 b\n10.1.2.0/24 c',
      expected: '3',
      typed: '1',
    },
    handoff: { input: { list: '10.0.0.0/8 x\n10.9.0.0/16 y' }, value: '10.0.0.0/8 x\n10.9.0.0/16 y', expected: '1' },
  },
  {
    id: 'OBS-03',
    path: '/tools/slo-error-budget-calculator/',
    field: 'SLO target percentage',
    run: 'Calculate budget',
    result: 'SLO budget result',
    shown: 'budgetPercent',
    sample: '0.1%',
    valid: { value: '99.5', expected: '0.5%' },
    invalid: { value: '100', code: 'INVALID_TARGET' },
    link: {
      state: { input: { target: '99', customDays: '30', totalEvents: '', burnRate: '' }, options: { window: '30d' } },
      value: '99',
      expected: '1%',
      typed: '0.5%',
    },
  },
  {
    id: 'ORC-01',
    path: '/tools/scheduler-cron-lab/',
    field: 'Cron expression',
    run: 'Explain and preview',
    result: 'Cron explanation',
    shown: 'fields',
    sampleOnLoad: false,
    sample: 'At minute 0',
    valid: { value: '15 10 * * *', expected: 'At minute 15' },
    invalid: { value: 'not cron', code: 'INVALID_CRON' },
    link: {
      state: { input: { expression: '45 7 * * *' }, options: { profile: 'unix', timezone: 'UTC', after: '2026-12-04T00:00:00Z' } },
      value: '45 7 * * *',
      expected: 'At minute 45',
      typed: 'At minute 15',
    },
  },
  {
    id: 'ORC-02',
    path: '/tools/airflow-logical-date-explainer/',
    field: 'Schedule (cron or preset)',
    run: 'Explain runs',
    result: 'DAG runs',
    shown: 'summary',
    sampleOnLoad: false,
    sample: '@daily',
    valid: { value: '30 6 * * *', expected: '30 6 * * *' },
    invalid: { value: 'nope', code: 'INVALID_CRON' },
    link: {
      state: {
        input: { schedule: '0 12 * * *', startDate: '2026-12-01T00:00:00Z' },
        options: { timetable: 'CronDataIntervalTimetable', timezone: 'UTC', catchup: false, now: '2026-12-07T12:00:00Z', runs: 5 },
      },
      value: '0 12 * * *',
      expected: '0 12 * * *',
      typed: '30 6 * * *',
    },
  },
  {
    id: 'ORC-03',
    path: '/tools/utc-timezone-converter/',
    field: 'Date and time: an ISO 8601 instant, or a wall time',
    run: 'Convert locally',
    result: 'Timezone conversion result',
    shown: 'localIso',
    sample: '2026-12-03T00:00:00+05:30',
    valid: { value: '2026-01-15T00:00:00Z', expected: '2026-01-15T05:30:00+05:30' },
    invalid: { value: '2026-13-45T00:00:00Z', code: 'INVALID_DATE_OR_OFFSET' },
    link: {
      state: { input: { instant: '2026-03-08T07:30:00Z' }, options: { timezone: 'America/New_York' } },
      value: '2026-03-08T07:30:00Z',
      expected: '2026-03-08T03:30:00-04:00',
      typed: '2026-01-14T19:00:00-05:00',
    },
    handoff: { input: { instant: '2031-07-09T06:05:04Z' }, value: '2031-07-09T06:05:04Z', expected: '2031-07-09T11:35:04+05:30' },
  },
  {
    id: 'ORC-04',
    path: '/tools/unix-epoch-converter/',
    field: 'Epoch integer or ISO instant',
    run: 'Convert epoch',
    result: 'Epoch conversion result',
    shown: 'isoUtc',
    sample: '2038-01-19T03:14:07.000Z',
    valid: { value: '0', expected: '1970-01-01T00:00:00.000Z' },
    invalid: { value: 'abc', code: 'INVALID_EPOCH' },
    link: {
      state: { input: { value: '86400' }, options: { direction: 'epoch-to-iso', unit: 'seconds' } },
      value: '86400',
      expected: '1970-01-02T00:00:00.000Z',
      typed: '1970-01-01T00:00:00.000Z',
    },
    handoff: { input: { value: '1893456000' }, value: '1893456000', expected: '2030-01-01T00:00:00.000Z' },
  },
  {
    id: 'ORC-14',
    path: '/tools/incremental-load-simulator/',
    field: 'Rows: id, updated_at, visible_at',
    run: 'Simulate runs',
    result: 'Simulated runs',
    shown: 'verdict',
    sample: 'These runs miss 2 rows.',
    valid: { value: '1, 09:00', expected: 'Every row that a run could see was loaded.' },
    invalid: { value: '1, soon', code: 'INVALID_ROW' },
    link: {
      state: {
        input: { rows: '1, 09:00\n2, 08:00, 10:30' },
        options: { runs: '10:00, 11:00', cursor: 'updated_at', comparison: '>', lookbackMinutes: 0, lateMinutes: 0, dialect: 'postgres' },
      },
      value: '1, 09:00\n2, 08:00, 10:30',
      expected: 'These runs miss 1 row.',
      typed: 'Every row that a run could see was loaded.',
    },
  },
  {
    id: 'DAT-21',
    emptied: 'result',
    path: '/tools/compare-two-lists/',
    shareLink: false,
    field: 'List A (one value per line)',
    run: 'Compare lists',
    result: 'List comparison result',
    shown: 'onlyA',
    sample: '5',
    valid: { value: 'ONLY_NEW_ITEM\n007', expected: '1' },
  },
  {
    id: 'IDN-01',
    path: '/tools/jwt-inspector/',
    shareLink: false,
    field: 'JWT / JWS token (3-part dot-separated)',
    run: 'Decode locally',
    result: 'Decoded JWT result',
    shown: 'claims',
    sample: '"sub"',
    valid: {
      value: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsaXZlLXR5cGluZy02In0.c2ln',
      expected: '"sub": "live-typing-6"',
    },
    invalid: { value: 'not-a-jwt', code: 'INVALID_JWT_FORMAT' },
  },
  {
    id: 'SQL-12',
    path: '/tools/date-format-translator/',
    field: 'Date format string',
    run: 'Translate format',
    result: 'Translated date formats',
    shown: 'sourceSample',
    sample: '2024-03-07T15:04:05.123-05:00',
    valid: { value: 'MM/DD', expected: '03/07' },
    invalid: { value: 'YYYY"', code: 'UNTERMINATED_QUOTE' },
    link: { state: { input: { pattern: 'HH24:MI' }, options: { from: 'snowflake' } }, value: 'HH24:MI', expected: '15:04', typed: '03/07' },
  },
  {
    id: 'SQL-13',
    path: '/tools/data-type-mapper/',
    field: 'Types or a column list',
    run: 'Map types',
    result: 'Mapped types',
    shown: 'count-exact',
    sample: '7',
    valid: { value: 'VARCHAR(10)', expected: '0' },
    invalid: { value: 'x'.repeat(70_000), code: 'INPUT_TOO_LARGE' },
    settingsLink: { options: { source: 'postgres', target: 'bigquery' } },
  },
  {
    id: 'SQL-24',
    emptied: 'stale',
    path: '/tools/dim-date-fiscal-calendar/',
    field: 'Start date',
    run: 'Generate calendar',
    result: 'Generated calendar result',
    shown: 'totalDays',
    sample: '2,557',
    valid: { value: '2029-12-01', expected: '31' },
    invalid: { value: '2025-02-29', code: 'INVALID_START_DATE' },
    settingsLink: {
      options: {
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        tableName: 'dim_date',
        dialect: 'duckdb',
        columns: { dateKey: true, calendar: true, dayOfWeek: true, weekend: true, isoWeek: true, usWeek: true },
        fiscalMode: '4-5-4',
        fiscalStartMonth: 2,
        fiscalStartDay: 1,
        weekStart: 0,
        rule53: 'nearest',
        fiscalYearLabel: 'start-year',
      },
    },
  },
  {
    id: 'SWE-01',
    emptied: 'result',
    path: '/tools/base64-url-encoder/',
    field: 'Input text',
    run: 'Run codec',
    result: 'Codec result',
    shown: 'text',
    sample: 'RGF0YU9wc0tpdCDwn4yNIC8g5pWw5o2u',
    valid: { value: 'hi', expected: 'aGk=' },
    settingsLink: { options: { direction: 'encode', variant: 'base64url', padding: false, stripWhitespace: false, rfc3986: true } },
  },
  {
    id: 'DAT-02',
    path: '/tools/json-formatter/',
    field: 'JSON document',
    run: 'Format JSON',
    result: 'JSON formatting result',
    shown: 'Parsed keys',
    sample: '4',
    valid: { value: '{"live":{"a":1,"b":2}}', expected: '3' },
    invalid: { value: '{"bad":1,}', code: 'INVALID_JSON' },
    link: {
      state: { input: { text: '{"x":1}' }, options: { mode: 'pretty', indent: '2', sortKeys: false } },
      value: '{"x":1}',
      expected: '1',
      typed: '3',
    },
    handoff: { input: { text: '{"handoff":{"a":1}}' }, value: '{"handoff":{"a":1}}', expected: '2' },
  },
  {
    id: 'CLD-03',
    path: '/tools/aws-arn-builder/',
    field: 'AWS ARN',
    run: 'Parse ARN',
    result: 'ARN result',
    shown: 'arn',
    sample: 'function:orders:prod',
    valid: { value: 'arn:aws:s3:::demo-bucket/report.csv', expected: 'report.csv' },
    invalid: { value: 'arn:aws', code: 'ARN_FORMAT' },
    settingsLink: { options: { mode: 'parse' } },
    link: {
      state: {
        options: { mode: 'parse' },
        input: { arn: 'arn:aws:iam::aws:policy/ReadOnlyAccess', partition: 'aws', service: '', region: '', account: '', resource: '' },
      },
      value: 'arn:aws:iam::aws:policy/ReadOnlyAccess',
      expected: 'policy/ReadOnlyAccess',
      typed: 'report.csv',
    },
  },
  {
    id: 'SWE-07',
    path: '/tools/yaml-json-toml-converter/',
    shareLink: false,
    field: 'Config document (YAML, JSON, or TOML)',
    run: 'Convert locally',
    result: 'Conversion result',
    shown: 'keyCount',
    sample: '12',
    valid: { value: 'name: app\nport: 8080\n', expected: '2' },
    invalid: { value: 'a: 1\na: 2\n', code: 'DUPLICATE_KEY' },
  },
];

const region = (page: Page, tool: LiveTool) => page.getByRole('region', { name: tool.result, exact: true });
const shown = (page: Page, tool: LiveTool) =>
  tool.shown ? region(page, tool).locator(`[data-field="${tool.shown}"]`) : region(page, tool);
/** The field error region that has something in it (a tool with several fields has one per field). */
const fieldError = (page: Page) => page.locator('[data-field="field-error"]:not(:empty)');
const liveStatus = (page: Page) => page.locator('.live-status');
const staleNotice = (page: Page, tool: LiveTool) => region(page, tool).locator('[data-field="stale-notice"]');
const STALE_TEXT = 'Current input is invalid. Showing the last valid result.';

/** Every copy button in the result, closed Raw JSON included, is off (or on) (#81). */
async function expectCopies(page: Page, tool: LiveTool, enabled: boolean) {
  const copies = region(page, tool).getByRole('button', { name: /^Copy\b/, includeHidden: true });
  for (const button of await copies.all()) {
    if (enabled) await expect(button).toBeEnabled();
    else await expect(button).toBeDisabled();
  }
}
const input = (page: Page, tool: LiveTool) => page.getByLabel(tool.field, { exact: true });

/** The one status line under the result that says "Link copied". */
const toast = (page: Page) => page.locator('.toast-status');
const LINK_COPIED = /^(Link copied|Copied link)/;
/** Every enabled field whose change counts as an edit, in either page layout: not the "Include input in link" box. */
const EDITABLE = ':is(.tool-workbench, .tool-stack) form :is(select, textarea, input):enabled:not(.share-box *)';

/** Copying always works, in every browser and without a permission. */
async function stubClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
  });
}

/**
 * Makes one real change to a field: toggles a box, picks another option, or adds a character.
 * Returns how to put it back, since Try a sample keeps some settings (NET-03's mode) and another
 * option can hide or disable the fields after it.
 */
async function changeField(field: Locator): Promise<() => Promise<unknown>> {
  const kind = await field.evaluate((el) => (el instanceof HTMLInputElement ? el.type : el.tagName.toLowerCase()));
  if (kind === 'checkbox') {
    await field.click();
    return () => field.click();
  }
  const before = await field.inputValue();
  if (kind === 'select') {
    const other = await field.evaluate((el) => [...(el as HTMLSelectElement).options].find((o) => !o.selected && !o.disabled)!.value);
    await field.selectOption(other);
    return () => field.selectOption(before);
  }
  await field.fill(`${before}1`);
  return () => field.fill(before);
}

/** Opens the page with a faked clock, then stops it, so only runFor moves time. */
async function open(page: Page, url: string) {
  await page.clock.install();
  await page.goto(url, { waitUntil: 'networkidle' });
  // Stay well inside the 60 s hand-off TTL (HANDOFF_MAX_AGE_MS) while still past initial timers.
  await page.clock.pauseAt(new Date(Date.now() + 5_000));
}

/** Opens the tool and runs its sample by hand, the starting point for most checks. */
async function openWithSample(page: Page, tool: LiveTool) {
  await open(page, tool.path);
  await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
  await expect(shown(page, tool)).toContainText(tool.sample);
}

for (const tool of LIVE_TOOLS) {
  test.describe(`${tool.id} live results (#6)`, () => {
    if (tool.sampleOnLoad !== false) {
      test('a page opened with no link shows the sample already run, and no live run follows @smoke', async ({ page }) => {
        await open(page, tool.path);
        await expect(shown(page, tool)).toContainText(tool.sample);
        await page.clock.runFor(100);
        await expect(region(page, tool)).not.toHaveAttribute('data-live');
        await expect(liveStatus(page)).toHaveCount(0);
        await page.clock.runFor(1000);
        await expect(shown(page, tool)).toContainText(tool.sample);
        await expect(fieldError(page)).toHaveCount(0);
        await expectCopies(page, tool, true);
      });
    }

    const settings = tool.settingsLink;
    if (settings) {
      test('a #state= link with only settings runs nothing, not even the sample (D-012)', async ({ page }) => {
        await open(page, tool.path + link({ tool: tool.id, ...settings }));
        await page.clock.runFor(1000);
        await expect(shown(page, tool)).toHaveCount(0);
        await expect(input(page, tool)).not.toHaveValue('');

        await page.getByRole('button', { name: tool.run, exact: true }).click();
        await expect(shown(page, tool)).toBeVisible();
      });
    }

    const handoff = tool.handoff;
    if (handoff) {
      test('a hand-off fills the form and waits for one explicit run, without the sample (#7, #128)', async ({ page }) => {
        // Seed sessionStorage on a non-tool page so the target tool cannot hydrate and consume dok:handoff before open().
        await page.goto('/about/');
        await page.evaluate(
          ({ to, sent }) => sessionStorage.setItem('dok:handoff', JSON.stringify({ v: 1, from: 'paste', to, at: Date.now(), input: sent })),
          { to: tool.id, sent: handoff.input },
        );
        await open(page, tool.path);
        const field = input(page, tool);
        await expect(field).toHaveValue(handoff.value);
        expect(await page.evaluate(() => sessionStorage.getItem('dok:handoff'))).toBeNull();
        await page.clock.runFor(1000);
        await expect(shown(page, tool)).toHaveCount(0);

        await page.getByRole('button', { name: tool.run, exact: true }).click();
        await expect(shown(page, tool)).toContainText(handoff.expected);
      });
    }

    test('runs once typing pauses, keeping the last result marked as updating meanwhile @smoke', async ({ page }) => {
      await openWithSample(page, tool);

      await input(page, tool).fill(tool.valid.value);
      await page.clock.runFor(100);
      // Still waiting: the old result stays, marked.
      await expect(shown(page, tool)).toContainText(tool.sample);
      await expect(region(page, tool)).toHaveAttribute('data-live', 'updating');
      await expect(liveStatus(page)).toHaveText('Updating…');
      await expectCopies(page, tool, false);

      await page.clock.runFor(150);
      await expect(shown(page, tool)).toContainText(tool.valid.expected);
      await expect(region(page, tool)).not.toHaveAttribute('data-live');
      await expect(liveStatus(page)).toHaveCount(0);
      await expectCopies(page, tool, true);
    });

    const invalid = tool.invalid;
    if (invalid) {
      test('an invalid edit keeps the last valid result and shows the error under the field', async ({ page }) => {
        await openWithSample(page, tool);
        const field = input(page, tool);
        await field.fill(invalid.value);
        await page.clock.runFor(250);

        await expect(fieldError(page)).toContainText(invalid.code);
        await expect(fieldError(page)).toHaveAttribute('role', 'status');
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        await expect(field).toHaveAttribute('aria-describedby', new RegExp((await fieldError(page).getAttribute('id'))!.replace(/[^\w-]/g, '\\$&')));
        await expect(shown(page, tool)).toContainText(tool.sample);
        await expect(liveStatus(page)).toHaveText('Last valid result');
        // A live-run error is polite: no alert interrupts the typing.
        await expect(page.getByRole('alert')).toHaveCount(0);
        // The result says it is stale in words screen readers reach, outside any live region, so
        // the field's error is the only announcement; and nothing in it can be copied (#81).
        await expect(staleNotice(page, tool)).toHaveText(STALE_TEXT);
        await expect(staleNotice(page, tool)).not.toHaveAttribute('aria-hidden');
        await expect(
          staleNotice(page, tool).locator('xpath=ancestor-or-self::*[@aria-live or @role="status" or @role="alert"]'),
        ).toHaveCount(0);
        await expectCopies(page, tool, false);

        // The primary button still runs at once, and its errors replace the result as an alert.
        await page.getByRole('button', { name: tool.run, exact: true }).click();
        await expect(page.getByRole('alert').first()).toBeVisible();
        await expect(fieldError(page)).toHaveCount(0);

        // Fixing the input clears the error by itself.
        await field.fill(tool.valid.value);
        await page.clock.runFor(250);
        await expect(shown(page, tool)).toContainText(tool.valid.expected);
        await expect(field).not.toHaveAttribute('aria-invalid');
        await expect(staleNotice(page, tool)).toHaveCount(0);
        await expectCopies(page, tool, true);
      });
    }

    test('emptying the field never leaves the old result looking current', async ({ page }) => {
      await openWithSample(page, tool);
      const field = input(page, tool);
      const others = () =>
        page.locator(EDITABLE).evaluateAll((all) =>
          all.map((el) => (el instanceof HTMLInputElement && el.type === 'checkbox' ? String(el.checked) : (el as HTMLInputElement).value)),
        );
      const before = await others();
      const text = await field.inputValue();

      await field.fill('');
      await page.clock.runFor(1000);
      await expect(liveStatus(page)).toHaveCount(tool.emptied === 'stale' ? 1 : 0);
      if (tool.emptied === 'stale') {
        await expect(staleNotice(page, tool)).toHaveText(STALE_TEXT);
        await expectCopies(page, tool, false);
      } else if (tool.emptied === 'result') {
        await expect(shown(page, tool)).not.toContainText(tool.sample);
      } else {
        await expect(shown(page, tool)).toHaveCount(0);
        await expect(fieldError(page)).toHaveCount(0);
        await expect(region(page, tool).getByRole('button', { name: /^(Copy|Download|Send)\b/ }).and(page.locator(':enabled'))).toHaveCount(0);
      }
      // Only the emptied field changed.
      expect((await others()).filter((value, i) => value !== before[i])).toEqual(['']);

      // Putting the text back shows the result again.
      await field.fill(text);
      await page.clock.runFor(250);
      await expect(shown(page, tool)).toContainText(tool.sample);
      await expect(region(page, tool)).not.toHaveAttribute('data-live');
    });

    test('Try a sample and Clear do not start a second, live run', async ({ page }) => {
      await openWithSample(page, tool);
      const field = input(page, tool);
      await field.fill(tool.valid.value);
      await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
      await expect(shown(page, tool)).toContainText(tool.sample);
      await page.clock.runFor(1000);
      await expect(shown(page, tool)).toContainText(tool.sample);

      await page.getByRole('button', { name: 'Clear', exact: true }).click();
      await page.clock.runFor(1000);
      await expect(field).toHaveValue('');
      await expect(fieldError(page)).toHaveCount(0);
      await expect(shown(page, tool)).toHaveCount(0);
    });

    if (tool.shareLink !== false) {
      test('"Link copied" stays when the copy comes right after an edit, through the live run', async ({ page }) => {
        await stubClipboard(page);
        await openWithSample(page, tool);
        await input(page, tool).fill(tool.valid.value);
        await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
        await expect(toast(page)).toHaveText(LINK_COPIED);
        const copied = await toast(page).innerText();

        // The live run lands after the copy: it updates the result and leaves the message alone.
        await page.clock.runFor(1000);
        await expect(shown(page, tool)).toContainText(tool.valid.expected);
        await expect(region(page, tool)).not.toHaveAttribute('data-live');
        await expect(toast(page)).toHaveText(copied);
      });

      test('an edit to any field clears an older "Link copied"', async ({ page }) => {
        await stubClipboard(page);
        await openWithSample(page, tool);
        const fields = page.locator(EDITABLE);
        const count = await fields.count();
        expect(count).toBeGreaterThan(0);
        for (let i = 0; i < count; i++) {
          // Each field is changed from the sample, so one change can't break the next one's run.
          await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
          await expect(shown(page, tool)).toContainText(tool.sample);
          await page.getByRole('button', { name: 'Copy share link', exact: true }).click();
          await expect(toast(page)).toHaveText(LINK_COPIED);

          const field = fields.nth(i);
          const name = await field.evaluate((el) => (el as HTMLInputElement).labels?.[0]?.textContent ?? el.outerHTML);
          const putBack = await changeField(field);
          await page.clock.runFor(1000);
          await expect(toast(page), `after editing ${name}`).toHaveText('');
          await putBack();
        }
      });
    }

    const shared = tool.link;
    if (shared) {
      test('a #state= link fills the form and waits for one explicit run, even through edits (D-012) @smoke', async ({ page }) => {
        await open(page, tool.path + link({ tool: tool.id, ...shared.state }));
        const field = input(page, tool);
        await expect(field).toHaveValue(shared.value);
        await page.clock.runFor(1000);
        await expect(shown(page, tool)).toHaveCount(0);

        // Editing the filled form is not the explicit run either.
        await field.fill(tool.valid.value);
        await page.clock.runFor(1000);
        await field.fill(shared.value);
        await page.clock.runFor(1000);
        await expect(shown(page, tool)).toHaveCount(0);
        await expect(fieldError(page)).toHaveCount(0);

        await page.getByRole('button', { name: tool.run, exact: true }).click();
        await expect(shown(page, tool)).toContainText(shared.expected);

        // After that run, typing runs live again.
        await field.fill(tool.valid.value);
        await page.clock.runFor(250);
        await expect(shown(page, tool)).toContainText(shared.typed);
      });

      test('a #state= link pasted into the open tab waits for one explicit run, even mid-typing (D-012, #172)', async ({ page }) => {
        await openWithSample(page, tool);
        const field = input(page, tool);
        // A live run is waiting when the link arrives: the link drops it.
        await field.fill(tool.valid.value);
        await page.evaluate((hash) => {
          window.location.hash = hash;
        }, link({ tool: tool.id, ...shared.state }));
        await expect(field).toHaveValue(shared.value);
        await page.clock.runFor(1000);
        await expect(shown(page, tool)).toHaveCount(0);

        await page.getByRole('button', { name: tool.run, exact: true }).click();
        await expect(shown(page, tool)).toContainText(shared.expected);
      });
    }
  });
}

test.describe('DAT-02 never calls a stale result valid (#81)', () => {
  test('valid, then invalid, then valid again: the message and Copy follow the input', async ({ page }) => {
    const tool = LIVE_TOOLS.find((t) => t.id === 'DAT-02')!;
    await open(page, tool.path);
    const field = input(page, tool);
    const copy = page.getByRole('button', { name: 'Copy formatted output', exact: true });

    await field.fill('{"a":123}');
    await page.clock.runFor(250);
    await expect(region(page, tool).getByText('Valid JSON.', { exact: true })).toBeVisible();
    await expect(copy).toBeEnabled();

    await field.fill('{"b":');
    await page.clock.runFor(250);
    await expect(fieldError(page)).toContainText('INVALID_JSON');
    await expect(region(page, tool).getByText('Valid JSON.', { exact: true })).toHaveCount(0);
    await expect(staleNotice(page, tool)).toHaveText(STALE_TEXT);
    await expect(copy).toBeDisabled();
    // The last valid output stays on screen, for reference.
    await expect(page.getByLabel('Formatted JSON', { exact: true })).toHaveValue(/"a": 123/);

    await field.fill('{"c":1}');
    await page.clock.runFor(250);
    await expect(region(page, tool).getByText('Valid JSON.', { exact: true })).toBeVisible();
    await expect(staleNotice(page, tool)).toHaveCount(0);
    await expect(copy).toBeEnabled();
  });
});

test.describe('A reply that arrives after the field is emptied is ignored', () => {
  for (const id of ['DAT-02', 'ORC-01', 'ORC-02'] as const) {
    const tool = LIVE_TOOLS.find((t) => t.id === id)!;
    for (const how of ['by hand', 'with Clear'] as const) {
      test(`${id}, emptied ${how}`, async ({ page }) => {
        // Hold every worker reply for 700 ms of the faked clock, so a run is still out when the field empties.
        await page.addInitScript(() => {
          const real = Object.getOwnPropertyDescriptor(Worker.prototype, 'onmessage')!;
          Object.defineProperty(Worker.prototype, 'onmessage', {
            configurable: true,
            get: real.get,
            set(this: Worker, handler: ((event: MessageEvent) => void) | null) {
              real.set!.call(this, handler && ((event: MessageEvent) => setTimeout(() => handler.call(this, event), 700)));
            },
          });
        });
        await open(page, tool.path);
        const pass = (ms: number) => page.clock.runFor(ms);
        // The reply itself comes from a real thread, so step the clock until it has been handled.
        const until = (check: () => Promise<void>) =>
          expect(async () => {
            await pass(100);
            await check();
          }).toPass({ intervals: [20], timeout: 10_000 });
        const settled = (text: string) => until(() => expect(shown(page, tool)).toContainText(text, { timeout: 50 }));
        const sample = page.getByRole('button', { name: 'Try a sample', exact: true });
        // DAT-02 waits for its worker to say it is ready.
        await until(() => expect(sample).toBeEnabled({ timeout: 50 }));
        await sample.click();
        await settled(tool.sample);

        await input(page, tool).fill(tool.valid.value);
        await pass(250);
        await expect(region(page, tool)).toHaveAttribute('data-live', 'updating');
        if (how === 'by hand') await input(page, tool).fill('');
        else await page.getByRole('button', { name: 'Clear', exact: true }).click();
        await pass(250);
        await expect(shown(page, tool)).toHaveCount(0);

        // Past the late reply, and past the 5-second limit of the run that was dropped.
        await pass(6_000);
        await expect(shown(page, tool)).toHaveCount(0);
        await expect(region(page, tool)).not.toHaveAttribute('data-live');
        await expect(page.getByText('TIME_LIMIT')).toHaveCount(0);

        await input(page, tool).fill(tool.valid.value);
        await settled(tool.valid.expected);
      });
    }
  }
});

test.describe('DAT-02 live formatting stops above 64 KiB (#6)', () => {
  test('a large paste waits for Format JSON, and a small one runs live again', async ({ page }) => {
    const tool = LIVE_TOOLS.find((t) => t.id === 'DAT-02')!;
    await openWithSample(page, tool);
    const field = input(page, tool);
    const big = JSON.stringify({ rows: Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `row-${i}` })) });
    expect(big.length).toBeGreaterThan(64 * 1024);
    await field.fill(big);
    await page.clock.runFor(1000);
    // Nothing ran: the old result went (it no longer matches), and no live status shows.
    await expect(shown(page, tool)).toHaveCount(0);
    await expect(liveStatus(page)).toHaveCount(0);
    await expect(page.getByText('Over 64 KiB: formatting as you type is off. Select Format JSON to run.')).toBeVisible();

    await page.getByRole('button', { name: 'Format JSON', exact: true }).click();
    await expect(shown(page, tool)).toContainText('6001');

    await field.fill(tool.valid.value);
    await page.clock.runFor(250);
    await expect(shown(page, tool)).toContainText(tool.valid.expected);
  });
});

test.describe('Result containers are not live regions and live errors announce once (IDN-01, NET-01, ORC-03)', () => {
  for (const id of ['IDN-01', 'NET-01', 'ORC-03'] as const) {
    const tool = LIVE_TOOLS.find((t) => t.id === id)!;
    test(`${id} announces a short summary outside .result-content and announces live errors once`, async ({ page }) => {
      await openWithSample(page, tool);
      const panel = region(page, tool);
      const content = panel.locator('.result-content');
      await expect(content).toBeVisible();
      await expect(content).not.toHaveAttribute('role', 'status');
      await expect(content).not.toHaveAttribute('aria-live');

      const summary = panel.locator('[data-field="resultStatus"]');
      await expect(summary).toHaveAttribute('role', 'status');
      const before = await summary.textContent();
      expect(before?.trim().length).toBeGreaterThan(0);

      // Invalid live edit: only FieldError announces the error, not resultStatus or an alert.
      await input(page, tool).fill(tool.invalid!.value);
      await page.clock.runFor(250);
      await expect(fieldError(page)).toContainText(tool.invalid!.code);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(summary).toHaveText(before!);
      const liveErrorRegions = await page.locator('[role="status"], [role="alert"], [aria-live]').evaluateAll(
        (els, code) => els.filter((el) => (el.textContent ?? '').includes(code)).length,
        tool.invalid!.code,
      );
      expect(liveErrorRegions).toBe(1);

      // Valid edit updates the short summary.
      await input(page, tool).fill(tool.valid.value);
      await page.clock.runFor(250);
      await expect(summary).not.toHaveText(before!);
    });
  }
});
