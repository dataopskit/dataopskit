import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { offlineToggle, openOfflinePanel, startOfflineCopy } from './harness/offline.ts';
import { settleFrames } from './harness/open-tool.ts';

/**
 * The header's offline control (an "Offline" toggle and its panel) across a refresh, its undo, its
 * layout and its keyboard access. Each test gets a fresh context, so no service worker or cache
 * leaks between them.
 */

const READY = '.offline-badge[data-state="ready"]';
// How long a test waits for "Make available offline" to finish: the whole site, about 160 files.
// That takes 2-4 s alone but more under the full suite's parallel load, so never the 5 s default.
const INSTALL_TIMEOUT = 30_000;

interface ControlTrace {
  buttons: string[];
  states: string[];
  progress: string[];
  csp: string[];
}

// Records, during one page load: every visible button label in the offline control, every state it
// takes after the server-rendered 'checking', every progress text, and any CSP violation.
async function traceControl(context: BrowserContext) {
  await context.addInitScript(() => {
    const trace = { buttons: [] as string[], states: [] as string[], progress: [] as string[], csp: [] as string[] };
    (window as unknown as { __offlineTrace: typeof trace }).__offlineTrace = trace;
    document.addEventListener('securitypolicyviolation', (e) => {
      trace.csp.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
    const record = () => {
      const control = document.getElementById('offline-control');
      if (!control) return;
      for (const btn of control.querySelectorAll('button')) {
        if (btn.closest('[hidden]')) continue;
        const label = btn.textContent?.trim() ?? '';
        if (label && !trace.buttons.includes(label)) trace.buttons.push(label);
      }
      const state = control.dataset.offlineState ?? '';
      if (state !== 'checking' && trace.states.at(-1) !== state) trace.states.push(state);
      const progress = control.querySelector('[data-offline-progress-text]')?.textContent ?? '';
      if (progress && trace.progress.at(-1) !== progress) trace.progress.push(progress);
    };
    new MutationObserver(record).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-offline-state', 'hidden'],
    });
  });
}

