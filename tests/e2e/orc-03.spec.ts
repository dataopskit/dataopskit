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
    await expect(page.getByText('Your input never leaves this page.')).toBeVisible();
    await expect(page.getByRole('link', { name: /Open IPv4 CIDR Calculator/i })).toBeVisible();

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
    await expect(page.getByText('AMBIGUOUS_WALL_TIME')).toBeVisible();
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

test('an edited input hides the old result until the next run (#5)', async ({ page }) => {
  await page.goto('/tools/utc-timezone-converter/', { waitUntil: 'networkidle' });
  const instantInput = page.getByLabel(/ISO 8601 instant/i);
  const zoneInput = page.getByLabel(/Destination IANA timezone/i);
  const localIso = page.locator('[data-field="localIso"]');
  const copyJson = page.getByRole('button', { name: 'Copy JSON' });

  await page.getByRole('button', { name: 'Try a sample' }).click();
  await expect(localIso).toHaveText('2026-12-03T00:00:00+05:30');
  await expect(copyJson).toBeEnabled();

  for (const edit of [
    () => instantInput.fill('2026-01-15T00:00:00Z'),
    () => zoneInput.fill('Europe/London'),
    () => page.getByLabel(/Source IANA timezone/i).fill('America/New_York'),
    () => page.getByLabel(/If the time happens twice/i).selectOption('later'),
  ]) {
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(localIso).toHaveText('2026-12-03T00:00:00+05:30');
    await edit();
    await expect(localIso).toHaveCount(0);
    await expect(page.getByText('The inputs changed. Select Convert locally to see the new result.')).toBeVisible();
    await expect(copyJson).toBeDisabled();
  }

  // Running again shows the result for the new inputs.
  await page.getByLabel(/Source IANA timezone/i).fill('');
  await page.getByLabel(/If the time happens twice/i).selectOption('earlier');
  await instantInput.fill('2026-01-15T00:00:00Z');
  await zoneInput.fill('Europe/London');
  await page.getByRole('button', { name: 'Convert locally' }).click();
  await expect(localIso).toHaveText('2026-01-15T00:00:00+00:00');
});
