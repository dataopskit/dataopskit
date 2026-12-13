/**
 * Lazy chunk for the home drop zone (#153): the JSON Flattener, mounted in place with a dropped JSON
 * or NDJSON file whose records nest, or with such a paste, which home-drop-zone.ts wraps in a File
 * that never leaves this page. The text is filled in, and nothing runs until Count rows.
 */
// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Dat05ToolUi } from '@dataopskit/tool-dat-05/ui';
// URLs, not CSS imports: Astro would add an imported stylesheet to the home page itself.
import dataStudioCss from '../styles/data-studio.css?url';
import dat05Css from '../styles/dat-05.css?url';
import { stylesheetLoader } from './stylesheets.ts';

// The same stylesheets as the tool's own page (json-flattener.astro): the preview table, and its own.
const loadStyles = stylesheetLoader([dataStudioCss, dat05Css], 'JSON Flattener');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Dat05ToolUi, { initialFile: file }));
  return async () => root.unmount();
}
