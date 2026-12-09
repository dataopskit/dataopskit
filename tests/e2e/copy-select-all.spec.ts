import { expect, test, type Page } from '@playwright/test';

// #53: Cmd/Ctrl + A inside a query or output box selects only that box, not the page, and each
// box has a copy icon. Select-all runs in every browser; reading the clipboard back needs
// Chromium-only Playwright permissions, as in dat-02.spec.ts.

const sqlEditor = (page: Page) => page.locator('.cm-content').and(page.getByRole('textbox', { name: 'SQL query' }));
const selected = (page: Page) => page.evaluate(() => getSelection()?.toString() ?? '');
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test.describe('Copy and select-all inside a box (#53)', () => {
  test('SQL Studio: a click anywhere in the editor box, then Cmd/Ctrl + A, selects only the query; Copy copies it', async ({ page, context, browserName }) => {
    await page.goto('/tools/sql-studio/', { waitUntil: 'networkidle' });
    await expect(sqlEditor(page)).toBeVisible();

    // The empty lower part of the box, well below the one-line default query.
    await page.locator('.sql-editor-box').scrollIntoViewIfNeeded();
    const box = (await page.locator('.sql-editor-box').boundingBox())!;
    await page.mouse.click(box.x + 60, box.y + box.height - 16);
    await expect(sqlEditor(page)).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    // Nothing outside the editor is selected...
    expect(await selected(page)).not.toContain('SQL Studio');
    // ...and typing replaces the whole query, so the selection was all of it.
    await page.keyboard.type('SELECT 42');
    await expect(sqlEditor(page)).toHaveText('SELECT 42');

    test.skip(browserName !== 'chromium', 'Reading the clipboard requires Chromium-only Playwright permissions.');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: 'Copy SQL query' }).click();
    await expect(page.locator('.sql-editor-box').getByRole('status')).toHaveText('Copied');
    expect(await clipboard(page)).toBe('SELECT 42');
    // "Copied" goes after a moment, so it never describes a later edit.
    await expect(page.locator('.sql-editor-box').getByRole('status')).toHaveText('', { timeout: 4000 });
  });

  test('a read-only output block: Cmd/Ctrl + A selects only its text; Copy copies it', async ({ page, context, browserName }) => {
    await page.goto('/tools/ipv4-cidr-calculator/', { waitUntil: 'networkidle' });
    await page.getByText('Raw JSON output', { exact: true }).click();
    const block = page.getByRole('region', { name: 'Raw JSON output' });
    await expect(block).toContainText('"usableHosts": 254');
    const text = await block.textContent();

    await block.click();
    await expect(block).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    expect(await selected(page)).toBe(text);

    test.skip(browserName !== 'chromium', 'Reading the clipboard requires Chromium-only Playwright permissions.');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: 'Copy raw JSON' }).click();
    await expect(page.locator('.code-box').getByRole('status')).toHaveText('Copied');
    expect(await clipboard(page)).toBe(text);
  });

  test('home page preview: Cmd/Ctrl + A selects only the sample query; Copy copies it', async ({ page, context, browserName }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    const query = page.getByRole('region', { name: 'Sample SQL query' });
    await expect(query).toBeVisible();
    const text = await query.textContent();
    expect(text).toMatch(/^SELECT region,/);

    await query.click();
    await page.keyboard.press('ControlOrMeta+a');
    expect(await selected(page)).toBe(text);

    test.skip(browserName !== 'chromium', 'Reading the clipboard requires Chromium-only Playwright permissions.');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: 'Copy SQL query' }).click();
    await expect(page.locator('#home-preview-sql-status')).toHaveText('Copied');
    expect(await clipboard(page)).toBe(text);
  });
});
