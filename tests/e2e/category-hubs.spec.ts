import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

// #117: static category hubs at /categories/<category>/, one per category with a live tool (D-006).

async function sitemapPaths(request: APIRequestContext): Promise<string[]> {
  const xml = await (await request.get('/sitemap-0.xml')).text();
  return [...xml.matchAll(/<loc>https:\/\/dataopskit\.com(\/[^<]*)<\/loc>/g)].map((m) => m[1]!);
}

/** Category keys of the home page's filter chips: the categories with at least one live tool. */
async function homeCategories(page: Page): Promise<string[]> {
  await page.goto('/');
  const values = await page.locator('#tool-filters [data-chip="category"]').evaluateAll((chips) =>
    chips.map((chip) => (chip as HTMLElement).dataset.value ?? ''),
  );
  return values.filter(Boolean);
}

test.describe('Category hubs (#117)', () => {
  test('the sitemap and the offline manifest list one hub per live category, and nothing else', async ({ page, request }) => {
    const live = await homeCategories(page);
    expect(live.length).toBeGreaterThan(1);
    const expected = live.map((key) => `/categories/${key}/`).sort();

    const hubs = (await sitemapPaths(request)).filter((p) => p.startsWith('/categories/')).sort();
    expect(hubs).toEqual(expected);

    const manifest = (await (await request.get('/offline-manifest.json')).json()) as { assets: Array<{ url: string }> };
    const offline = manifest.assets.map((a) => a.url).filter((u) => u.startsWith('/categories/')).sort();
    expect(offline).toEqual(expected);

    // A category with no live tool has no page (D-006), and there is no index of categories.
    for (const path of ['/categories/streaming/', '/categories/analytics/', '/categories/']) {
      expect((await request.get(path)).status(), path).toBe(404);
    }
  });

  test('every live tool appears on exactly one hub, and its tool page links back to that hub', async ({ page, request }) => {
    const hubs = (await sitemapPaths(request)).filter((p) => p.startsWith('/categories/'));
    const toolPaths = (await sitemapPaths(request)).filter((p) => p.startsWith('/tools/')).sort();

    const hubOf = new Map<string, string>();
    for (const hub of hubs) {
      await page.goto(hub);
      const links = await page.locator('#category-grid a.tool-card-link').evaluateAll((as) =>
        as.map((a) => a.getAttribute('href') ?? ''),
      );
      expect(links.length, hub).toBeGreaterThan(0);
      for (const link of links) {
        expect(hubOf.get(link), `${link} is on ${hubOf.get(link)} and ${hub}`).toBeUndefined();
        hubOf.set(link, hub);
      }
    }
    expect([...hubOf.keys()].sort()).toEqual(toolPaths);

    for (const [toolPath, hub] of hubOf) {
      await page.goto(toolPath);
      const crumb = page.getByRole('navigation', { name: 'Breadcrumb' }).locator('.breadcrumb-cat a');
      await expect(crumb, toolPath).toHaveAttribute('href', hub);
    }

    // Following the link lands on the hub, which lists the tool.
    await page.goto('/tools/jwt-inspector/');
    await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Identity & security' }).click();
    await expect(page).toHaveURL('/categories/identity/');
    await expect(page.locator('#category-grid').getByRole('link', { name: 'Open JWT Inspector' })).toBeVisible();
  });

  test('hub cards show a status badge only for beta tools', async ({ page }) => {
    // This hub has both beta and stable tools.
    await page.goto('/categories/software/');
    const cards = page.locator('#category-grid > article');
    const badges = cards.locator('.badge-live');
    const shown = await badges.count();
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(await cards.count());
    await expect(cards.locator('.badge-live[data-status="beta"]')).toHaveCount(shown);
    await expect(cards.filter({ hasText: 'Hash & UUID Workbench' }).locator('.badge-live')).toHaveCount(0);
  });

  test('a hub has its own title, description, canonical URL, Open Graph tags and structured data', async ({ page }) => {
    await page.goto('/categories/networking/');
    const meta = (key: string) =>
      page.locator(`meta[property="${key}"], meta[name="${key}"]`).first().getAttribute('content');

    await expect(page).toHaveTitle(/^Networking tools: .+ · DataOpsKit$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Networking tools');
    const canonical = 'https://dataopskit.com/categories/networking/';
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', canonical);
    expect(await meta('og:url')).toBe(canonical);
    expect(await meta('og:title')).toBe(await page.title());
    expect(await meta('og:description')).toBe(await meta('description'));
    expect(await meta('og:image')).toBe('https://dataopskit.com/og/default.png');

    const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(breadcrumb.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/');
    await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText('Networking');

    const cards = page.locator('#category-grid > article');
    const links = cards.getByRole('link');
    await expect(links).toHaveCount(3);
    for (const [i, name] of [
      'IPv4 CIDR Calculator',
      'IPv4 Address Classifier',
      'CIDR Overlap and Subnet Planner',
    ].entries()) {
      await expect(links.nth(i)).toHaveAccessibleName('Open ' + name);
    }
    const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
    expect(blocks).toHaveLength(1);
    const ld = JSON.parse(blocks[0]!) as { '@context': string; '@graph': Array<Record<string, unknown>> };
    expect(ld['@context']).toBe('https://schema.org');
    expect(ld['@graph'].map((n) => n['@type'])).toEqual(['CollectionPage', 'BreadcrumbList']);
    const collection = ld['@graph'][0] as { url: string; mainEntity: { itemListElement: Array<{ url: string }> } };
    expect(collection.url).toBe(canonical);
    expect(collection.mainEntity.itemListElement.map((i) => i.url)).toEqual([
      'https://dataopskit.com/tools/ipv4-cidr-calculator/',
      'https://dataopskit.com/tools/ipv4-address-classifier/',
      'https://dataopskit.com/tools/cidr-overlap-subnet-planner/',
    ]);

    // Links to every other live category, and back to all tools.
    const others = page.getByRole('navigation', { name: 'Other categories' });
    // One link at a time: Playwright's Firefox crashes this page on evaluateAll() here.
    const otherLinks = others.locator('ul a');
    const hrefs: (string | null)[] = [];
    for (let i = 0, n = await otherLinks.count(); i < n; i++) hrefs.push(await otherLinks.nth(i).getAttribute('href'));
    expect(hrefs).not.toContain('/categories/networking/');
    expect(hrefs.length).toBe((await homeCategories(page)).length - 1);
    for (const href of hrefs) expect(href).toMatch(/^\/categories\/[a-z-]+\/$/);
  });

  test('stars on a hub card save the tool as a favorite, the same as on the home page', async ({ page }) => {
    await page.goto('/categories/orchestration/');
    const star = page.locator('#category-grid').getByRole('button', { name: 'Star Scheduler-aware Cron Lab' });
    await expect(star).toBeVisible();
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');

    await page.goto('/');
    await expect(page.locator('#tool-grid > article').first()).toHaveAttribute('data-tool-id', 'ORC-01');
    await expect(page.locator('#tool-grid').getByRole('button', { name: 'Star Scheduler-aware Cron Lab' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test('privacy model: a hub loads only manifest assets, with no CSP violation or console error', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const network = await watch(page, context);
    for (const path of ['/categories/data/', '/categories/networking/']) {
      await page.goto(path, { waitUntil: 'networkidle' });
      expect(await cspViolations(page), path).toEqual([]);
    }
    expect(network.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, network, []);
  });
});
