/**
 * Lazy chunk for the home drop zone (issue #62): the JWT Inspector, mounted in place with the
 * dropped file's text. Detection only offers it for a small text file holding one token, or for a
 * pasted token (#7), which home-drop-zone.ts wraps in a File that never leaves this page.
 */
// Dev only: React Refresh's preamble, which Astro injects only for client: islands (#32). Empty in builds.
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Idn01ToolUi } from '@dataopskit/tool-idn-01/ui';
// URLs, not CSS imports: Astro would add an imported stylesheet to the home page itself.
import chartsCss from '../styles/charts.css?url';
import idn01Css from '../styles/idn-01.css?url';
import { stylesheetLoader } from './stylesheets.ts';

// The token strips and lifetime chart need these, as on the tool's own page (#180).
const loadStyles = stylesheetLoader([chartsCss, idn01Css], 'JWT Inspector');

export async function mount(rootEl: HTMLElement, file: File, _toolId?: string, opts: { pasted?: boolean } = {}): Promise<() => Promise<void>> {
  const token = (await file.text()).trim();
  await loadStyles();
  const root = createRoot(rootEl);
  // A pasted token (#7) is filled in and waits for Decode; a dropped file decodes as before.
  root.render(createElement(Idn01ToolUi, { initialToken: token, pasted: opts.pasted === true }));
  return async () => root.unmount();
}
