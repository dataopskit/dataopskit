// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Idn01ToolUi } from '@dataopskit/tool-idn-01/ui';

const rootEl = document.getElementById('idn-01-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Idn01ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Idn01ToolUi));
  }
}
