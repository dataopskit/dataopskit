/**
 * Lazy chunk for the home drop zone (#206): Hash & UUID Workbench (SWE-04), mounted in place
 * with a pasted UUID (Inspect mode) or SHA digest (Hash mode, Expected hash).
 */
import '@vitejs/plugin-react/preamble';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Swe04ToolUi } from '@dataopskit/tool-swe-04/ui';
import swe04Css from '../styles/swe-04.css?url';
import { stylesheetLoader } from './stylesheets.ts';

const loadStyles = stylesheetLoader([swe04Css], 'Hash & UUID Workbench');

export async function mount(
  rootEl: HTMLElement,
  file: File,
  _toolId?: string,
  opts: { pasted?: boolean; options?: Record<string, unknown> } = {},
): Promise<() => Promise<void>> {
  const value = (await file.text()).trim();
  await loadStyles();
  const root = createRoot(rootEl);
  const mode: 'inspect' | 'hash' = opts.options?.mode === 'inspect' ? 'inspect' : 'hash';
  const initialPaste = mode === 'inspect' ? { mode, id: value } : { mode, expected: value };
  root.render(createElement(Swe04ToolUi, { initialPaste }));
  return async () => root.unmount();
}
