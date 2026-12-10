/**
 * Live results as you type (#6): small tools run once typing pauses for about 200 ms, keep the
 * last valid result (marked) while a change waits or has errors, and show those errors under the
 * field. A #state= link, on load or pasted into the open tab, still fills the form and waits for
 * one explicit run (D-012): neither the wait nor an edit runs it. The page clock is faked, so
 * "the pause" is exact rather than a sleep.
 */
import { expect, test, type Page } from '@playwright/test';

const link = (record: unknown) => `#state=${Buffer.from(JSON.stringify(record)).toString('base64url')}`;

interface LiveTool {
  id: string;
  path: string;
  /** The field's label, exact. */
  field: string;
  run: string;
  /** The result region's name. */
  result: string;
  /** A value the result shows, read from this data-field. */
  shown: string;
  sample: string;
  valid: { value: string; expected: string };
  invalid: { value: string; code: string };
  /**
   * A shared link for the tool, if it has them, and what Run shows for it; `typed` is what the
   * valid value shows with the link's options.
   */
  link?: { state: Record<string, unknown>; value: string; expected: string; typed: string };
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
    link: { state: { input: { cidr: '172.20.4.0/22' }, options: { includeBinary: true } }, value: '172.20.4.0/22', expected: '172.20.4.0/22', typed: '192.168.1.64/26' },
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
  },
  {
    id: 'IDN-01',
    path: '/tools/jwt-inspector/',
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
];

const region = (page: Page, tool: LiveTool) => page.getByRole('region', { name: tool.result });
const shown = (page: Page, tool: LiveTool) => region(page, tool).locator(`[data-field="${tool.shown}"]`);
const fieldError = (page: Page) => page.locator('[data-field="field-error"]');

/** Opens the page with a faked clock, then stops it, so only runFor moves time. */
async function open(page: Page, url: string) {
  await page.clock.install();
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
}

for (const tool of LIVE_TOOLS) {
  test.describe(`${tool.id} live results (#6)`, () => {
    test('runs once typing pauses, keeping the last result marked as updating meanwhile @smoke', async ({ page }) => {
      await open(page, tool.path);
      await expect(shown(page, tool)).toContainText(tool.sample);

      await page.getByLabel(tool.field, { exact: true }).fill(tool.valid.value);
      await page.clock.runFor(100);
      // Still waiting: the old result stays, marked.
      await expect(shown(page, tool)).toContainText(tool.sample);
      await expect(region(page, tool)).toHaveAttribute('data-live', 'updating');
      await expect(region(page, tool).locator('.live-status')).toHaveText('Updating…');

      await page.clock.runFor(150);
      await expect(shown(page, tool)).toContainText(tool.valid.expected);
      await expect(region(page, tool)).not.toHaveAttribute('data-live');
      await expect(region(page, tool).locator('.live-status')).toHaveCount(0);
    });

    test('an invalid edit keeps the last valid result and shows the error under the field', async ({ page }) => {
      await open(page, tool.path);
      const input = page.getByLabel(tool.field, { exact: true });
      await input.fill(tool.invalid.value);
      await page.clock.runFor(250);

      await expect(fieldError(page)).toContainText(tool.invalid.code);
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      await expect(input).toHaveAttribute('aria-describedby', (await fieldError(page).getAttribute('id'))!);
      await expect(shown(page, tool)).toContainText(tool.sample);
      await expect(region(page, tool).locator('.live-status')).toHaveText('Last valid result');
      await expect(region(page, tool).getByRole('alert')).toHaveCount(0);

      // The primary button still runs at once, and its errors replace the result as before.
      await page.getByRole('button', { name: tool.run, exact: true }).click();
      await expect(region(page, tool).getByRole('alert')).toContainText(tool.invalid.code);
      await expect(fieldError(page)).toHaveCount(0);

      // Fixing the input clears the error by itself.
      await input.fill(tool.valid.value);
      await page.clock.runFor(250);
      await expect(shown(page, tool)).toContainText(tool.valid.expected);
      await expect(input).not.toHaveAttribute('aria-invalid');
    });

    test('Try a sample and Clear do not start a second, live run', async ({ page }) => {
      await open(page, tool.path);
      const input = page.getByLabel(tool.field, { exact: true });
      await input.fill(tool.valid.value);
      await page.getByRole('button', { name: 'Try a sample', exact: true }).click();
      await expect(shown(page, tool)).toContainText(tool.sample);
      await page.clock.runFor(1000);
      await expect(shown(page, tool)).toContainText(tool.sample);

      await page.getByRole('button', { name: 'Clear', exact: true }).click();
      await page.clock.runFor(1000);
      await expect(input).toHaveValue('');
      await expect(fieldError(page)).toHaveCount(0);
      await expect(shown(page, tool)).toHaveCount(0);
    });

    const shared = tool.link;
    if (shared) {
      test('a #state= link fills the form and waits for one explicit run, even through edits (D-012) @smoke', async ({ page }) => {
        await open(page, tool.path + link({ tool: tool.id, ...shared.state }));
        const input = page.getByLabel(tool.field, { exact: true });
        await expect(input).toHaveValue(shared.value);
        await page.clock.runFor(1000);
        await expect(region(page, tool).locator('.result-content')).toHaveCount(0);

        // Editing the filled form is not the explicit run either.
        await input.fill(tool.valid.value);
        await page.clock.runFor(1000);
        await input.fill(shared.value);
        await page.clock.runFor(1000);
        await expect(region(page, tool).locator('.result-content')).toHaveCount(0);
        await expect(fieldError(page)).toHaveCount(0);

        await page.getByRole('button', { name: tool.run, exact: true }).click();
        await expect(shown(page, tool)).toContainText(shared.expected);

        // After that run, typing runs live again.
        await input.fill(tool.valid.value);
        await page.clock.runFor(250);
        await expect(shown(page, tool)).toContainText(shared.typed);
      });

      test('a #state= link pasted into the open tab waits for one explicit run, even mid-typing (D-012, #172)', async ({ page }) => {
        await open(page, tool.path);
        const input = page.getByLabel(tool.field, { exact: true });
        // A live run is waiting when the link arrives: the link drops it.
        await input.fill(tool.valid.value);
        await page.evaluate((hash) => {
          window.location.hash = hash;
        }, link({ tool: tool.id, ...shared.state }));
        await expect(input).toHaveValue(shared.value);
        await page.clock.runFor(1000);
        await expect(region(page, tool).locator('.result-content')).toHaveCount(0);

        await page.getByRole('button', { name: tool.run, exact: true }).click();
        await expect(shown(page, tool)).toContainText(shared.expected);
      });
    }
  });
}
