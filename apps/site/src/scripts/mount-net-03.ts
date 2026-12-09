// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Net03ToolUi } from '@dataopskit/tool-net-03/ui';

const rootEl = document.getElementById('net-03-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Net03ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Net03ToolUi));
  }
}
