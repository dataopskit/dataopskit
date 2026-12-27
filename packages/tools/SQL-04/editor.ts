import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { sql, SQLDialect } from '@codemirror/lang-sql';
import { bracketMatching, syntaxTree } from '@codemirror/language';
import { Annotation, type ChangeSet, Compartment, EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin } from '@codemirror/view';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';
import type { Column } from '@dataopskit/tool-dat-03/logic';
import { quoteIdent } from '@dataopskit/tool-dat-03/types';
import { duckdbKeywords } from './keywords.ts';
import { runScope, type RunScope } from './editor-depth.ts';
import { MAX_SQL_CHARS } from './logic.ts';

/**
 * Keywords the editor reads as something else. CodeMirror colors the first four as values. "input"
 * is the table every file opens as: read as a keyword, it could have no alias to complete.
 */
const NOT_KEYWORDS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'unknown', 'input']);

const dialect = SQLDialect.define({
  // CodeMirror splits this on single spaces only.
  keywords: duckdbKeywords.filter((word) => !NOT_KEYWORDS.has(word)).join(' '),
  caseInsensitiveIdentifiers: true,
  doubleDollarQuotedStrings: true,
  operatorChars: '*+-%<>!=&|~^/:',
});

const highlights = {
  'dok-sql-keyword': 'var(--info-ink)',
  'dok-sql-string': 'var(--accent)',
  'dok-sql-literal': 'var(--warn-ink)',
  'dok-sql-comment': 'var(--muted)',
};

export const highlighter = tagHighlighter([
  { tag: tags.keyword, class: 'dok-sql-keyword' },
  { tag: [tags.string, tags.special(tags.string)], class: 'dok-sql-string' },
  { tag: [tags.number, tags.bool, tags.null], class: 'dok-sql-literal' },
  { tag: tags.comment, class: 'dok-sql-comment' },
]);

// Native editing can copy a token span's computed colors into a style attribute.
// Paint parsed token ranges through the CSS Custom Highlight API instead.
const syntaxColors = ViewPlugin.fromClass(class {
  constructor(view: EditorView) {
    this.refresh(view);
  }

  update({ view }: { view: EditorView }) {
    this.refresh(view);
  }

  refresh(view: EditorView) {
    if (typeof Highlight === 'undefined' || !CSS.highlights) return;
    view.requestMeasure({
      key: this,
      read(view) {
        const colors = new Map<string, Highlight>();
        for (const { from, to } of view.visibleRanges) {
          highlightTree(syntaxTree(view.state), highlighter, (start, end, names) => {
            const first = view.domAtPos(start);
            const last = view.domAtPos(end);
            const range = view.dom.ownerDocument.createRange();
            range.setStart(first.node, first.offset);
            range.setEnd(last.node, last.offset);
            for (const name of names.split(' ')) {
              const group = colors.get(name) ?? new Highlight();
              group.add(range);
              colors.set(name, group);
            }
          }, from, to);
        }
        return colors;
      },
      write(colors) {
        for (const name of Object.keys(highlights)) {
          const group = colors.get(name);
          if (group) CSS.highlights.set(name, group);
          else CSS.highlights.delete(name);
        }
      },
    });
  }

  destroy() {
    for (const name of Object.keys(highlights)) CSS.highlights?.delete(name);
  }
});

const theme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--surface)',
    color: 'var(--ink)',
    border: '1px solid var(--field-border)', // 3:1 or more in both themes (#5)
    borderRadius: 'var(--radius)',
    fontFamily: 'var(--font-mono)',
    // 16px on phones and touch screens (global.css), so iOS Safari does not zoom on focus (#180).
    fontSize: 'var(--editor-font-size, 13px)',
  },
  '&.cm-focused': { outline: '2px solid var(--focus)', outlineOffset: '2px' },
  '.cm-scroller': {
    overflow: 'auto',
    minHeight: '8rem',
    maxHeight: '28rem',
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.5',
  },
  // The editable area fills the box (#53): a click anywhere in it puts the cursor in the query, so
  // Cmd/Ctrl + A then selects the query, not the page. The right padding keeps text clear of Copy.
  '.cm-content': { caretColor: 'var(--ink)', padding: '8px 52px 8px 8px', minHeight: '8rem' },
  '.cm-tooltip': { color: 'var(--ink)', backgroundColor: 'var(--surface)', borderColor: 'var(--line)' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--font-mono)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { color: 'var(--info-ink)', backgroundColor: 'var(--info-bg)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--info-bg)', outline: '1px solid var(--focus)' },
  ...Object.fromEntries(Object.entries(highlights).map(([name, color]) => [`::highlight(${name})`, { color }])),
});

const parentUpdate = Annotation.define<boolean>();

/** The undo history, in a compartment of its own so a new page's query can start it afresh. */
const undoHistory = new Compartment();
export const editHistory = () => undoHistory.of(history());

/**
 * What puts text from outside the editor (History, the sample, a link, a dropped file) in place of
 * the query. It is one undo step of its own: typing straight after it is not merged into it, and
 * undoing it brings back exactly what was there. `fresh` is for a new page's own query (a link,
 * #sample or a hand-off read as the page loads): the text goes in and the undo history starts
 * clean, so undo never reaches the text the page started with. The editor never reports these
 * changes back to the page, which made them.
 */
