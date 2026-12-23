/**
 * Lazy chunk for the home drop zone (#206): List Comparator & SQL IN-List Builder (DAT-21),
 * mounted in place with a pasted one-per-line list in List A.
 */
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Dat21ToolUi } from '@dataopskit/tool-dat-21/ui';
import dataStudioCss from '../styles/data-studio.css?url';
import dat21Css from '../styles/dat-21.css?url';
import { stylesheetLoader } from './stylesheets.ts';

const loadStyles = stylesheetLoader([dataStudioCss, dat21Css], 'Compare Two Lists & SQL IN Builder');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  const text = await file.text();
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Dat21ToolUi, { initialListA: text }));
  return async () => root.unmount();
}
