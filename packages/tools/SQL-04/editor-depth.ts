/**
 * SQL-04 editor depth (issue #8): what Run runs when text is selected, the in-memory query history
 * and the text a column-list click inserts. Pure functions with no DOM, so the panel and the editor
 * share one tested rule. Nothing here stores anything: the history lives in the panel's React state
 * for the tab's lifetime and is never written to localStorage, sessionStorage or a link.
 */
import { quoteIdent } from '@dataopskit/tool-dat-03/types';

/** The most queries the History picker keeps. */
export const MAX_HISTORY = 20;
/** The longest one-line preview a History option shows. */
export const HISTORY_LABEL_CHARS = 80;

export interface SelectionRange {
  from: number;
  to: number;
}

export type RunScope = { sql: string; scope: 'selection' | 'all' };

/**
 * What Run runs. With a non-blank selection, only the selected text; otherwise the whole editor.
 * `range` is the editor's main selection (CodeMirror's `state.selection.main`, or a textarea's
 * selectionStart and selectionEnd), in either direction. Offsets are clamped to the document. The
 * result still goes through SQL-04's one-statement check and the locked-down engine like any other.
 */
export function runScope(doc: string, range: SelectionRange | null | undefined): RunScope {
  if (range) {
    const a = clamp(range.from, doc.length);
    const b = clamp(range.to, doc.length);
    const from = Math.min(a, b);
    const to = Math.max(a, b);
    const selected = doc.slice(from, to);
    if (from < to && selected.trim() !== '') return { sql: selected, scope: 'selection' };
  }
  return { sql: doc, scope: 'all' };
}

function clamp(n: number, max: number): number {
  return Number.isFinite(n) ? Math.min(Math.max(0, Math.trunc(n)), max) : 0;
}

/**
 * Adds a query that just ran to the front of the history. Blank queries are skipped. A query that
 * is already there (ignoring leading and trailing whitespace) moves to the front instead of
 * appearing twice. The newest comes first, and the list keeps at most `cap` entries.
 */
export function pushHistory(history: readonly string[], sql: string, cap = MAX_HISTORY): string[] {
  const query = sql.trim();
  if (query === '') return history.slice(0, cap);
  return [query, ...history.filter((item) => item.trim() !== query)].slice(0, Math.max(0, cap));
}

/** A one-line preview for the History picker: whitespace runs collapse to one space, then cut. */
export function historyLabel(sql: string, max = HISTORY_LABEL_CHARS): string {
  const line = sql.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * The text a column-list click inserts: the name, double-quoted the way DuckDB reads it. A column of
 * another table than "input" comes qualified with that table (issue #8): "orders"."id".
 */
export const columnInsertText = (name: string, table?: string): string =>
  table ? `${quoteIdent(table)}.${quoteIdent(name)}` : quoteIdent(name);
