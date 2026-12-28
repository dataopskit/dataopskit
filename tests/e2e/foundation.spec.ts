import { expect, test } from '@playwright/test';
import { trackCsp, cspViolations } from './data-studio.ts';
import { createHash } from 'node:crypto';
import { classifyRequests, type RecordedRequest } from '../../packages/core/src/netcheck.ts';
import { openOfflinePanel, startOfflineCopy } from './harness/offline.ts';

const HSTS = 'max-age=31536000; includeSubDomains';
// A sample of the denied features (worker/security-headers.js has the full list).
const DENIED_FEATURES = ['camera', 'microphone', 'geolocation', 'usb', 'serial', 'hid', 'bluetooth', 'payment'];

function expectPermissionsPolicy(path: string, policy: string | undefined) {
  const entries = (policy ?? '').split(', ');
  for (const feature of DENIED_FEATURES) expect(entries, `${path} Permissions-Policy`).toContain(`${feature}=()`);
  // Copy buttons use navigator.clipboard.writeText: clipboard-write must stay allowed.
  expect(policy, `${path} Permissions-Policy`).not.toContain('clipboard');
}

const REQUIRED_CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self'",
  "style-src 'self'",
  "frame-ancestors 'none'",
  // Trusted Types, enforced (#115).
  "require-trusted-types-for 'script'",
  'trusted-types dataopskit-script-url',
];

interface OfflineManifest {
  version: string;
  cacheName: string;
  totalDecodedBytes: number;
  totalTransferBytes: number;
  assets: Array<{ url: string; decodedBytes: number; transferBytes: number; sha256: string }>;
}

/** The home page of the simulated deploy below: the built page, marked so a test can tell it apart. */
function deployedHome(html: string): string {
  return html.replace('<body', '<body data-deploy="next"');
}

