/**
 * Lazy chunk for the home drop zone (#43): the CSV File Load Doctor, mounted in place with a CSV
 * that no other tool could open, such as one that isn't UTF-8. The Doctor reads it in its own worker.
 */
// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Dat19ToolUi } from '@dataopskit/tool-dat-19/ui';
// URLs, not CSS imports: Astro would add an imported stylesheet to the home page itself.
import dataStudioCss from '../styles/data-studio.css?url';
import dat19Css from '../styles/dat-19.css?url';
import { stylesheetLoader } from './stylesheets.ts';

// The same stylesheets as the tool's own page (csv-file-load-doctor.astro).
const loadStyles = stylesheetLoader([dataStudioCss, dat19Css], 'CSV File Load Doctor');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Dat19ToolUi, { initialFile: file }));
  return async () => root.unmount();
}
