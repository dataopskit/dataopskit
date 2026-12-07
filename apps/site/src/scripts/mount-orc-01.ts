import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Orc01ToolUi } from '@dataopskit/tool-orc-01/ui';

const rootEl = document.getElementById('orc-01-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Orc01ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Orc01ToolUi));
  }
}
