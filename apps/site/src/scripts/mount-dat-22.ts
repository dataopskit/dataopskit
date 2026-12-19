// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Dat22ToolUi } from '@dataopskit/tool-dat-22/ui';

const rootEl = document.getElementById('dat-22-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Dat22ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Dat22ToolUi));
  }
}
