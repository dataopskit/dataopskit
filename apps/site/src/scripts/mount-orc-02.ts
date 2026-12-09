// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Orc02ToolUi } from '@dataopskit/tool-orc-02/ui';

const rootEl = document.getElementById('orc-02-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) hydrateRoot(rootEl, createElement(Orc02ToolUi));
  else createRoot(rootEl).render(createElement(Orc02ToolUi));
}
