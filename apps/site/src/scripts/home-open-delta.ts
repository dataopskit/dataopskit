/**
 * Lazy chunk for the home drop zone (#206): Delta Lake Transaction Log Explorer (DBX-07),
 * mounted in place with a dropped 20-digit Delta commit JSON file.
 */
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Dbx07ToolUi } from '@dataopskit/tool-dbx-07/ui';
import dbx07Css from '../styles/dbx-07.css?url';
import { stylesheetLoader } from './stylesheets.ts';

const loadStyles = stylesheetLoader([dbx07Css], 'Delta Lake Transaction Log Explorer');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Dbx07ToolUi, { initialFile: file }));
  return async () => root.unmount();
}
