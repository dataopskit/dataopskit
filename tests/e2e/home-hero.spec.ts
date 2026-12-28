/**
 * The homepage hero, preview and catalog (#24): search and "Open a file" side by side, one quiet
 * privacy line, task links, a static CSV → SQL → Chart preview that never loads the engine, the
 * SQL Crack link for SQL-diagram searches, and starred and recent tools on return visits. #33: the
 * SQL Crack suggestion counts as a result, and on a phone the preview leads with the chart and
 * folds the CSV and SQL into "View sample CSV and SQL".
 */
import { expect, test, type Page } from '@playwright/test';
import { settleFrames } from './harness/open-tool.ts';
import { trackCsp, cspViolations, expectCleanNetwork, watch } from './data-studio.ts';

const search = (page: Page) => page.getByLabel('Find a tool');
const topMatches = (page: Page) => page.getByRole('list', { name: 'Top matches' });
const sqlCrack = (page: Page) => page.getByRole('link', { name: /Visualize query flow in SQL Crack/ });
const sampleFold = (page: Page) => page.locator('.home-preview-more');
const csvTable = (page: Page) => page.getByRole('table', { name: 'The first 6 records of orders.csv' });
const sqlCode = (page: Page) => page.locator('.home-preview-code');
const tryInStudio = (page: Page) => page.getByRole('link', { name: 'Try this in SQL Studio' });
/** Visible text saying no tool matched, anywhere on the page (quick-open's hidden copy aside). */
const noToolsMatch = (page: Page) => page.getByText(/No tools match/).filter({ visible: true });

const SENTENCE = 'Browser tools for data analysts, data engineers and platform engineers';
const stopRolling = (page: Page) => page.getByRole('button', { name: 'Stop the moving heading' });

/**
 * The roles in view in the heading's blank: one while it holds, two halfway through a roll. With
 * `time`, the roll first jumps to that point of its cycle.
 */
const rolesInView = (page: Page, time?: number) =>
  page.locator('#home-roll-track').evaluate((track, time) => {
    if (time !== undefined) track.getAnimations()[0]!.currentTime = time;
    const blank = track.parentElement!.getBoundingClientRect();
    // More than 3 px in view counts, so rounding doesn't.
    return [...track.querySelectorAll<HTMLElement>('.home-roll-role')]
      .filter((role) => {
        const { top, bottom } = role.getBoundingClientRect();
        return Math.min(bottom, blank.bottom) - Math.max(top, blank.top) > 3;
      })
      .map((role) => role.dataset.role);
  }, time);

