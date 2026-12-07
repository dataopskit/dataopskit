/**
 * Trusted Types, enforced (#115). The CSP has `require-trusted-types-for 'script'` and
 * `trusted-types dataopskit-script-url`; packages/core/src/trusted-types.ts creates that one policy.
 * These tests check that no page, worker or service-worker registration causes a violation, and
 * that enforcement is really on where the browser supports Trusted Types.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { chooseFile } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';

interface Capture {
  errors: string[];
}

/** Records every CSP violation (any disposition), page error and console error, workers included. */
async function capture(page: Page, context: BrowserContext): Promise<Capture> {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('worker', (worker) => {
    worker.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`worker ${worker.url()}: ${msg.text()}`);
    });
  });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __ttViolations?: string[] };
      (w.__ttViolations ??= []).push(`${e.disposition} ${e.violatedDirective} ${e.blockedURI} ${e.sample}`);
    });
  });
  return { errors };
}

async function violations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __ttViolations?: string[] }).__ttViolations ?? []);
}

async function sitePaths(request: { get(url: string): Promise<{ text(): Promise<string> }> }): Promise<string[]> {
  const xml = await (await request.get('/sitemap-0.xml')).text();
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname);
  // Out of the sitemap on purpose: the offline fallback page and the 404 page.
  return [...paths, '/offline/', '/no-such-page/'];
}

test.describe('Trusted Types (#115)', () => {
  test('no page causes a CSP violation or a console error', async ({ page, context, request }) => {
    const paths = await sitePaths(request);
    expect(paths.length).toBeGreaterThan(20);
    const cap = await capture(page, context);
    for (const path of paths) {
      cap.errors.length = 0;
      await page.goto(path, { waitUntil: 'networkidle' });
      expect(await violations(page), path).toEqual([]);
      // The 404 page is served with status 404, which Chrome logs as a failed load.
      const errors = path === '/no-such-page/' ? cap.errors.filter((e) => !/status of 404/.test(e)) : cap.errors;
      expect(errors, path).toEqual([]);
    }
  });

  test('every worker and the offline copy start with zero violations', async ({ page, context }) => {
    const cap = await capture(page, context);

    // DAT-03: the file-check worker (scan.worker) and the DuckDB engine worker.
    await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
    const workerRequests: string[] = [];
    page.on('request', (r) => workerRequests.push(new URL(r.url()).pathname));
    await chooseFile(page, 'tt.csv', Buffer.from('id,label\n1,a\n2,b\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('tt.csv: 2 records');
    expect(workerRequests.some((p) => /^\/_astro\/scan\.worker-[\w-]+\.js$/.test(p))).toBe(true);
    expect(workerRequests.some((p) => /^\/duckdb\/[\d.]+\/duckdb-browser-eh\.worker\.js$/.test(p))).toBe(true);
    expect(await violations(page), 'DAT-03').toEqual([]);

    // SQL-07: Data Studio's SQL tab runs a query in the DuckDB worker.
    await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
    await chooseFile(page, 'tt.csv', Buffer.from('id,label\n1,a\n2,b\n'), 'text/csv');
    await expect(page.locator('.studio-status')).toContainText('tt.csv: 2 records');
    const editor = page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
    await editor.press('ControlOrMeta+a');
    await page.keyboard.insertText(`SELECT count(*) AS n FROM "input"`);
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page.locator('.studio-sql .studio-table-wrap').getByRole('cell', { name: '2', exact: true })).toBeVisible();
    expect(await violations(page), 'SQL-07').toEqual([]);

    // DAT-02: its worker starts on page load.
    await page.goto('/tools/json-formatter/', { waitUntil: 'networkidle' });
    await page.getByLabel('JSON document', { exact: true }).fill('{"b":1,"a":2}');
    await page.getByRole('button', { name: 'Format JSON', exact: true }).click();
    await expect(page.getByLabel('Formatted JSON', { exact: true })).toHaveValue(/"a": 2/);
    expect(await violations(page), 'DAT-02').toEqual([]);

    // ORC-01: a worker for each run.
    await page.goto('/tools/scheduler-cron-lab/', { waitUntil: 'networkidle' });
    await page.getByLabel('Cron expression', { exact: true }).fill('13 9 * * MON-FRI');
    await page.getByRole('button', { name: 'Explain and preview' }).click();
    await expect(page.getByRole('heading', { name: 'Next schedule matches' })).toBeVisible();
    expect(await violations(page), 'ORC-01').toEqual([]);

    // ORC-02: explainSchedule runs in a worker (#146).
    await page.goto('/tools/airflow-logical-date-explainer/', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.getByRole('region', { name: 'DAG run table' })).toBeVisible();
    expect(await violations(page), 'ORC-02').toEqual([]);

    // The offline copy: navigator.serviceWorker.register('/sw.js') through the policy.
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('[data-state="ready"]')).toBeVisible({ timeout: 30_000 });
    expect(await violations(page), 'offline copy').toEqual([]);

    expect(cap.errors).toEqual([]);
  });

  test('is enforced: a plain string and any other policy are refused', async ({ page }) => {
    await page.goto('/tools/json-formatter/', { waitUntil: 'networkidle' });
    // The page's worker is running, so the page has created its policy.
    await expect(page.getByRole('button', { name: 'Format JSON', exact: true })).toBeEnabled();
    const result = await page.evaluate(() => {
      const tt = (window as unknown as { trustedTypes?: { createPolicy(name: string, rules: object): unknown } }).trustedTypes;
      if (!tt) return null;
      const attempt = (fn: () => unknown) => {
        try {
          fn();
          return 'allowed';
        } catch (error) {
          return (error as Error).name;
        }
      };
      return {
        plainString: attempt(() => new Worker('/_astro/not-a-worker.js')),
        otherPolicy: attempt(() => tt.createPolicy('other', { createScriptURL: (s: string) => s })),
        duplicatePolicy: attempt(() => tt.createPolicy('dataopskit-script-url', { createScriptURL: (s: string) => s })),
      };
    });
    test.skip(result === null, 'This browser has no Trusted Types.');
    expect(result).toEqual({ plainString: 'TypeError', otherPolicy: 'TypeError', duplicatePolicy: 'TypeError' });
  });
});
