import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

import {
  classifyRequests,
  type RecordedRequest,
} from '../../packages/core/src/netcheck.ts';
import { startOfflineCopy } from './harness/offline.ts';

test('SNF-01 analyzes files locally, draws the daily chart, copies SQL, and stays usable offline', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Reading the clipboard back needs clipboard permissions, which Playwright grants only in Chromium.');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __cspViolations?: string[] }).__cspViolations ??=
        [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
        `${e.violatedDirective} ${e.blockedURI}`,
      );
    });
  });

  await page.goto('/');
  await startOfflineCopy(page);
  await expect(page.locator('[data-state="ready"]')).toBeVisible({
    timeout: 20_000,
  });
  await context.setOffline(true);
  await page.goto('/tools/snowflake-warehouse-idle-credits/', {
    waitUntil: 'networkidle',
  });

  // Spec Limits sentences are shown verbatim inside the Limits box
  const limitsBox = page.locator('.limits-box');
  await expect(
    limitsBox.getByText(
      'Credits describe the warehouse-hours present in your export.',
    ),
  ).toBeVisible();
  await expect(
    limitsBox.getByText(
      'Missing attribution alone cannot identify the cause.',
    ),
  ).toBeVisible();

  const requests: string[] = [];
  context.on('request', (req) => requests.push(req.url()));

  // Copy generator SQL works offline with zero requests
  await page.getByRole('button', { name: 'Copy generator SQL' }).click();
  await expect(page.getByText('Copied generator SQL to clipboard.')).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY');
  expect(copied).toContain('m.warehouse_id > 0');

  // Sample run draws the daily idle-credits chart with zero CSP violations
  await page.getByRole('button', { name: 'Try a sample' }).click();
  await expect(page.getByText('Partial idle credits: 428.5')).toBeVisible();
  const coverageCard = page.locator('.kpi-card', { hasText: 'Coverage' });
  await expect(coverageCard).toContainText('490 of 492');
  await expect(coverageCard).toContainText('warehouse-hours');
  await expect(coverageCard).not.toContainText('Coverage: 490 of 492');
  await expect(page.getByText('38.33%')).toBeVisible();
  for (const name of ['ANALYTICS_WH', 'NIGHTLY_ETL_WH', 'SANDBOX_WH']) {
    await expect(page.getByRole('cell', { name })).toBeVisible();
  }
  const rate = page.getByLabel('Your price per credit');
  await rate.fill('2.50');
  await expect(page.getByText('Estimated idle cost: $1071.25')).toBeVisible();
  await expect(page.getByRole('row', { name: /SANDBOX_WH/ })).toContainText('$821.25');
  // One bar per UTC day: 13 complete days and the last one partial, each in its own colour.
  const daily = page.locator('[data-field="dailyTrend"]');
  await expect(daily.getByRole('img', { name: 'Idle credits per UTC date, 14 days' })).toBeVisible();
  await expect(daily.locator('.dok-viz-bargroup')).toHaveCount(14);
  await expect(daily.locator('rect.dok-viz-mark')).toHaveCount(14);
  await expect(daily.locator('rect.dok-viz-mark.dok-viz-c1')).toHaveCount(13);
  await expect(daily.locator('.dok-viz-bargroup').last().locator('rect.dok-viz-mark')).toHaveClass(/dok-viz-c2/);
  await expect(daily.getByRole('group', { name: 'Chart coverage legend' }).locator('.snf-legend-item')).toHaveText(['Complete coverage', 'Partial coverage']);

  const csv = readFileSync(new URL('../../packages/tools/SNF-01/fixtures/partial.csv', import.meta.url), 'utf8');
  await page.locator('input[type=file]').setInputFiles({
    name: 'private-sentinel.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csv.replaceAll('SYNTH_1', 'PRIVATE_SENTINEL')),
  });
  await expect(
    page.getByRole('cell', { name: 'PRIVATE_SENTINEL' }),
  ).toBeVisible();
  await expect(coverageCard).toContainText('1 of 2');
  await expect(coverageCard).toContainText('warehouse-hours');
  await expect(coverageCard).not.toContainText('Coverage: 1 of 2');
  await expect(rate).toHaveValue('');
  // Its one day is partial, so the legend names only that.
  await expect(daily.getByRole('group', { name: 'Chart coverage legend' }).locator('.snf-legend-item')).toHaveText(['Partial coverage']);
  await expect(daily.locator('rect.dok-viz-mark.dok-viz-c2')).toHaveCount(1);

  // All-unavailable export omits days from the chart rather than plotting zero
  const unavailableCsv = [
    'START_TIME,END_TIME,WAREHOUSE_ID,WAREHOUSE_NAME,CREDITS_USED,CREDITS_USED_COMPUTE,CREDITS_USED_CLOUD_SERVICES,CREDITS_ATTRIBUTED_COMPUTE_QUERIES',
    '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,ADAPTIVE_WH,10,10,0,',
  ].join('\n');
  await page.getByLabel('Paste CSV').fill(unavailableCsv);
  await page.getByRole('button', { name: 'Analyze CSV' }).click();
  await expect(
    page.getByText('No eligible daily idle-credit totals to chart.'),
  ).toBeVisible();
  await expect(daily.locator('svg')).toHaveCount(0);

  // Bad header lists all missing required columns
  await page.getByLabel('Paste CSV').fill('bad-header');
  await page.getByRole('button', { name: 'Analyze CSV' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Missing START_TIME');
  await expect(alert).toContainText('CREDITS_ATTRIBUTED_COMPUTE_QUERIES');

  const cspViolations = await page.evaluate(
    () =>
      (window as unknown as { __cspViolations?: string[] }).__cspViolations ??
      [],
  );
  expect(cspViolations).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(requests).toEqual([]);
});

