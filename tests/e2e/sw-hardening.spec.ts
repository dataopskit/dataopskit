import { expect, test, type Page, type Route } from '@playwright/test';
import { openOfflinePanel, startOfflineCopy } from './harness/offline.ts';

/**
 * The offline service worker (apps/site/public/sw.js) on a slow or missing network, once the site
 * is available offline (#60). Each test gets a fresh context.
 */

const READY = '.offline-badge[data-state="ready"]';
const TOOL = '/tools/ipv4-cidr-calculator/';

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    // A navigation the offline page stands in for logs nothing; anything else is a bug.
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

async function makeOffline(page: Page) {
  await page.goto('/', { waitUntil: 'networkidle' });
  await startOfflineCopy(page);
  await expect(page.locator(READY)).toHaveText('Ready', { timeout: 30_000 });
}

test.describe('Offline service worker: slow network, offline fallback page', () => {
  test('the offline page is in the offline manifest', async ({ request }) => {
    const manifest = (await (await request.get('/offline-manifest.json')).json()) as { assets: Array<{ url: string }> };
    expect(manifest.assets.map((a) => a.url)).toContain('/offline/');
    const res = await request.get('/offline/');
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain('<meta name="robots" content="noindex">');
  });

  test('a page whose network answer takes too long falls back to the cached copy after about 3 s', async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', "Playwright's context.route sees service worker requests only in Chromium.");
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = collectErrors(page);
    await makeOffline(page);

    // A weak connection: the page's network answer arrives after 10 s, marked so we can tell it apart.
    let released = false;
    const slow = async (route: Route) => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      if (released) return;
      const upstream = await route.fetch().catch(() => null);
      if (!upstream) return;
      const html = (await upstream.text()).replace('<body', '<body data-network="slow"');
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }).catch(() => {});
    };
    await context.route(`**${TOOL}`, slow);

    const started = Date.now();
    await page.goto(TOOL, { waitUntil: 'domcontentloaded' });
    const elapsed = Date.now() - started;
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('IPv4 CIDR Calculator');
    // The cached copy, not the slow network answer.
    await expect(page.locator('body')).not.toHaveAttribute('data-network', 'slow');
    expect(elapsed, 'waited for the timeout, not the network').toBeGreaterThanOrEqual(2_500);
    expect(elapsed, 'did not wait for the 10 s network answer').toBeLessThan(8_000);

    // The tool still works from the cached copy.
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.locator('[data-field="network"]')).toHaveText('10.42.5.0/24');

    released = true;
    await context.unroute(`**${TOOL}`, slow);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('offline, a page that is not cached shows the offline page, which links to cached tools', async ({ browser, browserName }) => {
    test.skip(browserName === 'firefox', "Playwright's offline mode does not reach service-worker fetches in Firefox: they get the server's 404.");
    const context = await browser.newContext();
    const page = await context.newPage();
    await makeOffline(page);

    await context.setOffline(true);
    const errors = collectErrors(page);
    const res = await page.goto('/no-such-page/', { waitUntil: 'domcontentloaded' });
    expect(res?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('You are offline, and this page is not saved.');
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
    // The header still says the offline copy is Ready.
    await openOfflinePanel(page);
    await expect(page.locator(READY)).toHaveText('Ready');

    // Its links open cached tools, still offline.
    await page.getByRole('link', { name: 'IPv4 CIDR Calculator' }).click();
    await expect(page).toHaveURL(TOOL);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('IPv4 CIDR Calculator');
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.locator('[data-field="usableHosts"]')).toHaveText('254');
    expect(errors).toEqual([]);

    // Online again, an unknown path gets the real 404 page, not the offline page.
    await context.setOffline(false);
    const online = await page.goto('/no-such-page/');
    expect(online?.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('This page does not exist.');
    await context.close();
  });

  test('after Remove offline copy, the worker still controlling the page goes to the network', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = collectErrors(page);
    await makeOffline(page);

    // The page deletes the caches itself; the worker's remembered release must not outlive them.
    await page.getByRole('button', { name: 'Remove offline copy' }).click();
    await openOfflinePanel(page);
    await expect(page.getByRole('button', { name: 'Make available offline' })).toBeVisible();
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

    // Until a reload, this page's requests still go through the old worker.
    const fetched = await page.evaluate(async (path) => {
      const pageRes = await fetch(path);
      const manifestRes = await fetch('/offline-manifest.json', { cache: 'no-store' });
      return {
        page: pageRes.status,
        hasHeading: (await pageRes.text()).includes('IPv4 CIDR Calculator'),
        manifest: manifestRes.status,
        caches: (await caches.keys()).filter((n) => n.startsWith('dataopskit-')),
      };
    }, TOOL);
    expect(fetched).toEqual({ page: 200, hasHeading: true, manifest: 200, caches: [] });
    expect(errors).toEqual([]);
    await context.close();
  });
});
