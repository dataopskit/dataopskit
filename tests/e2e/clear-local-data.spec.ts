/** "Clear preferences and offline copy" in the footer: what it removes, and what it says when part of it fails. */
import { expect, test, type Page } from '@playwright/test';

const clear = (page: Page) => page.getByRole('button', { name: 'Clear preferences and offline copy' }).click();
const status = (page: Page) => page.locator('#clear-local-status');
const NEXT = 'Try again, or clear this site’s data in your browser’s settings.';

async function saveEverything(page: Page) {
  await page.evaluate(() => {
    localStorage.setItem('dataopskit:theme', 'dark');
    localStorage.setItem('unrelated', 'keep');
    sessionStorage.setItem('dok:handoff', '{}');
    sessionStorage.setItem('unrelated', 'keep');
  });
}
const stored = (page: Page) => page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));

test('clears what the site stored in both storages, and nothing else', { tag: '@smoke' }, async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  await saveEverything(page);
  const btn = page.getByRole('button', { name: 'Clear preferences and offline copy' });
  await btn.focus();
  await page.keyboard.press('Enter');
  await expect(status(page)).toHaveText('Cleared local preferences and offline cache.');
  await expect(btn).toBeFocused();
  await expect(btn).not.toHaveAttribute('aria-disabled');
  expect(await stored(page)).toEqual({ local: ['unrelated'], session: ['unrelated'] });
});

test('clearing preferences reverts the active theme to the system default without reloading', { tag: '@smoke' }, async ({ page }) => {
  for (const scheme of ['light', 'dark'] as const) {
    const toggled = scheme === 'dark' ? 'light' : 'dark';
    const defaultLabel = scheme === 'dark' ? 'Light theme' : 'Dark theme';
    const toggledLabel = scheme === 'dark' ? 'Dark theme' : 'Light theme';

    await page.emulateMedia({ colorScheme: scheme });
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await expect(page.locator('#theme-toggle')).toHaveAccessibleName(defaultLabel);

    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', toggled);
    await expect(page.locator('#theme-toggle')).toHaveAccessibleName(toggledLabel);

    await clear(page);
    await expect(status(page)).toHaveText('Cleared local preferences and offline cache.');
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await expect(page.locator('#theme-toggle')).toHaveAccessibleName(defaultLabel);
  }
});

test('an offline copy that will not go is named, and the rest is still cleared', async ({ page }) => {
  await page.addInitScript(() => {
    CacheStorage.prototype.keys = () => Promise.reject(new Error('simulated failure'));
  });
  await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Star SQL Studio' }).click();
  await expect(page.getByRole('button', { name: 'Star SQL Studio' })).toHaveAttribute('aria-pressed', 'true');
  await saveEverything(page);
  await clear(page);
  await expect(status(page)).toHaveText(`Could not clear the offline copy. Everything else was cleared. ${NEXT}`);
  expect(await stored(page)).toEqual({ local: ['unrelated'], session: ['unrelated'] });
  // The controls follow what was cleared, and the offline control doesn't stay on "Removing…".
  await expect(page.getByRole('button', { name: 'Star SQL Studio' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#offline-control')).not.toHaveAttribute('data-offline-state', 'removing');
  await expect(page.getByRole('button', { name: 'Clear preferences and offline copy' })).toBeEnabled();
});

test('says so when the browser blocks storage, and the page still works', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    for (const name of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(window, name, {
        get() {
          throw new DOMException('Access is denied for this document.', 'SecurityError');
        },
      });
    }
  });
  await page.goto('/tools/unix-epoch-converter/', { waitUntil: 'networkidle' });
  await clear(page);
  await expect(status(page)).toHaveText(
    `Could not clear your preferences or a value waiting to open in another tool. Everything else was cleared. ${NEXT}`,
  );
  // On its own line under the footer's text, at any width.
  for (const width of [320, 1366]) {
    await page.setViewportSize({ width, height: 800 });
    const byline = (await page.locator('.footer-byline').boundingBox())!;
    const message = (await status(page).boundingBox())!;
    expect(message.y, `${width}px`).toBeGreaterThanOrEqual(byline.y + byline.height - 2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px`).toBe(true);
  }
  expect(errors).toEqual([]);
});

test('Home and a tool page log no error in Chrome, its own messages included', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Reads the log through the Chrome debugger.');
  // Messages about the response headers come from the browser, not the page, so page.on('console') misses some.
  const logged: string[] = [];
  // Chrome on Linux doesn't know this feature, which the header denies on purpose for the browsers that do.
  const knownOnLinux = "Error with Permissions-Policy header: Unrecognized feature: 'bluetooth'.";
  const session = await page.context().newCDPSession(page);
  session.on('Log.entryAdded', ({ entry }) => {
    if (process.platform === 'linux' && entry.source === 'security' && entry.text === knownOnLinux) return;
    if (entry.level === 'error' || entry.level === 'warning') logged.push(`${entry.source}: ${entry.text}`);
  });
  await session.send('Log.enable');
  page.on('console', (message) => {
    if (message.type() === 'error') logged.push(message.text());
  });
  for (const path of ['/', '/tools/sql-studio/']) await page.goto(path, { waitUntil: 'networkidle' });
  expect(logged).toEqual([]);
});
