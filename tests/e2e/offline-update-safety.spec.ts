import { expect, test, type Page } from '@playwright/test';
import { startTwoReleaseServer, type ReleaseServer } from './harness/release-server.ts';

/**
 * Updating the offline copy (public/sw.js): an update stopped at any stage leaves the earlier copy
 * working, an update downloads only the files that changed, a damaged file in the earlier copy is
 * downloaded again, and a server error on a saved page shows the saved page. Each test plays two
 * releases from a local server (harness/release-server.ts); "offline" means that server is stopped.
 */

const control = (page: Page) => page.locator('#offline-control');
const PAGES = ['/', '/tools/jwt-inspector/', '/about/'];

async function saveReleaseOne(page: Page, server: ReleaseServer) {
  await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
  await page.locator('#offline-toggle').click();
  await page.locator('[data-offline-action="make"]').click();
  await expect(control(page)).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });
}

async function deployReleaseTwo(page: Page, server: ReleaseServer) {
  server.setRelease(2);
  await page.reload({ waitUntil: 'networkidle' });
  await expect(control(page)).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });
}

async function clickUpdate(page: Page) {
  await page.locator('#offline-toggle').click();
  await page.locator('[data-offline-action="update"]').click();
}

/** The active release as the worker reports it, and the site's caches. */
function offlineState(page: Page) {
  return page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const status = await new Promise<{ ready?: boolean; release?: { version: string } | null }>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => resolve(event.data);
      reg!.active!.postMessage({ type: 'CHECK_STATUS' }, [channel.port2]);
    });
    const names = (await caches.keys()).filter((name) => name.startsWith('dataopskit-')).sort();
    return { ready: status.ready, version: status.release?.version ?? null, names };
  });
}

/** Stops the server, then opens each page: all must come from the given release. */
async function expectWorksOffline(page: Page, server: ReleaseServer, release: string) {
  await server.close();
  for (const path of PAGES) {
    await page.goto(`${server.origin}${path}`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    await expect(page.locator('body'), path).toHaveAttribute('data-rel', release);
  }
}

test.describe('Offline update: stopped at any stage, the earlier copy keeps working', () => {
  const stages: Array<{ name: string; stop: (server: ReleaseServer) => void; error: RegExp }> = [
    {
      name: 'reading the manifest',
      stop: (server) => server.onManifest(() => 'fail'),
      error: /Could not fetch offline manifest \(HTTP 500\)/,
    },
    {
      name: 'a download that fails',
      stop: (server) => server.failPath('/about/'),
      error: /Failed to fetch \/about\/ \(HTTP 500\)/,
    },
    {
      name: 'a dropped connection',
      stop: (server) => server.dropPath('/about/'),
      error: /./,
    },
    {
      name: 'a file that does not match its hash',
      stop: (server) => server.corruptPath('/about/'),
      error: /\/about\/ does not match the offline manifest of version v2/,
    },
    {
      name: 'the last version check (a new deploy meanwhile)',
      stop: (server) => server.onManifest((readsBefore) => (readsBefore >= 1 ? 'other-version' : null)),
      error: /Site version changed while caching offline assets/,
    },
  ];

  for (const stage of stages) {
    test(`at ${stage.name}`, async ({ browser }) => {
      test.setTimeout(60_000);
      const server = await startTwoReleaseServer({ changeSw: false });
      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        await saveReleaseOne(page, server);
        await deployReleaseTwo(page, server);
        const before = await offlineState(page);

        stage.stop(server);
        await clickUpdate(page);
        await expect(control(page)).toHaveAttribute('data-offline-state', 'error', { timeout: 30_000 });
        await expect(page.locator('[data-offline-error]')).toHaveText(stage.error);
        await expect(page.locator('[data-offline-error]')).toHaveText(/Your earlier offline copy still works\.|Previous offline version preserved\./);

        // The same release and the same caches as before: the failed update left nothing behind.
        expect(await offlineState(page)).toEqual({ ...before, ready: true, version: 'v1' });
        await expectWorksOffline(page, server, '1');
      } finally {
        await context.close();
        await server.close();
      }
    });
  }

  test('while a download stalls and the page gives up', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await saveReleaseOne(page, server);
      await deployReleaseTwo(page, server);
      const before = await offlineState(page);
      // The page's 30 s silence timeout, shortened.
      await page.evaluate(() => {
        const realTimeout = window.setTimeout;
        window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
          realTimeout(fn, ms === 30_000 ? 1_500 : ms, ...args)) as typeof window.setTimeout;
      });
      server.hangPath('/about/');
      await clickUpdate(page);
      // Cancelled: the panel offers the update again.
      await expect(control(page)).toHaveAttribute('data-offline-state', 'update', { timeout: 20_000 });
      expect(await offlineState(page)).toEqual({ ...before, ready: true, version: 'v1' });
      await expectWorksOffline(page, server, '1');
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('while the update runs, other tabs keep working, and closing the tab mid-download changes nothing', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await saveReleaseOne(page, server);
      await deployReleaseTwo(page, server);
      server.hangPath('/about/');
      server.takeRequests();
      await clickUpdate(page);
      await expect.poll(() => server.takeRequests().includes('/about/'), { timeout: 15_000 }).toBe(true);

      // Mid-update, another tab opens pages from the live site and from the copy.
      const other = await context.newPage();
      await other.goto(`${server.origin}/tools/jwt-inspector/`, { waitUntil: 'domcontentloaded' });
      await expect(other.locator('body')).toHaveAttribute('data-rel', '2');
      await expect(other.getByRole('heading', { level: 1 })).toHaveText('JWT Inspector');

      await page.close();
      expect((await offlineState(other)).version).toBe('v1');
      await expectWorksOffline(other, server, '1');
    } finally {
      await context.close();
      await server.close();
    }
  });
});

