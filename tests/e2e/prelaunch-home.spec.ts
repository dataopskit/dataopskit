/**
 * Pre-launch home and tool pages (#125, #24): on a phone the tool search and "Open a file" are in
 * the first screen; a tool page's privacy strip is one line with "How to verify" behind a disclosure;
 * and the guide's Gotchas and FAQ are folded behind closed <details>, every word still in the
 * static HTML, with the FAQPage structured data built from the same guide as before.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { extractFaq } from '../../apps/site/src/lib/seo.ts';
import { cspViolations } from './data-studio.ts';

async function sitemapToolPaths(page: Page): Promise<string[]> {
  const xml = await (await page.request.get('/sitemap-0.xml')).text();
  return [...xml.matchAll(/<loc>https:\/\/dataopskit\.com(\/tools\/[^<]+)<\/loc>/g)].map((m) => m[1]!);
}

async function trackCsp(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __cspViolations?: string[] };
      (w.__cspViolations ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

const inFirstScreen = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight;
  });

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`Phone first screen at 390 x 844 (${colorScheme})`, () => {
    test.use({ colorScheme, viewport: { width: 390, height: 844 } });

    test('the tool search and Open a file are in view without scrolling, with a quiet privacy line', async ({ page }) => {
      await trackCsp(page);
      await page.goto('/', { waitUntil: 'networkidle' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await inFirstScreen(page, '#tool-filter'), 'search in the first screen').toBe(true);
      await expect(page.getByRole('button', { name: 'Open a file' })).toBeInViewport({ ratio: 1 });
      // Search and Open a file share a row.
      const search = await page.locator('#tool-filter').boundingBox();
      const open = await page.getByRole('button', { name: 'Open a file' }).boundingBox();
      expect(Math.abs(search!.y - open!.y)).toBeLessThan(4);
      // The task links come before the preview.
      const tasks = await page.getByRole('navigation', { name: 'Common tasks' }).boundingBox();
      const preview = await page.locator('.home-preview').boundingBox();
      expect(tasks!.y + tasks!.height).toBeLessThanOrEqual(preview!.y);

      // One quiet privacy line replaces the four chips (#24); "·" separators are hidden from readers.
      const privacy = page.locator('.home-privacy');
      await expect(privacy).toBeInViewport({ ratio: 1 });
      expect((await privacy.innerText()).replace(/[\s·]+/g, ' ').trim()).toBe('Runs locally in your browser No login, no upload How to verify');
      expect((await privacy.boundingBox())!.height).toBeLessThan(48);
      expect(await cspViolations(page)).toEqual([]);
    });
  });
}

test.describe('Folded guides and the one-line privacy strip (#125)', () => {
  test('Gotchas and FAQ ship in the static HTML, closed, and the FAQPage data matches the guide', async ({ page }) => {
    test.setTimeout(120_000);
    const paths = await sitemapToolPaths(page);
    expect(paths.length).toBeGreaterThanOrEqual(18);
    let folds = 0;
    for (const path of paths) {
      // The served HTML, before any script runs.
      const html = await (await page.request.get(path)).text();
      await page.goto(path);
      const id = await page.locator('[data-recent-tool]').getAttribute('data-recent-tool');
      const guide = readFileSync(new URL(`../../packages/tools/${id}/guide.md`, import.meta.url), 'utf8');

      // Every Gotchas or FAQ h2 is followed by a closed disclosure holding that section.
      const sections = await page.locator('.guide-article > h2').evaluateAll((hs) =>
        hs
          .filter((h) => /^faq$|gotchas$/i.test(h.textContent!.trim()))
          .map((h) => {
            const next = h.nextElementSibling;
            return {
              heading: h.textContent!.trim(),
              fold: next?.matches('details.guide-fold') ?? false,
              open: next?.hasAttribute('open') ?? false,
              text: next?.textContent ?? '',
            };
          }),
      );
      for (const s of sections) {
        expect(s.fold, `${path} ${s.heading}`).toBe(true);
        expect(s.open, `${path} ${s.heading}`).toBe(false);
        expect(html, `${path} ${s.heading} in the static HTML`).toContain('<details class="guide-fold">');
      }
      folds += sections.length;

      // The structured data is exactly the guide's FAQ, and each question is in the folded text.
      const nodes = await page.locator('script[type="application/ld+json"]').evaluate(
        (el) => (JSON.parse(el.textContent!) as { '@graph': Array<Record<string, unknown>> })['@graph'],
      );
      const faqNode = nodes.find((n) => n['@type'] === 'FAQPage') as
        | { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> }
        | undefined;
      const expected = extractFaq(guide);
      expect(faqNode?.mainEntity.map((q) => ({ question: q.name, answer: q.acceptedAnswer.text })) ?? [], path).toEqual(expected);
      const faqFold = sections.find((s) => /^faq$/i.test(s.heading));
      const plain = (t: string) => t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ');
      for (const q of expected) expect(plain(faqFold?.text ?? ''), path).toContain(plain(q.question));
    }
    expect(folds).toBeGreaterThan(20);
  });

  test('summaries are reachable by keyboard and open their section', async ({ page }) => {
    await trackCsp(page);
    await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
    const faq = page.locator('.guide-article > h2', { hasText: /^FAQ$/ });
    await expect(faq).toBeVisible();
    const fold = page.locator('.guide-article > h2:has-text("FAQ") + details');
    const summary = fold.locator('summary');
    await expect(summary).toHaveAccessibleName('Show 4 questions');
    await expect(fold.locator('p').first()).toBeHidden();

    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(fold).toHaveAttribute('open', '');
    await expect(summary).toHaveAccessibleName('Hide 4 questions');
    await expect(fold.locator('p').first()).toBeVisible();

    // The privacy strip: one line, steps behind a native disclosure.
    const verify = page.locator('.info-verify > summary');
    await expect(verify).toHaveText('How to verify');
    await expect(page.locator('.info-verify')).not.toHaveAttribute('open', '');
    await verify.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('.info-strip').getByText('DevTools → Network')).toBeVisible();
    expect(await cspViolations(page)).toEqual([]);
  });
});
