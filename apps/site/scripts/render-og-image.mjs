// Renders scripts/og-image.html to public/og/ (1200×630), the link previews
// that BaseLayout.astro names in og:image and twitter:image. Run it by hand after changing the
// template, then commit the PNG: node apps/site/scripts/render-og-image.mjs
// Uses the Playwright dev dependency with installed Chrome (or PW_USE_BUNDLED=1, as in
// playwright.config.ts). The template loads nothing over the network.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import previews from '../src/content/preview-images.json' with { type: 'json' };
import { chromium } from '@playwright/test';

const template = new URL('./og-image.html', import.meta.url);
// File paths, not URL.pathname: that keeps %20 for a space and breaks paths with spaces.
const out = new URL('../public/og/', import.meta.url);
mkdirSync(fileURLToPath(out), { recursive: true });
const browser = await chromium.launch(process.env.PW_USE_BUNDLED === '1' ? {} : { channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.goto(template.href);
  async function render(file) {
    const path = fileURLToPath(new URL(file, out));
    await page.screenshot({ path, type: 'png' });
    console.log(`[og-image] wrote ${path}`);
  }
  await render('default.png');
  for (const { file, tool, lead, highlight } of Object.values(previews)) {
    if (!/^[a-z0-9-]+\.png$/.test(file)) throw new Error(`Invalid preview filename: ${file}`);
    await page.evaluate(({ tool, lead, highlight }) => {
      const heading = document.querySelector('h1');
      const label = document.querySelector('.tool') ?? document.createElement('div');
      label.className = 'tool';
      label.textContent = tool;
      heading.before(label);
      const emphasis = document.createElement('em');
      emphasis.textContent = highlight;
      heading.replaceChildren(lead, emphasis);
    }, { tool, lead, highlight });
    await render(file);
  }
} finally {
  await browser.close();
}
