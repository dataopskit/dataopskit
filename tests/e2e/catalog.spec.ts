/**
 * Pre-launch catalog (#124): backlog IDs stay out of what people see (cards, headings, tabs, and
 * their titles and labels) but remain in data-tool-id, the tool footer and quick-open search; the
 * SQL tools sit on the SQL hub; and the status badge explains beta and stable.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { trackCsp, cspViolations } from './data-studio.ts';

const BACKLOG_ID = /\b[A-Z]{3}-\d{2}\b/;

/** Visible text plus the title, aria-label and alt of every element under each match. */
async function shownText(locator: Locator): Promise<string[]> {
  return locator.evaluateAll((els) =>
    els.map((el) => {
      const attrs = [el, ...el.querySelectorAll('*')].flatMap((node) =>
        ['title', 'aria-label', 'alt'].map((name) => node.getAttribute(name) ?? ''),
      );
      return [(el as HTMLElement).innerText, ...attrs].join(' ');
    }),
  );
}

async function expectNoIds(page: Page, selector: string, path: string) {
  const texts = await shownText(page.locator(selector));
  for (const text of texts) expect(text, `${path} ${selector}: ${text.slice(0, 80)}`).not.toMatch(BACKLOG_ID);
  return texts.length;
}

async function sitemapPaths(page: Page): Promise<string[]> {
  const xml = await (await page.request.get('/sitemap-0.xml')).text();
  return [...xml.matchAll(/<loc>https:\/\/dataopskit\.com(\/[^<]*)<\/loc>/g)].map((m) => m[1]!);
}

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Search tools' });

test.describe('Pre-launch catalog (#124)', () => {
  test('no card, heading or tool header shows a backlog ID on any page', async ({ page }) => {
    test.setTimeout(120_000);
    const paths = (await sitemapPaths(page)).filter((p) => p === '/' || /^\/(tools|categories)\//.test(p));
    expect(paths.filter((p) => p.startsWith('/tools/')).length).toBeGreaterThanOrEqual(18);
    for (const path of paths) {
      await page.goto(path);
      const headings = await expectNoIds(page, 'h1, h2, h3', path);
      expect(headings, path).toBeGreaterThan(0);
      await expectNoIds(page, '.tool-card, .workflow-tool, .tool-header', path);
      // The ID stays available to scripts and bug reports.
      if (path.startsWith('/tools/')) {
        await expect(page.locator('[data-tool-ref]')).toHaveText(BACKLOG_ID);
        await expect(page.locator('[data-recent-tool]')).toHaveAttribute('data-recent-tool', BACKLOG_ID);
      }
    }
    await page.goto('/');
    const cards = page.locator('#tool-grid [data-tool-card]');
    expect(await cards.count()).toBeGreaterThanOrEqual(18);
    for (const id of await cards.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.toolId))) {
      expect(id).toMatch(BACKLOG_ID);
    }
  });

  test('Data Studio tabs are labelled by name only, and keep the ID in data-tool-id', async ({ page }) => {
    await trackCsp(page);
    await page.goto('/tools/parquet-csv-json-viewer/', { waitUntil: 'networkidle' });
    const tabs = page.getByRole('tab');
    await expect(tabs.first()).toBeVisible();
    expect(await tabs.allInnerTexts()).toEqual(['Preview', 'Profile', 'DDL', 'SQL', 'Rules', 'Convert']);
    await expect(page.getByRole('tab', { name: 'Preview', exact: true })).toHaveAttribute('data-tool-id', 'DAT-03');
    await expectNoIds(page, '[role="tablist"]', '/tools/parquet-csv-json-viewer/');
    expect(await cspViolations(page)).toEqual([]);
  });

  test('quick-open and the home filter still find tools by ID', async ({ page }) => {
    await trackCsp(page);
    await page.goto('/categories/networking/', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Search tools' }).click();
    const input = dialog(page).getByRole('combobox', { name: 'Search tools' });
    await expect(input).toBeFocused();
    for (const [query, name] of [
      ['snf01', 'Snowflake Warehouse Idle Credits'],
      ['SQL-04', 'SQL Studio'],
      ['sql07', 'Schema to DDL'],
    ] as const) {
      await input.fill(query);
      await expect(dialog(page).getByRole('option').first(), query).toContainText(name);
      await expect(dialog(page).getByRole('option', { selected: true }), query).toContainText(name);
    }
    await page.keyboard.press('Escape');
    expect(await cspViolations(page)).toEqual([]);

    await page.goto('/', { waitUntil: 'networkidle' });
    await page.getByLabel('Find a tool').fill('sql-07');
    const visible = page.locator('#tool-grid [data-tool-card]:visible');
    await expect(visible).toHaveCount(1);
    await expect(visible).toHaveAttribute('data-tool-id', 'SQL-07');
    expect(await cspViolations(page)).toEqual([]);
  });

  test('the SQL hub lists the SQL tools; the data hub lists file tools only', async ({ page }) => {
    const cardIds = async (path: string) => {
      await page.goto(path);
      return page.locator('#category-grid > article').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.toolId));
    };
    expect(await cardIds('/categories/sql/')).toEqual(['SQL-07', 'SQL-04', 'SQL-12', 'SQL-13', 'SQL-24']);
    expect(await cardIds('/categories/data/')).toEqual(['DAT-03', 'DAT-01', 'DAT-02', 'DAT-12', 'DAT-07', 'DAT-19', 'DAT-23', 'DAT-24', 'DAT-18', 'DAT-20', 'DAT-21', 'DAT-22', 'DAT-04', 'DAT-05']);
    await expect(page.locator('.hero-lead')).toContainText('see the SQL tools');

    await page.goto('/tools/sql-studio/');
    const crumb = page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'SQL & databases' });
    await expect(crumb).toHaveAttribute('href', '/categories/sql/');
  });

  test('status badges and /about/ explain beta and stable', async ({ page }) => {
    // Any beta tool will do, so a promotion doesn't break this test.
    await page.goto('/');
    const betaCard = page.locator('#tool-grid [data-tool-card][data-tool-status="beta"]').first();
    await page.goto((await betaCard.getByRole('link').first().getAttribute('href'))!);
    const badge = page.locator('.tool-header [data-status]');
    await expect(badge).toHaveAttribute('data-status', 'beta');
    await expect(badge).toHaveAttribute('title', 'Beta: works and is tested, but may still change.');
    // Screen readers get the same words as text, since a title on a span isn't read reliably.
    await expect(badge.locator('.visually-hidden')).toHaveText('(works and is tested, but may still change)');

    await page.goto('/tools/ipv4-cidr-calculator/');
    await expect(page.locator('.tool-header [data-status]')).toHaveAttribute('title', /^Stable: /);

    await page.goto('/about/');
    const note = page.locator('#tool-status');
    await expect(note).toContainText('beta');
    await expect(note).toContainText('stable');
    await expect(note.getByRole('link', { name: 'release checklist' })).toHaveAttribute('href', /CONTRIBUTING\.md#release-checklist$/);
  });
});
