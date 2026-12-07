import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import sitemap from '@astrojs/sitemap';
import { satteri } from '@astrojs/markdown-satteri';
import { guideFoldsPlugin } from './src/lib/guide-folds.ts';

export default defineConfig({
  site: 'https://dataopskit.com',
  output: 'static',
  trailingSlash: 'always',
  build: {
    inlineStylesheets: 'never',
  },
  // Never inline small scripts or assets: CSP is script-src 'self' with no 'unsafe-inline'
  // (SECURITY.md, privacy model), so an inlined <script> would be blocked. Every script ships as a file.
  vite: {
    build: {
      assetsInlineLimit: 0,
    },
  },
  // Tool guides fold their Gotchas and FAQ behind <details>, text kept in the HTML (#125).
  // Sätteri is Astro's default Markdown processor; this keeps its defaults and adds the plugin.
  markdown: {
    processor: satteri({ hastPlugins: [guideFoldsPlugin] }),
  },
  // /offline/ is what the service worker shows for an uncached page while offline: not for search.
  integrations: [react(), sitemap({ filter: (page) => !page.endsWith('/offline/') })],
});
