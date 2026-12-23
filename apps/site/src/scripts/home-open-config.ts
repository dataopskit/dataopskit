/**
 * Lazy chunk for the home drop zone (#206): YAML, JSON & TOML Converter (SWE-07), mounted in place
 * with a dropped .yaml/.yml/.toml file or a pasted YAML/TOML snippet.
 */
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Swe07ToolUi } from '@dataopskit/tool-swe-07/ui';
import swe07Css from '../styles/swe-07.css?url';
import { stylesheetLoader } from './stylesheets.ts';

const loadStyles = stylesheetLoader([swe07Css], 'YAML, JSON & TOML Converter');

export async function mount(
  rootEl: HTMLElement,
  file: File,
  _toolId?: string,
  opts: { pasted?: boolean; options?: Record<string, unknown> } = {},
): Promise<() => Promise<void>> {
  await loadStyles();
  const root = createRoot(rootEl);
  if (opts.pasted) {
    const text = await file.text();
    const sf = opts.options?.sourceFormat;
    const sourceFormat = sf === 'yaml' || sf === 'toml' || sf === 'json' || sf === 'auto' ? sf : 'auto';
    root.render(createElement(Swe07ToolUi, { initialPaste: { text, sourceFormat } }));
  } else {
    root.render(createElement(Swe07ToolUi, { initialFile: file }));
  }
  return async () => root.unmount();
}
