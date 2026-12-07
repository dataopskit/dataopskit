/**
 * Visual craft refresh (#137): the self-hosted fonts load from this origin within their budget and
 * are in the offline copy, and the sticky header and dot-grid stage need no inline styles.
 */
import { expect, test } from '@playwright/test';
import { cspViolations } from './data-studio.ts';

const FONT_BUDGET_BYTES = 80 * 1024;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __cspViolations?: string[] };
      (w.__cspViolations ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
});

test('Inter and JetBrains Mono load from this origin, within budget, and are in the offline manifest', async ({
  page,
}) => {
  const fontUrls: string[] = [];
  page.on('request', (req) => {
    if (req.resourceType() === 'font') fontUrls.push(req.url());
  });
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);

  const loaded = await page.evaluate(() => ({
    inter: document.fonts.check('16px Inter'),
    mono: document.fonts.check('16px "JetBrains Mono"'),
    body: getComputedStyle(document.body).fontFamily,
  }));
  expect(loaded.inter).toBe(true);
  expect(loaded.mono).toBe(true);
  expect(loaded.body.startsWith('Inter')).toBe(true);

  const origin = new URL(page.url()).origin;
  expect(fontUrls.length).toBeGreaterThan(0);
  for (const url of fontUrls) {
    expect(url.startsWith(`${origin}/_astro/`), url).toBe(true);
  }

  const manifest = (await (await page.request.get('/offline-manifest.json')).json()) as {
    assets: Array<{ url: string; decodedBytes: number }>;
  };
  const fonts = manifest.assets.filter((a) => a.url.endsWith('.woff2'));
  expect(fonts.map((f) => f.url.replace(/\.[^.]+\.woff2$/, '')).sort()).toEqual([
    '/_astro/inter-latin-wght',
    '/_astro/jetbrains-mono-latin-wght',
  ]);
  const total = fonts.reduce((sum, f) => sum + f.decodedBytes, 0);
  expect(total).toBeLessThanOrEqual(FONT_BUDGET_BYTES);
  expect(await cspViolations(page)).toEqual([]);
});

test('the header stays in view while scrolling, and pages carry no inline style attributes', async ({ page }) => {
  for (const path of ['/', '/tools/airflow-logical-date-explainer/', '/tools/snowflake-warehouse-idle-credits/']) {
    await page.goto(path, { waitUntil: 'load' });
    await page.evaluate(() => window.scrollTo(0, 600));
    const top = await page.locator('.site-header').evaluate((el) => el.getBoundingClientRect().top);
    expect(top, path).toBe(0);
    expect(await page.locator('[style]').count(), path).toBe(0);
    expect(await cspViolations(page)).toEqual([]);
  }
});
