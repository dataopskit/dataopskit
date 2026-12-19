// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Sql24ToolUi } from '@dataopskit/tool-sql-24/ui';

const rootEl = document.getElementById('sql-24-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Sql24ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Sql24ToolUi));
  }
}
