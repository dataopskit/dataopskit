// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Dbx07ToolUi } from '@dataopskit/tool-dbx-07/ui';

const rootEl = document.getElementById('dbx-07-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Dbx07ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Dbx07ToolUi));
  }
}
