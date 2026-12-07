// Renders the PNG app icons in public/icons/ and public/favicon.ico from the same design as
// public/favicon.svg:
// - icon-192.png, icon-512.png: the favicon as is (rounded, transparent corners), purpose "any".
// - icon-maskable-512.png: full-bleed background, mark inside the central 80% safe zone, purpose "maskable".
// - apple-touch-icon.png (180×180): full-bleed, since iOS draws its own rounded corners.
// - favicon.ico: 16×16 and 32×32 PNGs in one ICO, for clients that skip the SVG.
// Run it by hand after changing the design, then commit the PNGs: node apps/site/scripts/render-app-icons.mjs
// Uses the Playwright dev dependency with installed Chrome (or PW_USE_BUNDLED=1). Loads nothing over the network.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const outDir = fileURLToPath(new URL('../public/icons/', import.meta.url));
const icoPath = fileURLToPath(new URL('../public/favicon.ico', import.meta.url));
// The light palette's --deep, --lime and --on-lime (global.css, #137). Keep favicon.svg in step.
const DEEP = '#141715';
const LIME = '#c4f56b';
const ON_LIME = '#151816';

/**
 * The favicon's mark in a 64-unit box. `inset` is the lime square's margin; `rounded` keeps the
 * outer rounded corners (transparent outside them).
 */
function svg(size, { inset, rounded }) {
  const side = 64 - inset * 2;
  const fontSize = side * 0.5;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="${rounded ? 14 : 0}" fill="${DEEP}" />
  <rect x="${inset}" y="${inset}" width="${side}" height="${side}" rx="${side * 0.21}" fill="${LIME}" />
  <text x="32" y="${32 + fontSize * 0.42}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${fontSize}" font-weight="700" fill="${ON_LIME}">DK</text>
</svg>`;
}

const ICONS = [
  { file: 'icon-192.png', size: 192, inset: 8, rounded: true },
  { file: 'icon-512.png', size: 512, inset: 8, rounded: true },
  // Safe zone: a circle of radius 40% of the icon. A square of side 0.5 × 64 fits well inside it.
  { file: 'icon-maskable-512.png', size: 512, inset: 16, rounded: false },
  { file: 'apple-touch-icon.png', size: 180, inset: 11, rounded: false },
];

/** An ICO file holding PNG images (supported by every browser that still asks for favicon.ico). */
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size, entry);
    header.writeUInt8(size, entry + 1);
    header.writeUInt16LE(1, entry + 4); // colour planes
    header.writeUInt16LE(32, entry + 6); // bits per pixel
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((image) => image.png)]);
}

mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch(process.env.PW_USE_BUNDLED === '1' ? {} : { channel: 'chrome' });
async function render(size, design, path) {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${svg(size, design)}</body></html>`);
  const png = await page.locator('svg').screenshot({ path, type: 'png', omitBackground: true });
  await page.close();
  return png;
}
try {
  for (const icon of ICONS) {
    await render(icon.size, icon, `${outDir}${icon.file}`);
    console.log(`[app-icons] wrote ${outDir}${icon.file}`);
  }
  const favicon = { inset: 8, rounded: true };
  const images = [];
  for (const size of [16, 32]) images.push({ size, png: await render(size, favicon) });
  writeFileSync(icoPath, ico(images));
  console.log(`[app-icons] wrote ${icoPath}`);
} finally {
  await browser.close();
}