test.describe('Security headers and static assets', () => {
  test('serves security headers on HTML, service worker, offline manifest, JS and CSS', async ({
    request,
    baseURL,
  }) => {
    const htmlRes = await request.get('/tools/ipv4-cidr-calculator/');
    expect(htmlRes.status()).toBe(200);
    const html = await htmlRes.text();

    // Extract bundled /_astro/ asset paths from the built HTML
    const assetMatches = [...html.matchAll(/(?:src|href)="(\/_astro\/[^"]+)"/g)].map((m) => m[1]!);
    expect(assetMatches.length).toBeGreaterThan(0);

    const pathsToCheck = [
      '/',
      '/tools/ipv4-cidr-calculator/',
      '/categories/networking/',
      '/notices/',
      '/THIRD-PARTY-NOTICES.txt',
      '/sw.js',
      '/offline-manifest.json',
      '/manifest.webmanifest',
      '/favicon.svg',
      '/robots.txt',
      '/og/default.png',
      '/icons/icon-192.png',
      '/icons/apple-touch-icon.png',
      '/screens/data-studio-light.webp',
      ...new Set(assetMatches),
    ];

    for (const path of pathsToCheck) {
      const res = await request.get(path);
      expect(res.status(), `Expected 200 for ${path}`).toBe(200);
      const headers = res.headers();
      const csp = headers['content-security-policy'] ?? '';
      for (const directive of REQUIRED_CSP_DIRECTIVES) {
        expect(csp, `${path} missing CSP directive: ${directive}`).toContain(directive);
      }
      expect(csp, `${path} must not allow unsafe-inline`).not.toContain('unsafe-inline');
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['referrer-policy']).toBe('no-referrer');
      expect(headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(headers['strict-transport-security'], `${path} HSTS`).toBe(HSTS);
      expectPermissionsPolicy(path, headers['permissions-policy']);
      expect(headers['content-security-policy-report-only'], `${path} report-only CSP`).toBeUndefined();
    }

    // Third-party notices page and plain-text file (D-022)
    const noticesTxtRes = await request.get('/THIRD-PARTY-NOTICES.txt');
    expect(noticesTxtRes.status()).toBe(200);
    expect(noticesTxtRes.headers()['content-type']).toContain('text/plain');
    const noticesTxt = await noticesTxtRes.text();
    expect(noticesTxt).toContain('react');
    expect(noticesTxt).toContain('zod');
    expect(noticesTxt).toContain('@codemirror/view');
    expect(noticesTxt).not.toContain('@observablehq/plot');
    expect(noticesTxt).toContain('@duckdb/duckdb-wasm');
    expect(noticesTxt).toContain('duckdb-extension-parquet');

    // Sitemap exists for SEO (release checklist)
    const sitemapRes = await request.get('/sitemap-index.xml');
    expect(sitemapRes.status()).toBe(200);
    expect(await sitemapRes.text()).toContain('sitemap-0.xml');

    // robots.txt allows crawling and names the sitemap (launch blockers, #52)
    const robots = await (await request.get('/robots.txt')).text();
    expect(robots).toContain('User-agent: *');
    expect(robots).toContain('Allow: /');
    expect(robots).toContain('Sitemap: https://dataopskit.com/sitemap-index.xml');
    const sitemap0 = await (await request.get('/sitemap-0.xml')).text();
    expect(sitemap0).not.toContain('404');
    expect(sitemap0).not.toContain('/offline/');
    // Category hubs (#117) are listed for search.
    expect(sitemap0).toContain('<loc>https://dataopskit.com/categories/networking/</loc>');

    expect(baseURL).toBeTruthy();
  });

  test('unknown paths get the 404 page with status 404 and the headers', async ({ request, page }) => {
    for (const path of ['/no-such-page/', '/tools/no-such-tool/', '/no-such-file.js', '/_astro/no-such-file.abc123.js']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(404);
      const headers = res.headers();
      expect(headers['content-type'], path).toContain('text/html');
      for (const directive of REQUIRED_CSP_DIRECTIVES) expect(headers['content-security-policy']).toContain(directive);
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['referrer-policy']).toBe('no-referrer');
      expect(headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(headers['strict-transport-security']).toBe(HSTS);
      expectPermissionsPolicy(path, headers['permissions-policy']);
      expect(headers['content-security-policy-report-only']).toBeUndefined();
      // A missing path is never cached, even under /_astro/* (immutable for real files).
      expect(headers['cache-control'], path).toBe('no-store');
      const html = await res.text();
      expect(html).toContain('Page not found');
      expect(html).toContain('<meta name="robots" content="noindex">');
      expect(html).not.toContain('rel="canonical"');
    }

    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('404')) errors.push(msg.text());
    });
    page.on('pageerror', (err) => errors.push(err.message));
    const res = await page.goto('/no-such-page/');
    expect(res?.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('This page does not exist.');
    await expect(page.getByRole('link', { name: 'Go to the home page' })).toHaveAttribute('href', '/');
    await expect(page.getByRole('link', { name: 'IPv4 CIDR Calculator' })).toHaveAttribute(
      'href',
      '/tools/ipv4-cidr-calculator/',
    );
    await page.getByRole('link', { name: 'Go to the home page' }).click();
    await expect(page).toHaveURL('/');
    expect(errors).toEqual([]);
  });

  test('pages carry Open Graph and Twitter card tags with a same-origin 1200×630 image', async ({ page, request }) => {
    const meta = (key: string) =>
      page.locator(`meta[property="${key}"], meta[name="${key}"]`).first().getAttribute('content');

    await page.goto('/tools/jwt-inspector/');
    const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
    expect(canonical).toBe('https://dataopskit.com/tools/jwt-inspector/');
    expect(await meta('og:url')).toBe(canonical);
    expect(await meta('og:type')).toBe('website');
    expect(await meta('og:site_name')).toBe('DataOpsKit');
    expect(await meta('og:title')).toBe(await page.title());
    expect(await meta('og:title')).toContain('JWT Inspector');
    expect(await meta('og:description')).toBe(await meta('description'));
    expect(await meta('og:image')).toBe('https://dataopskit.com/og/default.png');
    expect(await meta('og:image:width')).toBe('1200');
    expect(await meta('og:image:height')).toBe('630');
    expect(await meta('og:image:alt')).toBeTruthy();
    expect(await meta('twitter:card')).toBe('summary_large_image');
    expect(await meta('twitter:image')).toBe('https://dataopskit.com/og/default.png');

    await page.goto('/');
    expect(await meta('og:url')).toBe('https://dataopskit.com/');

    const png = await request.get('/og/default.png');
    expect(png.status()).toBe(200);
    expect(png.headers()['content-type']).toBe('image/png');
    const bytes = await png.body();
    // PNG IHDR: width and height are big-endian at bytes 16-23.
    expect(bytes.readUInt32BE(16)).toBe(1200);
    expect(bytes.readUInt32BE(20)).toBe(630);
  });

  test('homepage shows only working tools and zero planned cards (D-006)', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('data analysts, data engineers and platform engineers');
    // The tool grid (the featured cards above it link to some of the same tools).
    const grid = page.locator('#tool-grid');
    await expect(grid.getByRole('link', { name: /Open IPv4 CIDR Calculator/i })).toBeVisible();
    await expect(grid.getByRole('link', { name: /Open JWT Inspector/i })).toBeVisible();
    await expect(grid.getByRole('link', { name: /Open UTC & Timezone Converter/i })).toBeVisible();
    await expect(grid.getByRole('link', { name: /Open Snowflake Warehouse Idle Credits/i })).toBeVisible();
    // The badge's text also holds a screen-reader note (#124); its status is in data-status.
    const badges = await grid.locator('.tool-card [data-status]').evaluateAll((els) =>
      els.map((el) => (el as HTMLElement).dataset.status),
    );
    expect(badges.length).toBeGreaterThanOrEqual(4);
    expect(badges.every((b) => b === 'stable' || b === 'beta')).toBe(true);
  });
});

