/**
 * The homepage hero, preview and catalog (#24): search and "Open a file" side by side, one quiet
 * privacy line, task links, a static CSV → SQL → Chart preview that never loads the engine, the
 * SQL Crack link for SQL-diagram searches, and starred and recent tools on return visits.
 */
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

const search = (page: Page) => page.getByLabel('Find a tool');
const topMatches = (page: Page) => page.getByRole('list', { name: 'Top matches' });
const sqlCrack = (page: Page) => page.getByRole('link', { name: /Visualize query flow in SQL Crack/ });

test.describe('Homepage hero (#24)', () => {
  test('search, Open a file, privacy line, task links and a static preview, with no engine load', { tag: '@smoke' }, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/', { waitUntil: 'networkidle' });

    // Search and Open a file side by side in the first screen.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Browser tools for data and platform engineers');
    const field = await search(page).boundingBox();
    const open = await page.getByRole('button', { name: 'Open a file' }).boundingBox();
    expect(Math.abs(field!.y + field!.height / 2 - (open!.y + open!.height / 2))).toBeLessThan(4);
    expect(open!.x).toBeGreaterThan(field!.x + field!.width);
    await expect(search(page)).toBeInViewport({ ratio: 1 });

    // One quiet privacy line, with a link to the checks on /about/.
    await expect(page.locator('.home-privacy')).toContainText('Runs locally in your browser');
    await expect(page.locator('.home-privacy').getByRole('link', { name: 'How to verify' })).toHaveAttribute('href', '/about/#verify-heading');
    await expect(page.getByRole('list', { name: 'Privacy guarantees' })).toHaveCount(0);

    // Task links go straight to live tool pages.
    const tasks = page.getByRole('navigation', { name: 'Common tasks' }).getByRole('link');
    await expect(tasks).toHaveText(['Query a file with SQL', 'Compare two files', 'Explain a cron schedule', 'Find idle Snowflake credits']);
    const hrefs = await tasks.evaluateAll((links) => links.map((l) => l.getAttribute('href')));
    expect(hrefs).toEqual(['/tools/sql-studio/', '/tools/data-diff/', '/tools/scheduler-cron-lab/', '/tools/snowflake-warehouse-idle-credits/']);
    for (const href of hrefs) expect((await request.get(href!)).status(), href!).toBe(200);

    // The preview: labelled sample data, SQL Studio's real query and its true result, beside the hero on desktop.
    const preview = page.locator('.home-preview');
    await expect(preview).toBeInViewport();
    await expect(preview.getByText('Sample data', { exact: true })).toBeVisible();
    await expect(preview.locator('.home-preview-code')).toContainText('GROUP BY region');
    const result = preview.locator('table', { has: page.locator('caption', { hasText: 'Query result' }) });
    expect(await result.locator('tbody tr').evaluateAll((rows) => rows.map((r) => (r as HTMLElement).innerText.split(/\s+/).join(' ')))).toEqual([
      'AMER 3 4',
      'EMEA 2 3',
      'APAC 1 12',
    ]);
    await expect(preview.locator('.home-bar-value').first()).toHaveText('3 orders · 4 units');
    const tryIt = preview.getByRole('link', { name: 'Try this in SQL Studio' });
    await expect(tryIt).toHaveAttribute('href', '/tools/sql-studio/#sample');

    // Nothing of the SQL engine loads with the home page.
    expect(w.requests.filter((r) => r.url.includes('/duckdb/') || /\.wasm(\?|$)/.test(r.url))).toEqual([]);
    expect(page.workers()).toEqual([]);

    // Dragging a file over the page lights up the whole first screen.
    await page.evaluate(() => {
      const files = new DataTransfer();
      files.items.add(new File(['a'], 'x.csv'));
      document.querySelector('.home-hero h1')!.dispatchEvent(new DragEvent('dragenter', { dataTransfer: files, bubbles: true }));
    });
    await expect(page.locator('#home-drop-zone')).toHaveClass(/home-drop-zone-active/);
    await expect(page.locator('#home-drop-zone')).toContainText('Browser tools for data');
    await page.evaluate(() => {
      const files = new DataTransfer();
      files.items.add(new File(['a'], 'x.csv'));
      document.querySelector('.home-hero h1')!.dispatchEvent(new DragEvent('dragleave', { dataTransfer: files, bubbles: true }));
    });
    await expect(page.locator('#home-drop-zone')).not.toHaveClass(/home-drop-zone-active/);

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    await expectCleanNetwork(request, baseURL, w, []);
  });

  test('plain task words find the tool, and SQL diagram searches offer SQL Crack as a fixed external link', { tag: '@smoke' }, async ({
    page,
    context,
  }) => {
    const w = await watch(page, context);
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(topMatches(page)).toBeHidden();

    // "query a CSV" → SQL Studio, listed under the search and opened by Enter.
    await search(page).fill('query a CSV');
    await expect(topMatches(page).getByRole('link')).toHaveText(['SQL Studio']);
    await expect(sqlCrack(page)).toBeHidden();
    await search(page).press('Enter');
    await expect(page).toHaveURL(/\/tools\/sql-studio\/$/);

    // "compare two files" → Data Diff.
    await page.goto('/', { waitUntil: 'networkidle' });
    await search(page).fill('compare two files');
    await expect(topMatches(page).getByRole('link')).toHaveText(['Data Diff and Reconciliation']);
    await topMatches(page).getByRole('link', { name: 'Data Diff and Reconciliation' }).click();
    await expect(page).toHaveURL(/\/tools\/data-diff\/$/);

    // "visualize SQL" → the SQL Crack link: labelled external, same URL whatever was typed.
    await page.goto('/', { waitUntil: 'networkidle' });
    for (const query of ['visualize SQL', 'query flow', 'sql diagram', 'sql crack']) {
      await search(page).fill(query);
      await expect(sqlCrack(page), query).toBeVisible();
      await expect(sqlCrack(page)).toHaveAttribute('href', 'https://sqlcrack.com/');
      await expect(sqlCrack(page)).toHaveAttribute('target', '_blank');
      await expect(sqlCrack(page)).toHaveAttribute('rel', 'noreferrer');
      await expect(page.locator('#home-sql-crack')).toContainText('External site');
    }
    // ArrowDown moves to the first link under the search.
    await search(page).fill('visualize SQL');
    await search(page).press('ArrowDown');
    await expect(sqlCrack(page)).toBeFocused();
    // Clearing the search hides the list again.
    await search(page).fill('');
    await expect(page.locator('#home-results')).toBeHidden();

    // Nothing was requested from SQL Crack, and no request carried the query.
    expect(w.requests.filter((r) => r.url.includes('sqlcrack'))).toEqual([]);
    expect(w.requests.filter((r) => /visuali[sz]e|query%20flow|sql%20diagram/i.test(r.url))).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('more than three matches link to the catalog; a typo still lists close tools', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    await search(page).fill('cron');
    await expect(topMatches(page).getByRole('link').first()).toHaveText('Scheduler-aware Cron Lab');
    await search(page).fill('sql');
    await expect(topMatches(page).getByRole('link', { name: /matches below/ })).toHaveAttribute('href', '#available-tools-heading');
    await search(page).fill('zzzz-no-tool');
    await expect(topMatches(page)).toBeHidden();
  });

  test('starred and recent tools show next to the search on return visits only', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(page.locator('#home-shortcuts')).toBeHidden();

    await page.getByRole('button', { name: 'Star JWT Inspector' }).click();
    const shortcuts = page.getByRole('list', { name: 'Starred and recent tools' });
    await expect(shortcuts.getByRole('link')).toHaveText(['★ JWT Inspector']);
    await expect(shortcuts.getByRole('link', { name: 'JWT Inspector (starred)' })).toHaveAttribute('href', '/tools/jwt-inspector/');

    await page.goto('/tools/scheduler-cron-lab/', { waitUntil: 'networkidle' });
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(shortcuts.getByRole('link')).toHaveText(['★ JWT Inspector', 'Scheduler-aware Cron Lab']);
    // Near the search: above the task links, in the first screen.
    await expect(shortcuts).toBeInViewport();
  });
});
