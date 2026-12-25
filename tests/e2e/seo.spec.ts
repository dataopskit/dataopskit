import { expect, test, type Page } from '@playwright/test';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('../../', import.meta.url));
const relatedByPath = new Map<string, string[]>();
for (const file of globSync('packages/tools/*/tool.ts', { cwd: rootDir })) {
  const src = readFileSync(rootDir + file, 'utf8');
  const slug = src.match(/slug:\s*'([^']+)'/)?.[1];
  const relRaw = src.match(/related:\s*\[([^\]]*)\]/)?.[1] ?? '';
  const rel = [...relRaw.matchAll(/'([A-Z]{3}-\d{2})'/g)].map((m) => m[1]!);
  if (slug) relatedByPath.set(`/tools/${slug}/`, rel);
}

// #54: unique, descriptive titles without backlog IDs, structured data that parses, and app icons.

const BACKLOG_ID = /\b[A-Z]{3}-\d{2}\b/;

async function trackCsp(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __csp?: string[] };
      (w.__csp ??= []).push(`${e.disposition} ${e.violatedDirective} ${e.blockedURI} ${e.sample}`);
    });
  });
}

const cspViolations = (page: Page) =>
  page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);

type Node = Record<string, unknown> & { '@type'?: string };

/** Every JSON-LD block on the page, parsed (a parse error fails the test), flattened to its nodes. */
async function jsonLdNodes(page: Page): Promise<Node[]> {
  const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
  return blocks.flatMap((text) => {
    const data = JSON.parse(text) as Node & { '@graph'?: Node[] };
    expect(data['@context']).toBe('https://schema.org');
    return data['@graph'] ?? [data];
  });
}

async function sitemapPaths(page: Page): Promise<string[]> {
  const xml = await (await page.request.get('/sitemap-0.xml')).text();
  return [...xml.matchAll(/<loc>https:\/\/dataopskit\.com(\/[^<]*)<\/loc>/g)].map((m) => m[1]!);
}

