import { test, expect, type Locator } from '@playwright/test';
import { buildSync } from 'esbuild';
import { SECURITY_HEADERS } from '../../apps/site/worker/security-headers.js';

test.beforeEach(async ({ page }) => {
  const js = buildSync({
    entryPoints: ['tests/e2e/harness/file-picker.tsx'], bundle: true, write: false,
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0]!.text;
  await page.route('**/picker.js', route => route.fulfill({ contentType: 'text/javascript', body: js }));
  await page.route('**/picker.css', route => route.fulfill({ path: 'apps/site/src/styles/global.css' }));
  await page.route('**/fonts/*.woff2', route => route.fulfill({ path: 'apps/site/src' + new URL(route.request().url()).pathname }));
  await page.route('**/picker-test', route => route.fulfill({
    headers: SECURITY_HEADERS, contentType: 'text/html',
    body: '<!doctype html><link rel="stylesheet" href="/picker.css"><main id="root"></main><script src="/picker.js"></script>',
  }));
  await page.goto('/picker-test', { waitUntil: 'networkidle' });
});

async function drop(zone: Locator, names: string[], directory = false) {
  await zone.evaluate((el, { names, directory }) => {
    const dataTransfer = new DataTransfer();
    for (const name of names) dataTransfer.items.add(new File(['abc'], name));
    // Chromium can return a different item wrapper on each access. Supply
    // stable synthetic directory entries, keeping native files for ordinary drops.
    if (directory) Object.defineProperty(dataTransfer, 'items', {
      value: names.map(name => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, fullPath: '/' + name }) })),
    });
    el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  }, { names, directory });
}

test('keyboard, same-file retry, drop, rejection and long private names', async ({ page, browserName }) => {
  const zone = page.getByRole('group', { name: 'single', exact: true });
  const status = zone.getByRole('status');
  const requests: string[] = [];
  page.on('request', r => requests.push(r.url()));
  const name = 'PRIVATE_' + 'x'.repeat(100) + '.csv';
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(zone.getByRole('button')).toBeFocused();
  for (const key of ['Enter', 'Space']) {
    // Pressed on the button, not with page.keyboard: see home-drop.spec.ts.
    const waiting = page.waitForEvent('filechooser');
    await zone.getByRole('button').press(key);
    await (await waiting).setFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('x') });
    await expect(status).toHaveText(name + ' · 1 byte');
  }
  await expect(page.locator('section').first()).toHaveAttribute('data-count', '2');
  await page.setViewportSize({ width: 320, height: 812 });
  for (const mode of ['light', 'dark', 'forced'] as const) {
    await page.emulateMedia({ colorScheme: mode === 'dark' ? 'dark' : 'light', forcedColors: mode === 'forced' ? 'active' : 'none' });
    await expect(status).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  }
  await drop(zone, ['new.csv']);
  await expect(status).toHaveText('new.csv · 3 bytes');
  await expect(page.locator('section').first()).toHaveAttribute('data-count', '3');
  await drop(zone, ['bad.csv', 'other.csv']);
  await expect(page.getByRole('alert').first()).toContainText('one file');
  await expect(status).toHaveText('new.csv · 3 bytes');
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => [location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join(''))).not.toContain('PRIVATE_');
});

test('multiple files, folder picker, folder roots and files-only drops', async ({ page }) => {
  const group = (name: string) => page.getByRole('group', { name, exact: true });
  await drop(group('multiple'), ['a', 'b']);
  await expect(group('multiple').getByRole('status')).toHaveText('2 files · 6 bytes');
  await drop(group('folder'), ['manifest.csv']);
  await expect(page.getByRole('alert').nth(2)).toContainText('Drop a folder');
  await drop(group('folder'), ['orders'], true);
  await expect(page.getByRole('alert').nth(2)).toHaveText('/orders');
  const both = group('files-and-folder');
  await drop(both, ['orders'], true);
  await expect(page.getByRole('alert').last()).toContainText('use Choose folder');
  const waiting = page.waitForEvent('filechooser');
  await both.getByRole('button', { name: /Choose folder/ }).click();
  await (await waiting).setFiles('packages/tools/DAT-23');
  await expect(both.getByRole('status')).toContainText('files ·');
  await drop(both, ['a', 'b']);
  await expect(both.getByRole('status')).toHaveText('2 files · 6 bytes');
});