test.describe('Network check on NET-01', () => {
  test('only exact allowlisted same-origin assets load and zero requests carry or follow user input', async ({
    browser,
    request,
    baseURL,
  }) => {
    const origin = new URL(baseURL!).origin;

    // Fetch the exact built asset manifest ahead of opening the audited browser context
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

    await trackCsp(page);

    await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'networkidle' });

    // Static page template checks (release checklist & Issue #2)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('IPv4 CIDR Calculator');
    await expect(page.getByRole('heading', { name: 'Limits' })).toBeVisible();
    await expect(page.getByText('Your data stays in this browser.')).toBeVisible();
    // Words on both sides of a tag stay apart (Astro's compression once glued them together).
    // One line, with the steps behind "How to verify" (#125).
    const strip = page.locator('.info-strip');
    const privacyText = async () => (await strip.innerText()).replace(/\s+/g, ' ');
    expect(await privacyText()).toContain('Your data stays in this browser. Nothing is uploaded.');
    await expect(strip.getByText('turn off Wi-Fi')).toBeHidden();
    await strip.getByText('How to verify').click();
    expect(await privacyText()).toContain('Or open Offline in the header, choose Make available offline, wait for Ready, and turn off Wi-Fi.');
    await expect(page.getByRole('heading', { name: 'How to use' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Related tools' })).toBeVisible();

    // Mark input phase: NET-01 must make zero requests after input starts
    inputStarted = true;

    const input = page.getByLabel('IPv4 address / prefix');
    const runBtn = page.getByRole('button', { name: 'Calculate', exact: true });

    // 1. Sample run
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.locator('[data-field="network"]')).toHaveText('10.42.5.0/24');
    await expect(page.locator('[data-field="usableHosts"]')).toHaveText('254');

    // 2. Sentinel valid /24, /31, /32, /0 and binary mask toggle
    const sentinelValid = '10.99.88.77/24';
    await input.fill(sentinelValid);
    await page.getByLabel('Show 32-bit binary netmask').check();
    await runBtn.click();
    await expect(page.locator('[data-field="network"]')).toHaveText('10.99.88.0/24');
    await expect(page.locator('[data-field="binaryNetmask"]')).toHaveText(
      '11111111.11111111.11111111.00000000',
    );

    await input.fill('192.168.10.2/31');
    await input.press('Enter');
    await expect(page.locator('[data-field="usableHosts"]')).toHaveText('2');
    await expect(page.locator('[data-field="broadcast"]')).toContainText('Not used for /31');

    await input.fill('203.0.113.42/32');
    await runBtn.click();
    await expect(page.locator('[data-field="usableHosts"]')).toHaveText('1');

    await input.fill('0.0.0.0/0');
    await runBtn.click();
    await expect(page.locator('[data-field="totalAddresses"]')).toHaveText('4,294,967,296');

    // 3. Sentinel invalid input
    const sentinelInvalid = 'invalid-sentinel-98765';
    await input.fill(sentinelInvalid);
    await runBtn.click();
    await expect(page.getByRole('alert')).toContainText('INVALID_CIDR_FORMAT');

    // 4. Theme toggle works without network requests
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', /dark|light/);

    const pageViolations = await cspViolations(page);

    const audit = classifyRequests({
      origin,
      requests,
      allowedPaths,
      allowedLazyAssetPaths: [],
      disallowQueryStrings: true,
      inputTokens: [sentinelValid, sentinelInvalid],
    });

    expect(pageViolations, `Unexpected CSP violations: ${pageViolations.join(', ')}`).toEqual([]);
    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('\n')}`).toEqual([]);
    expect(audit.unexpectedCrossOrigin).toEqual([]);
    expect(audit.nonGetRequests).toEqual([]);
    expect(audit.withBody).toEqual([]);
    expect(audit.unlistedPaths).toEqual([]);
    expect(audit.unexpectedQueryStrings).toEqual([]);
    expect(audit.inputDerivedUrls).toEqual([]);
    expect(audit.unexpectedAfterInput).toEqual([]);
    expect(audit.passed).toBe(true);

    await context.close();
  });
});

test.describe('Fresh-profile offline check and release safety (Issue #2)', () => {
  test('homepage -> Make available offline -> Ready -> disconnect -> first-time NET-01 works', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await page.goto('/', { waitUntil: 'networkidle' });
    // Before opting in, the panel shows what it will download.
    await openOfflinePanel(page);
    await expect(page.locator('.offline-meta')).toHaveText(/^About \d+\.\d MB download · \d+\.\d MB on disk$/);
    const offlineBtn = page.getByRole('button', { name: 'Make available offline' });
    await expect(offlineBtn).toBeVisible();
    await offlineBtn.click();

    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 20_000,
    });
    await expect(page.locator('.offline-meta')).toContainText('download');
    await expect(page.locator('.offline-meta')).toContainText('on disk');

    // Disconnect completely before ever opening NET-01 or its category hub (#117)
    await context.setOffline(true);

    await page.goto('/categories/networking/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Networking tools');
    await page.locator('#category-grid').getByRole('link', { name: 'Open IPv4 CIDR Calculator' }).click();
    await expect(page).toHaveURL('/tools/ipv4-cidr-calculator/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('IPv4 CIDR Calculator');

    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.locator('[data-field="network"]')).toHaveText('10.42.5.0/24');
    await expect(page.locator('[data-field="usableHosts"]')).toHaveText('254');

    await page.getByLabel('IPv4 address / prefix').fill('192.168.10.2/31');
    await page.getByRole('button', { name: 'Calculate', exact: true }).click();
    await expect(page.locator('[data-field="network"]')).toHaveText('192.168.10.2/31');
    await expect(page.locator('[data-field="usableHosts"]')).toHaveText('2');

    expect(consoleErrors).toEqual([]);
    await context.close();
  });

  test('Ready -> Clear preferences and offline copy -> Make available offline reappears -> Ready in same tab', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 20_000,
    });

    // Clear preferences and offline copy in the same tab
    await page.getByRole('button', { name: 'Clear preferences and offline copy' }).click();
    await expect(page.locator('#clear-local-status')).toContainText('Cleared local preferences and offline cache');

    // Control must reset from Ready back to the Make available offline button
    await openOfflinePanel(page);
    const reinstallBtn = page.getByRole('button', { name: 'Make available offline' });
    await expect(reinstallBtn).toBeVisible();
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveCount(0);

    // Re-install offline cache in the same tab
    await reinstallBtn.click();
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 20_000,
    });

    await context.close();
  });

  test('a deploy reaches an offline-ready user online, and "Update offline copy" caches it for offline use', async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', "Playwright's context.route sees service worker requests only in Chromium.");
    const context = await browser.newContext();
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 20_000,
    });

    // Simulate a deploy: the server now returns a changed home page and a new release version.
    // context.route also sees the service worker's own requests (Chromium).
    const isDeployed = (url: URL) => url.pathname === '/' || url.pathname === '/offline-manifest.json';
    const deployRoute = async (route: import('@playwright/test').Route) => {
      const upstream = await route.fetch();
      const headers = Object.fromEntries(
        Object.entries(upstream.headers()).filter(
          ([name]) => name !== 'content-encoding' && name !== 'content-length',
        ),
      );
      if (new URL(route.request().url()).pathname === '/offline-manifest.json') {
        const data = (await upstream.json()) as OfflineManifest;
        const version = `${data.version}-deployed`;
        // The deployed home page has its own size and hash, as a real deploy's manifest would say.
        const home = Buffer.from(deployedHome(await (await route.fetch({ url: new URL('/', route.request().url()).href })).text()));
        const assets = data.assets.map((asset) =>
          asset.url === '/'
            ? { ...asset, decodedBytes: home.length, sha256: createHash('sha256').update(home).digest('hex') }
            : asset,
        );
        await route.fulfill({
          status: 200,
          headers,
          body: JSON.stringify({ ...data, version, cacheName: `dataopskit-offline-${version}`, assets }),
        });
        return;
      }
      await route.fulfill({ status: 200, headers, body: deployedHome(await upstream.text()) });
    };
    await context.route(isDeployed, deployRoute);

    // Online, the deployed page is served, not the cached copy, and the control offers an update.
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('body')).toHaveAttribute('data-deploy', 'next');
    await expect(page.locator('.offline-badge[data-state="update"]')).toHaveText('Update available');
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveCount(0);

    await openOfflinePanel(page);
    await expect(page.locator('.offline-meta')).toHaveText(/^Update: up to \d+\.\d MB download · about \d+\.\d MB on disk$/);
    await page.getByRole('button', { name: 'Update offline copy' }).click();
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 20_000,
    });
    await context.unroute(isDeployed, deployRoute);

    // Offline, the updated copy is served, and being offline does not read as an update.
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('body')).toHaveAttribute('data-deploy', 'next');
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 10_000,
    });
    await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('IPv4 CIDR Calculator');

    expect(consoleErrors).toEqual([]);
    await context.close();
  });

  test('interrupted refresh and mid-deploy version skew preserve the previous completed offline install', async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', "Playwright's context.route sees service worker requests only in Chromium.");
    const context = await browser.newContext();
    const page = await context.newPage();

    // 1. Complete an initial valid offline install
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', {
      timeout: 20_000,
    });

    // 2. Simulate an interrupted refresh: a deploy changed the favicon, and its download fails.
    // (An unchanged file would come from the earlier copy, without a download that could fail.)
    const abortRoute = async (route: import('@playwright/test').Route) => {
      await route.abort('failed');
    };
    const changedFaviconRoute = async (route: import('@playwright/test').Route) => {
      const data = (await (await route.fetch()).json()) as OfflineManifest;
      const assets = data.assets.map((a) => (a.url === '/favicon.svg' ? { ...a, sha256: 'f'.repeat(64) } : a));
      await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ...data, assets }) });
    };
    await context.route('**/favicon.svg', abortRoute);
    await context.route('**/offline-manifest.json', changedFaviconRoute);

    const interruptedResult = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sw = reg?.active;
      if (!sw) throw new Error('Missing active SW');
      return await new Promise<{ ok: boolean; code?: string }>((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => resolve(e.data);
        sw.postMessage({ type: 'CACHE_ALL' }, [ch.port2]);
      });
    });
    expect(interruptedResult.ok).toBe(false);
    await context.unroute('**/favicon.svg', abortRoute);
    await context.unroute('**/offline-manifest.json', changedFaviconRoute);

    // Confirm the interrupted save left no cache behind and the previous release is still Ready
    const afterInterrupt = await page.evaluate(async () => {
      const names = await caches.keys();
      const reg = await navigator.serviceWorker.getRegistration('/');
      const status = await new Promise<{ ok: boolean; ready?: boolean }>((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => resolve(e.data);
        reg!.active!.postMessage({ type: 'CHECK_STATUS' }, [ch.port2]);
      });
      return { names, status };
    });
    expect(afterInterrupt.names.some((n) => n.startsWith('dataopskit-staging-'))).toBe(false);
    expect(afterInterrupt.names.filter((n) => n.startsWith('dataopskit-offline-'))).toHaveLength(1);
    expect(afterInterrupt.status.ready).toBe(true);

    // 3. Simulate a version change between the first and second /offline-manifest.json reads
    let manifestReads = 0;
    const versionSkewRoute = async (route: import('@playwright/test').Route) => {
      manifestReads += 1;
      const upstream = await route.fetch();
      const data = (await upstream.json()) as OfflineManifest;
      const syntheticVersion = manifestReads === 1 ? `${data.version}-v2` : `${data.version}-v3`;
      await route.fulfill({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          ...data,
          version: syntheticVersion,
          cacheName: `dataopskit-offline-${syntheticVersion}`,
        }),
      });
    };
    await context.route('**/offline-manifest.json', versionSkewRoute);

    const skewResult = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/');
      return await new Promise<{ ok: boolean; code?: string }>((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => resolve(e.data);
        reg!.active!.postMessage({ type: 'CACHE_ALL' }, [ch.port2]);
      });
    });
    expect(skewResult.ok).toBe(false);
    expect(skewResult.code).toBe('VERSION_CHANGED');
    await context.unroute('**/offline-manifest.json', versionSkewRoute);

    // 4. Go offline and verify the previous completed offline install still opens NET-01 cleanly
    await context.setOffline(true);
    await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('IPv4 CIDR Calculator');
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.locator('[data-field="network"]')).toHaveText('10.42.5.0/24');
    await expect(page.locator('[data-field="usableHosts"]')).toHaveText('254');

    await context.close();
  });
});

test('the CSP check rejects a page opened before monitoring began', async ({ page }) => {
  await page.goto('/');
  await trackCsp(page);
  await expect(cspViolations(page)).rejects.toThrow(/CSP monitoring/);
});

test('the CSP check captures a real blocked inline style', async ({ page }) => {
  await trackCsp(page);
  await page.goto('/');
  expect(await cspViolations(page)).toEqual([]);
  await page.evaluate(() => {
    const style = document.createElement('style');
    style.textContent = ':root { --csp-test: blocked; }';
    document.head.append(style);
  });
  await expect.poll(() => cspViolations(page)).toContainEqual(expect.stringMatching(/style-src(?:-elem)? inline/));
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--csp-test'))).toBe('');
});
