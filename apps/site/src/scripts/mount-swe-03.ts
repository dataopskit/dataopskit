// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Swe03ToolUi } from '@dataopskit/tool-swe-03/ui';

const rootEl = document.getElementById('swe-03-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Swe03ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Swe03ToolUi));
  }
}
