/**
 * Lazy chunk for the home drop zone: Paste to Table (DAT-20), mounted in place with a pasted
 * table (including spreadsheet pastes above the 16 KiB cross-page hand-off limit, up to 256 KiB).
 */
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Dat20ToolUi } from '@dataopskit/tool-dat-20/ui';
import dataStudioCss from '../styles/data-studio.css?url';
import dat20Css from '../styles/dat-20.css?url';
import { stylesheetLoader } from './stylesheets.ts';

const loadStyles = stylesheetLoader([dataStudioCss, dat20Css], 'Paste to Table');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  const text = await file.text();
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Dat20ToolUi, { initialPaste: { text } }));
  return async () => root.unmount();
}
