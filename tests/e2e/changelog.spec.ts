import { expect, test } from '@playwright/test';
import { launchToolIds, newToolIds, releaseNotes } from '../../apps/site/src/lib/release-notes.ts';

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

  await page.getByRole('link', { name: 'What’s new', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'What’s new' })).toBeVisible();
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
  expect(feed.items.map((item) => item.title)).toEqual(await page.locator('.release-notes h2').allTextContents());
  expect(feed.items.map((item) => Date.parse(item.date ?? ''))).toEqual(
    releaseNotes.map((entry) => Date.parse(entry.published)),
  );
  const anchors = await page.locator('.release-notes article').evaluateAll((articles) => articles.map((article) => '#' + article.id));
  expect(feed.items.map((item) => new URL(item.link!).hash)).toEqual(anchors);
});
