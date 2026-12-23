/**
 * Lazy chunk for the home drop zone (#206): Text, JSON & YAML Diff (SWE-03), mounted in place
 * with a dropped YAML file or pasted YAML snippet in the Before editor.
 */
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Swe03ToolUi } from '@dataopskit/tool-swe-03/ui';
import swe03Css from '../styles/swe-03.css?url';
import { stylesheetLoader } from './stylesheets.ts';

const loadStyles = stylesheetLoader([swe03Css], 'Text, JSON and YAML Diff');

export async function mount(
  rootEl: HTMLElement,
  file: File,
  _toolId?: string,
  opts: { pasted?: boolean; options?: Record<string, unknown> } = {},
): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  const fmt = opts.options?.format;
  const initialFormat = fmt === 'text' || fmt === 'json' || fmt === 'yaml' ? fmt : 'yaml';
  if (opts.pasted) {
    const text = await file.text();
    root.render(createElement(Swe03ToolUi, { initialBefore: text, initialFormat }));
  } else {
    root.render(createElement(Swe03ToolUi, { initialFile: file, initialFormat }));
  }
  return async () => root.unmount();
}
