import { expect, test, type Page } from '@playwright/test';
import { openOfflinePanel, startOfflineCopy } from './harness/offline.ts';
import { sampleActions, tools } from './harness/tool-samples.ts';

const WIDTH = 320;
const HEIGHT = 640;

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function checkReflow(page: Page, state: string) {
  const { width, scrollWidth, offenders } = await page.evaluate(async () => {
    await document.fonts.ready;
    const { clientWidth: width, scrollWidth } = document.documentElement;
    const offenders = scrollWidth > width ? Array.from(document.body.querySelectorAll<HTMLElement>('*'))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        if (!rect.width || rect.right <= width + 1) return false;
        for (let ancestor = element.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
          if (getComputedStyle(ancestor).overflowX !== 'visible') return false;
        }
        return true;
      })
      .slice(0, 8)
      .map((element) => `${element.tagName.toLowerCase()}.${element.className} ${Math.ceil(element.getBoundingClientRect().right)}px`)
      : [];
    return { width, scrollWidth, offenders };
  });
  expect(width).toBe(WIDTH);
  expect.soft(scrollWidth, `${state} overflows: ${offenders.join(', ')}`).toBeLessThanOrEqual(width);
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`320 px reflow (${colorScheme})`, () => {
    test.use({ colorScheme, viewport: { width: WIDTH, height: HEIGHT } });

    test('home, 404, category hubs and every live tool reflow in Offline Ready, including sample results', { tag: colorScheme === 'light' ? '@smoke' : [] }, async ({ page, request }) => {
      test.setTimeout(150_000);
      const xml = await (await request.get('/sitemap-0.xml')).text();
      const paths = Array.from(xml.matchAll(/<loc>[^<]+\/tools\/([^/<]+)\/<\/loc>/g), (match) => match[1]!).sort();
      expect(paths).toEqual(Object.keys(tools).sort());
      const hubs = Array.from(xml.matchAll(/<loc>[^<]+(\/categories\/[^/<]+\/)<\/loc>/g), (match) => match[1]!);
      expect(hubs.length).toBeGreaterThan(1);

      await page.goto('/');
      await startOfflineCopy(page);
      const offline = page.locator('#offline-control');
      // Caching 120-odd files takes well over 5 s on a loaded CI runner (#147).
      await expect(offline).toHaveAttribute('data-offline-state', 'ready', { timeout: 60_000 });
      await openOfflinePanel(page);
      await checkReflow(page, 'home with Offline panel open');
      await page.getByRole('button', { name: 'Offline', exact: true }).press('Escape');
      await checkReflow(page, 'home');

      await button(page, 'Search tools').click();
      const search = page.getByRole('dialog', { name: 'Search tools' });
      await expect(search).toBeVisible();
      await checkReflow(page, 'home with tool search open');
      await search.getByRole('combobox').press('Escape');

      // Keep the full catalog assertion above, even on a targeted run.
      const selected = process.env.DOK_REFLOW_SLUGS?.split(',') ?? paths;
      for (const path of selected) {
        expect(paths).toContain(path);
        await test.step(path, async () => {
          await page.goto(`/tools/${path}/`);
          await expect(offline).toHaveAttribute('data-offline-state', 'ready');
          await checkReflow(page, `${path} idle`);
          const action = tools[path]!;
          for (const name of sampleActions(action)) await button(page, name).click();
          const output = page.locator(action.output);
          // SQL Studio and the other Data Studio tools boot DuckDB-WASM first (#147).
          await expect(output, `${path} sample has results`).toBeVisible({ timeout: 30_000 });
          await checkReflow(page, `${path} populated`);
          if (action.scrolls) {
            const fits = await output.evaluate((container) =>
              container.scrollWidth > container.clientWidth && getComputedStyle(container).overflowX === 'auto',
            );
            expect(fits, `${path} keeps the wide table in a scroll container`).toBe(true);
          }
        });
      }

      for (const hub of hubs) {
        await test.step(hub, async () => {
          await page.goto(hub);
          await expect(offline).toHaveAttribute('data-offline-state', 'ready');
          await expect(page.locator('#category-grid > article').first()).toBeVisible();
          await checkReflow(page, hub);
        });
      }

      const missing = await page.goto('/reflow-test-missing/');
      expect(missing?.status()).toBe(404);
      await expect(offline).toHaveAttribute('data-offline-state', 'ready');
      await checkReflow(page, '404');
    });
  });
}

test('phone headers leave room for the main action and keep the local indicator', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const slug of ['json-formatter', 'base64-url-encoder', 'utc-timezone-converter']) {
    await page.goto('/tools/' + slug + '/');
    await expect(page.locator('.tool-header .local-pill')).toBeVisible();
    await expect(page.locator('.tool-header .role-tag')).toHaveCount(0);
    const action = page.locator('.tool-workbench .btn-primary').first();
    await expect(action).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const box = (await action.boundingBox())!;
    expect(box.y, slug).toBeLessThan(812);
  }
});
