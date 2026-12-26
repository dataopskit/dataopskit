/**
 * Quick-open tool search on every page (issue #69): `/` and ⌘K / Ctrl+K, the header's Search
 * button, ranking by ID and name, the combobox keys, focus return, the keys left alone in fields
 * and editors, and the network audit.
 */
import { expect, test, type Page } from '@playwright/test';
import { trackCsp, cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { pasteText } from './paste.ts';

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Search tools' });
const search = (page: Page) => dialog(page).getByRole('combobox', { name: 'Search tools' });
const options = (page: Page) => dialog(page).getByRole('option');
const selected = (page: Page) => dialog(page).getByRole('option', { selected: true });
const searchButton = (page: Page) => page.getByRole('button', { name: 'Search tools' });

test.describe('Quick-open tool search (issue #69)', () => {
  test('`/` on a tool page: filter by ID, Enter opens the tool; clean network, no CSP violations', { tag: '@smoke' }, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    await expect(dialog(page)).toBeHidden();
    w.inputStarted();

    await page.locator('body').press('/');
    await expect(dialog(page)).toBeVisible();
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveValue('');
    // The list loads on first use, so wait for it before counting.
    await expect(options(page).first()).toBeVisible();
    const total = await options(page).count();
    expect(total).toBeGreaterThanOrEqual(16);
    await expect(dialog(page).getByRole('status')).toHaveText(`Showing all ${total} tools`);

    // The exact ID ranks first and is selected; the combobox points at it.
    await page.keyboard.type('SQL-04');
    await expect(selected(page)).toHaveCount(1);
    await expect(selected(page)).toContainText('SQL Studio');
    await expect(options(page).first()).toContainText('SQL-04');
    const activeId = await selected(page).getAttribute('id');
    await expect(search(page)).toHaveAttribute('aria-activedescendant', activeId!);

    // Opening loaded only the list's own files, from this site's /_astro/ with fixed addresses
    // (quick-open-on-demand.spec.ts); filtering made no request. Audit before Enter loads the next page.
    for (const r of w.requests.filter((r) => r.afterInput)) expect(new URL(r.url).pathname, r.url).toMatch(/^\/_astro\/[^?]+$/);
    await expectCleanNetwork(request, baseURL, w, ['SQL-04']);
    expect(await cspViolations(page)).toEqual([]);

    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/tools\/sql-studio\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('SQL Studio');
    await expect(dialog(page)).toBeHidden();
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('⌘K and Ctrl+K on a tool page: filter by name, arrow keys move and wrap, Enter opens', { tag: '@smoke' }, async ({ page }) => {
    await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'networkidle' });

    await page.keyboard.press('Meta+k');
    await expect(search(page)).toBeFocused();
    // ⌘K again closes it.
    await page.keyboard.press('Meta+k');
    await expect(dialog(page)).toBeHidden();

    await page.keyboard.press('Control+k');
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('cron');
    await expect(options(page).first()).toContainText('Cron Lab');
    await expect(selected(page)).toContainText('Cron Lab');

    // A query that matches several tools: Down moves, Up from the first wraps to the last.
    await search(page).fill('sql');
    const shown = await options(page).count();
    expect(shown).toBeGreaterThan(1);
    // One option at a time: Playwright's Firefox crashes this page on allTextContents() here.
    const names: string[] = [];
    for (let i = 0; i < shown; i++) names.push((await options(page).nth(i).textContent()) ?? '');
    await expect(selected(page)).toHaveText(names[0]!);
    await page.keyboard.press('ArrowDown');
    await expect(selected(page)).toHaveText(names[1]!);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect(selected(page)).toHaveText(names[shown - 1]!);
    await expect(search(page)).toBeFocused();

    // No match: an empty state, and Enter does nothing.
    await search(page).fill('zzz-no-such-tool');
    await expect(options(page)).toHaveCount(0);
    await expect(dialog(page).getByText('No tools match.')).toBeVisible();
    await expect(search(page)).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/tools\/ipv4-cidr-calculator\/$/);

    await search(page).fill('cron lab');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/tools\/scheduler-cron-lab\/$/);
  });

  test('Esc, Close and a backdrop click close it and return focus to where it was', async ({ page, browserName }) => {
    test.skip(browserName === 'webkit', 'WebKit, like Safari, does not focus a button on click, so focus has no button to return to.');
    await page.goto('/tools/unix-epoch-converter/', { waitUntil: 'networkidle' });

    // Opened by a shortcut: focus goes back to the control that had it.
    const theme = page.locator('#theme-toggle');
    await theme.focus();
    await page.keyboard.press('Control+k');
    await expect(search(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expect(theme).toBeFocused();

    // Opened by the header button: focus goes back to the button.
    await searchButton(page).click();
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('jwt');
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expect(searchButton(page)).toBeFocused();

    // Reopening starts with an empty query and the full list.
    await searchButton(page).click();
    await expect(search(page)).toHaveValue('');
    await dialog(page).getByRole('button', { name: 'Close' }).click();
    await expect(dialog(page)).toBeHidden();
    await expect(searchButton(page)).toBeFocused();

    // Tab and Shift+Tab stay inside the dialog, between Close and the field.
    await searchButton(page).click();
    const closeButton = dialog(page).getByRole('button', { name: 'Close' });
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(search(page)).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(closeButton).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(search(page)).toBeFocused();

    // A click on the backdrop closes it.
    await page.mouse.click(5, 5);
    await expect(dialog(page)).toBeHidden();
    await expect(searchButton(page)).toBeFocused();
  });

  test('home page: the keys focus the in-page filter; the header button opens quick-open', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    const filter = page.getByLabel('Find a tool');

    await page.locator('body').press('/');
    await expect(filter).toBeFocused();
    await expect(dialog(page)).toBeHidden();
    await page.getByRole('heading', { level: 1 }).click();
    await page.keyboard.press('Meta+k');
    await expect(filter).toBeFocused();
    await expect(dialog(page)).toBeHidden();
    // The in-page filter declares the shortcuts, so the header button doesn't.
    await expect(searchButton(page)).not.toHaveAttribute('aria-keyshortcuts', /./);

    await searchButton(page).click();
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('snf01');
    await expect(selected(page)).toContainText('Snowflake Warehouse Idle Credits');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/tools\/snowflake-warehouse-idle-credits\/$/);
  });

  test('synonyms, one typo and "Did you mean" in quick-open and the home filter (#187)', async ({ page }) => {
    await trackCsp(page);
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    await searchButton(page).click();
    await expect(search(page)).toBeFocused();
    for (const [query, name] of [
      ['crontab', 'Scheduler-aware Cron Lab'],
      ['timestamp', 'Unix Epoch Converter'],
      ['duckdb', 'SQL Studio'],
      ['compare', 'Data Diff and Reconciliation'],
      ['reconcile', 'Data Diff and Reconciliation'],
      ['cost', 'Snowflake Warehouse Idle Credits'],
      ['type mapping', 'Warehouse Data Type Mapper'],
      ['crontba', 'Scheduler-aware Cron Lab'],
    ] as const) {
      await search(page).fill(query);
      await expect(options(page).first(), query).toContainText(name);
      await expect(selected(page), query).toContainText(name);
      await expect(dialog(page).getByText('Did you mean…'), query).toBeHidden();
    }

    // Nothing within one typo: the closest tools are offered, still selectable, with a way out.
    await search(page).fill('cronjob');
    await expect(dialog(page).getByText('Did you mean…')).toBeVisible();
    await expect(options(page)).toHaveCount(1);
    await expect(selected(page)).toContainText('Scheduler-aware Cron Lab');
    await expect(dialog(page).getByRole('status')).toHaveText('No tools match. Did you mean Scheduler-aware Cron Lab?');
    const suggestLink = dialog(page).getByRole('link', { name: 'Suggest a tool' });
    await expect(suggestLink).toBeVisible();
    // Tab goes field → Close → Suggest a tool → field.
    await page.keyboard.press('Tab');
    await expect(dialog(page).getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(suggestLink).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(search(page)).toBeFocused();

    await search(page).fill('kubernetes');
    await expect(options(page)).toHaveCount(0);
    await expect(dialog(page).getByText('Did you mean…')).toBeHidden();
    await expect(suggestLink).toBeVisible();
    await expect(dialog(page).getByRole('status')).toHaveText(/^No tools match/);
    await page.keyboard.press('Escape');
    expect(await cspViolations(page)).toEqual([]);

    await page.goto('/', { waitUntil: 'networkidle' });
    const filter = page.getByLabel('Find a tool');
    const visible = page.locator('#tool-grid [data-tool-card]:visible');
    await filter.fill('timestmp');
    await expect(page.locator('#tool-grid [data-tool-id="ORC-04"]')).toBeVisible();
    await filter.fill('cronjob');
    await expect(visible).toHaveCount(0);
    const didYouMean = page.locator('#tool-filter-suggest');
    await expect(didYouMean).toHaveText('Did you mean Scheduler-aware Cron Lab?');
    await expect(didYouMean.getByRole('link', { name: 'Scheduler-aware Cron Lab' })).toHaveAttribute(
      'href',
      /\/tools\/scheduler-cron-lab\/$/,
    );
    await expect(page.locator('#tool-filter-empty').getByRole('link', { name: 'Suggest a tool' })).toBeVisible();
    await filter.fill('kubernetes');
    await expect(didYouMean).toBeHidden();
    expect(await cspViolations(page)).toEqual([]);
  });

  test('`/` and ⌘K stay with a text input and the SQL Studio editor', async ({ page }) => {
    await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'networkidle' });
    const cidr = page.getByLabel('IPv4 address / prefix');
    await cidr.fill('');
    await cidr.pressSequentially('10.0.0.0/8');
    await expect(cidr).toHaveValue('10.0.0.0/8');
    await cidr.press('Control+k');
    await cidr.press('Meta+k');
    await expect(dialog(page)).toBeHidden();
    await expect(cidr).toBeFocused();

    await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
    const editor = page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
    await editor.press('ControlOrMeta+a');
    await editor.pressSequentially('SELECT 4 / 2');
    await expect(editor).toHaveText('SELECT 4 / 2');
    await editor.press('Control+k');
    await editor.press('Meta+k');
    await expect(dialog(page)).toBeHidden();
    await expect(editor).toBeFocused();

    // Outside the editor the keys work again.
    await page.getByRole('heading', { level: 1 }).click();
    await page.keyboard.press('/');
    await expect(search(page)).toBeFocused();
  });

  test('the header button works at phone width and the dialog fits the screen', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 700 }, hasTouch: true });
    const page = await context.newPage();
    await page.goto('/tools/json-formatter/', { waitUntil: 'networkidle' });
    await searchButton(page).tap();
    await expect(dialog(page)).toBeVisible();
    const box = await dialog(page).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(375);
    expect(box!.y + box!.height).toBeLessThanOrEqual(700);
    await dialog(page).getByRole('option', { name: /SQL Studio/ }).tap();
    await expect(page).toHaveURL(/\/tools\/sql-studio\/$/);
    await context.close();
  });
});

