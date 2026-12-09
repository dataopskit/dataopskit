import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Dat19ToolUi } from '@dataopskit/tool-dat-19/ui';

const rootEl = document.getElementById('dat-19-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) hydrateRoot(rootEl, createElement(Dat19ToolUi));
  else createRoot(rootEl).render(createElement(Dat19ToolUi));
}
