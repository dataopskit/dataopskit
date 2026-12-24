import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import {
  groupReleaseNotes,
  launchToolIds,
  monthAnchor,
  newToolIds,
  RECENT_SHOWN,
  sortReleaseNotes,
  type ReleaseNote,
} from '../../apps/site/src/lib/release-notes-core.ts';

// The files the build reads with import.meta.glob (release-notes.ts), which Playwright can't run.
const entries = new URL('../../apps/site/src/content/changelog/', import.meta.url);
const releaseNotes = sortReleaseNotes(
  readdirSync(entries)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(new URL(file, entries), 'utf8')) as ReleaseNote),
);

test('the home page exposes new tools and the changelog publishes a matching RSS feed', async ({ page, request }) => {
  await page.goto('/');
  const marked = await page.locator('[data-tool-id]:has([data-new-tool])').evaluateAll((cards) =>
    cards.map((card) => (card as HTMLElement).dataset.toolId).sort(),
  );
  const expected = [...newToolIds(releaseNotes, new Date())].sort();
  expect(marked).toEqual(expected);
  // The launch catalog is the baseline (#124): none of its tools is ever marked New.
  const baseline = launchToolIds(releaseNotes);
  expect(baseline.size).toBeGreaterThan(0);
  for (const id of marked) expect(baseline.has(id ?? ''), id).toBe(false);

  // The footer's link: the header has one too, tested in header-nav.spec.ts (#94).
  await page.getByRole('contentinfo').getByRole('link', { name: 'What’s new', exact: true }).click();
  // Exact: an entry's own title may start with "What’s new" too.
  await expect(page.getByRole('heading', { name: 'What’s new', exact: true })).toBeVisible();
  // Launch-catalog entries keep their real dates and say they shipped before launch.
  await expect(page.locator('[data-launch-entry]')).toHaveCount(releaseNotes.filter((entry) => entry.launch).length);
  await expect(page.locator('link[rel="alternate"][type="application/rss+xml"]')).toHaveAttribute('href', '/rss.xml');
  await expect(page.getByRole('link', { name: 'Subscribe via RSS' })).toHaveAttribute('href', '/rss.xml');
  const response = await request.get('/rss.xml');
  expect(response.ok()).toBe(true);
  expect(response.headers()['content-type']).toMatch(/(?:rss\+xml|application\/xml|text\/xml)/i);
  // Parsed on a blank page: DOMParser.parseFromString is a Trusted Types sink, which the site's
  // CSP (#115) blocks for a plain string.
  const blank = await page.context().newPage();
  const feed = await blank.evaluate((text) => {
    const parsed = new DOMParser().parseFromString(text, 'application/xml');
    return {
      valid: !parsed.querySelector('parsererror') && parsed.documentElement.tagName === 'rss',
      items: [...parsed.querySelectorAll('item')].map((item) => ({
        title: item.querySelector('title')?.textContent,
        link: item.querySelector('link')?.textContent,
        date: item.querySelector('pubDate')?.textContent,
      })),
    };
  }, await response.text());
  await blank.close();
  expect(feed.valid).toBe(true);
  // Every entry, folded ones included, in the feed's order.
  expect(feed.items.map((item) => item.title)).toEqual(await page.locator('.release-notes article h3').allTextContents());
  expect(feed.items.map((item) => Date.parse(item.date ?? ''))).toEqual(
    releaseNotes.map((entry) => Date.parse(entry.published)),
  );
  const anchors = await page.locator('.release-notes article').evaluateAll((articles) => articles.map((article) => '#' + article.id));
  expect(feed.items.map((item) => new URL(item.link!).hash)).toEqual(anchors);
});

test('quick-open search works on /changelog/ and no element IDs collide (#54) @smoke', async ({ page }) => {
  await page.goto('/changelog/', { waitUntil: 'networkidle' });
  const duplicates = await page.evaluate(() => {
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const el of document.querySelectorAll('[id]')) {
      if (seen.has(el.id)) dupes.push(el.id);
      seen.add(el.id);
    }
    return dupes;
  });
  expect(duplicates).toEqual([]);

  const dialog = page.locator('dialog#quick-open');
  await page.locator('#quick-open-toggle').click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  await page.keyboard.press('/');
  await expect(dialog).toBeVisible();
});