test.describe('Offline update: reusing the earlier copy', () => {
  test('an update downloads only the files that changed, and the new copy works offline', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await saveReleaseOne(page, server);
      await deployReleaseTwo(page, server);
      server.takeRequests();
      await clickUpdate(page);
      await expect(control(page)).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

      // Release 2 changed only the pages, so only pages (and the manifest) were downloaded.
      const pages = new Set(server.manifestAssets().filter((a) => a.url.endsWith('/')).map((a) => a.url));
      const requested = server.takeRequests().filter((p) => p !== '/offline-manifest.json' && p !== '/sw.js');
      expect(requested.filter((p) => !pages.has(p))).toEqual([]);
      expect(new Set(requested)).toEqual(pages);

      const after = await offlineState(page);
      expect(after.version).toBe('v2');
      expect(after.names.filter((n) => n.startsWith('dataopskit-offline-'))).toHaveLength(1);
      await expectWorksOffline(page, server, '2');
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('a damaged file in the earlier copy is downloaded again', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await saveReleaseOne(page, server);
      // A file no page loads, so the damage shows only to the update.
      const file = server.manifestAssets().find((a) => a.url === '/THIRD-PARTY-NOTICES.txt')!;
      // Damage that file in the saved copy, keeping its headers.
      await page.evaluate(async (url) => {
        const meta = await caches.match('/__active_release__', { cacheName: 'dataopskit-active-meta' });
        const { cacheName } = (await meta!.json()) as { cacheName: string };
        const cache = await caches.open(cacheName);
        const saved = (await cache.match(url))!;
        await cache.put(url, new Response('/* damaged */', { headers: saved.headers }));
      }, file.url);

      await deployReleaseTwo(page, server);
      server.takeRequests();
      await clickUpdate(page);
      await expect(control(page)).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });
      expect(server.takeRequests()).toContain(file.url);

      const savedHash = await page.evaluate(async (url) => {
        const meta = await caches.match('/__active_release__', { cacheName: 'dataopskit-active-meta' });
        const { cacheName } = (await meta!.json()) as { cacheName: string };
        const body = await (await caches.match(url, { cacheName }))!.arrayBuffer();
        return [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map((b) => b.toString(16).padStart(2, '0')).join('');
      }, file.url);
      expect(savedHash).toBe(file.sha256);
    } finally {
      await context.close();
      await server.close();
    }
  });
});

test.describe('Offline copy: a server error on a saved page', () => {
  test('a 5xx on a saved page shows the saved page; a 404, a page not saved and other requests are not hidden', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await saveReleaseOne(page, server);

      for (const status of [500, 502, 503]) {
        server.failPath('/about/', status);
        const res = await page.goto(`${server.origin}/about/`, { waitUntil: 'domcontentloaded' });
        expect(res?.status(), `${status}`).toBe(200);
        await expect(page.locator('body')).toHaveAttribute('data-rel', '1');
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      }

      // A request that is not a page navigation gets the error, as tool data would.
      expect(await page.evaluate(async () => (await fetch('/about/')).status)).toBe(503);

      // A page that was really removed: the 404, not the saved copy.
      server.failPath('/about/', 404);
      const gone = await page.goto(`${server.origin}/about/`, { waitUntil: 'domcontentloaded' });
      expect(gone?.status()).toBe(404);
      await expect(page.locator('body')).not.toHaveAttribute('data-rel', '1');

      server.failPath('/about/', 410);
      const goneForGood = await page.goto(`${server.origin}/about/`, { waitUntil: 'domcontentloaded' });
      expect(goneForGood?.status()).toBe(410);

      // A page the offline copy doesn't have: the server's error.
      server.failPath('/not-in-the-copy/', 500);
      const missing = await page.goto(`${server.origin}/not-in-the-copy/`, { waitUntil: 'domcontentloaded' });
      expect(missing?.status()).toBe(500);
    } finally {
      await context.close();
      await server.close();
    }
  });
});
