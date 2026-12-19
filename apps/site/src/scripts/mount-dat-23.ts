// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Dat23ToolUi } from '@dataopskit/tool-dat-23/ui';

const rootEl = document.getElementById('dat-23-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) hydrateRoot(rootEl, createElement(Dat23ToolUi));
  else createRoot(rootEl).render(createElement(Dat23ToolUi));
}
