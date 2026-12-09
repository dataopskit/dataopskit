// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Dat19ToolUi } from '@dataopskit/tool-dat-19/ui';

const rootEl = document.getElementById('dat-19-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) hydrateRoot(rootEl, createElement(Dat19ToolUi));
  else createRoot(rootEl).render(createElement(Dat19ToolUi));
}
