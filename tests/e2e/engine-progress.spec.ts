/**
 * First-start engine download progress (#188): on a slow connection Data Studio names the download
 * and its size and shows a native <progress> bar, then hides it. The bar is indeterminate until
 * DuckDB reports a byte count, which it does only after a 20 ms pause between chunks, so a run may
 * see a filling bar or only the moving one. Nothing is fetched before the user acts, and the bar
 * adds no CSP violation (no inline style).
 */
import { expect, test } from '@playwright/test';
import { trackCsp, cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { DUCKDB_WASM_PATH, DUCKDB_WORKER_PATH } from '../../packages/engines/src/duckdb/pins.ts';

test.describe('Engine download progress (#188)', () => {
  test('a slow first start names the size and shows a bar, then hides it', async ({
    page,
    context,
    request,
    baseURL,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Network throttling uses the Chrome DevTools Protocol.');
    const w = await watch(page, context);
    await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
    expect(w.requests.some((r) => r.url.includes('/duckdb/'))).toBe(false);

    // Record every value the bar takes.
    await page.evaluate(() => {
      const seen: number[] = [];
      (window as unknown as { __progress: number[] }).__progress = seen;
      new MutationObserver(() => {
        const bar = document.querySelector('progress.engine-download-bar');
        // -1 is an indeterminate bar (no value attribute).
        if (bar instanceof HTMLProgressElement) seen.push(bar.hasAttribute('value') ? bar.value : -1);
      }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['value'] });
    });
    // About 2 MB/s, so the 5 MB engine takes a few seconds and DuckDB reports along the way.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 20,
      downloadThroughput: 2_000_000,
      uploadThroughput: 2_000_000,
    });
    w.inputStarted();

    // SQL Studio's sample action (#34): it loads the file, which starts the engine, and runs nothing.
    await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
    const bar = page.getByRole('progressbar', { name: 'Query engine download' });
    await expect(bar).toBeVisible();
    await expect(page.locator('.studio-status')).toHaveText('Downloading the local query engine (about 6 MB)…');
    // Never a frozen "0%": no value and no percentage until a real byte count arrives.
    await expect(page.locator('.engine-download-percent').filter({ hasText: /^0%$/ })).toHaveCount(0);

    await expect(page.locator('.studio-status')).toContainText('orders.csv', { timeout: 60_000 });
    await expect(bar).toHaveCount(0);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

    const values = await page.evaluate(() => (window as unknown as { __progress: number[] }).__progress);
    // It starts indeterminate, then any byte counts are between 1 and 100 and only grow.
    expect(values[0]).toBe(-1);
    const counts = values.filter((v) => v !== -1);
    for (const v of counts) expect(v).toBeGreaterThan(0);
    for (const v of counts) expect(v).toBeLessThanOrEqual(100);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    // Once a count arrives, the bar never goes back to indeterminate.
    if (counts.length) expect(values.slice(values.indexOf(counts[0]!))).not.toContain(-1);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, []);
  });
});

test.describe('A failed engine download (#129)', () => {
  const failures = [
    ['the WASM file is missing', DUCKDB_WASM_PATH, 'missing'],
    ['the WASM download is blocked', DUCKDB_WASM_PATH, 'blocked'],
    ['the worker script is missing', DUCKDB_WORKER_PATH, 'missing'],
  ] as const;
  for (const [name, path, how] of failures) {
    test(`${name}: the page says so at once, and trying again works`, async ({ page, context }) => {
      let hits = 0;
      await context.route(`**${path}`, (route) => {
        hits += 1;
        return how === 'blocked' ? route.abort('failed') : route.fulfill({ status: 404, contentType: 'text/html', body: 'Not found' });
      });
      await trackCsp(page);
      await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
      const load = page.getByRole('button', { name: 'Load sample data', exact: true });
      await load.click();
      // Well inside the engine's 60-second start limit.
      await expect(page.getByText(/The query engine could not be downloaded\. Check your connection, then try again\./).first()).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole('progressbar', { name: 'Query engine download' })).toHaveCount(0);
      expect(hits).toBeGreaterThan(0);

      await context.unroute(`**${path}`);
      await load.click();
      await expect(page.locator('.studio-status')).toContainText('orders.csv', { timeout: 30_000 });
      await expect(page.getByText(/could not be downloaded/)).toHaveCount(0);
      expect(await cspViolations(page)).toEqual([]);
    });
  }
});
