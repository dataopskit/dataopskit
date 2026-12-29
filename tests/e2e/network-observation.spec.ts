/**
 * Strengthened network observation checks:
 * 1. Proves the observer detects immediate, delayed, navigation-time (pagehide/sendBeacon), and
 *    CSP-blocked synthetic attempts (distinguishing blocked attempts from sent requests).
 * 2. Audits the seven sample journeys that previously ran without a network audit
 *    (DAT-05, DAT-07, DAT-12, DAT-18, DAT-19, ORC-11, SWE-01).
 * 3. Runs final strengthened privacy checks (including delayed and navigation-time observation)
 *    for NET-03, OBS-03, and IDN-01.
 */
import { expect, test, type APIRequestContext } from '@playwright/test';
import { classifyRequests } from '../../packages/core/src/netcheck.ts';
import { cspBlockedRequests, cspViolations, expectCleanNetwork, flushNetworkObservation, watch } from './data-studio.ts';
import { settleFrames } from './harness/open-tool.ts';

async function manifestPaths(request: APIRequestContext): Promise<string[]> {
  const manifest = (await (await request.get('/offline-manifest.json')).json()) as { assets: Array<{ url: string }> };
  return manifest.assets.map((a) => a.url);
}

test.describe('Network observer detection proofs (synthetic local attempts)', () => {
  test('detects immediate, delayed (250 ms), navigation-time (pagehide), and CSP-blocked attempts', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const origin = new URL(baseURL!).origin;
    const paths = await manifestPaths(request);
    const lazy = paths.filter((p) => p.startsWith('/duckdb/') || p.startsWith('/_astro/'));

    // 1. Immediate synthetic same-origin attempt
    {
      const w = await watch(page, context);
      await page.goto('/tools/base64-url-encoder/', { waitUntil: 'networkidle' });
      w.inputStarted();
      await page.evaluate(() => fetch('/_dok-probe?q=SYNTHETIC_IMMEDIATE_124').catch(() => {}));
      const audit = classifyRequests({
        origin,
        requests: w.requests,
        failed: w.failed,
        allowedPaths: paths,
        allowedLazyAssetPaths: lazy,
        disallowQueryStrings: true,
        inputTokens: ['SYNTHETIC_IMMEDIATE_124'],
      });
      expect(audit.passed).toBe(false);
      expect(audit.inputDerivedUrls.some((r) => r.url.includes('SYNTHETIC_IMMEDIATE_124'))).toBe(true);
      expect(audit.sentRequests.some((r) => r.url.includes('SYNTHETIC_IMMEDIATE_124'))).toBe(true);
      expect(audit.blockedAttempts).toEqual([]);
    }

    // 2. Delayed synthetic attempt (250 ms): settleFrames alone misses it; flushNetworkObservation catches it.
    {
      const w = await watch(page, context);
      await page.goto('/tools/base64-url-encoder/', { waitUntil: 'networkidle' });
      w.inputStarted();
      await page.evaluate(() => {
        window.setTimeout(() => {
          void fetch('/_dok-probe?q=SYNTHETIC_DELAYED_124').catch(() => {});
        }, 250);
      });
      await settleFrames(page);
      expect(w.requests.some((r) => r.url.includes('SYNTHETIC_DELAYED_124'))).toBe(false);

      await flushNetworkObservation(page, { delayMs: 400, navigate: false });
      const audit = classifyRequests({
        origin,
        requests: w.requests,
        failed: w.failed,
        allowedPaths: paths,
        allowedLazyAssetPaths: lazy,
        disallowQueryStrings: true,
        inputTokens: ['SYNTHETIC_DELAYED_124'],
      });
      expect(audit.passed).toBe(false);
      expect(audit.inputDerivedUrls.some((r) => r.url.includes('SYNTHETIC_DELAYED_124'))).toBe(true);
      expect(audit.sentRequests.some((r) => r.url.includes('SYNTHETIC_DELAYED_124'))).toBe(true);
    }

    // 3. Navigation-time synthetic attempt (pagehide + navigator.sendBeacon)
    {
      const w = await watch(page, context);
      await page.goto('/tools/base64-url-encoder/', { waitUntil: 'networkidle' });
      w.inputStarted();
      await page.evaluate(() => {
        window.addEventListener('pagehide', () => {
          navigator.sendBeacon('/_dok-probe?q=SYNTHETIC_UNLOAD_124', 'synthetic-body');
        });
      });
      // Still quiet before navigation.
      expect(w.requests.some((r) => r.url.includes('SYNTHETIC_UNLOAD_124'))).toBe(false);

      await flushNetworkObservation(page, { delayMs: 50, navigate: true });
      const audit = classifyRequests({
        origin,
        requests: w.requests,
        failed: w.failed,
        allowedPaths: paths,
        allowedLazyAssetPaths: lazy,
        disallowQueryStrings: true,
        inputTokens: ['SYNTHETIC_UNLOAD_124'],
      });
      expect(audit.passed).toBe(false);
      expect(audit.nonGetRequests.some((r) => r.url.includes('SYNTHETIC_UNLOAD_124'))).toBe(true);
      expect(audit.inputDerivedUrls.some((r) => r.url.includes('SYNTHETIC_UNLOAD_124'))).toBe(true);
    }

    // 4. CSP-blocked cross-origin attempt: distinguished as blockedAttempts, not sentRequests.
    // Chrome blocks connect-src before requestfailed fires and reports blockedURI via securitypolicyviolation.
    {
      const w = await watch(page, context);
      await page.goto('/tools/base64-url-encoder/', { waitUntil: 'networkidle' });
      w.inputStarted();
      await page.evaluate(() => fetch('https://blocked.invalid/?q=SYNTHETIC_BLOCKED_124').catch(() => {}));
      await expect
        .poll(async () => [...w.failed, ...(await cspBlockedRequests(page))].some((f) => f.url.includes('blocked.invalid')))
        .toBe(true);
      const allFailed = [...w.failed, ...(await cspBlockedRequests(page))];
      const audit = classifyRequests({
        origin,
        requests: w.requests,
        failed: allFailed,
        allowedPaths: paths,
        allowedLazyAssetPaths: lazy,
        disallowQueryStrings: true,
        inputTokens: ['SYNTHETIC_BLOCKED_124'],
      });
      expect(audit.passed).toBe(false);
      expect(audit.blockedAttempts.some((f) => f.url.includes('blocked.invalid'))).toBe(true);
      expect(audit.sentRequests.some((r) => r.url.includes('blocked.invalid'))).toBe(false);
    }
  });
});

