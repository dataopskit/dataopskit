// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Snf01ToolUi } from '@dataopskit/tool-snf-01/ui';

const rootEl = document.getElementById('snf-01-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Snf01ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Snf01ToolUi));
  }
}
