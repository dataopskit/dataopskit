import { createElement } from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { Sql12ToolUi } from '@dataopskit/tool-sql-12/ui';

const rootEl = document.getElementById('sql-12-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) {
    hydrateRoot(rootEl, createElement(Sql12ToolUi));
  } else {
    createRoot(rootEl).render(createElement(Sql12ToolUi));
  }
}
