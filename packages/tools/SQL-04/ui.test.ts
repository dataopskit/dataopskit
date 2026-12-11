import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { decodeToolHash, isSharedLinkHash } from '@dataopskit/core';
import type { ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { DataStudio, type StudioPanelProps } from '@dataopskit/tool-dat-03/studio';
import { SAMPLE_FILES } from '@dataopskit/tool-dat-03';
import { OWNER } from '../../../apps/site/src/lib/owner.ts';
import { STUDIO_PANELS } from '../../../apps/site/src/lib/data-studio.ts';
import { HEADER_INSET_PX, isSampleHash, mayTakeFocus, outOfView, SAMPLE_HASH, scrollBehavior } from './logic.ts';
import { sql04Tool } from './tool.ts';
import { SQL_CRACK_URL, SqlPanel } from './ui.tsx';

const props = (over: Partial<StudioPanelProps> = {}): StudioPanelProps => ({
  engine: null,
  table: null,
  importId: 0,
  active: true,
  incoming: null,
  openFile: () => undefined,
  loadSample: () => Promise.resolve(true),
  startPanel: true,
  ...over,
});

const render = (over?: Partial<StudioPanelProps>) => renderToStaticMarkup(createElement(SqlPanel, props(over)));

/** The opening tag of the button labelled `label`. */
function buttonTag(html: string, label: string): string {
  const end = html.indexOf(`>${label}</button>`);
  expect(end, label).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<button', end), end + 1);
}

describe('SQL-04 empty state (#25)', () => {
  it('offers Open a file and Load sample data when no file is open', () => {
    const html = render();
    expect(html).toContain('data-field="sql-empty-state"');
    expect(html).toContain('No file is open yet.');
    expect(buttonTag(html, 'Open a file')).not.toContain('disabled');
    expect(buttonTag(html, 'Load sample data')).not.toContain('disabled');
    // Run waits for a file.
    expect(buttonTag(html, 'Run')).toContain('disabled');
  });

  it('steps aside while a file is being read: the status line reports the read', () => {
    const html = render({ openFile: undefined, loadSample: undefined });
    expect(html).not.toContain('sql-empty-state');
    expect(html).not.toContain('>Open a file<');
  });

  it('hides the empty state once a file is open', () => {
    const table = { columns: [], rowCount: 3, file: { name: 'orders.csv', size: 120 } } as unknown as ImportedTable;
    const html = render({ table });
    expect(html).not.toContain('sql-empty-state');
    expect(html).not.toContain('>Load sample data<');
    expect(html).toContain('One read-only query per Run');
  });
});

describe('SQL Studio has one sample action (#34)', () => {
  /** A Data Studio page as it is served: every panel, opened at `initialPanel`. */
  const page = (initialPanel: string) => renderToStaticMarkup(createElement(DataStudio, { panels: STUDIO_PANELS, initialPanel }));
  /** The labels of the buttons that mention a sample, in page order. */
  const sampleButtons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*sample[^<]*)<\/button>/gi)].map((m) => m[1]);

  it('offers Load sample data, which runs nothing, and leaves out the drop bar\'s Try a sample, which runs SQL', () => {
    const html = page(sql04Tool.id);
    // Try a Parquet sample opens a different file and runs nothing either.
    expect(sampleButtons(html)).toEqual(['Try a Parquet sample', 'Load sample data']);
  });

  it('keeps Try a sample on the other Data Studio pages', () => {
    for (const id of ['DAT-03', 'DAT-01', 'SQL-07', 'DAT-12']) {
      expect(STUDIO_PANELS.some((p) => p.id === id), id).toBe(true);
      expect(sampleButtons(page(id)), id).toEqual(['Try a sample', 'Try a Parquet sample']);
    }
  });

  it('is opted into by the SQL panel only', () => {
    expect(STUDIO_PANELS.filter((p) => p.ownsSample).map((p) => p.id)).toEqual([sql04Tool.id]);
  });
});

