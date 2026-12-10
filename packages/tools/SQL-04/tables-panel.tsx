/**
 * SQL Studio's extra tables (issue #8): up to MAX_EXTRA_TABLES more files beside "input", for JOIN
 * and UNION. The SQL panel only. Each is a named relation, imported through DAT-03's importFile like
 * DAT-07's two sides, inside the shared budget (DAT-03 budget.ts). Nothing about them is saved or
 * put in a link; closing the main file closes them too.
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { QueryEngine } from '@dataopskit/core';
import { formatLimit, formatSize, releaseTable, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { heldBytes, importTable, MAX_EXTRA_TABLES, prepareTable, STUDIO_COMBINED_LIMIT } from '@dataopskit/tool-dat-03/budget';
import { workerScanner } from '@dataopskit/tool-dat-03/scan-client';
import { DiagnosticList } from '@dataopskit/tool-dat-03/studio';
import { tableNameFromFile, tableNameProblem, renameTable } from './tables.ts';

export interface ExtraTable {
  name: string;
  table: ImportedTable;
  controller: AbortController;
}

const ACCEPT = '.parquet,.csv,.tsv,.txt,.json,.ndjson,.jsonl';

/** The extra tables' state and actions. Engine work for them runs one step at a time. */
export function useExtraTables({ engine, input, session, reserveBytes }: {
  engine: QueryEngine | null;
  input: ImportedTable | null;
  session: number | undefined;
  reserveBytes?: (bytes: number) => void;
}) {
  const [extras, setExtras] = useState<ExtraTable[]>([]);
  const [reading, setReading] = useState('');
  const [diagnostics, setDiagnostics] = useState<DataDiagnostic[]>([]);
  const [status, setStatus] = useState('');
  const current = useRef<ExtraTable[]>([]);
  const queue = useRef(Promise.resolve());
  const sessionRef = useRef(session);
  const pending = useRef<AbortController | null>(null);

  const publish = useCallback((next: ExtraTable[]) => {
    current.current = next;
    setExtras(next);
    reserveBytes?.(next.reduce((sum, extra) => sum + heldBytes(extra.table), 0));
  }, [reserveBytes]);

  const serial = useCallback((task: () => Promise<void>) => {
    const run = queue.current.then(task);
    queue.current = run.catch(() => undefined);
    return run;
  }, []);

  // Closing the main file closes these too ("Close file and clear results" empties everything).
  useEffect(() => {
    if (sessionRef.current === session) return;
    sessionRef.current = session;
    pending.current?.abort();
    pending.current = null;
    const closing = current.current;
    publish([]);
    setReading('');
    setDiagnostics([]);
    setStatus('');
    if (engine) {
      void serial(async () => {
        for (const extra of closing) {
          extra.controller.abort();
          await releaseTable(engine, extra.table);
        }
      });
    }
  }, [session, engine, publish, serial]);

  const add = useCallback((file: File) => {
    if (!engine || !input || pending.current) return;
    if (current.current.length >= MAX_EXTRA_TABLES) {
      setDiagnostics([{ level: 'error', code: 'TABLE_LIMIT', message: `SQL Studio opens up to ${MAX_EXTRA_TABLES} tables beside "input". Remove one first.` }]);
      return;
    }
    const startedIn = sessionRef.current;
    const controller = new AbortController();
    pending.current = controller;
    const name = tableNameFromFile(file.name, current.current.map((e) => e.name));
    setDiagnostics([]);
    setStatus('');
    setReading(`Reading ${file.name}…`);
    void serial(async () => {
      const done = (errors: DataDiagnostic[], message = '') => {
        if (pending.current === controller) pending.current = null;
        setReading('');
        setDiagnostics(errors);
        setStatus(message);
      };
      const other = heldBytes(input) + current.current.reduce((sum, e) => sum + heldBytes(e.table), 0);
      const source = { name: file.name, file };
      try {
        const prepared = await prepareTable(source, other, { signal: controller.signal }, workerScanner);
        if (controller.signal.aborted || sessionRef.current !== startedIn) return;
        if (!prepared.ok) {
          done(prepared.diagnostics, `${file.name} was not opened.`);
          return;
        }
        const outcome = await importTable(engine, name, source, other, { signal: controller.signal, prepared: prepared.prepared });
        if (controller.signal.aborted || sessionRef.current !== startedIn) {
          if (outcome.ok) await releaseTable(engine, outcome.table);
          return;
        }
        if (!outcome.ok) {
          done(outcome.diagnostics, `${file.name} was not opened.`);
          return;
        }
        const table: ImportedTable = { ...outcome.table, sessionSignal: controller.signal };
        publish([...current.current, { name, table, controller }]);
        const notes = outcome.table.diagnostics;
        done(notes, `Opened ${file.name} as "${name}": ${table.rowCount.toLocaleString('en-US')} ${table.rowCount === 1 ? 'record' : 'records'}.`);
      } catch (failure) {
        done([{ level: 'error', code: 'ENGINE_ERROR', message: `Reading ${file.name} failed: ${failure instanceof Error ? failure.message : String(failure)}` }], `${file.name} was not opened.`);
      }
    });
  }, [engine, input, publish, serial]);

  const remove = useCallback((name: string) => {
    const extra = current.current.find((e) => e.name === name);
    if (!extra) return;
    extra.controller.abort();
    publish(current.current.filter((e) => e !== extra));
    setDiagnostics([]);
    setStatus(`Removed "${name}".`);
    if (engine) void serial(() => releaseTable(engine, extra.table));
  }, [engine, publish, serial]);

  /** Renames a table; returns why it can't, or null once done. */
  const rename = useCallback(async (name: string, next: string): Promise<string | null> => {
    const extra = current.current.find((e) => e.name === name);
    if (!extra) return null;
    if (next === name) return null;
    const problem = tableNameProblem(next, current.current.filter((e) => e !== extra).map((e) => e.name));
    if (problem) return problem;
    if (!engine) return 'The engine is not ready.';
    const done: { table?: ImportedTable } = {};
    await serial(async () => {
      done.table = await renameTable(engine, extra.table, next);
    });
    const renamed = done.table;
    if (!renamed || !current.current.includes(extra)) return null;
    publish(current.current.map((e) => (e === extra ? { ...e, name: next, table: renamed } : e)));
    setDiagnostics([]);
    setStatus(`Renamed "${name}" to "${next}".`);
    return null;
  }, [engine, publish, serial]);

  /** Every engine step for the tables has finished: a Run waits for this. */
  const settled = useCallback(() => queue.current, []);

  return { extras, reading, diagnostics, status, add, remove, rename, settled };
}

