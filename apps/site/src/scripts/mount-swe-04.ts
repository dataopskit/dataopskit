// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Swe04ToolUi } from '@dataopskit/tool-swe-04/ui';

const rootEl = document.getElementById('swe-04-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) hydrateRoot(rootEl, createElement(Swe04ToolUi));
  else createRoot(rootEl).render(createElement(Swe04ToolUi));
}
