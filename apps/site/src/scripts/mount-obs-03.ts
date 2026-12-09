// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Obs03ToolUi } from '@dataopskit/tool-obs-03/ui';

const rootEl = document.getElementById('obs-03-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Obs03ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Obs03ToolUi));
  }
}
