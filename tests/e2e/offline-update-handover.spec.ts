import { expect, test } from '@playwright/test';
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
  close(): Promise<void>;
}

async function startTwoReleaseServer(options: { changeSw?: boolean } = {}): Promise<ReleaseServer> {
  const changeSw = options.changeSw ?? true;
  const base = JSON.parse(readFileSync(join(DIST, 'offline-manifest.json'), 'utf8')) as {
    version: string;
    cacheName: string;
    assets: Array<{ url: string; transferBytes?: number }>;
    totalTransferBytes: number;
    totalDecodedBytes: number;
  };
  const lightAssets = base.assets.filter((a) => !a.url.startsWith('/duckdb/'));
  let release = 1;
  let delayMs = 0;
  let failOn: string | null = null;

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    if (failOn && pathname === failOn) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('simulated update failure');
      return;
    }
    if (pathname === '/sw.js') {
      const body = changeSw ? `${readFileSync(join(DIST, 'sw.js'), 'utf8')}\n// release ${release}\n` : readFileSync(join(DIST, 'sw.js'), 'utf8');
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(body);
      return;
    }
    if (pathname === '/offline-manifest.json') {
      const manifest = {
        ...base,
        version: `v${release}`,
        cacheName: `dataopskit-offline-v${release}`,
        assets: lightAssets,
      };
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(manifest));
      return;
    }
    let file = join(DIST, pathname);
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    let body = readFileSync(file);
    if (file.endsWith('.html')) {
      body = Buffer.from(body.toString('utf8').replace('<body', `<body data-rel="${release}"`));
    }
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': pathname.startsWith('/_astro/') ? 'max-age=31536000, immutable' : 'no-cache',
    });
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

        // 2. Deploy release 2, but interrupt one asset during the update.
        server.setRelease(2);
        server.failPath('/THIRD-PARTY-NOTICES.txt');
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
});
