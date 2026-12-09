// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Orc03ToolUi } from '@dataopskit/tool-orc-03/ui';

const rootEl = document.getElementById('orc-03-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Orc03ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Orc03ToolUi));
  }
}
