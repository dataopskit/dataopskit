import { expect, test } from '@playwright/test';
import { INTERNAL_TERMS } from '../internal-terms.ts';

test('no public page shows our internal terms', async ({ request, page }) => {
  const index = await (await request.get('/sitemap-index.xml')).text();
  const paths: string[] = [];
  for (const [, loc] of index.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const map = await (await request.get(new URL(loc!).pathname)).text();
    paths.push(...[...map.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname));
  }
  expect(paths.length).toBeGreaterThan(40);
  // The page stays blank: the site's own pages don't allow parsing a string as HTML.
  const shown: string[] = [];
  for (const path of [...new Set([...paths, '/notices/'])]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    // The text a visitor reads, folded sections included, without scripts and styles.
    const text = await page.evaluate((html) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('script, style').forEach((el) => el.remove());
      return `${doc.title} ${doc.querySelector('meta[name=description]')?.getAttribute('content') ?? ''} ${doc.body.textContent}`;
    }, await response.text());
    for (const term of INTERNAL_TERMS) {
      const hit = text.match(new RegExp(`.{0,40}${term.source}.{0,40}`, term.flags));
      if (hit) shown.push(`${path}: ${hit[0]}`);
    }
  }
  expect(shown).toEqual([]);
});
