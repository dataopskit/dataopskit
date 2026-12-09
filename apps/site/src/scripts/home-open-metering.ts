/**
 * Lazy chunk for the home drop zone (issue #62): Snowflake Warehouse Idle Credits, mounted in
 * place with the dropped metering export.
 */
// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Snf01ToolUi } from '@dataopskit/tool-snf-01/ui';
// URLs, not CSS imports: Astro would add an imported stylesheet to the home page itself.
import chartsCss from '../styles/charts.css?url';
import snf01Css from '../styles/snf-01.css?url';
import { stylesheetLoader } from './stylesheets.ts';

// Its own styles and the chart styles (daily idle-credits chart); without them it rendered unstyled (#180).
const loadStyles = stylesheetLoader([chartsCss, snf01Css], 'Snowflake Warehouse Idle Credits');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Snf01ToolUi, { initialFile: file }));
  return async () => root.unmount();
}
