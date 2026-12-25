import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = fileURLToPath(new URL('../../apps/site/dist', import.meta.url));
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

interface ReleaseServer {
  origin: string;
  setRelease(n: number): void;
  setDelay(ms: number): void;
  failPath(pathname: string | null): void;
  hangPath(pathname: string | null): void;
  /** Send this path in small pieces spread over ms. */
  slowPath(pathname: string | null, ms?: number): void;
  /** Send the first half of this path, then nothing more. */
  stallPath(pathname: string | null): void;
  close(): Promise<void>;
}

async function startTwoReleaseServer(options: { changeSw?: boolean; stallTimeoutMs?: number } = {}): Promise<ReleaseServer> {
  const changeSw = options.changeSw ?? true;
  // The worker's stall timeout, shortened so a test need not wait 30 s.
  const workerSource = () => {
    const source = readFileSync(join(DIST, 'sw.js'), 'utf8');
    if (options.stallTimeoutMs === undefined) return source;
    const line = 'const STALL_TIMEOUT_MS = 30_000;';
    if (!source.includes(line)) throw new Error('sw.js no longer has the stall timeout this test shortens.');
    return source.replace(line, `const STALL_TIMEOUT_MS = ${options.stallTimeoutMs};`);
  };
  const base = JSON.parse(readFileSync(join(DIST, 'offline-manifest.json'), 'utf8')) as {
    version: string;
    cacheName: string;
    assets: Array<{ url: string; transferBytes?: number; decodedBytes?: number; sha256?: string }>;
    totalTransferBytes: number;
    totalDecodedBytes: number;
  };
  const lightAssets = base.assets.filter((a) => !a.url.startsWith('/duckdb/'));
  let release = 1;
  let delayMs = 0;
  let failOn: string | null = null;
  let hangOn: string | null = null;
  let slowOn: { path: string; ms: number } | null = null;
  let stallOn: string | null = null;

  const distFile = (pathname: string): string | null => {
    let file = join(DIST, pathname);
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    return existsSync(file) ? file : null;
  };
  // What the server sends for a path in the current release: pages are marked with it.
  const fileBody = (pathname: string): Buffer | null => {
    const file = distFile(pathname);
    if (!file) return null;
    const body = readFileSync(file);
    return file.endsWith('.html')
      ? Buffer.from(body.toString('utf8').replace('<body', `<body data-rel="${release}"`))
      : body;
  };

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    if (hangOn && pathname === hangOn) return;
    if (failOn && pathname === failOn) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('simulated update failure');
      return;
    }
    if (pathname === '/sw.js') {
      const body = changeSw ? `${workerSource()}\n// release ${release}\n` : workerSource();
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(body);
      return;
    }
    if (pathname === '/offline-manifest.json') {
      // Each release's pages differ (data-rel below), so their sizes and hashes do too.
      const assets = lightAssets.map((asset) => {
        const served = fileBody(asset.url);
        return served
          ? { ...asset, decodedBytes: served.length, sha256: createHash('sha256').update(served).digest('hex') }
          : asset;
      });
      const manifest = {
        ...base,
        version: `v${release}`,
        cacheName: `dataopskit-offline-v${release}`,
        assets,
      };
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(manifest));
      return;
    }
    const file = distFile(pathname);
    const body = fileBody(pathname);
    if (!file || !body) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': pathname.startsWith('/_astro/') ? 'max-age=31536000, immutable' : 'no-cache',
    });
    if (stallOn === pathname) {
      res.write(body.subarray(0, Math.floor(body.length / 2)));
      return;
    }
    const slow = slowOn?.path === pathname ? slowOn : null;
    if (slow) {
      const pieces = 40;
      const size = Math.ceil(body.length / pieces);
      for (let i = 0; i < body.length; i += size) {
        if (res.destroyed) return;
        res.write(body.subarray(i, i + size));
        await new Promise((r) => setTimeout(r, slow.ms / pieces));
      }
      res.end();
      return;
    }
    res.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not bind test server.');

  return {
    origin: `http://127.0.0.1:${address.port}`,
    setRelease(n: number) { release = n; },
    setDelay(ms: number) { delayMs = ms; },
    failPath(p: string | null) { failOn = p; },
    hangPath(p: string | null) { hangOn = p; },
    slowPath(p: string | null, ms = 9_000) { slowOn = p ? { path: p, ms } : null; },
    stallPath(p: string | null) { stallOn = p; },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test.describe('Offline update handover and recovery', () => {
  test(
    'updating an offline copy while a new service worker deploys keeps every page working offline',
    { tag: '@smoke' },
    async ({ browser }) => {
      test.setTimeout(90_000);
      const server = await startTwoReleaseServer();
      const context = await browser.newContext();
      const page = await context.newPage();

      try {
        // 1. Save release 1 offline.
        await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
        await page.locator('#offline-toggle').click();
        await page.locator('[data-offline-action="make"]').click();
        await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

        // 2. Deploy release 2 (new manifest + new sw.js) and slow responses so handover overlaps caching.
        server.setRelease(2);
        server.setDelay(15);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });

        // 3. Start Update immediately and force a SW update check mid-save.
        await page.locator('#offline-toggle').click();
        await page.locator('[data-offline-action="update"]').click();
        await page.waitForTimeout(200);
        await page.evaluate(() => navigator.serviceWorker.getRegistration('/').then((r) => r?.update()));
        await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 45_000 });

        // 4. Go completely offline (stop the server) and verify every page serves release 2 cleanly.
        await server.close();
        for (const path of ['/tools/jwt-inspector/', '/tools/json-formatter/', '/']) {
          await page.goto(`${server.origin}${path}`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
          await expect(page.locator('body')).toHaveAttribute('data-rel', '2');
        }
        // Reload while offline still serves release 2.
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
        await expect(page.locator('body')).toHaveAttribute('data-rel', '2');
      } finally {
        await context.close();
        await server.close();
      }
    },
  );

  test(
    'an interrupted offline update keeps the earlier copy, keeps Remove available, and says the earlier copy still works',
    { tag: '@smoke' },
    async ({ browser }) => {
      test.setTimeout(90_000);
      // Ordinary release (sw.js unchanged) interrupted mid-update; Playwright's ephemeral WebKit
      // context drops unreferenced caches from a terminated worker, whereas persistent Safari does not.
      const server = await startTwoReleaseServer({ changeSw: false });
      const context = await browser.newContext();
      const page = await context.newPage();

      try {
        // 1. Save release 1 offline.
        await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
        await page.locator('#offline-toggle').click();
        await page.locator('[data-offline-action="make"]').click();
        await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

        // 2. Deploy release 2, but interrupt one asset during the update: a page, since each release
        // changes the pages, and an unchanged file comes from the earlier copy without a download.
        server.setRelease(2);
        server.failPath('/about/');
        await page.reload({ waitUntil: 'networkidle' });
        await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });

        await page.locator('#offline-toggle').click();
        await page.locator('[data-offline-action="update"]').click();

        // 3. The panel reports the failure clearly, confirms the earlier copy still works, and keeps Remove + Update.
        await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'error', { timeout: 30_000 });
        await expect(page.locator('[data-offline-badge]')).toHaveText('Update failed');
        await expect(page.locator('[data-offline-error]')).toContainText('Your earlier offline copy still works.');
        await expect(page.locator('[data-offline-action="update"]')).toBeVisible();
        await expect(page.locator('[data-offline-action="remove"]')).toBeVisible();
        await expect(page.locator('[data-offline-action="make"]')).toBeHidden();

        // 4. Go offline: release 1 still works cleanly.
        await server.close();
        for (const path of ['/tools/jwt-inspector/', '/']) {
          await page.goto(`${server.origin}${path}`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
          await expect(page.locator('body')).toHaveAttribute('data-rel', '1');
        }

        // 5. Remove offline copy still works from the offline state.
        await page.locator('#offline-toggle').click();
        await page.locator('[data-offline-action="remove"]').click();
        await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'idle', { timeout: 15_000 });
        const remaining = await page.evaluate(async () => (await caches.keys()).filter((n) => n.startsWith('dataopskit-')));
        expect(remaining).toEqual([]);
      } finally {
        await context.close();
        await server.close();
      }
    },
  );

  test('a failed update does not claim the earlier copy still works when another tab removed it', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="make"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

      server.setRelease(2);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });

      // Remove the offline copy from a second tab while the first still remembers release 1.
      const other = await context.newPage();
      await other.goto(`${server.origin}/about/`, { waitUntil: 'networkidle' });
      await other.locator('#offline-toggle').click();
      await other.locator('[data-offline-action="remove"]').click();
      await expect(other.locator('#offline-control')).toHaveAttribute('data-offline-state', 'idle', { timeout: 15_000 });
      await other.close();

      // Now let the first tab's update fail.
      server.failPath('/THIRD-PARTY-NOTICES.txt');
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="update"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'error', { timeout: 30_000 });

      await expect(page.locator('[data-offline-badge]')).toHaveText('Not available offline');
      await expect(page.locator('[data-offline-error]')).not.toContainText('earlier offline copy');
      await expect(page.locator('[data-offline-action="make"]')).toBeVisible();
      await expect(page.locator('[data-offline-action="update"]')).toBeHidden();
      await expect(page.locator('[data-offline-action="remove"]')).toBeHidden();
      expect(await page.evaluate(() => localStorage.getItem('dataopskit:offline-release'))).toBeNull();
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('a retried save that stalls is cancelled with the retry ID so the next attempt succeeds', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="make"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

      server.setRelease(2);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });

      // Shorten the 30 s silence timeout and simulate WORKER_SUPERSEDED on the first attempt.
      await page.evaluate(() => {
        const realTimeout = window.setTimeout;
        window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
          realTimeout(fn, ms === 30_000 ? 1_500 : ms, ...args)) as typeof window.setTimeout;
        const post = ServiceWorker.prototype.postMessage;
        const sent: Array<{ type: string; id?: string }> = [];
        (window as unknown as { __sent: typeof sent }).__sent = sent;
        let first = true;
        ServiceWorker.prototype.postMessage = function (message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
          const msg = message as { type?: string; id?: string };
          if (msg?.type) sent.push({ type: msg.type, id: msg.id });
          const transfer = Array.isArray(options) ? options : options?.transfer;
          if (msg?.type === 'CACHE_ALL' && first && transfer?.[0] instanceof MessagePort) {
            first = false;
            transfer[0].postMessage({ ok: false, code: 'WORKER_SUPERSEDED', error: 'simulated handover' });
            return;
          }
          post.call(this, message, options as StructuredSerializeOptions);
        };
      });

      // A page: each release changes it, so the update has to download it.
      server.hangPath('/about/');
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="update"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 20_000 });

      const sent = await page.evaluate(() => (window as unknown as { __sent: Array<{ type: string; id?: string }> }).__sent);
      const cacheAlls = sent.filter((m) => m.type === 'CACHE_ALL');
      const cancels = sent.filter((m) => m.type === 'CANCEL_CACHE');
      expect(cacheAlls.length).toBe(2);
      expect(cancels.length).toBe(1);
      expect(cancels[0]!.id).toBe(cacheAlls[1]!.id);
      expect(cancels[0]!.id).not.toBe(cacheAlls[0]!.id);

      // The next attempt must succeed instead of failing with "already in progress".
      server.hangPath(null);
      await page.locator('[data-offline-action="update"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('a stalled /sw.js update check times out so Remove does not hang', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="make"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

      server.setRelease(2);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });

      // Hang /sw.js, start Update, then click Remove: Remove must complete once the update check times out.
      server.hangPath('/sw.js');
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="update"]').click();
      await page.waitForTimeout(500);
      await page.locator('[data-offline-action="remove"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'idle', { timeout: 15_000 });
      const remaining = await page.evaluate(async () => (await caches.keys()).filter((n) => n.startsWith('dataopskit-')));
      expect(remaining).toEqual([]);
    } finally {
      await context.close();
      await server.close();
    }
  });
});

