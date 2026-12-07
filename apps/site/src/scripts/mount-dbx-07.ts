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
