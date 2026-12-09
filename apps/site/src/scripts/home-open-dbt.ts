/**
 * Lazy chunk for the home drop zone (issue #62): the dbt Artifact Analyzer, mounted in place with the
 * dropped manifest.json or run_results.json.
 */
// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Orc11ToolUi } from '@dataopskit/tool-orc-11/ui';
// URLs, not CSS imports: Astro would add an imported stylesheet to the home page itself.
import chartsCss from '../styles/charts.css?url';
import orc11Css from '../styles/orc-11.css?url';
import { stylesheetLoader } from './stylesheets.ts';

// Its own styles and the chart styles (lineage graph, timing and coverage charts, #141).
const loadStyles = stylesheetLoader([chartsCss, orc11Css], 'dbt Artifact Analyzer');

export async function mount(rootEl: HTMLElement, file: File): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  root.render(createElement(Orc11ToolUi, { initialFile: file }));
  return async () => root.unmount();
}
