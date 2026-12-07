import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Orc04ToolUi } from '@dataopskit/tool-orc-04/ui';

const rootEl = document.getElementById('orc-04-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Orc04ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Orc04ToolUi));
  }
}
