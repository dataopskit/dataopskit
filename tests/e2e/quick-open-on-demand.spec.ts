/**
 * Quick-open loads its tool list and its search and paste code on first use (scripts/quick-open.ts),
 * so pages don't carry them. What is typed or pasted while the list loads is kept and applied once,
 * a failed load says so and the next try loads again, the saved offline copy serves the list, and
 * without JavaScript every page still links to the full list of tools.
 */
import { expect, test, type Page, type Route } from '@playwright/test';
import { trackCsp, cspViolations, expectCleanNetwork, watch } from './data-studio.ts';
import { startOfflineCopy } from './harness/offline.ts';
import { pasteText } from './paste.ts';

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Search tools' });
const search = (page: Page) => dialog(page).getByRole('combobox', { name: 'Search tools' });
const options = (page: Page) => dialog(page).getByRole('option');
const selected = (page: Page) => dialog(page).getByRole('option', { selected: true });
const status = (page: Page) => dialog(page).getByRole('status');
const searchButton = (page: Page) => page.getByRole('button', { name: 'Search tools' });
const LOADING = 'Loading the tool list…';
const FAILED = 'The tool list didn’t load. Check your connection, then try again.';
const CATALOG = '**/_astro/quick-open.*.json';

/** Holds the tool list's file until release() is called: a slow connection the test controls. */
async function holdCatalog(page: Page): Promise<{ release: () => void; requested: Promise<void> }> {
  let release!: () => void;
  let requested!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const asked = new Promise<void>((r) => (requested = r));
  await page.route(CATALOG, async (route: Route) => {
    requested();
    await gate;
    await route.continue();
  });
  return { release, requested: asked };
}

/** A paste with this text into the search field; true when the page took it. */
const paste = (page: Page, text: string) => pasteText(page, text, '#quick-open-input');

