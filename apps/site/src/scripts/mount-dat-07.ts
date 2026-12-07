import { createElement } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Dat07ToolUi } from '@dataopskit/tool-dat-07/ui';

const rootEl = document.getElementById('dat-07-root');
if (rootEl) {
  if (rootEl.hasChildNodes()) hydrateRoot(rootEl, createElement(Dat07ToolUi));
  else createRoot(rootEl).render(createElement(Dat07ToolUi));
}
