// Renders the home page's flagship-tool screenshots to public/screens/<name>-<theme>.webp
// (light and dark), each a 1000×625 crop of a tool's workbench after running its synthetic sample.
// Nothing user-supplied appears in them. Run it by hand against a local build, then commit the files:
//   npm run build
//   npm --workspace @dataopskit/site run preview          # or wrangler dev on another port
//   node apps/site/scripts/render-home-screens.mjs [base URL, default http://127.0.0.1:8787]
// Uses the Playwright dev dependency with installed Chrome (or PW_USE_BUNDLED=1, as in
// playwright.config.ts). WebP is encoded by the browser's own canvas, so no image tool is needed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const base = process.argv[2] ?? 'http://127.0.0.1:8787';
const outDir = fileURLToPath(new URL('../public/screens/', import.meta.url));
// Keep in step with FEATURED in src/lib/seo.ts (width, height and file names).
const WIDTH = 1000;
const HEIGHT = 625;
const QUALITY = 0.82;

/**
 * Each shot runs `prepare`, then crops from just above `anchor` (the part worth showing) down.
 * @typedef {import('@playwright/test').Page} Page
 * @type {Array<{ name: string; path: string; prepare: (page: Page) => Promise<void>; anchor: (page: Page) => import('@playwright/test').Locator }>}
 */
const SHOTS = [
  {
    name: 'data-studio',
    path: '/tools/sql-studio/',
    prepare: async (page) => {
      // SQL Studio's one sample action (#34): it loads the file and runs nothing.
      await page.getByRole('button', { name: 'Load sample data', exact: true }).click();
      // Loading a file resets the editor, so type the query only once the sample is in.
      await page.getByText('orders.csv:').waitFor({ timeout: 30_000 });
      await page
        .getByLabel('SQL query')
        .fill('SELECT region, count(*) AS orders, sum(amount::DECIMAL(10, 2)) AS revenue\nFROM "input"\nGROUP BY region\nORDER BY revenue DESC');
      // The editor offers completions as the query goes in; close them so none shows in the crop.
      await page.keyboard.press('Escape');
      // Run is enabled once the sample is loaded into the engine.
      await page.getByRole('button', { name: 'Run', exact: true, disabled: false }).click({ timeout: 30_000 });
      await page.locator('.studio-sql .studio-table-wrap').waitFor({ timeout: 30_000 });
      // Show the result as its chart (#143): a bar per region.
      await page.getByRole('group', { name: 'Result view' }).getByRole('button', { name: 'Chart' }).click();
      await page.getByLabel('Y column').selectOption({ label: 'revenue' });
      await page.locator('.studio-sql .dok-viz-svg').first().waitFor({ timeout: 30_000 });
      // A shorter editor (CSSOM, which the CSP allows) leaves room for the chart: four lines.
      await page.locator('.studio-sql .cm-scroller').evaluate((el) => {
        const scroller = /** @type {HTMLElement} */ (el);
        scroller.style.minHeight = '0';
        scroller.style.height = '84px';
      });
    },
    // From the query down, so the whole chart fits below it.
    anchor: (page) => page.locator('.studio-sql .result-header'),
  },
  {
    name: 'snowflake-idle-credits',
    path: '/tools/snowflake-warehouse-idle-credits/',
    prepare: async (page) => {
      await page.getByRole('button', { name: 'Try a sample' }).click();
      await page.getByText('Partial idle credits:').waitFor();
      await page.getByLabel('Your price per credit').fill('3.00');
    },
    anchor: (page) => page.locator('.kpi-label').first(),
  },
  {
    name: 'cron-lab',
    path: '/tools/scheduler-cron-lab/',
    prepare: async (page) => {
      await page.getByLabel('Cron expression', { exact: true }).fill('30 1 * * MON-FRI');
      await page.getByLabel('IANA timezone').fill('America/New_York');
      await page.getByLabel('After (ISO instant with offset)').fill('2026-11-01T00:00:00Z');
      await page.getByRole('button', { name: 'Explain and preview' }).click();
      await page.getByRole('heading', { name: 'Next schedule matches' }).waitFor();
    },
    // The weekly cadence grid (#140), then the next matches below it.
    anchor: (page) => page.getByRole('heading', { name: 'Weekly cadence' }),
  },
];

mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch(process.env.PW_USE_BUNDLED === '1' ? {} : { channel: 'chrome' });
try {
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({
      viewport: { width: WIDTH + 48, height: 1400 },
      deviceScaleFactor: 1,
      colorScheme: theme,
    });
    await context.addInitScript((t) => window.localStorage.setItem('dataopskit:theme', t), theme);
    for (const shot of SHOTS) {
      const page = await context.newPage();
      await page.goto(new URL(shot.path, base).href, { waitUntil: 'networkidle' });
      await shot.prepare(page);
      // Blur, so no caret or focus ring shows in the crop.
      await page.evaluate(() => /** @type {HTMLElement|null} */ (document.activeElement)?.blur());
      // Page coordinates, for a fullPage screenshot: the crop may sit below the first screen.
      const left = await page
        .locator('section[aria-label$="workbench"]')
        .evaluate((el) => el.getBoundingClientRect().left + window.scrollX);
      const top = await shot.anchor(page).evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
      const png = await page.screenshot({
        type: 'png',
        fullPage: true,
        clip: { x: left, y: Math.max(0, top - 14), width: WIDTH, height: HEIGHT },
      });
      const webp = await page.evaluate(
        async ({ data, quality }) => {
          const img = new Image();
          img.src = `data:image/png;base64,${data}`;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          canvas.getContext('2d').drawImage(img, 0, 0);
          return canvas.toDataURL('image/webp', quality).split(',')[1];
        },
        { data: png.toString('base64'), quality: QUALITY },
      );
      const file = `${outDir}${shot.name}-${theme}.webp`;
      writeFileSync(file, Buffer.from(webp, 'base64'));
      console.log(`[home-screens] wrote ${file}`);
      await page.close();
    }
    await context.close();
  }
} finally {
  await browser.close();
}