test('SNF-01 loads only listed assets and makes no requests from input', { tag: '@smoke' }, async ({
  page,
  context,
  request,
  baseURL,
}) => {
  const manifest = (await (
    await request.get('/offline-manifest.json')
  ).json()) as { assets: { url: string }[] };
  const requests: RecordedRequest[] = [];
  const consoleErrors: string[] = [];
  let afterInput = false;

  context.on('request', (r) =>
    requests.push({
      url: r.url(),
      method: r.method(),
      type: r.resourceType(),
      hasBody: !!r.postDataBuffer(),
      afterInput,
    }),
  );
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __cspViolations?: string[] }).__cspViolations ??=
        [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
        `${e.violatedDirective} ${e.blockedURI}`,
      );
    });
  });

  await page.goto('/tools/snowflake-warehouse-idle-credits/', {
    waitUntil: 'networkidle',
  });
  afterInput = true;

  await page.getByRole('button', { name: 'Try a sample' }).click();
  const input = page.getByLabel('Paste CSV');
  await input.fill(
    (await input.inputValue()).replaceAll('ANALYTICS_WH', 'PRIVATE_SENTINEL'),
  );
  await page.getByRole('button', { name: 'Analyze CSV' }).click();
  await expect(
    page.getByRole('cell', { name: 'PRIVATE_SENTINEL' }),
  ).toBeVisible();
  await expect(page.locator('[data-field="dailyTrend"]').getByRole('img', { name: /^Idle credits per UTC date/ })).toBeVisible();

  await page.getByLabel('Your price per credit').fill('12345.67');
  await expect(page.getByText('Estimated idle cost: $5290119.60')).toBeVisible();

  const cspViolations = await page.evaluate(
    () =>
      (window as unknown as { __cspViolations?: string[] }).__cspViolations ??
      [],
  );
  expect(cspViolations).toEqual([]);
  expect(consoleErrors).toEqual([]);

  const audit = classifyRequests({
    origin: new URL(baseURL!).origin,
    requests,
    allowedPaths: manifest.assets.map((a) => a.url),
    allowedLazyAssetPaths: [],
    disallowQueryStrings: true,
    inputTokens: ['PRIVATE_SENTINEL', '12345.67'],
  });
  expect(audit.passed, JSON.stringify(audit)).toBe(true);
});

test('SNF-01 runs on Ctrl/Meta+Enter in the CSV box and finds Most idle across all warehouses', async ({ page }) => {
  await page.goto('/tools/snowflake-warehouse-idle-credits/', { waitUntil: 'networkidle' });
  const header =
    'START_TIME,END_TIME,WAREHOUSE_ID,WAREHOUSE_NAME,CREDITS_USED,CREDITS_USED_COMPUTE,CREDITS_USED_CLOUD_SERVICES,CREDITS_ATTRIBUTED_COMPUTE_QUERIES';
  const csv11 = [
    header,
    ...Array.from({ length: 10 }, (_, i) => `2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,${i + 1},BIG_WH_${i + 1},100,100,0,95`),
    '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,11,IDLE_WH_11,50,50,0,0',
  ].join('\n');

  const input = page.getByLabel('Paste CSV');
  await input.fill(csv11);
  await input.focus();
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('[data-field="biggestIdle"]')).toContainText('Most idle: IDLE_WH_11, 50 of 50 credits idle.');
  await expect(page.locator('[data-field="biggestIdle"]')).toContainText('1 more warehouse is in the table.');

  // Meta+Enter also runs the pasted CSV.
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(page.locator('[data-field="biggestIdle"]')).toHaveCount(0);
  await input.fill([header, '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,META_WH,10,10,0,4'].join('\n'));
  await input.focus();
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('[data-field="biggestIdle"]')).toContainText('Most idle: META_WH, 6 of 10 credits idle.');
});