const months = groupReleaseNotes(releaseNotes);

test('What’s new groups entries by month, shows the latest and folds the rest, with no script needed', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  await page.goto('/changelog/', { waitUntil: 'load' });
  // The month headings, newest first, under the page's h1; each entry is an h3 under its month.
  expect(await page.getByRole('heading', { level: 2 }).allTextContents()).toEqual(months.map((month) => month.label));
  for (const month of months) await expect(page.locator(`#${monthAnchor(month.id)}`)).toHaveText(month.label);
  const shown = months[0]!.shown;
  expect(shown.length).toBe(Math.min(RECENT_SHOWN, releaseNotes.length));
  await expect(page.locator('.release-notes article:visible')).toHaveCount(shown.length);
  expect(await page.locator('.release-notes article:visible').evaluateAll((articles) => articles.map((a) => a.id))).toEqual(shown.map((entry) => entry.id));
  // Every fold is closed, says how many entries it holds, and opens without a script.
  const folds = page.locator('details.release-fold');
  await expect(folds).toHaveCount(months.filter((month) => month.folded.length > 0).length);
  for (const [index, month] of months.filter((m) => m.folded.length > 0).entries()) {
    const fold = folds.nth(index);
    await expect(fold).not.toHaveAttribute('open');
    await expect(fold.locator('summary')).toContainText(`${month.folded.length}`);
    await expect(fold.locator('summary')).toContainText(month.label);
    await expect(fold.locator('article')).toHaveCount(month.folded.length);
  }
  // By keyboard: the summary takes focus with a visible ring, and Enter opens it.
  const summary = folds.first().locator('summary');
  await summary.focus();
  expect(await summary.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
  await page.keyboard.press('Enter');
  await expect(folds.first()).toHaveAttribute('open', '');
  await expect(folds.first().locator('article').first()).toBeVisible();
  await expect(summary).toContainText('Hide');
  await summary.click();
  await expect(folds.first()).not.toHaveAttribute('open');
  await context.close();
});

test('What’s new is much shorter on a phone than one long list', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true });
  const page = await context.newPage();
  await page.goto('/changelog/', { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const { height, screen, sideways } = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    screen: innerHeight,
    sideways: document.documentElement.scrollWidth > innerWidth,
  }));
  // 61,403 px (about 76 screens) before the months folded, with 120 entries.
  expect(height / screen).toBeLessThan(15);
  expect(sideways).toBe(false);
  await context.close();
});

// The oldest entry, at the end of the last fold, and the first entry inside the newest month's fold.
const folded = [months.at(-1)!.folded.at(-1)!, months[0]!.folded[0] ?? months.at(-1)!.folded[0]!];

test('a link to an entry in a folded month opens the fold and shows that entry @smoke', async ({ page }) => {
  expect(folded.every(Boolean)).toBe(true);
  const [oldest, other] = folded;
  await page.goto(`/changelog/#${oldest!.id}`, { waitUntil: 'load' });
  const article = page.locator(`article#${oldest!.id}`);
  await expect(article).toBeVisible();
  await expect(article.locator('h3')).toHaveText(oldest!.title);
  await expect(article).toBeInViewport();
  await expect(page.locator(`details.release-fold:has(#${oldest!.id})`)).toHaveAttribute('open', '');

  // Following another entry link on the same page works too, even after its fold was closed again.
  for (const fold of await page.locator('details.release-fold[open]').all()) await fold.locator('summary').click();
  await expect(page.locator('details.release-fold[open]')).toHaveCount(0);
  await page.evaluate((id) => { location.hash = id; }, other!.id);
  const next = page.locator(`article#${other!.id}`);
  await expect(next).toBeVisible();
  await expect(next.locator('h3')).toHaveText(other!.title);
  await expect(next).toBeInViewport();
});

test('a link to a folded entry works with scripts turned off in Chrome', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'Chrome opens a closed <details> for a link to what is inside; the page script does it elsewhere.');
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  const [oldest] = folded;
  await page.goto(`/changelog/#${oldest!.id}`, { waitUntil: 'load' });
  await expect(page.locator(`article#${oldest!.id}`)).toBeVisible();
  await expect(page.locator(`article#${oldest!.id}`)).toBeInViewport();
  await context.close();
});
