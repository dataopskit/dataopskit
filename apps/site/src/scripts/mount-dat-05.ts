// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Dat05ToolUi } from '@dataopskit/tool-dat-05/ui';

const rootEl = document.getElementById('dat-05-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Dat05ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Dat05ToolUi));
  }
}