describe('SQL-04 #sample handoff (#25)', () => {
  it('is the plain #sample fragment, which shared-link decoding ignores', () => {
    expect(SAMPLE_HASH).toBe('#sample');
    expect(isSampleHash('#sample')).toBe(true);
    for (const other of ['', '#', '#samples', '#Sample', '#sample=1', '#state=e30', '#main-content']) expect(isSampleHash(other), other).toBe(false);
    // Not a #state= link: no input is decoded from it and the hashchange watcher skips it.
    expect(isSharedLinkHash(SAMPLE_HASH)).toBe(false);
    expect(decodeToolHash(sql04Tool, SAMPLE_HASH)).toEqual({ ok: true });
  });

  it("fills the sample's query and file: the ones the home page shows", () => {
    expect(sql04Tool.sample.input.sql).toBe(
      'SELECT region, count(*) AS orders, sum(quantity) AS units FROM "input" GROUP BY region ORDER BY orders DESC, region',
    );
    expect(sql04Tool.sample.input.file?.name).toBe(SAMPLE_FILES.csv().name);
  });
});

describe('SQL-04 editor focus after a load (#25)', () => {
  const el = (tagName: string, isContentEditable = false) => ({ tagName, isContentEditable });

  it('moves focus from a button or the page body', () => {
    expect(mayTakeFocus(null, false)).toBe(true);
    expect(mayTakeFocus(el('BODY'), false)).toBe(true);
    expect(mayTakeFocus(el('BUTTON'), false)).toBe(true);
    expect(mayTakeFocus(el('DIV'), false)).toBe(true);
  });

  it('leaves the user in another field, such as the delimiter menu', () => {
    for (const tag of ['INPUT', 'SELECT', 'TEXTAREA', 'select']) expect(mayTakeFocus(el(tag), false), tag).toBe(false);
    expect(mayTakeFocus(el('DIV', true), false)).toBe(false);
  });

  it('keeps focus in the editor itself', () => {
    expect(mayTakeFocus(el('TEXTAREA'), true)).toBe(true);
    expect(mayTakeFocus(el('DIV', true), true)).toBe(true);
  });
});

describe('SQL-04 brings the editor and results into view (#85)', () => {
  it('only when a span is under the sticky header or past the bottom of the window', () => {
    expect(outOfView(100, 700, 812)).toBe(false);
    expect(outOfView(HEADER_INSET_PX, 812, 812)).toBe(false);
    expect(outOfView(40, 400, 812)).toBe(true);
    expect(outOfView(900, 1100, 812)).toBe(true);
    expect(outOfView(600, 900, 812)).toBe(true);
    expect(outOfView(-300, 100, 812)).toBe(true);
  });

  it("clears the header as far as the page's own scroll padding does", () => {
    const css = readFileSync(new URL('../../../apps/site/src/styles/global.css', import.meta.url), 'utf8');
    expect(css).toContain(`scroll-padding-top: ${HEADER_INSET_PX}px;`);
  });

  it('scrolls at once when reduced motion is preferred, smoothly otherwise', () => {
    expect(scrollBehavior(true)).toBe('auto');
    expect(scrollBehavior(false)).toBe('smooth');
  });
});

describe('SQL-04 SQL Crack link (#25)', () => {
  it('is a static link to the same address as the site, opened without a referrer', () => {
    expect(SQL_CRACK_URL).toBe('https://sqlcrack.com/');
    expect(OWNER.links.find((l) => l.label === 'SQL Crack')?.url).toBe(SQL_CRACK_URL);
    const html = render();
    const tag = html.slice(html.indexOf('<a href="https://sqlcrack.com/"'), html.indexOf('Visualize query flow in SQL Crack ↗'));
    expect(tag).toBe('<a href="https://sqlcrack.com/" target="_blank" rel="noopener noreferrer">');
  });

  it('never carries the query', () => {
    const html = render();
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([SQL_CRACK_URL]);
  });
});
