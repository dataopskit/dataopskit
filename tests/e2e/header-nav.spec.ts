/**
 * The header's navigation (#94): Tools, What's new, SQL Crack ↗ and GitHub ↗, one row at every
 * width. As the window narrows the links drop out one at a time (SQL Crack below 908 px, GitHub
 * below 800, What's new below 716, Tools below 441) and the buttons go compact at 640, so nothing
 * wraps or overlaps. The footer keeps every link.
 */
import { expect, test, type Page } from '@playwright/test';

const NAV = ['Tools', 'What’s new', 'SQL Crack', 'GitHub'];

/** Visible header links, in order, by accessible name. */
async function shownLinks(page: Page) {
  return page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('link')
    .evaluateAll((links) =>
      links.filter((a) => a.getBoundingClientRect().width > 0).map((a) => (a as HTMLAnchorElement).innerText.replace('↗', '').trim()),
    );
}

/** Whether the header's items sit on one row, without overlaps or sideways page scrolling. */
async function headerLayout(page: Page) {
  return page.evaluate(() => {
    const boxes = ['.brand', '.header-nav a', '#quick-open-toggle', '#offline-toggle', '#theme-toggle']
      .flatMap((sel) => [...document.querySelectorAll(sel)])
      .map((el) => el.getBoundingClientRect())
      .filter((b) => b.width > 0);
    const mids = boxes.map((b) => b.top + b.height / 2);
    let overlap = false;
    for (let i = 1; i < boxes.length; i++) if (boxes[i]!.left < boxes[i - 1]!.right - 0.5) overlap = true;
    return {
      spread: Math.max(...mids) - Math.min(...mids),
      overlap,
      height: document.querySelector('.site-header')!.getBoundingClientRect().height,
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
}

// Every breakpoint and the pixel either side of it, plus a sweep between them.
const WIDTHS = [
  ...new Set([
    320, 359, 360, 375, 390, 440, 441, 560, 561, 640, 641, 715, 716, 768, 799, 800, 907, 908, 1024, 1366, 1440,
    ...Array.from({ length: Math.floor((1440 - 320) / 16) + 1 }, (_, i) => 320 + i * 16),
  ]),
].sort((a, b) => a - b);

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the header is one row with no overlap at every width from 320 to 1440 px (${colorScheme})`, async ({ browser }) => {
    const context = await browser.newContext({ colorScheme, viewport: { width: 1440, height: 800 } });
    const page = await context.newPage();
    for (const path of ['/', '/tools/column-profiler/']) {
      await page.goto(path, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        const layout = await headerLayout(page);
        expect(layout.spread, `${path} at ${width} px: one row`).toBeLessThan(4);
        expect(layout.overlap, `${path} at ${width} px: no overlap`).toBe(false);
        expect(layout.height, `${path} at ${width} px: header height`).toBeLessThanOrEqual(64);
        expect(layout.sideways, `${path} at ${width} px: no sideways scroll`).toBe(false);
      }
    }
    await context.close();
  });
}

test('the links drop out one at a time as the window narrows, and the footer keeps them all', async ({ page }) => {
  await page.goto('/', { waitUntil: 'load' });
  const expected: [number, string[]][] = [
    [1440, NAV],
    [908, NAV],
    [907, ['Tools', 'What’s new', 'GitHub']],
    [800, ['Tools', 'What’s new', 'GitHub']],
    [799, ['Tools', 'What’s new']],
    [716, ['Tools', 'What’s new']],
    [715, ['Tools']],
    [441, ['Tools']],
    [440, []],
  ];
  for (const [width, links] of expected) {
    await page.setViewportSize({ width, height: 800 });
    expect(await shownLinks(page), `${width} px`).toEqual(links);
  }
  const footer = page.getByRole('contentinfo');
  for (const name of ['What’s new', 'SQL Crack', 'Source (MIT)']) await expect(footer.getByRole('link', { name, exact: true })).toBeVisible();
  // At 320 px the brand shows only its mark, and is still named for screen readers.
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(page.getByRole('link', { name: 'DataOpsKit', exact: true })).toBeVisible();
});

test('the link for the current page is marked, and external links say so without changing their names @smoke', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const nav = page.getByRole('navigation', { name: 'Primary' });

  await page.goto('/', { waitUntil: 'load' });
  await expect(nav.getByRole('link', { name: 'Tools', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: 'What’s new', exact: true })).not.toHaveAttribute('aria-current');

  await nav.getByRole('link', { name: 'What’s new', exact: true }).click();
  await expect(page).toHaveURL(/\/changelog\/$/);
  await expect(nav.getByRole('link', { name: 'What’s new', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: 'Tools', exact: true })).not.toHaveAttribute('aria-current');

  // A tool page is not the catalog itself: nothing is marked.
  await page.goto('/tools/json-formatter/', { waitUntil: 'load' });
  await expect(nav.locator('[aria-current]')).toHaveCount(0);

  for (const [name, href] of [
    ['SQL Crack', 'https://sqlcrack.com/'],
    ['GitHub', /^https:\/\/github\.com\//],
  ] as const) {
    const link = nav.getByRole('link', { name, exact: true });
    await expect(link).toHaveAttribute('href', href);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(link.locator('.nav-external')).toHaveText('↗');
    await expect(link.locator('.nav-external')).toHaveAttribute('aria-hidden', 'true');
  }
});

test('the header links are reachable by keyboard, in order, with a visible focus ring', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/changelog/', { waitUntil: 'load' });
  // macOS WebKit requires Option+Tab (Alt+Tab) to move focus to links and buttons unless Full Keyboard Access is enabled.
  const tab = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  await page.getByRole('link', { name: 'DataOpsKit', exact: true }).focus();
  for (const name of NAV) {
    await page.keyboard.press(tab);
    const focused = page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name, exact: true });
    await expect(focused).toBeFocused();
    expect(await focused.evaluate((el) => getComputedStyle(el).outlineStyle), name).not.toBe('none');
  }
  await page.keyboard.press(tab);
  await expect(page.getByRole('button', { name: 'Search tools' })).toBeFocused();
});
