/**
 * /privacy/: what stays in the browser, what the site stores there and how to remove it, what a
 * shared link holds, what Cloudflare sees, and what the site doesn't do. It loads only the site's
 * own files, is in the sitemap and the offline copy, and opens offline once the site is saved.
 */
import { expect, test, type Page } from '@playwright/test';
import { classifyRequests, type RecordedRequest } from '../../packages/core/src/netcheck.ts';
import { startOfflineCopy } from './harness/offline.ts';

async function trackCsp(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __csp?: string[] };
      (w.__csp ??= []).push(`${e.disposition} ${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

const KEYS = ['dataopskit:theme', 'dataopskit:tool-preferences', 'dataopskit:full-width', 'dataopskit:offline-release', 'dok:handoff'];

test('the privacy page says what stays local, what is stored and what the host sees @smoke', async ({ page, request, baseURL }) => {
  await trackCsp(page);
  const requests: RecordedRequest[] = [];
  page.on('request', (r) => requests.push({ url: r.url(), method: r.method(), type: r.resourceType(), hasBody: r.postData() !== null }));
  await page.goto('/privacy/', { waitUntil: 'networkidle' });

  await expect(page).toHaveTitle(/^Privacy: .+ · DataOpsKit$/);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://dataopskit.com/privacy/');
  expect(((await page.locator('meta[name="description"]').getAttribute('content')) ?? '').length).toBeGreaterThan(50);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacy');
  expect(await page.getByRole('heading', { level: 2 }).allTextContents()).toEqual([
    'What stays in your browser',
    'What the site stores in your browser',
    'How to remove it',
    'What a shared link holds',
    'What Cloudflare sees',
    'What the site doesn’t do',
    'Check it yourself',
  ]);

  const main = page.locator('main');
  for (const key of KEYS) await expect(main.locator('code', { hasText: key }).first(), key).toBeVisible();
  // Words next to bold text, code and links keep their spaces (Astro drops a line break next to a tag).
  for (const phrase of [
    'Clear preferences and offline copy at the bottom of every page',
    'Offline → Remove offline copy',
    'tick Include input in link',
    'send a report to a.nel.cloudflare.com',
    'no cookies',
  ]) {
    await expect(main, phrase).toContainText(phrase);
  }

  const repo = 'https://github.com/dataopskit/dataopskit';
  await expect(main.getByRole('link', { name: 'SECURITY.md' })).toHaveAttribute('href', `${repo}/blob/main/SECURITY.md#privacy-model`);
  await expect(main.getByRole('link', { name: 'How to check it yourself' })).toHaveAttribute('href', '/about/#verify-heading');
  for (const external of await main.locator('a[href^="https://"]').all()) {
    await expect(external).toHaveAttribute('target', '_blank');
    await expect(external).toHaveAttribute('rel', 'noopener noreferrer');
  }

  // In the sitemap and the offline copy, and only the site's own files load.
  expect(await (await request.get('/sitemap-0.xml')).text()).toContain('<loc>https://dataopskit.com/privacy/</loc>');
  const manifest = (await (await request.get('/offline-manifest.json')).json()) as { assets: Array<{ url: string }> };
  expect(manifest.assets.map((a) => a.url)).toContain('/privacy/');
  const audit = classifyRequests({ origin: new URL(baseURL!).origin, requests, allowedPaths: manifest.assets.map((a) => a.url) });
  expect(audit.unexpectedCrossOrigin).toEqual([]);
  expect(audit.unlistedPaths).toEqual([]);
  expect(audit.passed).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])).toEqual([]);
});

test('every key the site stores while in use is one the privacy page names', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto('/privacy/', { waitUntil: 'load' });
  const named = await page.locator('main code').allTextContents();
  // A tool visit (recent tools), a star, the theme and the full-width layout.
  await page.goto('/tools/sql-studio/', { waitUntil: 'load' });
  await page.getByRole('button', { name: 'Star SQL Studio' }).click();
  await expect(page.getByRole('button', { name: 'Star SQL Studio' })).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#theme-toggle').click();
  await page.getByRole('button', { name: 'Full width' }).click();
  await expect(page.getByRole('button', { name: 'Full width' })).toHaveAttribute('aria-pressed', 'true');
  const stored = await page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));
  expect(stored.local.sort()).toEqual(['dataopskit:full-width', 'dataopskit:theme', 'dataopskit:tool-preferences']);
  for (const key of [...stored.local, ...stored.session]) expect(named, key).toContain(key);
});

test('the privacy page opens with no network once the site is saved for offline use', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/', { waitUntil: 'networkidle' });
  await startOfflineCopy(page);
  await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', { timeout: 30_000 });
  // The saved copy's hint is one of the named keys too.
  expect(await page.evaluate(() => localStorage.getItem('dataopskit:offline-release'))).not.toBeNull();
  await context.setOffline(true);
  await page.goto('/privacy/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacy');
  await expect(page.locator('main')).toContainText('dok:handoff');
  await context.close();
});