/** The Tables box: "input", the extra tables, the budget, and Add a table. */
export function TablesBox({ input, extras, reading, diagnostics, status, add, remove, rename, locked }: {
  input: ImportedTable;
  locked: boolean;
} & Pick<ReturnType<typeof useExtraTables>, 'extras' | 'reading' | 'diagnostics' | 'status' | 'add' | 'remove' | 'rename'>) {
  const ids = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState('');
  const used = heldBytes(input) + extras.reduce((sum, e) => sum + heldBytes(e.table), 0);
  const full = extras.length >= MAX_EXTRA_TABLES;
  const busy = locked || reading !== '';

  async function submitRename(event: FormEvent, name: string) {
    event.preventDefault();
    const why = await rename(name, draft.trim());
    if (why) {
      setProblem(why);
      return;
    }
    setEditing(null);
    setProblem('');
  }

  return (
    <div className="sql04-tables" data-field="sql-tables">
      <p className="field-label" id={`${ids}-label`}>Tables</p>
      <ul className="sql04-table-list" aria-labelledby={`${ids}-label`}>
        <li className="sql04-table">
          <span className="mono sql04-table-name">"input"</span>
          <span className="sql04-table-meta">{input.file.name} · {input.rowCount.toLocaleString('en-US')} {input.rowCount === 1 ? 'record' : 'records'}</span>
        </li>
        {extras.map((extra) => (
          <li className="sql04-table" key={extra.name} data-table={extra.name}>
            {editing === extra.name ? (
              <form className="sql04-rename" onSubmit={(event) => void submitRename(event, extra.name)}>
                <label className="field-label" htmlFor={`${ids}-rename`}>New name for "{extra.name}"</label>
                <input
                  id={`${ids}-rename`}
                  className="text-input mono"
                  value={draft}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={31}
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? `${ids}-problem` : undefined}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setProblem('');
                  }}
                />
                {problem && <p id={`${ids}-problem`} className="diagnostic diagnostic-error" role="alert">{problem}</p>}
                <div className="button-row">
                  <button type="submit" className="btn btn-subtle" disabled={busy}>Save name</button>
                  <button type="button" className="btn btn-subtle" onClick={() => { setEditing(null); setProblem(''); }}>Cancel</button>
                </div>
              </form>
            ) : (
              <>
                <span className="mono sql04-table-name">"{extra.name}"</span>
                <span className="sql04-table-meta">{extra.table.file.name} · {extra.table.rowCount.toLocaleString('en-US')} {extra.table.rowCount === 1 ? 'record' : 'records'}</span>
                <span className="sql04-table-actions">
                  <button
                    type="button"
                    className="btn btn-subtle"
                    disabled={busy}
                    aria-label={`Rename "${extra.name}"`}
                    onClick={() => {
                      setEditing(extra.name);
                      setDraft(extra.name);
                      setProblem('');
                    }}
                  >Rename</button>
                  <button type="button" className="btn btn-subtle" disabled={busy} aria-label={`Remove "${extra.name}"`} onClick={() => remove(extra.name)}>Remove</button>
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
      <p className="field-hint" data-field="sql-tables-budget">
        {extras.length + 1} of {MAX_EXTRA_TABLES + 1} tables · {formatSize(used)} of {formatLimit(STUDIO_COMBINED_LIMIT)}
      </p>
      <input
        ref={picker}
        type="file"
        className="sql04-table-input"
        accept={ACCEPT}
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) add(file);
        }}
      />
      <button type="button" className="btn" disabled={busy || full} onClick={() => picker.current?.click()}>
        Add a table
      </button>
      <p className="field-hint">
        {full
          ? `Up to ${MAX_EXTRA_TABLES} tables beside "input". Remove one to add another.`
          : 'Open another CSV, Parquet or JSON file to JOIN or UNION with "input". It stays in this browser.'}
      </p>
      <p className="muted-copy" role="status" aria-live="polite">{reading || status}</p>
      <DiagnosticList diagnostics={diagnostics} />
    </div>
  );
}
