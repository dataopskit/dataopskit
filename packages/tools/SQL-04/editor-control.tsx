import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import type { Column } from '@dataopskit/tool-dat-03/logic';
import type { mountSqlEditor } from './editor.ts';
import { editedLength, MAX_SQL_CHARS } from './logic.ts';

interface Props {
  id: string;
  value: string;
  columns: readonly Column[] | undefined;
  change: (value: string) => void;
  run: (sql: string) => void;
  /** Called with the length an edit would have made, when the editor refuses it as too long. */
  tooLong?: (length: number) => void;
  /** Lets the panel move focus into the editor, e.g. once a file has loaded. */
  handle?: Ref<SqlEditorHandle>;
}

export interface SqlEditorHandle {
  focus(): void;
  /** True when focus is in the editor (CodeMirror or its textarea fallback). */
  hasFocus(): boolean;
}

export function SqlEditor(props: Props) {
  const host = useRef<HTMLDivElement>(null);
  const fallback = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<ReturnType<typeof mountSqlEditor>>(null);
  const current = useRef(props);
  const [ready, setReady] = useState(false);
  const transferFocus = useRef(false);

  useImperativeHandle(props.handle, () => ({
    focus() {
      if (editor.current) editor.current.focus();
      else fallback.current?.focus();
    },
    hasFocus() {
      const active = document.activeElement;
      return Boolean(active && (active === fallback.current || host.current?.contains(active)));
    },
  }), []);

  useLayoutEffect(() => {
    if (ready && transferFocus.current) editor.current?.focus();
  }, [ready]);

  useEffect(() => {
    current.current = props;
    editor.current?.update(props.value, props.columns);
  });

  useEffect(() => {
    if (typeof ShadowRoot === 'undefined' || !('adoptedStyleSheets' in ShadowRoot.prototype)) return;
    let active = true;
    void import('./editor.ts').then(({ mountSqlEditor }) => {
      if (!active || !host.current) return;
      const { value, columns } = current.current;
      transferFocus.current = document.activeElement === fallback.current;
      editor.current = mountSqlEditor(host.current, value, columns, (text) => current.current.change(text), (text) => current.current.run(text), (length) => current.current.tooLong?.(length));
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
          ref={fallback}
          className="text-input mono sql-editor"
          spellCheck={false}
          rows={8}
          value={props.value}
          maxLength={MAX_SQL_CHARS}
          onChange={(event) => props.change(event.target.value)}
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
              props.run(event.currentTarget.value);
            }
          }}
        />
      )}
    </>
  );
}
