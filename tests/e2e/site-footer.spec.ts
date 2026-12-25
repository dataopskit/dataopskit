/**
 * The footer on every page: the byline, links to About, Privacy, What's new, Third-party notices,
 * the source and SQL Crack, and "Clear preferences and offline copy". It wraps at 320 px without
 * sideways scrolling, keeps touch targets of 32 px or more, and reads in order by keyboard.
 */
import { expect, test, type Page } from '@playwright/test';

const REPO = 'https://github.com/dataopskit/dataopskit';
const LINKS: Array<[name: string, href: string]> = [
  ['About', '/about/'],
  ['Privacy', '/privacy/'],
  ['What’s new', '/changelog/'],
  ['Third-party notices', '/notices/'],
  ['Source (MIT)', REPO],
  ['SQL Crack', 'https://sqlcrack.com/'],
];
const EXTERNAL = new Set(['Source (MIT)', 'SQL Crack']);
// One of each page type: home, tool, category hub, the site's own pages, the offline page and a 404.
const PAGES = ['/', '/tools/jwt-inspector/', '/categories/networking/', '/about/', '/privacy/', '/changelog/', '/notices/', '/offline/', '/no-such-page/'];

const footerNav = (page: Page) => page.getByRole('contentinfo').getByRole('navigation', { name: 'Footer' });

/** The footer links as [visible name, href], without the decorative ↗. */
const footerLinks = (page: Page) =>
  footerNav(page)
    .getByRole('link')
    .evaluateAll((links) => links.map((a) => [(a.textContent ?? '').replace('↗', '').trim(), a.getAttribute('href') ?? '']));

test('every page type has the same footer links, the byline and the Clear button @smoke', async ({ page }) => {
  for (const path of PAGES) {
    await page.goto(path);
    expect(await footerLinks(page), path).toEqual(LINKS);
    const footer = page.getByRole('contentinfo');
    await expect(footer.getByRole('link', { name: 'Built by Buvan' }), path).toHaveAttribute('href', '/about/');
    await expect(footer.getByRole('button', { name: 'Clear preferences and offline copy' }), path).toBeVisible();
    for (const [name] of LINKS) {
      const link = footerNav(page).getByRole('link', { name, exact: true });
      if (EXTERNAL.has(name)) {
        await expect(link, `${path} ${name}`).toHaveAttribute('target', '_blank');
        await expect(link, `${path} ${name}`).toHaveAttribute('rel', 'noopener noreferrer');
      } else {
        await expect(link, `${path} ${name}`).not.toHaveAttribute('target');
      }
      // The link for the page itself is marked, as in the header (#94).
      const here = LINKS.find(([, href]) => href === path)?.[0] === name;
      if (here) await expect(link, `${path} ${name}`).toHaveAttribute('aria-current', 'page');
      else await expect(link, `${path} ${name}`).not.toHaveAttribute('aria-current');
    }
  }
  await footerNav(page).getByRole('link', { name: 'Privacy', exact: true }).click();
  await expect(page).toHaveURL('/privacy/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Privacy');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the footer wraps at 320 px with no overlap and 32 px touch targets (${colorScheme})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true, colorScheme });
    const page = await context.newPage();
    for (const path of ['/', '/tools/sql-studio/', '/privacy/']) {
      await page.goto(path, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready);
      const layout = await page.evaluate(() => {
        const targets = [...document.querySelectorAll<HTMLElement>('.site-footer a, .site-footer button')];
        const boxes = targets.map((el) => ({ name: el.textContent?.trim() ?? '', box: el.getBoundingClientRect() }));
        const overlaps: string[] = [];
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i]!.box;
            const b = boxes[j]!.box;
            if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
              overlaps.push(`${boxes[i]!.name} / ${boxes[j]!.name}`);
            }
          }
        }
        return {
          sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          short: boxes.filter(({ box }) => box.height < 32).map(({ name, box }) => `${name}: ${box.height}`),
          outside: boxes.filter(({ box }) => box.left < 0 || box.right > innerWidth).map(({ name }) => name),
          overlaps,
          count: boxes.length,
        };
      });
      expect(layout.count, path).toBe(LINKS.length + 2);
      expect(layout.sideways, `${path}: no sideways scroll`).toBe(false);
      expect(layout.short, `${path}: touch targets under 32 px`).toEqual([]);
      expect(layout.outside, `${path}: outside the screen`).toEqual([]);
      expect(layout.overlaps, `${path}: overlapping`).toEqual([]);
    }
    await context.close();
  });
}

test('the footer reads in order by keyboard, each stop with a visible focus ring', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/privacy/', { waitUntil: 'load' });
  // macOS WebKit requires Option+Tab (Alt+Tab) to move focus to links and buttons.
  const tab = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  const footer = page.getByRole('contentinfo');
  const byline = footer.getByRole('link', { name: 'Built by Buvan' });
  await byline.focus();
  const stops = [...LINKS.map(([name]) => footerNav(page).getByRole('link', { name, exact: true })), footer.getByRole('button', { name: 'Clear preferences and offline copy' })];
  for (const stop of stops) {
    await page.keyboard.press(tab);
    await expect(stop).toBeFocused();
    expect(await stop.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
  }
});