test.describe('Quick-open loads its list on first use', () => {
  test('pages carry no tool list; the first use loads only fixed same-origin files, none built from input', { tag: '@smoke' }, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto('/about/', { waitUntil: 'networkidle' });
    await expect(page.locator('#quick-open-list a')).toHaveCount(0);
    expect(w.requests.some((r) => /quick-open\.[0-9a-f]{12}\.json$/.test(r.url))).toBe(false);

    w.inputStarted();
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('epoch');
    await expect(selected(page)).toContainText('Unix Epoch Converter');

    const used = w.requests.filter((r) => r.afterInput).map((r) => new URL(r.url));
    expect(used.some((u) => /^\/_astro\/quick-open\.[0-9a-f]{12}\.json$/.test(u.pathname))).toBe(true);
    for (const u of used) {
      expect(u.origin, u.href).toBe(new URL(baseURL!).origin);
      expect(u.pathname, u.href).toMatch(/^\/_astro\//);
      expect(u.search, u.href).toBe('');
    }
    await expectCleanNetwork(request, baseURL, w, ['epoch']);
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('pointing at the Search button loads the list before the click', async ({ page }) => {
    await page.goto('/about/', { waitUntil: 'networkidle' });
    const loaded = page.waitForResponse(/\/_astro\/quick-open\.[0-9a-f]{12}\.json$/);
    await searchButton(page).hover();
    await loaded;
    await searchButton(page).click();
    await expect(search(page)).toBeFocused();
    await expect(options(page).first()).toBeVisible();
    expect(await options(page).count()).toBeGreaterThanOrEqual(16);
  });

  test('while the list loads: the first key, the text, the arrows and Enter are all kept', { tag: '@smoke' }, async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);

    // The box opens and takes focus at once; it says the list is on its way.
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    await expect(status(page)).toHaveText(LOADING);
    await page.keyboard.type('cron');
    await page.keyboard.press('Enter');
    await slow.requested;
    await expect(search(page)).toHaveValue('cron');
    await expect(options(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/tools\/jwt-inspector\/$/);

    // When it arrives, the search ranks what was typed, and Enter opens the best match for it.
    slow.release();
    await expect(page).toHaveURL(/\/tools\/scheduler-cron-lab\/$/);
  });

  test('arrow keys pressed while loading move the selection once the list arrives', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);
    await page.keyboard.press('Control+k');
    await page.keyboard.type('sql');
    await page.keyboard.press('ArrowDown');
    await slow.requested;
    slow.release();
    await expect(options(page).first()).toBeVisible();
    const second = options(page).nth(1);
    const secondHref = await second.getAttribute('href');
    await expect(selected(page)).toHaveText((await second.textContent())!);
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveValue('sql');

    // Down, then Enter, both while loading: Enter opens the option Down moved to.
    await page.keyboard.press('Escape');
    await page.reload({ waitUntil: 'networkidle' });
    const again = await holdCatalog(page);
    await page.keyboard.press('Control+k');
    await page.keyboard.type('sql');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await again.requested;
    again.release();
    await page.waitForURL((url) => url.pathname === secondHref);
  });

  test('Esc while loading closes the box and returns focus; the list is ready next time', async ({ page }) => {
    await page.goto('/tools/unix-epoch-converter/', { waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);
    const theme = page.locator('#theme-toggle');
    await theme.focus();
    await page.keyboard.press('Control+k');
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('cron');
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expect(theme).toBeFocused();

    await slow.requested;
    slow.release();
    await page.waitForResponse(/\/_astro\/quick-open\.[0-9a-f]{12}\.json$/);
    // Nothing typed before the close carries over: the box opens empty, with every tool.
    await page.keyboard.press('Control+k');
    await expect(search(page)).toHaveValue('');
    await expect(options(page).first()).toBeVisible();
    const total = await options(page).count();
    expect(total).toBeGreaterThanOrEqual(16);
    await expect(status(page)).toHaveText(`Showing all ${total} tools`);
  });

  test('a paste while loading is read from its event, offered once, and never leaves the page', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const w = await watch(page, context);
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    w.inputStarted();
    const cron = '17 9 * * MON-FRI';
    expect(await paste(page, cron)).toBe(true);
    // Held, not typed into the field.
    await expect(search(page)).toHaveValue('');
    await slow.requested;
    slow.release();

    const offers = dialog(page).locator('#quick-open-paste-offers li');
    await expect(offers.first()).toBeVisible();
    // One item at a time: Playwright's Firefox crashes this page on evaluateAll() here.
    const ids: string[] = [];
    for (let i = 0; i < (await offers.count()); i++) ids.push((await offers.nth(i).getAttribute('data-tool-id')) ?? '');
    expect(ids[0]).toBe('ORC-01');
    expect(new Set(ids).size).toBe(ids.length);
    await expect(search(page)).toHaveValue('');
    await expect(search(page)).toHaveAttribute('aria-expanded', 'false');
    await expectCleanNetwork(request, baseURL, w, ['MON-FRI']);

    // Text no tool reads is a search: it lands in the field once, where the caret was.
    await page.keyboard.press('Escape');
    await page.reload({ waitUntil: 'networkidle' });
    const slower = await holdCatalog(page);
    await page.locator('body').press('/');
    await page.keyboard.type('sql ');
    expect(await paste(page, 'studio')).toBe(true);
    await slower.requested;
    slower.release();
    await expect(selected(page)).toContainText('SQL Studio');
    await expect(search(page)).toHaveValue('sql studio');
    expect(await cspViolations(page)).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('paste + Enter while loading opens the best match for the pasted text', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    expect(await paste(page, 'yaml')).toBe(true);
    await page.keyboard.press('Enter');
    await slow.requested;
    slow.release();
    await expect(page).toHaveURL(/\/tools\/yaml-json-toml-converter\/$/);
  });

  test('paste + ArrowDown + Enter while loading opens the second match for the pasted text', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    await page.locator('body').press('/');
    await expect(options(page).first()).toBeVisible();
    await page.keyboard.type('yaml');
    const secondYamlHref = await options(page).nth(1).getAttribute('href');
    expect(secondYamlHref).toBeTruthy();
    await page.keyboard.press('Escape');

    await page.reload({ waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    expect(await paste(page, 'yaml')).toBe(true);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await slow.requested;
    slow.release();
    await page.waitForURL((url) => url.pathname === secondYamlHref);
  });

  test('typing, paste, then Enter while loading uses the combined search', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('sql ');
    expect(await paste(page, 'studio')).toBe(true);
    await page.keyboard.press('Enter');
    await slow.requested;
    slow.release();
    await expect(page).toHaveURL(/\/tools\/sql-studio\/$/);
  });

  test('typing after Enter while loading does not change what Enter opens', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const first = await holdCatalog(page);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('cron');
    await page.keyboard.press('Enter');
    await page.keyboard.type('zzzz');
    await first.requested;
    first.release();
    await expect(page).toHaveURL(/\/tools\/scheduler-cron-lab\/$/);

    await page.unroute(CATALOG);
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const second = await holdCatalog(page);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    expect(await paste(page, 'yaml')).toBe(true);
    await page.keyboard.press('Enter');
    await page.keyboard.type('zzzz');
    await second.requested;
    second.release();
    await expect(page).toHaveURL(/\/tools\/yaml-json-toml-converter\/$/);
  });

  test('a paste with offers + Enter while loading takes the first offer and hands off the snippet', async ({ page }) => {
    await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
    const slow = await holdCatalog(page);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    expect(await paste(page, '17 9 * * MON-FRI')).toBe(true);
    await page.keyboard.press('Enter');
    await slow.requested;
    slow.release();
    await expect(page).toHaveURL(/\/tools\/scheduler-cron-lab\/$/);
    expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');
    await expect(page.getByLabel('Cron expression', { exact: true })).toHaveValue('17 9 * * MON-FRI');
  });

  test('delayed and ready Quick-Open match on offer arrows, Backspace, and selection-replace typing', async ({ page }) => {
    const cron = '17 9 * * MON-FRI';
    // Like a real browser paste: if the page didn't preventDefault(), insert the text at the selection.
    async function browserPaste(text: string) {
      const taken = await paste(page, text);
      if (!taken) await page.keyboard.insertText(text);
      return taken;
    }

    // 1. Paste cron -> ArrowDown twice -> Enter opens the second offer (Airflow Explainer) in both ready and delayed modes.
    for (const delayed of [false, true]) {
      await page.unroute(CATALOG);
      await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
      const slow = delayed ? await holdCatalog(page) : null;
      await page.locator('body').press('/');
      await expect(search(page)).toBeFocused();
      if (!delayed) await expect(options(page).first()).toBeVisible();
      expect(await browserPaste(cron)).toBe(true);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      if (slow) {
        await slow.requested;
        slow.release();
      }
      await expect(page).toHaveURL(/\/tools\/airflow-logical-date-explainer\/$/);
      expect(new URL(page.url()).search + new URL(page.url()).hash).toBe('');
    }

    // 2. Paste cron -> Backspace dismisses offers in both ready and delayed modes (and plain paste -> Backspace trims one char).
    for (const delayed of [false, true]) {
      await page.unroute(CATALOG);
      await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
      const slow = delayed ? await holdCatalog(page) : null;
      await page.locator('body').press('/');
      await expect(search(page)).toBeFocused();
      if (!delayed) await expect(options(page).first()).toBeVisible();
      expect(await browserPaste(cron)).toBe(true);
      await page.keyboard.press('Backspace');
      if (slow) {
        await slow.requested;
        slow.release();
      }
      await expect(dialog(page).locator('#quick-open-paste-offers')).toBeHidden();
      await expect(options(page).first()).toBeVisible();
      await expect(search(page)).toBeFocused();
      await expect(search(page)).toHaveValue('');

      await page.keyboard.press('Escape');
      await page.unroute(CATALOG);
      await page.reload({ waitUntil: 'networkidle' });
      const slowPlain = delayed ? await holdCatalog(page) : null;
      await page.locator('body').press('/');
      await expect(search(page)).toBeFocused();
      if (!delayed) await expect(options(page).first()).toBeVisible();
      await browserPaste('yaml');
      await page.keyboard.press('Backspace');
      if (slowPlain) {
        await slowPlain.requested;
        slowPlain.release();
      }
      await expect(search(page)).toHaveValue('yam');
      await expect(selected(page)).toContainText('YAML, JSON & TOML Converter');
    }

    // 3. Type sql -> Select all -> Paste yam -> Type l -> Enter opens YAML Converter in both ready and delayed modes.
    for (const delayed of [false, true]) {
      await page.unroute(CATALOG);
      await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
      const slow = delayed ? await holdCatalog(page) : null;
      await page.locator('body').press('/');
      await expect(search(page)).toBeFocused();
      if (!delayed) await expect(options(page).first()).toBeVisible();
      await page.keyboard.type('sql');
      await page.keyboard.press('ControlOrMeta+a');
      await browserPaste('yam');
      await page.keyboard.type('l');
      await page.keyboard.press('Enter');
      if (slow) {
        await slow.requested;
        slow.release();
      }
      await expect(page).toHaveURL(/\/tools\/yaml-json-toml-converter\/$/);
    }

    // 4. Backspace at the start of the field deletes only text pasted at the caret, and does nothing at position 0.
    for (const delayed of [false, true]) {
      await page.unroute(CATALOG);
      await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
      const slow = delayed ? await holdCatalog(page) : null;
      await page.locator('body').press('/');
      await expect(search(page)).toBeFocused();
      if (!delayed) await expect(options(page).first()).toBeVisible();
      await page.keyboard.type('yaml');
      await search(page).evaluate((el: HTMLInputElement) => el.setSelectionRange(0, 0));
      await browserPaste('x');
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Enter');
      if (slow) {
        await slow.requested;
        slow.release();
      }
      await expect(page).toHaveURL(/\/tools\/yaml-json-toml-converter\/$/);

      // Without a paste: Backspace at position 0 leaves "yaml" untouched.
      await page.unroute(CATALOG);
      await page.goto('/tools/jwt-inspector/', { waitUntil: 'networkidle' });
      const slowNoPaste = delayed ? await holdCatalog(page) : null;
      await page.locator('body').press('/');
      await expect(search(page)).toBeFocused();
      if (!delayed) await expect(options(page).first()).toBeVisible();
      await page.keyboard.type('yaml');
      await search(page).evaluate((el: HTMLInputElement) => el.setSelectionRange(0, 0));
      await page.keyboard.press('Backspace');
      if (slowNoPaste) {
        await slowNoPaste.requested;
        slowNoPaste.release();
      }
      await expect(search(page)).toHaveValue('yaml');
      await expect(selected(page)).toContainText('YAML, JSON & TOML Converter');
    }
  });

  test('a failed load says so in plain words, and Try again loads it', { tag: '@smoke' }, async ({ page, context }) => {
    await trackCsp(page);
    await page.goto('/tools/json-formatter/', { waitUntil: 'networkidle' });
    // No connection and no saved copy: neither the code nor the list can load.
    await context.setOffline(true);
    await page.locator('body').press('/');
    await expect(search(page)).toBeFocused();
    await page.keyboard.type('cron');
    await expect(status(page)).toHaveText(FAILED);
    const retry = dialog(page).getByRole('button', { name: 'Try again' });
    const allTools = dialog(page).getByRole('link', { name: 'See all tools on the home page' });
    await expect(retry).toBeVisible();
    await expect(allTools).toHaveAttribute('href', '/');
    // Tab reaches both, and stays in the box.
    await page.keyboard.press('Tab');
    await expect(dialog(page).getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(retry).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(allTools).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(search(page)).toBeFocused();

    // Still offline: trying again fails again, and says so again.
    await retry.click();
    await expect(status(page)).toHaveText(FAILED);

    // Back online, the next try loads it, and what was typed is searched.
    await context.setOffline(false);
    await retry.click();
    await expect(retry).toBeHidden();
    await expect(search(page)).toBeFocused();
    await expect(search(page)).toHaveValue('cron');
    await expect(selected(page)).toContainText('Cron Lab');
    expect(await cspViolations(page)).toEqual([]);
  });

  test('after a failed load, closing and opening again loads it', async ({ page }) => {
    await page.goto('/about/', { waitUntil: 'networkidle' });
    let fail = true;
    await page.route(CATALOG, (route) => (fail ? route.abort('internetdisconnected') : route.continue()));
    await searchButton(page).click();
    await expect(status(page)).toHaveText(FAILED);
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    fail = false;
    await searchButton(page).click();
    await expect(options(page).first()).toBeVisible();
    expect(await options(page).count()).toBeGreaterThanOrEqual(16);
    await expect(dialog(page).getByRole('button', { name: 'Try again' })).toBeHidden();
  });

  test('works offline from the saved copy', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto('/', { waitUntil: 'networkidle' });
    await startOfflineCopy(page);
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', { timeout: 30_000 });

    await context.setOffline(true);
    await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('IPv4 CIDR Calculator');
    await page.locator('body').press('/');
    await page.keyboard.type('base64');
    await expect(selected(page)).toContainText('Base64');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/tools\/base64-url-encoder\/$/);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('without JavaScript, every page links to the list of all tools, and Home and category pages list them', async ({
    browser,
    request,
  }) => {
    const html = await (await request.get('/about/')).text();
    const catalogPath = html.match(/data-catalog="(\/_astro\/quick-open\.[0-9a-f]{12}\.json)"/)?.[1];
    expect(catalogPath).toBeTruthy();
    const catalog = (await (await request.get(catalogPath!)).json()) as { tools: Array<{ slug: string; category: string }> };
    const slugs = catalog.tools.map((t) => t.slug).sort();
    expect(slugs.length).toBeGreaterThanOrEqual(16);

    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    const toolLinks = () =>
      page.locator('main a[href^="/tools/"]').evaluateAll((links) => [
        ...new Set(links.map((a) => (a.getAttribute('href') ?? '').replace(/[?#].*$/, '').replace(/^\/tools\/|\/$/g, ''))),
      ]);
    for (const path of ['/about/', '/tools/jwt-inspector/']) {
      await page.goto(path);
      await expect(page.locator('header').getByRole('link', { name: 'Tools', exact: true })).toHaveAttribute('href', '/');
      await expect(page.locator('header a.brand')).toHaveAttribute('href', '/');
    }
    await page.goto('/');
    expect((await toolLinks()).sort()).toEqual(slugs);
    await page.goto('/categories/networking/');
    const networking = await toolLinks();
    expect(networking.length).toBeGreaterThan(1);
    for (const slug of networking) expect(slugs).toContain(slug);
    await context.close();
  });
});
