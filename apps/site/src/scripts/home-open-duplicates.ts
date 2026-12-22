/**
 * Lazy chunk for the home drop zone (#206): Duplicate Finder (DAT-22), mounted in place
 * with a dropped CSV, TSV, JSON, NDJSON or Parquet file.
 */
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Dat22ToolUi } from '@dataopskit/tool-dat-22/ui';
import dataStudioCss from '../styles/data-studio.css?url';
import dat22Css from '../styles/dat-22.css?url';
import { stylesheetLoader } from './stylesheets.ts';

const loadStyles = stylesheetLoader([dataStudioCss, dat22Css], 'Duplicate Finder');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Dat22ToolUi, { initialFile: file }));
  return async () => root.unmount();
}