function readTrace(page: Page): Promise<ControlTrace> {
  return page.evaluate(() => (window as unknown as { __offlineTrace: ControlTrace }).__offlineTrace);
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

async function makeOffline(page: Page) {
  await page.goto('/', { waitUntil: 'networkidle' });
  await startOfflineCopy(page);
  await expect(page.locator(READY)).toHaveText('Ready', { timeout: INSTALL_TIMEOUT });
}

test.describe('Offline control: refresh and remove', () => {
  test('refreshing after Ready shows Ready straight away, online and offline, with no errors', { tag: '@smoke' }, async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await traceControl(context);
    const page = await context.newPage();
    const errors = collectErrors(page);

    await makeOffline(page);

    for (const offline of [false, true]) {
      await context.setOffline(offline);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator(READY), `offline=${offline}`).toHaveText('Ready', { timeout: 10_000 });
      await expect(page.locator('.offline-meta')).toContainText('on disk');
      // Wait for load and the service worker startup check to settle, then confirm the control never flipped.
      await page.waitForLoadState('load');
      await page.evaluate(() => navigator.serviceWorker.ready);
      await settleFrames(page);
      await expect(page.locator(READY)).toHaveText('Ready');
      const trace = await readTrace(page);
      // The toggle only (the panel stays closed), and the control never passes through another state.
      expect(trace.buttons, `offline=${offline}: controls shown during the refresh`).toEqual(['Offline']);
      expect(trace.states, `offline=${offline}: states shown during the refresh`).toEqual(['ready']);
      expect(trace.csp, `offline=${offline}`).toEqual([]);
      expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    }

    expect(errors).toEqual([]);
    await context.close();
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`refreshing after Ready does not shift the header (${colorScheme} theme)`, async ({ browser }) => {
      const context = await browser.newContext({ colorScheme, viewport: { width: 1000, height: 600 } });
      // Sums the layout shifts of anything in the header during each page load.
      await context.addInitScript(() => {
        const w = window as unknown as { __headerShift: number };
        w.__headerShift = 0;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as Array<PerformanceEntry & { value: number; sources?: Array<{ node?: Node }> }>) {
            if (entry.sources?.some((s) => s.node instanceof Element && s.node.closest('header'))) {
              w.__headerShift += entry.value;
            }
          }
        }).observe({ type: 'layout-shift', buffered: true });
      });
      const page = await context.newPage();
      const errors = collectErrors(page);

      // Before any offline copy.
      await page.goto('/tools/column-profiler/', { waitUntil: 'load' });
      await expect(page.locator('#offline-control')).toHaveAttribute('data-offline-state', 'idle');
      await page.evaluate(() => document.fonts.ready);
      await settleFrames(page);
      expect(await page.evaluate(() => (window as unknown as { __headerShift: number }).__headerShift), 'first visit').toBe(0);

      await makeOffline(page);
      for (const offline of [false, true]) {
        await context.setOffline(offline);
        for (const path of ['/', '/tools/column-profiler/']) {
          await page.goto(path, { waitUntil: 'load' });
          await expect(page.locator(READY)).toHaveText('Ready');
          await page.evaluate(async () => {
            await document.fonts.ready;
            await navigator.serviceWorker.ready;
          });
          await settleFrames(page);
          const shift = await page.evaluate(() => (window as unknown as { __headerShift: number }).__headerShift);
          expect(shift, `offline=${offline} ${path}`).toBe(0);
        }
      }

      expect(errors).toEqual([]);
      await context.close();
    });
  }

  test('Remove offline copy unregisters the worker and deletes its caches, keeping preferences', { tag: '@smoke' }, async ({
    browser,
  }) => {
    const context = await browser.newContext({ colorScheme: 'light' });
    await traceControl(context);
    const page = await context.newPage();
    const errors = collectErrors(page);

    await makeOffline(page);
    // A saved preference that removing the offline copy must keep.
    await page.getByRole('button', { name: 'Dark theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    expect(
      (await page.evaluate(() => caches.keys())).some((n) => n.startsWith('dataopskit-offline-')),
    ).toBe(true);

    // Keyboard operable: focus the button and press Enter.
    await openOfflinePanel(page);
    const remove = page.getByRole('button', { name: 'Remove offline copy' });
    await expect(remove).toBeVisible();
    await remove.focus();
    await page.keyboard.press('Enter');

    await expect(page.getByRole('button', { name: 'Make available offline' })).toBeVisible();
    await expect(page.locator(READY)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Remove offline copy' })).toHaveCount(0);

    const after = await page.evaluate(async () => ({
      caches: (await caches.keys()).filter((n) => n.startsWith('dataopskit-')),
      registrations: (await navigator.serviceWorker.getRegistrations()).length,
      theme: window.localStorage.getItem('dataopskit:theme'),
      readyHint: window.localStorage.getItem('dataopskit:offline-release'),
    }));
    expect(after).toEqual({ caches: [], registrations: 0, theme: 'dark', readyHint: null });
    expect((await readTrace(page)).csp).toEqual([]);

    // After a refresh the page is no longer controlled and still offers to make the site available offline.
    await page.reload({ waitUntil: 'networkidle' });
    await openOfflinePanel(page);
    await expect(page.getByRole('button', { name: 'Make available offline' })).toBeVisible();
    await expect(page.locator(READY)).toHaveCount(0);
    expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // And it can be made available offline again from the same tab.
    await page.getByRole('button', { name: 'Make available offline' }).click();
    await expect(page.locator(READY)).toHaveText('Ready', { timeout: INSTALL_TIMEOUT });

    expect((await readTrace(page)).csp).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
  });

  for (const action of ['Remove offline copy', 'Clear preferences and offline copy'] as const) {
    test(`a slow startup check that finishes after ${action} does not bring Ready back`, async ({ browser, browserName }) => {
      test.skip(browserName !== 'chromium', 'Routes for service-worker requests require Chromium.');
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors = collectErrors(page);

      await makeOffline(page);

      // Hold the startup check's live-version fetch until after Remove, as on a slow network.
      let releaseManifest!: () => void;
      const held = new Promise<void>((resolve) => (releaseManifest = resolve));
      let manifestRequested!: () => void;
      const requested = new Promise<void>((resolve) => (manifestRequested = resolve));
      let manifestFinished!: () => void;
      const finished = new Promise<void>((resolve) => (manifestFinished = resolve));
      await context.route('**/offline-manifest.json', async (route) => {
        manifestRequested();
        await held;
        try {
          const response = await route.fetch();
          await route.fulfill({ response });
        } catch {
          // Request may be aborted when the service worker unregisters during Remove.
        } finally {
          manifestFinished();
        }
      });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await requested;
      // The saved hint shows Ready, and Remove, before the check has answered.
      await openOfflinePanel(page);
      await expect(page.getByRole('button', { name: 'Remove offline copy' })).toBeVisible();
      await page.getByRole('button', { name: action }).click();
      await openOfflinePanel(page);
      await expect(page.getByRole('button', { name: 'Make available offline' })).toBeVisible();

      releaseManifest();
      await finished;
      await settleFrames(page);
      await context.unroute('**/offline-manifest.json');

      await expect(page.getByRole('button', { name: 'Make available offline' })).toBeVisible();
      await expect(page.locator(READY)).toHaveCount(0);
      const after = await page.evaluate(async () => ({
        caches: (await caches.keys()).filter((n) => n.startsWith('dataopskit-')),
        registrations: (await navigator.serviceWorker.getRegistrations()).length,
        readyHint: window.localStorage.getItem('dataopskit:offline-release'),
      }));
      expect(after).toEqual({ caches: [], registrations: 0, readyHint: null });

      expect(errors).toEqual([]);
      await context.close();
    });
  }

  for (const action of ['Remove offline copy', 'Clear preferences and offline copy'] as const) {
    test(`${action} cancels a paused install and preserves unrelated storage`, async ({ context, page, browserName }) => {
      test.skip(browserName !== 'chromium', 'Routes for service-worker requests require Chromium.');
      // Unrelated state, set up from a test-only same-origin page without the site's CSP: the site's
      // pages enforce Trusted Types (#115) and register only their own /sw.js through the policy.
      await context.route('**/__e2e__/setup/', (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>setup</title>' }),
      );
      await page.goto('/__e2e__/setup/');
      await page.evaluate(async () => {
        localStorage.setItem('unrelated:preference', 'keep');
        localStorage.setItem('dataopskit:theme', 'dark');
        await caches.open('unrelated-cache');
        await navigator.serviceWorker.register('/sw.js', { scope: '/unrelated/' });
      });
      await context.unroute('**/__e2e__/setup/');
      await page.goto('/');

      // A second tab starts the download. Clear in the first tab must still stop the worker.
      const installer = action === 'Remove offline copy' ? page : await context.newPage();
      if (installer !== page) await installer.goto('/');
      const asset = await pauseInstallAsset(context);
      try {
        await startOfflineCopy(installer);
        await asset.requested;
        await page.getByRole('button', { name: action }).click();
        if (installer !== page) {
          await expect(page.locator('#clear-local-status')).toHaveText('Cleared local preferences and offline cache.');
        }
        await openOfflinePanel(installer);
        await expect(installer.getByRole('button', { name: 'Make available offline' })).toBeEnabled();
        asset.release();
        await asset.finished;
        await installer.reload();
        await openOfflinePanel(installer);
        await expect(installer.getByRole('button', { name: 'Make available offline' })).toBeEnabled();
        expect(await page.evaluate(async () => ({
          keys: await caches.keys(),
          scopes: (await navigator.serviceWorker.getRegistrations()).map((reg) => new URL(reg.scope).pathname),
          theme: localStorage.getItem('dataopskit:theme'),
          unrelated: localStorage.getItem('unrelated:preference'),
        }))).toEqual({
          keys: ['unrelated-cache'],
          scopes: ['/unrelated/'],
          theme: action === 'Remove offline copy' ? 'dark' : null,
          unrelated: 'keep',
        });
      } finally {
        asset.release();
      }
    });
  }

  test('the silence timeout cancels a stalled install before offering retry', async ({ context, page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Routes for service-worker requests require Chromium.');
    await page.clock.install();
    await page.goto('/');
    const asset = await pauseInstallAsset(context);
    try {
      await startOfflineCopy(page);
      await asset.requested;
      // Progress at the start of the download has already armed the silence timer.
      await expect(page.locator('[data-offline-progress-text]')).toContainText('files');
      await page.clock.fastForward(31_000);
      await expect(page.locator('[data-offline-error]')).toHaveText('Service worker timed out.');
      asset.release();
      await asset.finished;
      expect(await page.evaluate(() => caches.keys())).toEqual([]);
    } finally {
      asset.release();
    }
  });

  test('a lost final reply for an already published install reconciles to Ready', async ({ page }) => {
    await page.addInitScript(() => {
      const postMessage = ServiceWorker.prototype.postMessage;
      ServiceWorker.prototype.postMessage = function (message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
        const transfer = Array.isArray(options) ? options : options?.transfer;
        if ((message as { type?: string } | null)?.type !== 'CACHE_ALL' || !(transfer?.[0] instanceof MessagePort)) {
          postMessage.call(this, message, { transfer });
          return;
        }
        const reply = transfer[0];
        const relay = new MessageChannel();
        relay.port1.onmessage = (event) => {
          if (event.data?.type === 'PROGRESS') reply.postMessage(event.data);
          else relay.port1.close();
        };
        postMessage.call(this, message, { transfer: [relay.port2] });
      };
    });
    await page.clock.install();
    await page.goto('/');
    await startOfflineCopy(page);
    // The worker has published the release, so only its final reply is missing.
    await expect.poll(() => page.evaluate(async () =>
      Boolean(await caches.match('/__active_release__', { cacheName: 'dataopskit-active-meta' })),
    ), { timeout: INSTALL_TIMEOUT }).toBe(true);
    await expect(page.locator('[data-offline-progress-text]')).toHaveText(/^(\d+) of \1 files/);
    await page.clock.fastForward(31_000);
    await expect(page.locator(READY)).toHaveText('Ready');
    expect(await page.evaluate(() => localStorage.getItem('dataopskit:offline-release'))).not.toBeNull();
  });

  test('Remove then Make available offline again in the same tab, without a reload, reaches Ready', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = collectErrors(page);

    await makeOffline(page);
    await page.getByRole('button', { name: 'Remove offline copy' }).click();
    const reinstall = page.getByRole('button', { name: 'Make available offline' });
    await expect(reinstall).toBeVisible();
    expect(
      await page.evaluate(async () => (await caches.keys()).filter((n) => n.startsWith('dataopskit-'))),
    ).toEqual([]);

    // No reload: the page is still controlled by the unregistered worker at this point.
    await reinstall.click();
    await expect(page.locator(READY)).toHaveText('Ready', { timeout: INSTALL_TIMEOUT });

    const after = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/');
      return {
        offlineCaches: (await caches.keys()).filter((n) => n.startsWith('dataopskit-offline-')).length,
        hasMeta: await caches.has('dataopskit-active-meta'),
        activeState: reg?.active?.state ?? null,
      };
    });
    expect(after).toEqual({ offlineCaches: 1, hasMeta: true, activeState: 'activated' });

    expect(errors).toEqual([]);
    await context.close();
  });

  test('the toggle, panel text and buttons read clearly in light and dark themes', async ({ browser }) => {
    for (const colorScheme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ colorScheme });
      const page = await context.newPage();
      await makeOffline(page);
      const pairs = await page.evaluate(() => {
        const bg = (el: Element | null) => {
          for (let n = el; n; n = n.parentElement) {
            const c = getComputedStyle(n).backgroundColor;
            if (c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
          }
          return 'rgb(255, 255, 255)';
        };
        const header = document.querySelector('header')!;
        const out: Record<string, [string, string]> = {};
        const toggle = document.getElementById('offline-toggle')!;
        out.toggle = [getComputedStyle(toggle).color, getComputedStyle(header).backgroundColor];
        for (const sel of ['.offline-badge', '.offline-explain', '.offline-meta', '[data-offline-action="remove"]']) {
          const el = document.querySelector(sel)!;
          out[sel] = [getComputedStyle(el).color, bg(el)];
        }
        return out;
      });
      for (const [name, [color, background]] of Object.entries(pairs)) {
        expect(contrastRatio(color, background), `${colorScheme} ${name}`).toBeGreaterThanOrEqual(4.5);
      }
      await context.close();
    }
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`the header is one row at 375, 800 and 1280 px, and the open panel fits (${colorScheme})`, async ({
      browser,
    }) => {
      for (const width of [375, 800, 1280]) {
        const context = await browser.newContext({ colorScheme, viewport: { width, height: 800 } });
        const page = await context.newPage();
        for (const path of ['/', '/tools/column-profiler/']) {
          await page.goto(path, { waitUntil: 'load' });
          const layout = await page.evaluate(() => {
            const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
            const rows = ['.brand', '.header-nav', '#quick-open-toggle', '#offline-toggle', '#theme-toggle'].map((sel) => {
              const r = box(sel);
              return { sel, mid: r.top + r.height / 2, visible: r.width > 0 };
            });
            return {
              rows,
              headerHeight: box('.site-header').height,
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
            };
          });
          const mids = layout.rows.filter((r) => r.visible).map((r) => r.mid);
          expect(Math.max(...mids) - Math.min(...mids), `${width}px ${path} header rows`).toBeLessThan(4);
          expect(layout.headerHeight, `${width}px ${path} header height`).toBeLessThanOrEqual(64);
          expect(layout.scrollWidth, `${width}px ${path} horizontal scroll`).toBeLessThanOrEqual(layout.clientWidth);
        }

        await openOfflinePanel(page);
        const panel = await page.locator('#offline-panel').boundingBox();
        expect(panel, `${width}px panel`).not.toBeNull();
        expect(panel!.x, `${width}px panel left`).toBeGreaterThanOrEqual(0);
        expect(panel!.x + panel!.width, `${width}px panel right`).toBeLessThanOrEqual(width);
        // Both theme buttons keep their accessible names, icon or not.
        await expect(page.getByRole('button', { name: colorScheme === 'dark' ? 'Light theme' : 'Dark theme' })).toBeVisible();
        await context.close();
      }
    });
  }

  test('the toggle is a keyboard disclosure: Enter opens, Escape closes and returns focus, a click outside closes', async ({
    page,
    browserName,
  }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    const toggle = offlineToggle(page);
    const panel = page.locator('#offline-panel');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAttribute('aria-controls', 'offline-panel');
    await expect(toggle).toHaveAccessibleDescription('Not available offline');
    await expect(panel).toBeHidden();

    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(panel).toBeVisible();
    // The size shows before anyone opts in.
    await expect(page.locator('.offline-meta')).toHaveText(/^About \d+\.\d MB download · \d+\.\d MB on disk$/);

    // WebKit's Tab skips buttons unless Option is held, as in Safari.
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(page.getByRole('button', { name: 'Make available offline' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();

    await page.keyboard.press('Space');
    await expect(panel).toBeVisible();
    await page.locator('main h1').click();
    await expect(panel).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  test('caching shows progress by file count and size, then Ready and an announcement', async ({ browser }) => {
    const context = await browser.newContext();
    await traceControl(context);
    const page = await context.newPage();
    const errors = collectErrors(page);

    await makeOffline(page);
    const trace = await readTrace(page);
    expect(trace.states).toContain('caching');
    expect(trace.states.at(-1)).toBe('ready');
    const counted = trace.progress.filter((t) => /^\d+ of \d+ files · /.test(t));
    expect(counted.length, trace.progress.join(' | ')).toBeGreaterThan(2);
    expect(counted.at(-1)).toMatch(/^(\d+) of \1 files/);
    await expect(page.locator('[data-offline-announce]')).toHaveText('Ready. This site now works offline.');
    await expect(offlineToggle(page)).toHaveAccessibleDescription('Available offline');
    expect(trace.csp).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
  });
});

async function pauseInstallAsset(context: BrowserContext) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let markRequested!: () => void;
  const requested = new Promise<void>((resolve) => (markRequested = resolve));
  let markFinished!: () => void;
  const finished = new Promise<void>((resolve) => (markFinished = resolve));
  await context.route('**/THIRD-PARTY-NOTICES.txt', async (route) => {
    markRequested();
    try {
      await held;
      await route.continue();
    } catch {
      // The worker can abort the request while the route is held.
    } finally {
      markFinished();
    }
  });
  return { requested, release, finished };
}

function contrastRatio(a: string, b: string): number {
  const lum = (css: string) => {
    const [r = 0, g = 0, bl = 0] = (css.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => {
      const c = Number(v) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const la = lum(a);
  const lb = lum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test.describe('Offline control: storage (#172)', () => {
  test('asks to keep storage, and refuses a save that will not fit before downloading anything', async ({ context, page }) => {
    // A browser offering this site only 10 MB, and a record of persist() calls.
    await context.addInitScript(() => {
      const calls = { persist: 0 };
      (window as unknown as { __storageCalls: typeof calls }).__storageCalls = calls;
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: {
          estimate: () => Promise.resolve({ quota: 10_000_000, usage: 1_000_000 }),
          persist: () => {
            calls.persist += 1;
            return Promise.resolve(false);
          },
          persisted: () => Promise.resolve(false),
        },
      });
    });
    const engineRequests: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/duckdb/')) engineRequests.push(r.url());
    });
    await page.goto('/', { waitUntil: 'networkidle' });
    await openOfflinePanel(page);
    await expect(page.locator('[data-offline-size]')).toContainText('download');
    await page.getByRole('button', { name: 'Make available offline' }).click();

    const error = page.locator('[data-offline-error]');
    await expect(error).toContainText('Not enough storage');
    await expect(error).toContainText('about 9.0 MB');
    await expect(page.getByRole('button', { name: 'Make available offline' })).toBeEnabled();
    expect(await page.evaluate(() => (window as unknown as { __storageCalls: { persist: number } }).__storageCalls.persist)).toBe(1);
    expect(await page.evaluate(async () => (await caches.keys()).filter((n) => n.startsWith('dataopskit-offline-')))).toEqual([]);
    expect(engineRequests).toEqual([]);
  });
});
