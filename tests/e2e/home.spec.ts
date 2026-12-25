import { expect, test, type Page } from '@playwright/test';

async function trackCsp(page: Page) {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __csp?: string[] }).__csp ??= [];
      (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

const cspViolations = (page: Page) =>
  page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);

const visibleCards = (page: Page) => page.locator('[data-tool-card]:visible');

test.describe('Homepage workbench (issue #34)', () => {
  test('filter, chips and keyboard jump work with zero CSP violations', { tag: '@smoke' }, async ({ page }) => {
    await trackCsp(page);
    await page.goto('/', { waitUntil: 'networkidle' });

    const filter = page.getByLabel('Find a tool');
    await expect(filter).toBeVisible();
    const total = await page.locator('[data-tool-card]').count();
    await expect(visibleCards(page)).toHaveCount(total);
    await expect(page.getByRole('status').filter({ hasText: 'Showing all' })).toHaveText(
      `Showing all ${total} tools`,
    );

    // "/" focuses the filter; ID without hyphen matches.
    await page.locator('body').press('/');
    await expect(filter).toBeFocused();
    await page.keyboard.type('snf01');
    await expect(visibleCards(page)).toHaveCount(1);
    await expect(page.locator('#tool-grid').getByRole('link', { name: /Open Snowflake Warehouse Idle Credits/i })).toBeVisible();

    // Escape clears the query.
    await filter.press('Escape');
    await expect(filter).toHaveValue('');
    await expect(visibleCards(page)).toHaveCount(total);

    // No match shows the empty state; Clear filters restores everything.
    await filter.fill('no-such-tool-zzz');
    await expect(visibleCards(page)).toHaveCount(0);
    await expect(page.getByText('No tools match these filters.')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(visibleCards(page)).toHaveCount(total);

    // Category chips come from the registry; pressing one narrows the grid.
    const categories = page.getByRole('group', { name: 'Filter by category' });
    const data = categories.getByRole('button', { name: /Data & files/ });
    await data.click();
    await expect(data).toHaveAttribute('aria-pressed', 'true');
    const dataCount = await visibleCards(page).count();
    expect(dataCount).toBeGreaterThan(0);
    expect(dataCount).toBeLessThan(total);
    for (const cat of await visibleCards(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-category')))) {
      expect(cat).toBe('data');
    }
    // Pressing it again returns to All.
    await data.click();
    await expect(categories.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    await expect(visibleCards(page)).toHaveCount(total);

    // Role chips sit behind "Filters" (#24); a role combines with the query.
    const toggle = page.getByRole('button', { name: 'Filters' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('group', { name: 'Filter by role' })).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.getByRole('group', { name: 'Filter by role' }).getByRole('button', { name: 'Platform engineer' }).click();
    await expect(toggle).toHaveText('Filters · 1');
    await filter.fill('cidr');
    // NET-01 (CIDR calculator) and NET-03 (CIDR planner).
    await expect(visibleCards(page)).toHaveCount(2);
    await page.getByRole('button', { name: 'Any role' }).click();
    await expect(toggle).toHaveText('Filters');
    await toggle.click();
    await expect(page.getByRole('group', { name: 'Filter by role' })).toBeHidden();

    // Ctrl+K focuses from anywhere; Enter opens the first match.
    await page.getByRole('heading', { level: 1 }).click();
    await page.keyboard.press('Control+k');
    await expect(filter).toBeFocused();
    await filter.fill('jwt');
    await filter.press('Enter');
    await expect(page).toHaveURL(/\/tools\/jwt-inspector\/$/);
    await expect(page.getByText('Local only · no uploads')).toBeVisible();

    expect(await cspViolations(page)).toEqual([]);
  });

  test('the catalog leads with the flagship tools and introduces each tool once (#125, #24)', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    const cards = page.locator('#tool-grid > article');
    const ids = await cards.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.toolId));
    expect(ids.slice(0, 3)).toEqual(['SQL-04', 'SNF-01', 'ORC-01']);
    expect(new Set(ids).size).toBe(ids.length);

    // One link per tool in the catalog; the hero adds only its task links and the preview's link.
    const hrefs = await page.locator('.home-catalog a[href^="/tools/"]').evaluateAll((links) =>
      links.map((link) => link.getAttribute('href')),
    );
    expect(hrefs.length).toBe(ids.length);
    expect(new Set(hrefs).size).toBe(ids.length);
    await expect(page.locator('main h2:visible')).toHaveText(['Available tools']);
    // A compact grid (#24): no screenshots, three columns at desktop width.
    await expect(page.locator('#tool-grid img')).toHaveCount(0);
    const columns = await page.locator('#tool-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    expect(columns).toBe(3);

    // New and status badges share a row with Open. Long copy wraps without clipping.
    await page.evaluate(() => document.fonts.ready);
    const positions = await cards.evaluateAll((nodes) => nodes.map((card) => {
      const description = card.querySelector('p')!;
      return {
        row: card.getBoundingClientRect().top,
        action: card.querySelector('.tool-card-link')!.getBoundingClientRect().top,
        clipped: description.scrollHeight > description.clientHeight + 1,
      };
    }));
    const rows = new Map<number, number>();
    for (const { row, action, clipped } of positions) {
      expect(clipped).toBe(false);
      expect(action).toBeCloseTo(rows.get(row) ?? action, 0);
      rows.set(row, action);
    }

    // Tool preference transfer sits below the grid, not above it.
    const grid = await page.locator('#tool-grid').boundingBox();
    const prefs = await page.locator('#tool-preferences').boundingBox();
    expect(prefs!.y).toBeGreaterThan(grid!.y + grid!.height);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`no horizontal overflow at 375px (${theme})`, async ({ page }) => {
      await trackCsp(page);
      await page.addInitScript((t) => window.localStorage.setItem('dataopskit:theme', t), theme);
      await page.setViewportSize({ width: 375, height: 812 });
      for (const path of ['/', '/tools/snowflake-warehouse-idle-credits/', '/tools/parquet-csv-json-viewer/']) {
        await page.goto(path, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const w = await page.evaluate(() => ({ body: document.documentElement.scrollWidth, vw: innerWidth }));
        expect(w.body, path).toBeLessThanOrEqual(w.vw);
      }
      // SNF-01 KPI strip after a sample run stays inside the viewport.
      await page.goto('/tools/snowflake-warehouse-idle-credits/');
      await page.getByRole('button', { name: 'Try a sample' }).click();
      await expect(page.getByText('Partial idle credits: 428.5')).toBeVisible();
      const w = await page.evaluate(() => ({ body: document.documentElement.scrollWidth, vw: innerWidth }));
      expect(w.body).toBeLessThanOrEqual(w.vw);
      expect(await cspViolations(page)).toEqual([]);
    });
  }
});

test('search ranks the hero, catalog and Enter together, even with a favorite', async ({ page }) => {
  for (const [query, slug] of [
    ['json', 'json-formatter'],
    ['unix', 'unix-epoch-converter'],
    ['csv', 'csv-file-load-doctor'],
  ] as const) {
    await page.goto('/');
    const filter = page.getByLabel('Find a tool');
    await filter.fill(query);
    if (query === 'json') {
      await page.locator('#tool-grid [data-favorite-tool="SQL-04"]').click();
      await filter.clear();
      await expect(visibleCards(page).first()).toHaveAttribute('data-tool-id', 'SQL-04');
      await filter.fill(query);
    }
    const href = '/tools/' + slug + '/';
    await expect(page.locator('#home-matches a').first()).toHaveAttribute('href', href);
    await expect(visibleCards(page).first().locator('a.tool-card-link')).toHaveAttribute('href', href);
    await filter.press('Enter');
    await expect(page).toHaveURL(href);
  }
});

test('Enter opens the first "Did you mean" suggestion when no catalog cards match', async ({ page }) => {
  await page.goto('/', { waitUntil: 'networkidle' });
  const filter = page.getByLabel('Find a tool');
  await filter.fill('cronjob');
  await expect(visibleCards(page)).toHaveCount(0);
  await expect(page.locator('#home-matches a.home-match').first()).toHaveAttribute(
    'href',
    /\/tools\/scheduler-cron-lab\/$/,
  );
  await filter.press('Enter');
  await expect(page).toHaveURL(/\/tools\/scheduler-cron-lab\/$/);
});