test.describe('Sample journey network audits (DAT-05, DAT-07, DAT-12, DAT-18, DAT-19, ORC-11, SWE-01)', () => {
  const SAMPLE_JOURNEYS = [
    {
      id: 'DAT-05',
      path: '/tools/json-flattener/',
      button: 'Try a sample',
      ready: (page: import('@playwright/test').Page) => expect(page.getByRole('button', { name: 'Download CSV', exact: true })).toBeEnabled(),
    },
    {
      id: 'DAT-07',
      path: '/tools/data-diff/',
      button: 'Try a sample',
      ready: (page: import('@playwright/test').Page) =>
        expect(page.getByRole('button', { name: 'Copy summary as Markdown', exact: true })).toBeVisible({ timeout: 20_000 }),
    },
    {
      id: 'DAT-12',
      path: '/tools/data-quality-rule-generator/',
      button: 'Try a CSV sample',
      ready: (page: import('@playwright/test').Page) => expect(page.locator('.studio-status')).toContainText('orders.csv', { timeout: 20_000 }),
    },
    {
      id: 'DAT-18',
      path: '/tools/join-checker/',
      button: 'Try a sample',
      ready: (page: import('@playwright/test').Page) => expect(page.locator('[data-kpi="cardinality"]')).toContainText('N:M', { timeout: 30_000 }),
    },
    {
      id: 'DAT-19',
      path: '/tools/csv-file-load-doctor/',
      button: 'Try a sample',
      ready: (page: import('@playwright/test').Page) => expect(page.locator('[data-field="encoding"]')).toHaveText('Windows-1252 (Latin-1)', { timeout: 15_000 }),
    },
    {
      id: 'ORC-11',
      path: '/tools/dbt-artifact-analyzer/',
      button: 'Try a sample',
      ready: (page: import('@playwright/test').Page) => expect(page.locator('[data-field="manifest-file"]')).toContainText('sample', { timeout: 15_000 }),
    },
    {
      id: 'SWE-01',
      path: '/tools/base64-url-encoder/',
      button: 'Try a sample',
      ready: (page: import('@playwright/test').Page) => expect(page.getByRole('button', { name: 'Copy output', exact: true })).toBeEnabled(),
    },
  ] as const;

  for (const tool of SAMPLE_JOURNEYS) {
    test(`${tool.id} sample journey makes no unexpected, delayed, blocked, or navigation-time requests`, async ({
      page,
      context,
      request,
      baseURL,
    }) => {
      const w = await watch(page, context);
      await page.goto(tool.path, { waitUntil: 'networkidle' });
      w.inputStarted();
      await page.getByRole('button', { name: tool.button, exact: true }).click();
      await tool.ready(page);
      expect(await cspViolations(page)).toEqual([]);
      expect(w.consoleErrors).toEqual([]);
      await flushNetworkObservation(page, { delayMs: 350, navigate: true });
      await expectCleanNetwork(request, baseURL, w, []);
    });
  }
});

