import { expect, test, type Page } from '@playwright/test';
import { classifyRequests, type RecordedRequest } from '../../packages/core/src/netcheck.ts';
import { OWNER } from '../../apps/site/src/lib/owner.ts';

// #63: the About page and the footer byline.

async function trackCsp(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __csp?: string[] };
      (w.__csp ??= []).push(`${e.disposition} ${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

test.describe('About page (#63)', () => {
  test('says what the site is, how to verify the privacy model, who built it and how to contribute', async ({
    page,
    request,
    baseURL,
  }) => {
    await trackCsp(page);
    const requests: RecordedRequest[] = [];
    page.on('request', (r) =>
      requests.push({ url: r.url(), method: r.method(), type: r.resourceType(), hasBody: r.postData() !== null }),
    );
    await page.goto('/about/', { waitUntil: 'networkidle' });

    await expect(page).toHaveTitle(/^About DataOpsKit/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('About DataOpsKit');
    for (const h of ['What it is', 'Your data stays on your machine', 'Check it yourself', 'Who built it', 'Contribute or report a problem']) {
      await expect(page.getByRole('heading', { level: 2, name: h })).toBeVisible();
    }
    const main = page.locator('main');
    await expect(main).toContainText('aggregate page-view counts from Cloudflare’s edge');
    await expect(main).toContainText('Network tab');
    await expect(main).toContainText('Make available offline');
    await expect(main).toContainText('built and maintained by Buvan');

    const repo = 'https://github.com/dataopskit/dataopskit';
    await expect(page.getByRole('link', { name: 'SECURITY.md' })).toHaveAttribute('href', `${repo}/blob/main/SECURITY.md`);
    await expect(page.getByRole('link', { name: 'CONTRIBUTING.md' })).toHaveAttribute('href', `${repo}/blob/main/CONTRIBUTING.md`);
    await expect(main.getByRole('link', { name: 'third-party notices' })).toHaveAttribute('href', '/notices/');
    // Words next to links and bold text keep their spaces (Astro drops a line break next to a tag).
    for (const phrase of ['in the GitHub issues', 'choose Make available offline', 'or use Report a problem', 'Start with CONTRIBUTING.md', 'Clear preferences and offline copy in the footer']) {
      await expect(main).toContainText(phrase);
    }

    // Owner links render only when set: no empty, "null" or placeholder hrefs.
    for (const href of await main.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''))) {
      expect(href).toMatch(/^(\/|https:\/\/)/);
      expect(href).not.toMatch(/null|undefined|example\.|TODO/i);
    }
    const ownerLinks = page.getByRole('list', { name: 'Buvan elsewhere' }).getByRole('link');
    await expect(ownerLinks.filter({ hasText: 'SQL Crack' })).toHaveAttribute('href', 'https://sqlcrack.com/');
    // The section reads as finished with or without the owner's bio and links: only filled-in links
    // show, and no empty paragraph or list is left behind.
    const who = page.locator('section', { has: page.getByRole('heading', { name: 'Who built it' }) });
    await expect(who).toContainText('a side project, built and maintained by Buvan.');
    for (const link of OWNER.links) await expect(who.getByRole('link', { name: link.label }), link.label).toHaveCount(link.url ? 1 : 0);
    if (OWNER.bio) await expect(who).toContainText(OWNER.bio);
    expect(await who.locator('p, li').evaluateAll((els) => els.filter((el) => !el.textContent?.trim()).length)).toBe(0);
    // The privacy section points to the full privacy page and What's new to its feed.
    await expect(main.getByRole('link', { name: 'privacy page' })).toHaveAttribute('href', '/privacy/');
    await expect(main.getByRole('link', { name: 'What’s new' })).toHaveAttribute('href', '/changelog/');

    // Structured data parses and names the page and its author.
    const ld = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent()) ?? '');
    expect(ld).toMatchObject({ '@type': 'AboutPage', url: 'https://dataopskit.com/about/', author: { name: 'Buvan' } });

    // Only the site's own files load (the page is in the offline copy).
    const manifest = (await (await request.get('/offline-manifest.json')).json()) as { assets: Array<{ url: string }> };
    expect(manifest.assets.map((a) => a.url)).toContain('/about/');
    const audit = classifyRequests({
      origin: new URL(baseURL!).origin,
      requests,
      allowedPaths: manifest.assets.map((a) => a.url),
    });
    expect(audit.unexpectedCrossOrigin).toEqual([]);
    expect(audit.unlistedPaths).toEqual([]);
    expect(audit.passed).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])).toEqual([]);
  });

  test('every page has a "Built by Buvan" footer link to the About page', async ({ page }) => {
    for (const path of ['/', '/tools/jwt-inspector/', '/notices/']) {
      await page.goto(path);
      const byline = page.locator('footer').getByRole('link', { name: 'Built by Buvan' });
      await expect(byline, path).toHaveAttribute('href', '/about/');
    }
    await page.locator('footer').getByRole('link', { name: 'Built by Buvan' }).click();
    await expect(page).toHaveURL('/about/');
  });
});
