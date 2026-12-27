import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import type { mountSqlEditor, SchemaTable } from './editor.ts';
import { editedLength, MAX_SQL_CHARS } from './logic.ts';
import { runScope, type RunScope } from './editor-depth.ts';
import { leavesNothing, watchReplaced } from '@dataopskit/core/share-consent';

interface Props {
  id: string;
  /** The page's copy of the query. The editor takes it only when `pageEdits` or `historyStart` changes. */
  value: string;
  /** Goes up each time the page puts a query in the editor: History, the sample, a link or a file. */
  pageEdits: number;
  /** The tables autocomplete offers, "input" first; undefined before a file is open. */
  columns: readonly SchemaTable[] | undefined;
  change: (value: string) => void;
  /** Called when the user empties the query or puts another in its place, by hand or by undo. */
  replaced: () => void;
  /** Ctrl/⌘ + Enter: the selection if there is one, else the whole query (issue #8). */
  run: (scope: RunScope) => void;
  /** Called with the length an edit would have made, when the editor refuses it as too long. */
  tooLong?: (length: number) => void;
  /** Called when the editor gains or loses a non-blank selection, so Run can say what it runs. */
  selecting?: (selected: boolean) => void;
  /**
   * Changes when `value` is a new page's own query (a link, #sample or a hand-off read on load): the
   * undo history then starts clean. Any other query the page puts in is one undo step.
   */
  historyStart?: number;
  /** Lets the panel move focus into the editor, e.g. once a file has loaded. */
  handle?: Ref<SqlEditorHandle>;
}

export interface SqlEditorHandle {
  focus(): void;
  /** True when focus is in the editor (CodeMirror or its textarea fallback). */
  hasFocus(): boolean;
  /** What Run runs now: the selection if there is one, else the whole query. */
  scope(): RunScope;
  /** Inserts text at the cursor (in place of any selection) and focuses the editor. */
  insert(text: string): void;
}

const textareaScope = (box: HTMLTextAreaElement) =>
  runScope(box.value, { from: box.selectionStart, to: box.selectionEnd });

export function SqlEditor(props: Props) {
  const host = useRef<HTMLDivElement>(null);
  const fallback = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<ReturnType<typeof mountSqlEditor>>(null);
  const current = useRef(props);
  const [ready, setReady] = useState(false);
  const transferFocus = useRef(false);
  const fallbackRef = useCallback((box: HTMLTextAreaElement) => {
    fallback.current = box;
    const unwatch = watchReplaced(box, () => current.current.replaced());
    return () => {
      unwatch();
      fallback.current = null;
    };
  }, []);

  useImperativeHandle(props.handle, () => ({
    focus() {
      if (editor.current) editor.current.focus();
      else fallback.current?.focus();
    },
    hasFocus() {
      const active = document.activeElement;
      return Boolean(active && (active === fallback.current || host.current?.contains(active)));
    },
    scope() {
      if (editor.current) return editor.current.scope();
      return fallback.current ? textareaScope(fallback.current) : runScope(current.current.value, null);
    },
    insert(text: string) {
      if (editor.current) {
        editor.current.insert(text);
        return;
      }
      const box = fallback.current;
      if (!box) return;
      const { selectionStart: from, selectionEnd: to, value } = box;
      const next = value.slice(0, from) + text + value.slice(to);
      if (next.length > MAX_SQL_CHARS) {
        current.current.tooLong?.(next.length);
        return;
      }
      current.current.change(next);
      if (leavesNothing(value, from, to)) current.current.replaced();
      // React re-renders the controlled value; put the caret after the inserted text once it has.
      requestAnimationFrame(() => {
        box.focus();
        box.setSelectionRange(from + text.length, from + text.length);
      });
    },
  }), []);

  useLayoutEffect(() => {
    if (ready && transferFocus.current) editor.current?.focus();
  }, [ready]);

  // As the page commits, not after it: a key pressed in between would be lost.
  useLayoutEffect(() => {
    current.current = props;
    editor.current?.update(props.value, props.columns, props.pageEdits, props.historyStart ?? 0);
  });

  useEffect(() => {
    if (typeof ShadowRoot === 'undefined' || !('adoptedStyleSheets' in ShadowRoot.prototype)) return;
    let active = true;
    void import('./editor.ts').then(({ mountSqlEditor }) => {
      if (!active || !host.current) return;
      const { value, columns, pageEdits, historyStart = 0 } = current.current;
      transferFocus.current = document.activeElement === fallback.current;
      editor.current = mountSqlEditor(host.current, value, columns, (text) => current.current.change(text), (scope) => current.current.run(scope), (length) => current.current.tooLong?.(length), (selected) => current.current.selecting?.(selected), pageEdits, historyStart, () => current.current.replaced());
      setReady(true);
    }).catch(() => {
      // The accessible textarea also works if this browser cannot load the editor.
    });
    return () => {
      active = false;
      editor.current?.destroy();
      editor.current = null;
    };
  }, []);

  return (
    <>
      <div ref={host} hidden={!ready} />
      {!ready && (
        <textarea
          id={props.id}
          ref={fallbackRef}
          className="text-input mono sql-editor"
          spellCheck={false}
          rows={8}
          value={props.value}
          maxLength={MAX_SQL_CHARS}
          onChange={(event) => props.change(event.target.value)}
          onSelect={(event) => props.selecting?.(textareaScope(event.currentTarget).scope === 'selection')}
          onPaste={(event) => {
            // maxLength would cut a long paste short without a word; refuse it whole and say so.
            const box = event.currentTarget;
            const length = editedLength(box.value.length, box.selectionEnd - box.selectionStart, event.clipboardData.getData('text').length);
            if (length > MAX_SQL_CHARS) {
              event.preventDefault();
              props.tooLong?.(length);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              props.run(textareaScope(event.currentTarget));
            }
          }}
        />
      )}
    </>
  );
}
