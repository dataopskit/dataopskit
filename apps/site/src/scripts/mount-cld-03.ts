// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Cld03ToolUi } from '@dataopskit/tool-cld-03/ui';

const rootEl = document.getElementById('cld-03-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Cld03ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Cld03ToolUi));
  }
}
