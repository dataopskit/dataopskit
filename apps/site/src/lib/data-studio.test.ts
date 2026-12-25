/**
 * The file tabs' messages while no file is open: one set for every tab. "No file yet" means nothing
 * is open and nothing is being opened, so no tab says it while a file is read or the engine starts.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DataStudio, noFileText, type StudioPanelProps, type StudioPhase } from '@dataopskit/tool-dat-03/studio';
import { STUDIO_PANELS } from './data-studio.ts';

const props = (phase: StudioPhase): StudioPanelProps => ({
  engine: null,
  table: null,
  importId: 0,
  active: true,
  incoming: null,
  phase,
  reading: phase === 'reading' || phase === 'starting',
  loadSample: () => Promise.resolve(true),
  startPanel: true,
});

const text = (html: string) => html.replace(/<[^>]+>/g, '');
const render = (id: string, phase: StudioPhase) => {
  const panel = STUDIO_PANELS.find((p) => p.id === id)!;
  return text(renderToStaticMarkup(createElement(panel.Component, props(phase))));
};
// SQL Studio keeps its editor on screen with no file, and has its own line for that.
const FILE_TABS = ['DAT-03', 'DAT-01', 'SQL-07', 'DAT-12', 'DAT-04'];

describe('file tab messages with no file open', () => {
  it('cover every file tab', () => {
    expect(STUDIO_PANELS.map((p) => p.id).sort()).toEqual([...FILE_TABS, 'SQL-04'].sort());
  });

  it('say "No file yet" before any file, with what the tab is for', () => {
    expect(noFileText('empty', 'see its schema')).toBe('No file yet. Drop a file, choose one or try a sample to see its schema.');
    for (const id of FILE_TABS) expect(render(id, 'empty'), id).toMatch(/^No file yet\. Drop a file, choose one or try a sample to .+\.$/);
    expect(render('SQL-04', 'empty')).toContain('No file is open yet.');
  });

  for (const phase of ['reading', 'starting'] as const) {
    it(`never say a file is missing while one is opening (${phase})`, () => {
      expect(noFileText(phase, 'see its schema')).toBe('Opening the file…');
      for (const id of [...FILE_TABS, 'SQL-04']) {
        const shown = render(id, phase);
        expect(shown, id).not.toMatch(/No file/);
        if (id !== 'SQL-04') expect(shown, id).toContain('Opening the file…');
      }
    });
  }

  it('after a failed open, say no file is open, not "yet"', () => {
    expect(noFileText('failed', 'see its schema')).toBe('No file is open. Choose another file or try a sample to see its schema.');
    for (const id of FILE_TABS) {
      const shown = render(id, 'failed');
      expect(shown, id).toMatch(/^No file is open\. Choose another file or try a sample to .+\.$/);
      expect(shown, id).not.toContain('No file yet');
    }
  });

  it('leave the announcing to the status line: the tab line is not a live region', () => {
    for (const id of FILE_TABS) {
      const panel = STUDIO_PANELS.find((p) => p.id === id)!;
      const html = renderToStaticMarkup(createElement(panel.Component, props('reading')));
      expect(html, id).not.toMatch(/role="(status|alert)"|aria-live/);
    }
  });
});

describe('a file handed over by the home page', () => {
  const page = (file: File) => text(renderToStaticMarkup(createElement(DataStudio, { panels: STUDIO_PANELS, initialPanel: 'DAT-03', initialFile: file })));

  it('shows "Opening the file…" from the first paint, not "No file yet"', () => {
    const shown = page(new File(['a,b\n1,2\n'], 'orders.csv', { type: 'text/csv' }));
    expect(shown).toContain('Opening the file…');
    expect(shown).not.toContain('No file yet');
  });

  it('a .sql file opens in SQL Studio, not as data: the data tabs still have no file', () => {
    expect(page(new File(['SELECT 1'], 'query.sql'))).toContain('No file yet');
  });
});