export function replaceQuery(state: EditorState, text: string, fresh = false): TransactionSpec[] {
  const doc = state.toText(text);
  const changes = doc.eq(state.doc) ? undefined : { from: 0, to: state.doc.length, insert: doc };
  if (fresh) {
    // Taking the history out and putting it back drops every step it held.
    return [
      { changes, effects: undoHistory.reconfigure([]), annotations: parentUpdate.of(true) },
      { effects: undoHistory.reconfigure(history()), annotations: parentUpdate.of(true) },
    ];
  }
  return changes ? [{ changes, annotations: [parentUpdate.of(true), isolateHistory.of('full')] }] : [];
}

/**
 * True when an edit in the editor empties the query or puts another in its place: select all and
 * paste, or an undo that brings back the query from before History, a file or a link.
 */
export function replacesQuery(before: string, changes: ChangeSet, after: string, undone = false): boolean {
  if (after.trim() === '') return true;
  // Typing in an empty editor replaces nothing, but undo there brings an old query back.
  if (before.trim() === '') return undone;
  let kept = '';
  let from = 0;
  changes.iterChangedRanges((start, end) => {
    kept += before.slice(from, start);
    from = end;
  });
  return (kept + before.slice(from)).trim() === '';
}

/** A table the editor completes: "input" first, then SQL Studio's extra tables (issue #8). */
export interface SchemaTable {
  name: string;
  columns: readonly Column[];
}

export function sqlLanguage(tables: readonly SchemaTable[] | undefined) {
  return sql({
    dialect,
    upperCaseKeywords: true,
    schema: tables && Object.fromEntries(tables.map((table) => [table.name, {
      self: { label: table.name, apply: quoteIdent(table.name), type: 'type' },
      children: table.columns.map(({ name }) => ({
        label: name.replaceAll('"', '""'),
        apply: quoteIdent(name),
        type: 'property',
      })),
    }])),
    defaultTable: tables?.[0]?.name,
  });
}

export function mountSqlEditor(
  host: HTMLDivElement,
  value: string,
  columns: readonly SchemaTable[] | undefined,
  change: (value: string) => void,
  run: (scope: RunScope) => void,
  tooLong: (length: number) => void = () => {},
  selecting: (selected: boolean) => void = () => {},
  pageEdits = 0,
  historyStart = 0,
  replaced: () => void = () => {},
) {
  // style-mod adopts CodeMirror's stylesheets in a shadow root. Mounting in the
  // document would insert an inline style element and violate style-src 'self'.
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  const schema = new Compartment();
  // With text selected, Ctrl/⌘ + Enter runs only the selection (issue #8).
  const scope = (state: EditorState) => runScope(state.doc.toString(), state.selection.main);
  const runQuery = (view: EditorView) => {
    run(scope(view.state));
    return true;
  };
  const view = new EditorView({
    root,
    parent: root,
    doc: value,
    extensions: [
      schema.of(sqlLanguage(columns)),
      theme,
      syntaxColors,
      bracketMatching(),
      closeBrackets(),
      editHistory(),
      autocompletion(),
      EditorView.lineWrapping,
      EditorState.tabSize.of(2),
      EditorView.contentAttributes.of({ 'aria-label': 'SQL query', spellcheck: 'false' }),
      keymap.of([
        { key: 'Ctrl-Enter', run: runQuery },
        { key: 'Cmd-Enter', run: runQuery },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      // An edit past the limit is refused whole, and the page says so rather than dropping it
      // silently (#5).
      EditorState.changeFilter.of((transaction) => {
        if (transaction.newDoc.length <= MAX_SQL_CHARS) return true;
        tooLong(transaction.newDoc.length);
        return false;
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !update.transactions.some((tr) => tr.annotation(parentUpdate))) {
          change(update.state.doc.toString());
          const undone = update.transactions.some((tr) => tr.isUserEvent('undo') || tr.isUserEvent('redo'));
          if (replacesQuery(update.startState.doc.toString(), update.changes, update.state.doc.toString(), undone)) replaced();
        }
        if (update.docChanged || update.selectionSet) selecting(scope(update.state).scope === 'selection');
      }),
    ],
  });

  return {
    /**
     * Takes the page's query when the page has put one there, which a new `nextPageEdits` says. The
     * rest of the time the page only repeats what the editor told it, perhaps a few keys late, so
     * that text is ignored: putting it back would undo or misplace what was typed since. A new
     * `nextHistoryStart` means the text is a new page's own, so the undo history starts clean; any
     * other query from the page is one undo step.
     */
    update(nextValue: string, nextColumns: readonly SchemaTable[] | undefined, nextPageEdits: number, nextHistoryStart = historyStart) {
      if (columns !== nextColumns) {
        columns = nextColumns;
        view.dispatch({ effects: schema.reconfigure(sqlLanguage(columns)) });
      }
      const fresh = nextHistoryStart !== historyStart;
      if (nextPageEdits === pageEdits && !fresh) return;
      pageEdits = nextPageEdits;
      historyStart = nextHistoryStart;
      for (const spec of replaceQuery(view.state, nextValue, fresh)) view.dispatch(spec);
    },
    /** What Run runs now: the selection if there is one, else the whole query. */
    scope() { return scope(view.state); },
    /** Puts text in place of the selection (or at the cursor), as typing would, then focuses. */
    insert(text: string) {
      view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input' });
      view.focus();
    },
    focus() { view.focus(); },
    destroy() { view.destroy(); },
  };
}