test.describe('Quick-open offers SQL Crack, as the home page does (#58)', () => {
  for (const path of ['/changelog/', '/tools/sql-studio/']) {
    test(`a search about drawing SQL suggests SQL Crack on ${path}, not "No tools match"`, { tag: '@smoke' }, async ({ page }) => {
      await page.goto(path, { waitUntil: 'networkidle' });
      await searchButton(page).click();
      await expect(search(page)).toBeFocused();
      await page.keyboard.type('visualize sql');

      const crack = dialog(page).getByRole('link', { name: /Visualize query flow in SQL Crack/ });
      await expect(crack).toBeVisible();
      // The same fixed link as the home page: it never carries the search.
      await expect(crack).toHaveAttribute('href', 'https://sqlcrack.com/');
      await expect(crack).toHaveAttribute('target', '_blank');
      await expect(dialog(page).getByText('External site. Draws SQL as a diagram; your search is not sent.')).toBeVisible();
      await expect(dialog(page).getByRole('status')).toHaveText(/^No matching DataOpsKit tools · 1 suggestion under the search$/);
      await expect(dialog(page).getByText('No tools match.')).toBeHidden();
      await expect(dialog(page).getByRole('link', { name: 'Suggest a tool' })).toBeHidden();

      // Tab stays in the dialog and reaches the link: field, Close, SQL Crack, back to the field.
      await page.keyboard.press('Tab');
      await expect(dialog(page).getByRole('button', { name: 'Close' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(crack).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(search(page)).toBeFocused();

      // Any other search with no match still says so, without SQL Crack.
      await search(page).fill('zzqx nothing');
      await expect(crack).toBeHidden();
      await expect(dialog(page).getByText('No tools match.')).toBeVisible();
      await expect(dialog(page).getByRole('link', { name: 'Suggest a tool' })).toBeVisible();
    });
  }

  test('a search that matches tools and also asks about SQL diagrams shows both', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    await searchButton(page).click();
    await page.keyboard.type('sql diagram');
    const crack = dialog(page).getByRole('link', { name: /Visualize query flow in SQL Crack/ });
    await expect(crack).toBeVisible();
    const shown = await options(page).count();
    if (shown > 0) {
      await expect(dialog(page).getByRole('status')).toContainText('· 1 suggestion under the search');
      await expect(dialog(page).getByText('No tools match.')).toBeHidden();
    }
  });

  test('keyboard navigation (arrows, Enter, Escape, Tab, Backspace) with and without paste offers', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    await searchButton(page).click();
    await expect(search(page)).toBeFocused();

    // Without paste offers: Backspace narrows/widens the list as usual.
    await page.keyboard.type('sql04');
    await expect(options(page)).toHaveCount(1);
    await expect(selected(page)).toContainText('SQL Studio');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await expect(search(page)).toHaveValue('sql');
    expect(await options(page).count()).toBeGreaterThan(1);
    await page.keyboard.press('ArrowDown');
    await expect(search(page)).toHaveAttribute('aria-activedescendant', /quick-open-/);

    // Paste a cron expression that produces multiple paste offers; list hides and aria-activedescendant clears.
    const pasteOffers = dialog(page).locator('#quick-open-paste-offers');
    const offerControls = pasteOffers.locator('button, a');
    // pasteText works around Firefox ignoring clipboardData in the ClipboardEvent constructor (#167).
    const pasteCron = () => pasteText(page, '0 9 * * MON-FRI', '#quick-open-input');
    await pasteCron();
    await expect(pasteOffers).toBeVisible();
    expect(await offerControls.count()).toBeGreaterThan(1);
    await expect(search(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(search(page)).not.toHaveAttribute('aria-activedescendant', /./);

    // ArrowDown / ArrowUp move focus across visible paste offers without mutating the hidden tool listbox.
    await page.keyboard.press('ArrowDown');
    await expect(offerControls.nth(0)).toBeFocused();
    await expect(search(page)).not.toHaveAttribute('aria-activedescendant', /./);
    await page.keyboard.press('ArrowDown');
    await expect(offerControls.nth(1)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(offerControls.nth(0)).toBeFocused();

    // Tab cycles through paste offers → Close → search field without leaving the dialog.
    const closeButton = dialog(page).getByRole('button', { name: 'Close' });
    const offerCount = await offerControls.count();
    for (let i = 1; i < offerCount; i += 1) {
      await page.keyboard.press('Tab');
      await expect(offerControls.nth(i)).toBeFocused();
    }
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(search(page)).toBeFocused();

    // Backspace from the empty search field dismisses paste offers and restores the full tool list.
    await page.keyboard.press('Backspace');
    await expect(pasteOffers).toBeHidden();
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveAttribute('aria-expanded', 'true');
    expect(await options(page).count()).toBeGreaterThanOrEqual(16);

    // Paste again, move to an offer, press Backspace from the offer to dismiss and return focus to search.
    await pasteCron();
    await expect(pasteOffers).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(offerControls.nth(0)).toBeFocused();
    await page.keyboard.press('Backspace');
    await expect(pasteOffers).toBeHidden();
    await expect(search(page)).toBeFocused();

    // Paste again: Escape closes the dialog and returns focus to the header Search button.
    await pasteCron();
    await expect(pasteOffers).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();

    // Paste again: Enter from the search field opens the first offer's tool page.
    await searchButton(page).click();
    await pasteCron();
    await expect(pasteOffers).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/tools\/scheduler-cron-lab\/$/);
  });

  test('searching xlsx explains how to copy cells into Paste to Table without claiming .xlsx files open', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    await searchButton(page).click();
    await search(page).fill('xlsx');
    await expect(options(page)).toHaveCount(0);
    await expect(dialog(page).getByText(/does not open \.xlsx files directly/i)).toBeVisible();
    await expect(dialog(page).getByRole('link', { name: 'Paste copied cells into Paste to Table' })).toBeVisible();

    await search(page).fill('excel to sql');
    await expect(options(page).first()).toContainText('Paste to Table');
    await expect(dialog(page).getByText(/does not open \.xlsx files directly/i)).toBeVisible();
  });
});