test.describe('Rolling heading', () => {
  test('shows one role at a time for 1.6 seconds each, while its text stays the whole sentence', { tag: '@smoke' }, async ({ page }) => {
    await trackCsp(page);
    await page.goto('/', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { level: 1, name: SENTENCE, exact: true })).toHaveText(SENTENCE);

    // It moves by itself.
    await expect.poll(() => rolesInView(page), { timeout: 6000 }).toEqual(['engineers']);
    await expect.poll(() => rolesInView(page), { timeout: 6000 }).toEqual(['platform engineers']);

    const cycle: [number, string[]][] = [
      [0, ['analysts']],
      [1590, ['analysts']],
      [1775, ['analysts', 'engineers']],
      [1950, ['engineers']],
      [3540, ['engineers']],
      [3900, ['platform engineers']],
      [5490, ['platform engineers']],
      [5850, ['analysts']],
    ];
    const button = await stopRolling(page).boundingBox();
    for (const [time, roles] of cycle) {
      expect(await rolesInView(page, time), `${time} ms`).toEqual(roles);
      expect(await stopRolling(page).boundingBox(), `${time} ms: the button stays put`).toEqual(button);
    }
    // Each role's line is as long as the role.
    const widths = await page.locator('.home-roll-role').evaluateAll((roles) => roles.map((r) => Math.round(r.getBoundingClientRect().width)));
    expect(widths[0]).toBeLessThan(widths[1]!);
    expect(widths[1]).toBeLessThan(widths[2]!);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('the button stops it on a whole word and starts it again, and "/" still opens the search', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    await stopRolling(page).focus();
    await rolesInView(page, 1700);
    await page.keyboard.press('Space');
    await expect(stopRolling(page)).toHaveAttribute('aria-pressed', 'true');
    const stopped = await rolesInView(page);
    expect(stopped).toHaveLength(1);
    await expect.poll(() =>
      page.locator('#home-roll-track').evaluate((track) => track.getAnimations().every((a) => a.playState !== 'running')),
    ).toBe(true);
    const pausedTime = await page.locator('#home-roll-track').evaluate((track) => track.getAnimations()[0]?.currentTime ?? null);
    await settleFrames(page);
    expect(await page.locator('#home-roll-track').evaluate((track) => track.getAnimations()[0]?.currentTime ?? null)).toBe(pausedTime);
    expect(await rolesInView(page)).toEqual(stopped);

    await page.keyboard.press('/');
    await expect(search(page)).toBeFocused();

    await stopRolling(page).click();
    await expect(stopRolling(page)).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => rolesInView(page), { timeout: 6000 }).not.toEqual(stopped);
  });

  test('keeps two lines, with room for the longest role and the button beside it at every width', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    for (const width of [320, 340, 360, 361, 375, 390, 414, 480, 560, 561, 640, 768, 899, 900, 901, 960, 1024, 1100, 1280, 1600]) {
      await page.setViewportSize({ width, height: 800 });
      const m = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const h1 = document.querySelector('#home-title')!;
        return {
          lines: box('#home-title').height / parseFloat(getComputedStyle(h1).fontSize),
          room: box('.home-hero-copy').right - box('#home-roll-stop').right,
          sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(m.lines, `${width} px: two lines`).toBeLessThan(2.5);
      expect(m.room, `${width} px: the button fits`).toBeGreaterThanOrEqual(0);
      expect(m.sideways, `${width} px: no sideways scroll`).toBeLessThanOrEqual(0);
    }
  });

  test('with wider text spacing the role takes its own line, and the button still fits (WCAG 1.4.12)', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
    for (const width of [320, 390, 768, 1024, 1240, 1600]) {
      await page.setViewportSize({ width, height: 800 });
      const m = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const role = document.querySelector('.home-roll-role')!;
        const copy = box('.home-hero-copy').right;
        return {
          button: copy - box('#home-roll-stop').right,
          role: box('#home-roll-stop').left - box('.home-roll').right,
          clipped: role.scrollHeight - role.clientHeight,
          sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      // Half a pixel is rounding.
      expect(m.button, `${width} px: the button fits`).toBeGreaterThan(-0.5);
      expect(m.role, `${width} px: the button is clear of the longest role`).toBeGreaterThan(-0.5);
      expect(m.clipped, `${width} px: a role is as tall as its text`).toBeLessThanOrEqual(1);
      expect(m.sideways, `${width} px: no sideways scroll`).toBeLessThanOrEqual(0);
    }
    expect(await rolesInView(page, 4200)).toEqual(['platform engineers']);
  });

  test('with reduced motion or no JavaScript it is the whole sentence, still, with no button', async ({ browser, baseURL }) => {
    for (const options of [{ reducedMotion: 'reduce' }, { javaScriptEnabled: false }] as const) {
      const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, ...options });
      const page = await context.newPage();
      await page.goto('/');
      const title = page.getByRole('heading', { level: 1 });
      await expect(title).toHaveText(SENTENCE);
      await expect(page.locator('.home-roll')).toBeHidden();
      await expect(page.locator('#home-roll-stop')).toBeHidden();
      // In view, not only in the accessibility tree.
      expect((await page.locator('.home-title-roles').boundingBox())!.width, JSON.stringify(options)).toBeGreaterThan(100);
      await context.close();
    }
  });
});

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
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Browser tools for data analysts, data engineers and platform engineers');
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
    // Desktop keeps all three steps in view: the phone fold (#33) is open, with no summary to click.
    await expect(csvTable(page)).toBeVisible();
    await expect(sqlCode(page)).toBeVisible();
    await expect(sampleFold(page)).toBeHidden();
    // Only a browser that opens the fold with CSS hides its summary: every rule that hides it sits in
    // @supports selector(::details-content), so a browser without it keeps the summary to click.
    const hideRules = await page.evaluate(() => {
      const found: string[][] = [];
      const walk = (rules: CSSRuleList, guards: string[]) => {
        for (const rule of rules) {
          const inner = rule instanceof CSSSupportsRule ? [...guards, rule.conditionText] : guards;
          if (rule instanceof CSSStyleRule && rule.selectorText.includes('home-preview-more') && !rule.selectorText.includes('::') && rule.style.display === 'none') {
            found.push(inner);
          }
          if ('cssRules' in rule) walk((rule as CSSGroupingRule).cssRules, inner);
        }
      };
      for (const sheet of document.styleSheets) walk(sheet.cssRules, []);
      return found;
    });
    expect(hideRules.length).toBeGreaterThan(0);
    for (const guards of hideRules) expect(guards.join(' '), 'summary hidden only under @supports').toMatch(/selector\(::details-content\)/);
    const csvBox = (await csvTable(page).boundingBox())!;
    const sqlBox = (await sqlCode(page).boundingBox())!;
    const chartBox = (await preview.locator('.home-preview-bars').boundingBox())!;
    expect(sqlBox.x, 'CSV and SQL side by side').toBeGreaterThan(csvBox.x + csvBox.width);
    expect(chartBox.y, 'the chart under them').toBeGreaterThan(Math.max(csvBox.y + csvBox.height, sqlBox.y + sqlBox.height));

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

    // "compare two files" → Data Diff ranks first; "compare two lists" → List Comparator.
    await page.goto('/', { waitUntil: 'networkidle' });
    await search(page).fill('compare two files');
    await expect(topMatches(page).getByRole('link').first()).toHaveText('Data Diff and Reconciliation');
    await topMatches(page).getByRole('link', { name: 'Data Diff and Reconciliation' }).click();
    await expect(page).toHaveURL(/\/tools\/data-diff\/$/);

    await page.goto('/', { waitUntil: 'networkidle' });
    await search(page).fill('compare two lists');
    await expect(topMatches(page).getByRole('link').first()).toHaveText('List Comparator');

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
    // ArrowDown moves to the first visible link under the search (SQL Crack or .xlsx workbook guidance).
    await search(page).fill('visualize SQL');
    await search(page).press('ArrowDown');
    await expect(sqlCrack(page)).toBeFocused();
    await search(page).fill('xlsx');
    await expect(page.locator('#home-sql-crack')).toBeHidden();
    await expect(page.locator('#home-excel-hint a')).toBeVisible();
    await search(page).press('ArrowDown');
    await expect(page.locator('#home-excel-hint a')).toBeFocused();
    // Clearing the search hides the list again.
    await search(page).fill('');
    await expect(page.locator('#home-results')).toBeHidden();

    // Nothing was requested from SQL Crack, and no request carried the query.
    expect(w.requests.filter((r) => r.url.includes('sqlcrack'))).toEqual([]);
    expect(w.requests.filter((r) => /visuali[sz]e|query%20flow|sql%20diagram/i.test(r.url))).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('a SQL Crack suggestion counts as a result, not a failed search (#33)', { tag: '@smoke' }, async ({ page, context }) => {
    const w = await watch(page, context);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/', { waitUntil: 'networkidle' });
    const status = page.locator('#tool-filter-status');

    await search(page).fill('visualize sql');
    await expect(sqlCrack(page)).toBeVisible();
    // Right under the suggestion: plainly not a DataOpsKit tool. No "No tools match" anywhere.
    const none = page.locator('#home-results-none');
    await expect(none).toHaveText('No matching DataOpsKit tools');
    const crackBox = (await page.locator('#home-sql-crack').boundingBox())!;
    const noneBox = (await none.boundingBox())!;
    expect(Math.abs(noneBox.y - (crackBox.y + crackBox.height))).toBeLessThan(2);
    await expect(noToolsMatch(page)).toHaveCount(0);
    await expect(status).toHaveText('No matching DataOpsKit tools · 1 suggestion under the search');
    await expect(page.locator('#tool-filter-empty')).toContainText('No matching DataOpsKit tools. See the suggestion under the search.');
    await expect(page.locator('#tool-filter-empty').getByRole('button', { name: 'Clear filters' })).toBeVisible();

    // Plain task words still find their tool, with no suggestion and no note.
    await search(page).fill('query a CSV');
    await expect(topMatches(page).getByRole('link')).toHaveText(['SQL Studio']);
    await expect(sqlCrack(page)).toBeHidden();
    await expect(none).toBeHidden();
    await search(page).fill('compare two files');
    await expect(topMatches(page).getByRole('link').first()).toHaveText('Data Diff and Reconciliation');
    await expect(none).toBeHidden();

    // A search with nothing at all still says so, with the usual empty state.
    await search(page).fill('zzzz-no-tool');
    await expect(page.getByText('No tools match these filters.')).toBeVisible();
    await expect(status).toHaveText(/^No tools match \(\d+ available\)$/);
    await expect(page.locator('#tool-filter-none-suggested')).toBeHidden();

    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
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

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`Phone preview at 390 x 844 (#33, ${colorScheme})`, () => {
    test.use({ colorScheme, viewport: { width: 390, height: 844 } });

    test('the chart and Try link are in the first screen; the CSV and SQL open on demand', { tag: '@smoke' }, async ({
      page,
      context,
      request,
      baseURL,
    }) => {
      const w = await watch(page, context);
      await page.goto('/', { waitUntil: 'networkidle' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      // First screen: the chart and "Try this in SQL Studio", with the fold closed under the chart.
      await expect(page.locator('.home-preview-bars')).toBeInViewport({ ratio: 1 });
      await expect(tryInStudio(page)).toBeInViewport({ ratio: 1 });
      await expect(sampleFold(page)).toHaveText('View sample CSV and SQL');
      await expect(sampleFold(page)).toBeInViewport();
      await expect(csvTable(page)).toBeHidden();
      await expect(sqlCode(page)).toBeHidden();
      const chart = (await page.locator('.home-preview-bars').boundingBox())!;
      expect((await sampleFold(page).boundingBox())!.y).toBeGreaterThan(chart.y + chart.height);

      // On demand: the CSV, then the SQL, under the summary. Closing folds them away again.
      await sampleFold(page).click();
      await expect(page.locator('.home-preview-source')).toHaveAttribute('open', '');
      await expect(csvTable(page)).toBeVisible();
      await expect(sqlCode(page)).toBeVisible();
      await expect(sqlCode(page)).toContainText('GROUP BY region');
      expect((await sqlCode(page).boundingBox())!.y).toBeGreaterThan((await csvTable(page).boundingBox())!.y);
      await sampleFold(page).click();
      await expect(csvTable(page)).toBeHidden();

      // While a search is typed, its results come before the sample: the preview steps aside.
      await search(page).fill('sql');
      await expect(page.locator('.home-preview')).toBeHidden();
      await expect(topMatches(page)).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('heading', { name: 'Available tools' })).toBeInViewport({ ratio: 1 });
      await search(page).fill('');
      await expect(page.locator('.home-preview')).toBeVisible();

      // Still a static picture: nothing of the SQL engine loads.
      expect(w.requests.filter((r) => r.url.includes('/duckdb/') || /\.wasm(\?|$)/.test(r.url))).toEqual([]);
      expect(page.workers()).toEqual([]);
      expect(await cspViolations(page)).toEqual([]);
      expect(w.consoleErrors).toEqual([]);
      await expectCleanNetwork(request, baseURL, w, []);
    });
  });
}

test('the SQL sample fits beside the CSV with room to spare, clear of its copy button (#209)', async ({ page }) => {
  await page.goto('/');
  // The site's own font, so the query is as wide in every browser.
  expect(await sqlCode(page).locator('code').evaluate((code) => getComputedStyle(code).fontFamily)).toContain('JetBrains Mono');
  for (const width of [1024, 1280, 1366, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const fit = await sqlCode(page).evaluate((code) => {
      const text = document.createRange();
      text.selectNodeContents(code);
      const button = document.querySelector('#home-preview-sql-copy')!.getBoundingClientRect();
      const line = text.getBoundingClientRect();
      const room = code.clientWidth - parseFloat(getComputedStyle(code).paddingRight);
      return { spare: room - line.width, scrolls: code.scrollWidth > code.clientWidth, covered: button.bottom > line.top && button.left < line.right };
    });
    expect(fit.spare, `room at ${width}px`).toBeGreaterThanOrEqual(8);
    expect(fit, `at ${width}px`).toMatchObject({ scrolls: false, covered: false });
  }
});

test('home shows the live count and keeps paste guidance in place during a search', async ({ page }) => {
  await page.goto('/');
  const field = search(page);
  const hint = page.locator('.home-input-hint');
  const count = await page.locator('[data-tool-card]').count();
  await expect(field).toHaveAttribute('placeholder', `Search ${count} tools…`);
  await expect(hint).toContainText('Drop a file or paste a snippet outside the search box');
  for (const width of [320, 375, 1366]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 812 });
    await field.clear();
    await page.evaluate(() => document.fonts.ready);
    const box = (await field.boundingBox())!;
    const open = (await page.locator('#home-drop-choose').boundingBox())!;
    expect(Math.abs(box.y - open.y)).toBeLessThan(2);
    await expect(tryInStudio(page)).toBeInViewport({ ratio: 1 });
    const height = (await hint.boundingBox())!.height;
    await field.fill('json');
    await expect(hint).toBeVisible();
    expect((await hint.boundingBox())!.height).toBe(height);
  }
});