test.describe('Final strengthened privacy verification for NET-03, OBS-03, and IDN-01', () => {
  test('NET-03 mode switches and opt-in link copy emit no delayed, blocked, or navigation-time requests', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => {} },
      });
    });
    await page.goto('/tools/cidr-overlap-subnet-planner/', { waitUntil: 'networkidle' });
    w.inputStarted();

    await page.getByLabel('CIDR list', { exact: true }).fill('10.11.0.0/16 MARKER_NET03_LIST');
    await page.getByLabel('Task', { exact: true }).selectOption('split');
    await page.getByLabel('Block to split', { exact: true }).fill('10.22.0.0/16');
    await page.getByLabel('Hosts per subnet', { exact: true }).fill('MARKER_NET03_HOSTS 500');
    await page.getByLabel('Include my input in link', { exact: true }).check();
    await page.getByRole('button', { name: 'Copy share link', exact: true }).click();

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await flushNetworkObservation(page, { delayMs: 350, navigate: true });
    await expectCleanNetwork(request, baseURL, w, ['MARKER_NET03_LIST', 'MARKER_NET03_HOSTS', '10.22.0.0']);
  });

  test('OBS-03 custom-to-preset switch and opt-in link copy emit no delayed, blocked, or navigation-time requests', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => {} },
      });
    });
    await page.goto('/tools/slo-error-budget-calculator/', { waitUntil: 'networkidle' });
    w.inputStarted();

    await page.getByLabel('Compliance window').selectOption('custom');
    await page.getByLabel('Custom days').fill('2718');
    await page.getByLabel('Compliance window').selectOption('30d');
    await page.getByLabel('Include inputs in link', { exact: true }).check();
    await page.getByRole('button', { name: 'Copy share link', exact: true }).click();

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await flushNetworkObservation(page, { delayMs: 350, navigate: true });
    await expectCleanNetwork(request, baseURL, w, ['2718']);
  });

  test('IDN-01 decode, replace, final Clear, and Undo emit no delayed, blocked, or navigation-time requests', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const TOKEN =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzZW50aW5lbC11c2VyLTk4NzY1IiwiZXhwIjoxODkzNDU2MDAwfQ.synthetic_sentinel_sig_98765';
    const w = await watch(page, context);
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    w.inputStarted();

    const textarea = page.getByLabel(/JWT \/ JWS token/i);
    await textarea.fill(TOKEN);
    await page.getByRole('button', { name: 'Decode', exact: true }).click();
    await expect(page.locator('[data-field="claims"]')).toContainText('sentinel-user-98765');
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(textarea).toHaveValue('');
    await textarea.click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(textarea).toHaveValue('');

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await flushNetworkObservation(page, { delayMs: 350, navigate: true });
    await expectCleanNetwork(request, baseURL, w, [
      TOKEN,
      'eyJzdWIiOiJzZW50aW5lbC11c2VyLTk4NzY1IiwiZXhwIjoxODkzNDU2MDAwfQ',
      'synthetic_sentinel_sig_98765',
      'sentinel-user-98765',
    ]);
  });
});
