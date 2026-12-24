/**
 * Lazy chunk for the home drop zone (issue #62): Data Studio, mounted in place with the dropped file.
 * Loaded only when someone opens a data or .sql file from the home page.
 */
// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { DataStudio } from '@dataopskit/tool-dat-03/studio';
import type { DuckDBEngine, EngineProgress } from '@dataopskit/engines';
import { STUDIO_PANELS } from '../lib/data-studio.ts';
import { stylesheetLoader } from './stylesheets.ts';
// A URL, not a CSS import: Astro would add an imported stylesheet to the home page itself.
import chartsCss from '../styles/charts.css?url';
import studioCss from '../styles/data-studio.css?url';

// Its own styles, and the chart styles (SQL-04 Chart view, DAT-01 column shapes).
const loadStyles = stylesheetLoader([chartsCss, studioCss], 'File tools');

export async function mount(rootEl: HTMLElement, file: File, toolId: string): Promise<() => Promise<void>> {
  await loadStyles();
  let closed = false;
  const engines: DuckDBEngine[] = [];
  // The studio's own engine factory, keeping a handle so closing the file also stops the engine
  // and frees the file's bytes in its worker. After close it creates nothing: the studio may still
  // be awaiting this import when it is unmounted.
  const createEngine = async (onProgress?: (progress: EngineProgress) => void) => {
    const { DuckDBEngine } = await import('@dataopskit/engines');
    if (closed) throw new Error('The file viewer was closed.');
    const engine = new DuckDBEngine(onProgress ? { onProgress } : {});
    engines.push(engine);
    return engine;
  };
  const root = createRoot(rootEl);
  root.render(createElement(DataStudio, { panels: STUDIO_PANELS, initialPanel: toolId, initialFile: file, createEngine }));
  return async () => {
    closed = true;
    root.unmount();
    // close() also stops an engine still booting: its worker is disposed when the boot finishes.
    await Promise.all(engines.splice(0).map((engine) => engine.close()));
  };
}
