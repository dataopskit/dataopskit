import { expect, test } from '@playwright/test';
import { classifyRequests, type RecordedRequest } from '../../packages/core/src/netcheck.ts';
import { startOfflineCopy } from './harness/offline.ts';

interface OfflineManifest {
  assets: Array<{ url: string }>;
}

const SYNTHETIC_SENTINEL_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzZW50aW5lbC11c2VyLTk4NzY1IiwiZXhwIjoxODkzNDU2MDAwfQ.synthetic_sentinel_sig_98765';

test.describe('IDN-01 JWT Inspector — privacy, headers, and offline checks', () => {
  test('only exact allowlisted same-origin assets load and token never leaves or persists', { tag: '@smoke' }, async ({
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

    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });

    // Page template, warning, and shareInput: "never" checks
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('JWT Inspector');
    await expect(page.getByText(/Decoded only — signature is NOT verified/i)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Limits' })).toBeVisible();
    await expect(page.getByText('Your data stays in this browser.')).toBeVisible();
    await expect(page.getByLabel(/Include my input in link/i)).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Open Base64 & URL Encoder \/ Decoder/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /Open IPv4 CIDR Calculator/i })).toHaveCount(0);

    inputStarted = true;

    const textarea = page.getByLabel(/JWT \/ JWS token/i);
    const decodeBtn = page.getByRole('button', { name: 'Decode locally' });

    // 1. Sample run
    await page.getByRole('button', { name: 'Try a sample' }).click();
    await expect(page.locator('[data-field="claims"]')).toContainText('synthetic-user-001');
    // The result says once that nothing was verified, above what it decoded.
    const panel = page.getByRole('region', { name: 'Decoded JWT result' });
    // The other mention is the announcement, which only screen readers get.
    await expect(panel.locator('[data-field="resultStatus"]')).toContainText('signature not verified');
    expect((await panel.innerText()).match(/not verified|unverified/gi)).toHaveLength(2);
    const warning = (await panel.locator('[data-note="SIGNATURE_NOT_VERIFIED"]').boundingBox())!;
    expect(warning.y).toBeLessThan((await panel.locator('[data-field="claims"]').boundingBox())!.y);
    await expect(panel.locator('[data-field="signatureSegment"]')).toHaveText('Present');

    // 2. Sentinel synthetic JWT
    await textarea.fill(SYNTHETIC_SENTINEL_JWT);
    await decodeBtn.click();
    await expect(page.locator('[data-field="claims"]')).toContainText('sentinel-user-98765');
    await expect(page.locator('[data-field="expiry"]')).toHaveText('2030-01-01T00:00:00.000Z');

    // 3. 5-part JWE rejected cleanly
    await textarea.fill('eyJhbGciOiJSU0EtT0FFUCJ9.k.i.c.t');
    await decodeBtn.click();
    await expect(page.getByRole('alert')).toContainText('JWE_NOT_SUPPORTED');

    // Verify token never touched URL hash or browser storage
    const storageCheck = await page.evaluate(() => ({
      hash: window.location.hash,
      local: JSON.stringify(window.localStorage),
      session: JSON.stringify(window.sessionStorage),
      cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    }));

    expect(storageCheck.hash).toBe('');
    expect(storageCheck.local).not.toContain('sentinel-user-98765');
    expect(storageCheck.session).not.toContain('sentinel-user-98765');
    expect(storageCheck.cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);

    const audit = classifyRequests({
      origin,
      requests,
      allowedPaths,
      allowedLazyAssetPaths: [],
      disallowQueryStrings: true,
      inputTokens: ['sentinel-user-98765', 'synthetic_sentinel_sig_98765'],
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
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('JWT Inspector');

    await page.getByLabel(/JWT \/ JWS token/i).fill(SYNTHETIC_SENTINEL_JWT);
    await page.getByRole('button', { name: 'Decode locally' }).click();
    await expect(page.locator('[data-field="claims"]')).toContainText('sentinel-user-98765');

    await context.close();
  });

  test('long numbers are shown and copied as the token writes them, and very deep claims are refused', async ({ page }) => {
    const part = (json: string) => Buffer.from(json).toString('base64url');
    const token = (claims: string) => `${part('{"alg":"HS256"}')}.${part(claims)}.c2ln`;
    // Read what the page copies without the browser's clipboard permission.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => void ((window as unknown as { copied: string }).copied = text) } });
    });
    const copied = () => page.evaluate(() => (window as unknown as { copied: string }).copied);
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const field = page.getByLabel(/JWT \/ JWS token/i);
    const claims = page.locator('[data-field="claims"]');

    await field.fill(token('{"uid":9007199254740993,"big":1e400}'));
    await page.getByRole('button', { name: 'Decode locally' }).click();
    await expect(claims).toContainText('"uid": 9007199254740993');
    await expect(claims).toContainText('"big": 1e400');
    await page.getByRole('button', { name: 'Copy claims JSON' }).click();
    await expect.poll(copied).toBe('{\n  "uid": 9007199254740993,\n  "big": 1e400\n}');
    await page.getByRole('button', { name: 'Copy JSON', exact: true }).click();
    await expect.poll(copied).toContain('    "uid": 9007199254740993,');

    await field.fill(token(`{"a":${'['.repeat(9_500)}${']'.repeat(9_500)}}`));
    await page.getByRole('button', { name: 'Decode locally' }).click();
    await expect(page.getByRole('alert')).toContainText('nested more than 128 levels deep');
    await expect(page.getByRole('alert')).toContainText('NESTING_LIMIT');
  });

  test('a name used twice gives a warning with its path, above the decoded token', async ({ page }) => {
    const part = (json: string) => Buffer.from(json).toString('base64url');
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const panel = page.getByRole('region', { name: 'Decoded JWT result' });
    const repeats = panel.locator('[data-note="REPEATED_NAME"]');
    // The sample is decoded, and repeats nothing.
    await expect(panel.locator('[data-field="claims"]')).toContainText('synthetic-user-001');
    await expect(repeats).toHaveCount(0);

    await page
      .getByLabel(/JWT \/ JWS token/i)
      .fill(`${part('{"alg":"none","alg":"HS256"}')}.${part('{"admin":false,"\\u0061dmin":true,"x":{"sub":"A","sub":"B"}}')}.c2ln`);
    await expect(repeats).toHaveCount(2);
    await expect(repeats.nth(0)).toContainText('header.alg');
    await expect(repeats.nth(1)).toContainText('claims.admin, claims.x.sub');
    const last = (await repeats.nth(1).boundingBox())!;
    expect(last.y + last.height).toBeLessThan((await panel.locator('[data-field="header"]').boundingBox())!.y);

    // A long name wraps inside the warning on a phone.
    await page.setViewportSize({ width: 320, height: 700 });
    const long = 'k'.repeat(200);
    await page.getByLabel(/JWT \/ JWS token/i).fill(`${part('{"alg":"HS256"}')}.${part(`{"${long}":1,"${long}":2}`)}.c2ln`);
    await expect(repeats).toHaveCount(1);
    await expect(repeats).toContainText('claims.kkk');
    expect(await panel.locator('.diagnostic', { has: page.locator('[data-note="REPEATED_NAME"]') }).evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
  });
});
