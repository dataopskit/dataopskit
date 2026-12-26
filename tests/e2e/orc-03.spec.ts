import { expect, test } from '@playwright/test';
import { classifyRequests, type RecordedRequest } from '../../packages/core/src/netcheck.ts';
import { startOfflineCopy } from './harness/offline.ts';

interface OfflineManifest {
  assets: Array<{ url: string }>;
}

test.describe('ORC-03 UTC & Timezone Converter — privacy, DST, and offline checks', () => {
  test('only exact allowlisted same-origin assets load and zero requests follow input', async ({
    browser,
    request,
    baseURL,
  }) => {
    const origin = new URL(baseURL!).origin;
    const manifestRes = await request.get('/offline-manifest.json');
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as OfflineManifest;
    const allowedPaths = manifest.assets.map((a) => a.url);

    const context = await browser.newContext();
    const requests: RecordedRequest[] = [];
    const consoleErrors: string[] = [];
    let inputStarted = false;

    context.on('request', (req) => {
      requests.push({
        url: req.url(),
        method: req.method(),
        type: req.resourceType(),
        hasBody: Boolean(req.postDataBuffer()),
        afterInput: inputStarted,
      });
    });

    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        (window as unknown as { __cspViolations?: string[] }).__cspViolations ??= [];
        (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${e.violatedDirective} ${e.blockedURI}`,
        );
      });
    });

    await page.goto('/tools/utc-timezone-converter/', { waitUntil: 'networkidle' });

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('UTC & Timezone Converter');
    await expect(page.getByRole('heading', { name: 'Limits' })).toBeVisible();
    await expect(page.getByText('Your data stays in this browser.')).toBeVisible();
    await expect(page.getByRole('link', { name: /Open Unix Epoch Converter/i })).toBeVisible();

    inputStarted = true;

    const instantInput = page.getByLabel(/ISO 8601 instant/i);
    const zoneInput = page.getByLabel(/Destination IANA timezone/i);
    const convertBtn = page.getByRole('button', { name: 'Convert locally' });

    // 1. Sample run (+05:30)
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.locator('[data-field="localIso"]')).toHaveText('2026-12-03T00:00:00+05:30');

    // 2. Lord Howe 30-minute DST + milliseconds sentinel
    await instantInput.fill('2026-01-15T00:00:00.789Z');
    await zoneInput.fill('Australia/Lord_Howe');
    await convertBtn.click();
    await expect(page.locator('[data-field="localIso"]')).toHaveText('2026-01-15T11:00:00.789+11:00');
    await expect(page.locator('[data-field="offset"]')).toHaveText('+11:00');

    // 3. A wall time needs a source timezone; at a fall-back it lists both instants (#4)
    await instantInput.fill('2026-11-01T01:30:00');
    await convertBtn.click();
    await expect(page.getByRole('alert')).toContainText('WALL_TIME_NEEDS_ZONE');
    const sourceInput = page.getByLabel(/Source IANA timezone/i);
    await sourceInput.fill('America/New_York');
    await zoneInput.fill('UTC');
    await convertBtn.click();
    await expect(page.locator('[data-field="utc"]')).toHaveText('2026-11-01T05:30:00.000Z');
    await expect(page.locator('[data-note="AMBIGUOUS_WALL_TIME"]')).toBeVisible();
    await page.getByLabel(/If the time happens twice/i).selectOption('later');
    await convertBtn.click();
    await expect(page.locator('[data-field="utc"]')).toHaveText('2026-11-01T06:30:00.000Z');
    // A time skipped by spring-forward is refused, not shifted.
    await instantInput.fill('2026-03-08 02:30');
    await convertBtn.click();
    await expect(page.getByRole('alert')).toContainText('WALL_TIME_IN_GAP');
    await sourceInput.fill('');

    // 4. Invalid timezone sentinel rejected
    await instantInput.fill('2026-12-02T18:30:00Z');
    await zoneInput.fill('Mars/Sentinel_Zone_98765');
    await convertBtn.click();
    await expect(page.getByRole('alert')).toContainText('INVALID_TIMEZONE');

    // 5. An abbreviation the browser would read as Bangladesh time is refused (#127)
    await zoneInput.fill('BST');
    await convertBtn.click();
    await expect(page.getByRole('alert')).toContainText('TIMEZONE_ABBREVIATION');
    await expect(page.getByRole('alert')).toContainText('Europe/London or Asia/Dhaka');

    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );

    expect(cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);

    const audit = classifyRequests({
      origin,
      requests,
      allowedPaths,
      allowedLazyAssetPaths: [],
      disallowQueryStrings: true,
      inputTokens: ['2026-01-15T00:00:00.789Z', 'Mars/Sentinel_Zone_98765'],
    });
    expect(audit.passed, JSON.stringify(audit, null, 2)).toBe(true);

    await context.close();
  });

  test('works offline in a fresh profile after Make available offline on homepage', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 20_000,
    });

    await context.setOffline(true);
    await page.goto('/tools/utc-timezone-converter/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('UTC & Timezone Converter');

    await page.getByLabel(/ISO 8601 instant/i).fill('2026-03-08T07:00:00Z');
    await page.getByLabel(/Destination IANA timezone/i).fill('America/New_York');
    await page.getByRole('button', { name: 'Convert locally' }).click();
    await expect(page.locator('[data-field="localIso"]')).toHaveText('2026-03-08T03:00:00-04:00');

    await context.close();
  });
});

test('an edited input keeps the old result only while it updates, and never copies it (#5, #6)', async ({ page }) => {
  await page.clock.install();
  await page.goto('/tools/utc-timezone-converter/', { waitUntil: 'networkidle' });
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  const instantInput = page.getByLabel(/ISO 8601 instant/i);
  const zoneInput = page.getByLabel(/Destination IANA timezone/i);
  const localIso = page.locator('[data-field="localIso"]');
  const copyJson = page.getByRole('button', { name: 'Copy JSON' });

  await page.getByRole('button', { name: 'Try a sample' }).click();
  await expect(localIso).toHaveText('2026-12-03T00:00:00+05:30');
  await expect(copyJson).toBeEnabled();

  for (const [edit, expected] of [
    [() => instantInput.fill('2026-01-15T00:00:00Z'), '2026-01-15T05:30:00+05:30'],
    [() => zoneInput.fill('Europe/London'), '2026-12-02T18:30:00+00:00'],
    [() => page.getByLabel(/If the time happens twice/i).selectOption('later'), '2026-12-03T00:00:00+05:30'],
  ] as const) {
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(localIso).toHaveText('2026-12-03T00:00:00+05:30');
    await edit();
    // While the change waits to run, the old result stays, marked, and cannot be copied.
    await expect(localIso).toHaveText('2026-12-03T00:00:00+05:30');
    await expect(page.locator('.live-status')).toHaveText('Updating…');
    await expect(copyJson).toBeDisabled();
    await page.clock.runFor(250);
    await expect(localIso).toHaveText(expected);
    await expect(copyJson).toBeEnabled();
  }

  // An edit that fails keeps the last valid result, marked, and still not copyable.
  await page.getByRole('button', { name: 'Try a sample' }).click();
  await page.getByLabel(/Source IANA timezone/i).fill('Not/A_Zone');
  await instantInput.fill('2026-11-01T01:30:00');
  await page.clock.runFor(250);
  await expect(page.locator('[data-field="field-error"]:not(:empty)')).toContainText('INVALID_SOURCE_TIMEZONE');
  await expect(localIso).toHaveText('2026-12-03T00:00:00+05:30');
  await expect(page.locator('.live-status')).toHaveText('Last valid result');
  await expect(copyJson).toBeDisabled();

  // Blanking the instant hides the old result until the next run.
  await instantInput.fill('');
  await page.clock.runFor(250);
  await expect(localIso).toHaveCount(0);
  await expect(page.getByText('The inputs changed. Select Convert locally to see the new result.')).toBeVisible();
});
