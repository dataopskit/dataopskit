// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { DataStudio } from '@dataopskit/tool-dat-03/studio';
import { STUDIO_PANELS } from '../lib/data-studio.ts';

const rootEl = document.getElementById('data-studio-root');
if (rootEl) {
  const element = createElement(DataStudio, { panels: STUDIO_PANELS, initialPanel: rootEl.dataset.panel ?? '' });
  if (rootEl.hasChildNodes()) hydrateRoot(rootEl, element);
  else createRoot(rootEl).render(element);
}
