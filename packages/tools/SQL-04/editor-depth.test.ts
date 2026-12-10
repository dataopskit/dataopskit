import { describe, expect, it } from 'vitest';
import { columnInsertText, historyLabel, MAX_HISTORY, pushHistory, runScope } from './editor-depth.ts';

describe('runScope (Run selection)', () => {
  const doc = 'SELECT 1;\nSELECT region FROM "input"';

  it('runs the whole editor with no selection, an empty one or a blank one', () => {
    expect(runScope(doc, null)).toEqual({ sql: doc, scope: 'all' });
    expect(runScope(doc, undefined)).toEqual({ sql: doc, scope: 'all' });
    expect(runScope(doc, { from: 4, to: 4 })).toEqual({ sql: doc, scope: 'all' });
    expect(runScope('SELECT 1   \n\n  ', { from: 8, to: 16 })).toEqual({ sql: 'SELECT 1   \n\n  ', scope: 'all' });
  });

  it('runs only the selected text, in either direction', () => {
    const from = doc.indexOf('SELECT region');
    expect(runScope(doc, { from, to: doc.length })).toEqual({ sql: 'SELECT region FROM "input"', scope: 'selection' });
    expect(runScope(doc, { from: doc.length, to: from })).toEqual({ sql: 'SELECT region FROM "input"', scope: 'selection' });
    expect(runScope(doc, { from: 0, to: 8 })).toEqual({ sql: 'SELECT 1', scope: 'selection' });
  });

  it('clamps offsets outside the document', () => {
    expect(runScope('SELECT 2', { from: -5, to: 999 })).toEqual({ sql: 'SELECT 2', scope: 'selection' });
    expect(runScope('SELECT 2', { from: Number.NaN, to: 6 })).toEqual({ sql: 'SELECT', scope: 'selection' });
  });

  it('runs a selection that is the whole document as a selection', () => {
    expect(runScope('SELECT 3', { from: 0, to: 8 })).toEqual({ sql: 'SELECT 3', scope: 'selection' });
  });
});

describe('pushHistory (in-memory query history)', () => {
  it('puts the newest query first', () => {
    expect(pushHistory(pushHistory([], 'SELECT 1'), 'SELECT 2')).toEqual(['SELECT 2', 'SELECT 1']);
  });

  it('moves a repeated query to the front instead of keeping two', () => {
    const history = ['SELECT 3', 'SELECT 2', 'SELECT 1'];
    expect(pushHistory(history, 'SELECT 1')).toEqual(['SELECT 1', 'SELECT 3', 'SELECT 2']);
    expect(pushHistory(history, '  SELECT 2\n')).toEqual(['SELECT 2', 'SELECT 3', 'SELECT 1']);
  });

  it('treats queries that differ inside as different', () => {
    expect(pushHistory(['SELECT  1'], 'SELECT 1')).toEqual(['SELECT 1', 'SELECT  1']);
  });

  it('skips blank queries', () => {
    expect(pushHistory(['SELECT 1'], '   \n')).toEqual(['SELECT 1']);
  });

  it(`keeps at most ${MAX_HISTORY}, dropping the oldest`, () => {
    let history: string[] = [];
    for (let i = 1; i <= 25; i += 1) history = pushHistory(history, `SELECT ${i}`);
    expect(history).toHaveLength(MAX_HISTORY);
    expect(history[0]).toBe('SELECT 25');
    expect(history.at(-1)).toBe('SELECT 6');
    // Re-running one already kept doesn't push another out.
    expect(pushHistory(history, 'SELECT 10')).toHaveLength(MAX_HISTORY);
    expect(pushHistory(history, 'SELECT 10').at(-1)).toBe('SELECT 6');
  });

  it('never changes the list it is given', () => {
    const history = Object.freeze(['SELECT 1']);
    expect(pushHistory(history, 'SELECT 2')).not.toBe(history);
    expect(history).toEqual(['SELECT 1']);
  });
});

describe('historyLabel', () => {
  it('shows one line and cuts long queries', () => {
    expect(historyLabel('SELECT *\n  FROM "input"\tLIMIT 5')).toBe('SELECT * FROM "input" LIMIT 5');
    const label = historyLabel(`SELECT ${'x, '.repeat(60)}y FROM "input"`, 20);
    expect(label.length).toBeLessThanOrEqual(20);
    expect(label.startsWith('SELECT x, x,')).toBe(true);
    expect(label.endsWith('…')).toBe(true);
  });
});

describe('columnInsertText', () => {
  it('quotes names the way DuckDB reads them', () => {
    expect(columnInsertText('region')).toBe('"region"');
    expect(columnInsertText('Order Date')).toBe('"Order Date"');
    expect(columnInsertText('say "hi"')).toBe('"say ""hi"""');
    expect(columnInsertText('select')).toBe('"select"');
  });
});
