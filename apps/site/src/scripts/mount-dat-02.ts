// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Dat02ToolUi } from '@dataopskit/tool-dat-02/ui';

const rootEl = document.getElementById('dat-02-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Dat02ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Dat02ToolUi));
  }
}