/** Makes the page's 30 s silence timeout `ms` instead, so a test need not wait 30 s. */
async function shortenPageSilence(page: import('@playwright/test').Page, ms: number) {
  await page.evaluate((shortMs) => {
    const realTimeout = window.setTimeout;
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) =>
      realTimeout(fn, delay === 30_000 ? shortMs : delay, ...args)) as typeof window.setTimeout;
  }, ms);
}

test.describe('Offline update on a slow connection', () => {
  // The worker's stall timeout becomes 3 s and the page's silence timeout 6 s: the same rules, 10
  // times faster. A file takes 9 s, so it outlasts both, as the DuckDB engine outlasts 30 s on a
  // link under about 1.4 Mbps.
  test('a file that takes longer than the silence timeout still saves while its bytes keep arriving', async ({ browser }) => {
    test.setTimeout(90_000);
    const server = await startTwoReleaseServer({ changeSw: false, stallTimeoutMs: 3_000 });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="make"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

      server.setRelease(2);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });
      await shortenPageSilence(page, 6_000);
      server.slowPath('/about/', 9_000);
      const started = Date.now();
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="update"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 45_000 });
      expect(Date.now() - started, 'the slow file really took longer than both timeouts').toBeGreaterThan(8_000);

      await server.close();
      for (const path of ['/about/', '/']) {
        await page.goto(`${server.origin}${path}`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        await expect(page.locator('body')).toHaveAttribute('data-rel', '2');
      }
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('a file that stops arriving part-way fails the update with a clear message, and the earlier copy keeps working', async ({ browser }) => {
    test.setTimeout(60_000);
    const server = await startTwoReleaseServer({ changeSw: false, stallTimeoutMs: 3_000 });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="make"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

      server.setRelease(2);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });
      await shortenPageSilence(page, 6_000);
      server.stallPath('/about/');
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="update"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'error', { timeout: 30_000 });
      await expect(page.locator('[data-offline-error]')).toHaveText(
        'Downloading /about/ stalled: nothing arrived for 3 s. Your earlier offline copy still works.',
      );

      await server.close();
      for (const path of ['/about/', '/tools/jwt-inspector/', '/']) {
        await page.goto(`${server.origin}${path}`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        await expect(page.locator('body')).toHaveAttribute('data-rel', '1');
      }
    } finally {
      await context.close();
      await server.close();
    }
  });

  test('when the page gives up part-way through a file, the save is cancelled and the earlier copy keeps working', async ({ browser }) => {
    test.setTimeout(60_000);
    // The worker keeps its 30 s; the page gives up after 1.5 s, mid-file.
    const server = await startTwoReleaseServer({ changeSw: false });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`${server.origin}/`, { waitUntil: 'networkidle' });
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="make"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });

      server.setRelease(2);
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 30_000 });
      await shortenPageSilence(page, 1_500);
      server.stallPath('/about/');
      await page.locator('#offline-toggle').click();
      await page.locator('[data-offline-action="update"]').click();
      // Cancelled, not failed: the panel offers the update again, and a new save can start at once.
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'update', { timeout: 20_000 });
      const caches = await page.evaluate(async () => (await window.caches.keys()).filter((n) => n.startsWith('dataopskit-')));
      expect(caches.filter((n) => n.startsWith('dataopskit-staging-'))).toEqual([]);

      server.stallPath(null);
      await page.locator('[data-offline-action="update"]').click();
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'ready', { timeout: 30_000 });
    } finally {
      await context.close();
      await server.close();
    }
  });
});