test.describe('Search titles, descriptions and structured data (#54)', () => {
  test('every page in the sitemap has a unique title and description, and its JSON-LD parses', async ({ page }) => {
    test.setTimeout(120_000);
    await trackCsp(page);
    const paths = await sitemapPaths(page);
    const toolPaths = paths.filter((p) => p.startsWith('/tools/'));
    expect(paths).toContain('/');
    expect(toolPaths.length).toBeGreaterThanOrEqual(10);

    const titles = new Map<string, string>();
    const descriptions = new Map<string, string>();
    for (const path of paths) {
      await page.goto(path);
      const title = await page.title();
      const description = (await page.locator('meta[name="description"]').getAttribute('content')) ?? '';
      expect(title, path).toMatch(/DataOpsKit/);
      expect(title, `${path} title has a backlog ID`).not.toMatch(BACKLOG_ID);
      expect(description.length, `${path} description`).toBeGreaterThan(50);
      expect(await page.locator('meta[property="og:title"]').getAttribute('content')).toBe(title);
      expect(await page.locator('meta[property="og:description"]').getAttribute('content')).toBe(description);
      expect(titles.get(title), `${path} repeats the title of ${titles.get(title)}`).toBeUndefined();
      expect(descriptions.get(description), `${path} repeats a description`).toBeUndefined();
      titles.set(title, path);
      descriptions.set(description, path);

      const nodes = await jsonLdNodes(page);
      if (path.startsWith('/tools/')) {
        const h1 = (await page.getByRole('heading', { level: 1 }).textContent())?.trim();
        // The backlog ID is out of the title and the header (#124), but stays in the footer note.
        await expect(page.locator('.tool-header')).not.toContainText(BACKLOG_ID);
        await expect(page.locator('[data-tool-ref]')).toHaveText(BACKLOG_ID);

        // Related tools shows exactly the tool's curated related list plus a link to the catalog.
        const expectedRelated = relatedByPath.get(path);
        expect(expectedRelated, `${path} in packages/tools/*/tool.ts`).toBeDefined();
        const renderedIds = await page.locator('.related-box .tool-card').evaluateAll((els) =>
          els.map((el) => el.getAttribute('data-tool-id')),
        );
        expect(renderedIds, `${path} related IDs`).toEqual(expectedRelated);
        await expect(page.locator('.related-box a.related-all')).toHaveAttribute('href', '/#available-tools-heading');

        const app = nodes.find((n) => n['@type'] === 'WebApplication');
        expect(app, path).toBeTruthy();
        expect(app!.name).toBe(h1);
        expect(app!.url).toBe(`https://dataopskit.com${path}`);
        expect(app).not.toHaveProperty('aggregateRating');
        expect(app).not.toHaveProperty('offers');

        // Home → category hub (#117) → tool, matching the visible breadcrumb.
        const hub = await page.locator('.tool-header .breadcrumb-cat a').getAttribute('href');
        expect(hub, path).toMatch(/^\/categories\/[a-z-]+\/$/);
        const crumbs = nodes.find((n) => n['@type'] === 'BreadcrumbList') as
          | { itemListElement: Array<{ position: number; name: string; item: string }> }
          | undefined;
        expect(crumbs?.itemListElement.map((c) => c.item)).toEqual([
          'https://dataopskit.com/',
          `https://dataopskit.com${hub}`,
          `https://dataopskit.com${path}`,
        ]);

        // FAQPage only where the guide has an FAQ, and only with questions the page shows.
        const faq = nodes.find((n) => n['@type'] === 'FAQPage') as
          | { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> }
          | undefined;
        const guideHasFaq = (await page.locator('.guide-article h2', { hasText: /^FAQ$/ }).count()) > 0;
        expect(Boolean(faq), `${path} FAQPage`).toBe(guideHasFaq);
        // Markdown renders typographic quotes; the structured data keeps the guide's plain ones.
        const plain = (t: string) => t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ');
        const guideText = plain((await page.locator('.guide-article').textContent()) ?? '');
        for (const q of faq?.mainEntity ?? []) {
          expect(guideText, path).toContain(plain(q.name));
          expect(guideText, path).toContain(plain(q.acceptedAnswer.text).slice(0, 40));
        }
      } else if (path.startsWith('/categories/')) {
        // #117: a CollectionPage listing exactly the tool cards on the page, and a Home → hub breadcrumb.
        expect(nodes.map((n) => n['@type']), path).toEqual(['CollectionPage', 'BreadcrumbList']);
        const collection = nodes[0] as { url: string; name: string; mainEntity: { itemListElement: Array<{ url: string }> } };
        expect(collection.url).toBe(`https://dataopskit.com${path}`);
        expect(collection.name).toBe((await page.getByRole('heading', { level: 1 }).textContent())?.trim());
        const cardLinks = await page.locator('#category-grid a.tool-card-link').evaluateAll((as) =>
          as.map((a) => `https://dataopskit.com${a.getAttribute('href')}`),
        );
        expect(collection.mainEntity.itemListElement.map((i) => i.url)).toEqual(cardLinks);
        const crumbs = nodes[1] as { itemListElement: Array<{ item: string }> };
        expect(crumbs.itemListElement.map((c) => c.item)).toEqual(['https://dataopskit.com/', `https://dataopskit.com${path}`]);
      } else if (path === '/') {
        expect(nodes.map((n) => n['@type'])).toEqual(['WebSite']);
      }
    }

    // A JSON-LD block is data, not a script: no CSP report of any kind names it.
    expect((await cspViolations(page)).filter((v) => v.startsWith('enforce'))).toEqual([]);
  });

  test('structured data triggers no CSP or Trusted Types report on the home page, a tool page or a hub', async ({ page }) => {
    await trackCsp(page);
    for (const path of ['/', '/tools/ipv4-cidr-calculator/', '/tools/sql-studio/', '/categories/data/']) {
      await page.goto(path, { waitUntil: 'networkidle' });
      expect(await page.locator('script[type="application/ld+json"]').count(), path).toBe(1);
      expect(await cspViolations(page), path).toEqual([]);
    }
  });

  test('the home page says what the site is and leads with the flagship tools', async ({ page }) => {
    await trackCsp(page);
    await page.goto('/');
    await expect(page).toHaveTitle('DataOpsKit: local-first tools for data analysts and engineers');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('data analysts, data engineers and platform engineers');
    await expect(page.locator('main')).not.toContainText('placeholder');

    // The flagship tools lead the tool grid (#125); the hero preview shows the product (#24), so
    // the cards carry no screenshots.
    const first = page.locator('#tool-grid > article').locator('a.tool-card-link');
    for (const [n, name] of ['Open SQL Studio', 'Open Snowflake Warehouse Idle Credits', 'Open Scheduler-aware Cron Lab'].entries()) {
      await expect(first.nth(n)).toHaveText(new RegExp(`^${name}`));
    }
    await expect(page.locator('main img')).toHaveCount(0);
    expect(await cspViolations(page)).toEqual([]);
  });
});

test.describe('App icons (#54)', () => {
  function pngSize(bytes: Buffer) {
    expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }

  test('the web manifest lists 192 and 512 px PNGs and a maskable icon; pages link an apple-touch-icon', async ({
    page,
    request,
  }) => {
    const manifest = (await (await request.get('/manifest.webmanifest')).json()) as {
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };
    const png = manifest.icons.filter((i) => i.type === 'image/png');
    expect(png.map((i) => `${i.sizes} ${i.purpose}`).sort()).toEqual([
      '192x192 any',
      '512x512 any',
      '512x512 maskable',
    ]);

    await page.goto('/tools/jwt-inspector/');
    const touch = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href');
    expect(touch).toBe('/icons/apple-touch-icon.png');

    const offline = (await (await request.get('/offline-manifest.json')).json()) as { assets: Array<{ url: string }> };
    const offlineUrls = new Set(offline.assets.map((a) => a.url));
    for (const [src, size] of [...png.map((i) => [i.src, i.sizes] as const), [touch!, '180x180'] as const]) {
      const res = await request.get(src);
      expect(res.status(), src).toBe(200);
      expect(res.headers()['content-type']).toBe('image/png');
      expect(pngSize(await res.body()).join('x'), src).toBe(size);
      // Installed copies keep their icon offline.
      expect(offlineUrls.has(src), `${src} in the offline manifest`).toBe(true);
    }
  });
});
