// Renders scripts/og-image.html to public/og/default.png (1200×630), the link-preview image
// that BaseLayout.astro names in og:image and twitter:image. Run it by hand after changing the
// template, then commit the PNG: node apps/site/scripts/render-og-image.mjs
// Uses the Playwright dev dependency with installed Chrome (or PW_USE_BUNDLED=1, as in
// playwright.config.ts). The template loads nothing over the network.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const template = new URL('./og-image.html', import.meta.url);
// File paths, not URL.pathname: that keeps %20 for a space and breaks paths with spaces.
const out = fileURLToPath(new URL('../public/og/default.png', import.meta.url));

mkdirSync(fileURLToPath(new URL('../public/og/', import.meta.url)), { recursive: true });
const browser = await chromium.launch(process.env.PW_USE_BUNDLED === '1' ? {} : { channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.goto(template.href);
  await page.screenshot({ path: out, type: 'png' });
} finally {
  await browser.close();
}
console.log(`[og-image] wrote ${out}`);
