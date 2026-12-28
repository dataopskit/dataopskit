import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DiagnosticText,
  CodeBlock,
  CopyButton,
  copyText,
  COPY_MESSAGES,
  FieldError,
  FilePicker,
  isApple,
  isSelectAll,
  keepSelectAllInside,
  LabelRow,
  LiveStatus,
  ResultCue,
  RunShortcut,
  type ResultCueState,
  StaleNotice,
  STALE_MESSAGE,
} from './index.ts';

const key = (over: Partial<Parameters<typeof isSelectAll>[0]> = {}) => ({ key: 'a', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });

describe('select-all inside a box (#53)', () => {
  it('is Cmd + A or Ctrl + A, upper or lower case, and nothing else', () => {
    expect(isSelectAll(key({ metaKey: true }))).toBe(true);
    expect(isSelectAll(key({ ctrlKey: true }))).toBe(true);
    expect(isSelectAll(key({ key: 'A', ctrlKey: true }))).toBe(true);
    expect(isSelectAll(key())).toBe(false);
    expect(isSelectAll(key({ key: 'c', metaKey: true }))).toBe(false);
    expect(isSelectAll(key({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isSelectAll(key({ ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('selects only the element and stops the page-wide select-all', () => {
    const range = { selectNodeContents: vi.fn() };
    const selection = { removeAllRanges: vi.fn(), addRange: vi.fn() };
    const element = { ownerDocument: { createRange: () => range, defaultView: { getSelection: () => selection } } } as unknown as Element;
    const preventDefault = vi.fn();

    expect(keepSelectAllInside({ ...key({ metaKey: true }), preventDefault }, element)).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(range.selectNodeContents).toHaveBeenCalledWith(element);
    expect(selection.removeAllRanges).toHaveBeenCalledOnce();
    expect(selection.addRange).toHaveBeenCalledWith(range);

    // Any other key is left to the browser.
    expect(keepSelectAllInside({ ...key({ key: 'c', metaKey: true }), preventDefault }, element)).toBe(false);
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});

describe('copyText (#53)', () => {
  it('reports copied, unavailable and failed', async () => {
    const writeText = vi.fn(async () => undefined);
    expect(await copyText('SELECT 1', { writeText })).toBe('copied');
    expect(writeText).toHaveBeenCalledWith('SELECT 1');
    expect(await copyText('x', undefined)).toBe('unavailable');
    expect(await copyText('x', { writeText: async () => Promise.reject(new Error('denied')) })).toBe('failed');
    // Each outcome tells the user what happened; the failures say how to copy by hand.
    expect(COPY_MESSAGES.copied).toBe('Copied');
    for (const message of [COPY_MESSAGES.unavailable, COPY_MESSAGES.failed]) expect(message).toContain('Cmd/Ctrl + C');
  });
});

describe('CopyButton and CodeBlock markup (#53)', () => {
  it('names the icon button, hides the icon from assistive tech, and announces the result', () => {
    const html = renderToStaticMarkup(createElement(CopyButton, { text: 'SELECT 1', label: 'Copy SQL' }));
    expect(html).toContain('<button type="button" class="copy-button" aria-label="Copy SQL" title="Copy SQL">');
    expect(html).toContain('<svg class="copy-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">');
    expect(html).toContain('<span class="copy-status" role="status" aria-live="polite"></span>');
  });

  it('is a focusable, named region with a copy button, and renders text as text', () => {
    const text = '<img src=x onerror=alert(1)>\nSELECT 1';
    const html = renderToStaticMarkup(createElement(CodeBlock, { text, label: 'Generator SQL', className: 'mono', 'data-field': 'query' }));
    expect(html).toMatch(/^<div class="code-box"><pre data-field="query" class="code-block mono" role="region" aria-label="Generator SQL" tabindex="0">/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(html).toContain('aria-label="Copy Generator SQL"');
    // CSP: no inline styles anywhere.
    expect(html).not.toContain('style=');
  });

  it('takes a custom copy label, marked-up children and a tool-managed focus', () => {
    const html = renderToStaticMarkup(
      createElement(CodeBlock, { text: 'SELECT 1', label: 'Query', copyLabel: 'Copy the query', tabIndex: -1 }, createElement('span', { className: 'kw' }, 'SELECT'), ' 1'),
    );
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('<span class="kw">SELECT</span> 1');
    expect(html).toContain('aria-label="Copy the query"');
  });

  it('turns the copy button off when disabled, and only the button (#81)', () => {
    expect(renderToStaticMarkup(createElement(CopyButton, { text: 'x', label: 'Copy SQL' }))).not.toContain('disabled');
    expect(renderToStaticMarkup(createElement(CopyButton, { text: 'x', label: 'Copy SQL', disabled: true }))).toContain(
      '<button type="button" class="copy-button" aria-label="Copy SQL" title="Copy SQL" disabled="">',
    );
    const html = renderToStaticMarkup(createElement(CodeBlock, { text: 'SELECT 1', label: 'Query', disabled: true }));
    // The block itself stays a focusable region whose text can still be selected.
    expect(html).toMatch(/^<div class="code-box"><pre class="code-block" role="region" aria-label="Query" tabindex="0">SELECT 1<\/pre>/);
    expect(html).toContain('aria-label="Copy Query" title="Copy Query" disabled=""');
    expect(renderToStaticMarkup(createElement(CodeBlock, { text: 'SELECT 1', label: 'Query' }))).not.toContain('disabled');
  });
});

describe('live results pieces (#6)', () => {
  it('FieldError lists each problem with its code in a polite region, which stays empty without problems', () => {
    const html = renderToStaticMarkup(
      createElement(FieldError, { id: 'cidr-error', problems: [{ code: 'INVALID_CIDR', message: 'Use a.b.c.d/n.' }] }),
    );
    expect(html).toContain('id="cidr-error"');
    // Not an alert: it can change at every pause while someone types.
    expect(html).toContain('role="status"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('Use a.b.c.d/n. <code class="diagnostic-code">INVALID_CIDR</code>');
    expect(renderToStaticMarkup(createElement(FieldError, { id: 'x', problems: [] }))).toBe(
      '<div id="x" class="field-error" role="status" data-field="field-error"></div>',
    );
  });

  it('DiagnosticText shows a code on an error only, and marks a note with it', () => {
    const show = (level?: 'error' | 'warning' | 'info') =>
      renderToStaticMarkup(createElement(DiagnosticText, { code: 'ROW_LIMIT', message: 'Cut short.', level }));
    expect(show()).toBe('Cut short. <code class="diagnostic-code">ROW_LIMIT</code>');
    expect(show('error')).toBe(show());
    expect(show('warning')).toBe('<span data-note="ROW_LIMIT">Cut short.</span>');
    expect(show('info')).toBe('<span data-note="ROW_LIMIT">Cut short.</span>');
  });

  it('FieldError escapes user text in messages', () => {
    const html = renderToStaticMarkup(
      createElement(FieldError, { id: 'x', problems: [{ code: 'BAD', message: '<img src=x onerror=alert(1)>' }] }),
    );
    expect(html).not.toContain('<img');
  });

  it('LiveStatus says Updating before Last valid result, and nothing when current', () => {
    expect(renderToStaticMarkup(createElement(LiveStatus, { updating: true, stale: true }))).toContain('Updating…');
    expect(renderToStaticMarkup(createElement(LiveStatus, { updating: false, stale: true }))).toContain('Last valid result');
    expect(renderToStaticMarkup(createElement(LiveStatus, { updating: false, stale: false }))).toBe('');
  });

  it('StaleNotice says the input is invalid in plain text, outside any live region, and nothing when current (#81)', () => {
    const html = renderToStaticMarkup(createElement(StaleNotice, { stale: true }));
    expect(html).toBe(`<p class="stale-notice" data-field="stale-notice">${STALE_MESSAGE}</p>`);
    expect(STALE_MESSAGE).toBe('Current input is invalid. Showing the last valid result.');
    // Not announced a second time: the field's error region already speaks.
    expect(html).not.toMatch(/role=|aria-live|aria-hidden/);
    expect(renderToStaticMarkup(createElement(StaleNotice, { stale: false }))).toBe('');
  });
});

describe('ResultCue markup (#220)', () => {
  const cue = (shown: boolean): ResultCueState => ({
    resultRef: { current: null },
    cueRef: { current: null },
    arm: () => undefined,
    view: () => undefined,
    shown,
  });

  it('keeps an empty live region in the page, so the first cue is announced', () => {
    const html = renderToStaticMarkup(createElement(ResultCue, { cue: cue(false) }));
    expect(html).toBe('<span class="visually-hidden" aria-live="polite" data-field="result-cue-status"></span>');
  });

  it('announces once, and keeps the button out of the live region and the form', () => {
    const html = renderToStaticMarkup(createElement(ResultCue, { cue: cue(true) }));
    expect(html).toContain('data-field="result-cue-status">Result ready.</span>');
    expect(html).toContain('<span aria-hidden="true">Result ready</span>');
    expect(html).toContain('<button type="button" class="btn btn-primary">View result</button>');
  });
});

describe('FilePicker disabled state', () => {
  it('uses aria-disabled on the visible buttons so keyboard focus is not dropped while busy', () => {
    const html = renderToStaticMarkup(
      createElement(FilePicker, {
        label: 'History file',
        mode: 'files-and-folder',
        disabled: true,
        onFiles: () => undefined,
        onReject: () => undefined,
      }),
    );
    expect(html).toContain('aria-disabled="true" aria-label="Choose files for History file"');
    expect(html).toContain('aria-disabled="true" aria-label="Choose folder for History file"');
    expect(html).not.toMatch(/<button[^>]*\bdisabled=""/);
    expect(html).toMatch(/<input hidden="" type="file"[^>]*\bdisabled=""/);
  });
});

describe('sample badge and shortcut hint', () => {
  it('shows the badge outside the label, only for a sample', () => {
    const row = (sample: boolean) => renderToStaticMarkup(createElement(LabelRow, { sample, children: createElement('label', null, 'JSON') }));
    expect(row(true)).toContain('<label>JSON</label><span class="sample-badge" data-field="sample-badge">Sample data</span>');
    expect(row(false)).not.toContain('Sample data');
  });

  it('knows Apple platforms, and builds the page with Ctrl', () => {
    for (const name of ['MacIntel', 'iPhone', 'iPad']) expect(isApple(name), name).toBe(true);
    for (const name of ['Win32', 'Linux x86_64', 'Linux armv8l']) expect(isApple(name), name).toBe(false);
    expect(renderToStaticMarkup(createElement(RunShortcut))).toContain('<kbd>Ctrl</kbd>+<kbd>Enter</kbd> runs');
  });
});
