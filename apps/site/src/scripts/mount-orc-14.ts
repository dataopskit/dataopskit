// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Orc14ToolUi } from '@dataopskit/tool-orc-14/ui';

const rootEl = document.getElementById('orc-14-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Orc14ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Orc14ToolUi));
  }
}
