/** SQL-04 · the SQL panel of Data Studio: one read-only query per Run, on "input" and any tables opened beside it. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { decodeToolHash, isSampleHash, watchSharedLinks, encodeToolHash, sessionStore, takeHandoff, type QueryEngine } from '@dataopskit/core';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { rowsWithinCells, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { DiagnosticList, ResultTable, type DownloadSource, type StudioPanel, type StudioPanelProps } from '@dataopskit/tool-dat-03/studio';
import { tryParseDuckType } from '@dataopskit/tool-dat-03/types';
import { downloadName, ENGINE_FORMATS, EXPORT_ROW_CAP } from '@dataopskit/tool-dat-03/export';
import { displayType } from '@dataopskit/tool-dat-03/types';
import {
  claimsSqlFile,
  DEFAULT_QUERY,
  EDITOR_END_PX,
  exportQuery,
  MAX_ROWS,
  MAX_SQL_CHARS,
  mayTakeFocus,
  outOfView,
  queryDiagnostic,
  queryFits,
  RESULT_CELLS,
  RESULT_START_PX,
  runQuery,
  scrollBehavior,
  sqlTooLongNote,
  TIME_LIMIT_MS,
  type QueryOutput,
} from './logic.ts';
import { sql04Tool } from './tool.ts';
import { SqlEditor, type SqlEditorHandle } from './editor-control.tsx';
import { columnInsertText, historyLabel, MAX_HISTORY, pushHistory, runScope, type RunScope } from './editor-depth.ts';
import { ChartView } from './chart-view.tsx';
import { TablesBox, useExtraTables } from './tables-panel.tsx';
import type { SchemaTable } from './editor.ts';
import { CopyButton, DiagnosticText, RunShortcut } from '@dataopskit/ui';

/**
 * SQL Crack visualizes a query's structure; this page runs it on a local file (issue #25). The same
 * address as the site's nav and apps/site/src/lib/owner.ts. A plain link: it never carries the user's SQL.
 */
export const SQL_CRACK_URL = 'https://sqlcrack.com/';

const SAMPLE_NOTE = 'Loaded the sample orders file and its query. Review it, then press Run.';
const SAMPLE_LOADING = 'Loading the sample orders file…';

/**
 * Scrolls `start` to the top of the window, below the sticky header, when the span from `above`
 * pixels over `start` to the first `endLimit` pixels of `end` is out of view (issue #85). Never moves
 * focus, and does nothing when the span already shows, so the page only moves when there is something
 * to bring into view. Where `above` is not 0, `start` has a scroll-margin-top to match.
 */
function bringIntoView(start: HTMLElement | null, end: HTMLElement | null = start, endLimit = Infinity, above = 0) {
  if (!start || !end) return;
  const top = start.getBoundingClientRect().top - above;
  const box = end.getBoundingClientRect();
  if (!outOfView(top, Math.min(box.bottom, box.top + endLimit), window.innerHeight)) return;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  start.scrollIntoView({ behavior: scrollBehavior(reduced), block: 'start' });
}

type RunState =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'done'; id: number; sql: string; scope: RunScope['scope']; doc: string; table: ImportedTable | null; extras: ImportedTable[]; output: QueryOutput | null; diagnostics: DataDiagnostic[]; ms: number };

export function SqlPanel({ engine, ensureEngine, table, importId, active, incoming, runSample, reading, loadSample, sampleClicks = 0, startPanel, reserveBytes, session }: StudioPanelProps) {
  const [sql, setSql] = useState(DEFAULT_QUERY);
  // How many times the page itself has put a query in the editor. The editor takes `sql` only when
  // this goes up: the rest of the time `sql` follows the editor, and can be a few keys behind it.
  const [pageEdits, setPageEdits] = useState(0);
  function putQuery(text: string) {
    setSql(text);
    setPageEdits((count) => count + 1);
    consent.reset();
  }
  // Each putQuery is one undo step in the editor. This goes up once, as the page opens, so the
  // query a link, #sample or a hand-off puts there starts a clean undo history.
  const [historyStart, setHistoryStart] = useState(0);
  const [run, setRun] = useState<RunState>({ phase: 'idle' });
  const [note, setNote] = useState('');
  const [linkError, setLinkError] = useState('');
  const [tooLong, setTooLong] = useState('');
  const consent = useShareConsent();
  const [linkMessage, setLinkMessage] = useState('');
  // The last MAX_HISTORY queries run in this tab (issue #8). React state only: never localStorage,
  // sessionStorage or a link, so it goes when the tab does.
  const [history, setHistory] = useState<string[]>([]);
  // A non-blank selection in the editor: Run then runs only that, and says so.
  const [selected, setSelected] = useState(false);
  // Table is the default; a choice of Chart lasts across Runs.
  const [view, setView] = useState<'table' | 'chart'>('table');
  const controller = useRef<AbortController | null>(null);
  const runId = useRef(0);
  const editorId = useId();
  const shareId = useId();
  const shareWarningId = useId();
  const historyId = useId();
  const historyHintId = useId();
  const columnsId = useId();
  const columnsHintId = useId();
  const sideId = useId();
  // Phones and tablets only: the tables, columns and history fold away under the Run button.
  const [sideOpen, setSideOpen] = useState(false);
  const editor = useRef<SqlEditorHandle>(null);
  // What is brought into view (issue #85): the panel's top down to the Run button, and after a Run
  // the query, or its end when it is long, down to the start of its result.
  const panelRef = useRef<HTMLDivElement>(null);
  const runRowRef = useRef<HTMLDivElement>(null);
  const editorBoxRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  // Up to three more files as named tables, for JOIN and UNION (issue #8).
  const tables = useExtraTables({ engine, input: table, session, reserveBytes });
  const extrasRef = useRef(tables.extras);
  extrasRef.current = tables.extras;
  // What autocomplete and the column list offer: "input" first, then the extra tables.
  const schema = useMemo<SchemaTable[] | undefined>(
    () => (table ? [{ name: 'input', columns: table.columns }, ...tables.extras.map((e) => ({ name: e.name, columns: e.table.columns }))] : undefined),
    [table, tables.extras],
  );
  const activeRef = useRef(active);
  activeRef.current = active;
  const loadSampleRef = useRef(loadSample);
  loadSampleRef.current = loadSample;
  // The latest sample request: an older one finishing late never overwrites a newer note.
  const sampleRequest = useRef(0);
  // A sample load in flight (its own import changes importId), and whether the note on screen is
  // the sample's: that note describes the sample file, so it goes when the file does (#40).
  const samplePending = useRef(false);
  const sampleNoteShown = useRef(false);

  /**
   * Loads the sample and says so only once it is open (#40). Until then the note says it is loading;
   * if the file or the engine fails, the note clears and the studio's own error stands alone.
   */
  /** Any other note supersedes a sample still loading. */
  function sayNote(text: string) {
    sampleRequest.current += 1;
    samplePending.current = false;
    sampleNoteShown.current = false;
    setNote(text);
  }

  function openSample(load: () => Promise<boolean>, loadedNote: string) {
    const request = ++sampleRequest.current;
    samplePending.current = true;
    sampleNoteShown.current = true;
    setNote(SAMPLE_LOADING);
    void load().then((opened) => {
      if (request !== sampleRequest.current) return;
      samplePending.current = false;
      sampleNoteShown.current = opened;
      setNote(opened ? loadedNote : '');
    });
  }

  // A shared link fills the editor only; it never runs anything.
  /**
   * Fills the form from a #state= link. Never runs the tool (D-012). A link that can't be read
   * changes nothing and says so in an alert; `onValid` runs only once the link has been read.
   */
  function restoreLink(hash: string, onValid?: () => void) {
    const decoded = decodeToolHash(sql04Tool, hash);
    if (!decoded.ok) {
      setLinkError(`The link's query could not be read: ${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return;
    }
    setLinkError('');
    onValid?.();
    if (decoded.input?.sql !== undefined) {
      putQuery(decoded.input.sql);
      sayNote('Opened the query from the link. Review it, then press Run.');
    }
  }
  useEffect(() => {
    // Undo never goes back past the query this page opened with: not to the default it replaced.
    setHistoryStart(1);
    // #sample (the home page's handoff) loads the sample and fills its query; Run stays a click.
    // Only on SQL Studio's own page, so a #sample left on another studio page never replaces a file.
    if (startPanel && isSampleHash(location.hash) && loadSampleRef.current) {
      putQuery(sql04Tool.sample.input.sql);
      openSample(loadSampleRef.current, SAMPLE_NOTE);
    }
    // A query pasted on the home page (#7) is read once and deleted, on SQL Studio's own page only;
    // a #state= link wins over it. It fills the editor; the user opens a file and presses Run.
    const handoff = startPanel ? takeHandoff(sessionStore(), sql04Tool) : null;
    const link = decodeToolHash(sql04Tool, location.hash);
    restoreLink(location.hash);
    if (handoff && link.ok && !link.input && !link.options && !isSampleHash(location.hash)) {
      if (!handoff.ok) sayNote(`${handoff.message} Nothing was loaded from it, and nothing ran. (${handoff.code})`);
      else if (handoff.handoff) {
        putQuery(handoff.handoff.input.sql);
        sayNote(`Filled in with ${handoff.handoff.what ?? 'a query from another tool'}. Review the query, then press Run.`);
      }
    }
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      restoreLink(hash, () => {
        // The old result (and any Run still in flight) belonged to the old query.
        runId.current += 1;
        controller.current?.abort();
        controller.current = null;
        setRun({ phase: 'idle' });
      });
    });
  }, []);

  // A dropped .sql file fills the editor only.
  useEffect(() => {
    if (!incoming) return;
    const text = incoming.text.replace(/^﻿/, '');
    if (text.length > MAX_SQL_CHARS) {
      sayNote(`${incoming.name} is longer than ${MAX_SQL_CHARS.toLocaleString('en-US')} characters, so it was not opened.`);
      return;
    }
    putQuery(text);
    sayNote(`Opened ${incoming.name} in the editor. Review it, then press Run.`);
  }, [incoming]);

  // A new file discards results (and any late output of a Run still in flight). Closing the sample or
  // opening another file also takes the sample's note with it; the sample's own import doesn't (#40).
  useEffect(() => {
    runId.current += 1;
    controller.current?.abort();
    controller.current = null;
    setRun({ phase: 'idle' });
    if (sampleNoteShown.current && !samplePending.current) sayNote('');
  }, [importId]);

  // Downloads rerun the query, so a result can't outlive a table it may have used: after a rename or
  // removal, a new file can take the old name and the download would hold that file's rows instead.
  // Adding a table changes nothing the last Run could see, so its result stays.
  useEffect(() => {
    if (run.phase !== 'done' || run.extras.every((old) => tables.extras.some((extra) => extra.table === old))) return;
    setRun({ phase: 'idle' });
    if (run.output) sayNote('Cleared the last result, because a table it could use was renamed or removed. Check the query, then press Run.');
  }, [run, tables.extras]);

  // Once a file has loaded here, focus goes to the editor so the next step is typing or Ctrl/⌘ + Enter.
  // Not on first showing this tab with a file already open, and not out of another field. The
  // editor doesn't scroll itself into view as it takes focus, so the editor and its Run button are
  // brought into view with it (#85): on a phone, #sample and Load sample data otherwise leave both
  // below the file controls.
  const shownTable = useRef(table);
  useEffect(() => {
    if (table === shownTable.current) return;
    shownTable.current = table;
    if (!table || !activeRef.current) return;
    if (mayTakeFocus(document.activeElement, editor.current?.hasFocus() ?? false)) {
      editor.current?.focus();
      bringIntoView(panelRef.current, runRowRef.current);
    }
  }, [table]);

  function startWithSample() {
    if (!loadSample) return;
    // Keep a query the user has already typed; otherwise show the sample's own query.
    const untouched = sql.trim() === '' || sql === DEFAULT_QUERY;
    if (untouched) putQuery(sql04Tool.sample.input.sql);
    openSample(loadSample, untouched ? SAMPLE_NOTE : 'Loaded the sample orders file. Your query is unchanged; press Run when ready.');
  }

  // "Load sample data" in the drop bar, on SQL Studio's own page.
  const handledClicks = useRef(sampleClicks);
  useEffect(() => {
    if (sampleClicks === handledClicks.current) return;
    handledClicks.current = sampleClicks;
    startWithSample();
  }, [sampleClicks]);

  const canRun = Boolean(engine || ensureEngine) && !reading && tables.reading === '' && sampleClicks === handledClicks.current;
  const result = run.phase === 'done' && run.table === table ? run : null;
  // A wide result draws fewer rows, so the page stays quick (RESULT_CELLS). The chart and downloads use them all.
  const returned = result?.output?.rows ?? [];
  const drawn = result?.output ? rowsWithinCells(result.output.schema.length, returned.length, RESULT_CELLS) : 0;
  const shownRows = drawn < returned.length ? returned.slice(0, drawn) : returned;

  const download: DownloadSource | undefined =
    engine && result?.output
      ? {
          scope: `Save the full result (up to ${EXPORT_ROW_CAP.toLocaleString('en-US')} rows) as`,
          formats: ENGINE_FORMATS,
          fileName: (format) => downloadName(result.table?.file.name ?? 'query', result.table ? '-query' : '', format),
          build: (format, signal) => exportQuery(engine, result.table, result.sql, format, { signal, extras: result.extras }),
        }
      : undefined;

  /**
   * Runs one query, still only on a click or Ctrl/⌘ + Enter and through runQuery's one-statement
   * check. `scope` says whether it is the editor's selection; `doc` is the whole editor text then.
   */
  const execute = useCallback(async (query: string, scope: RunScope['scope'] = 'all', doc = query) => {
    if ((!engine && !ensureEngine) || reading || tables.reading !== '' || controller.current) return;
    setHistory((list) => pushHistory(list, query));
    const id = ++runId.current;
    const abort = new AbortController();
    controller.current = abort;
    sayNote('');
    setLinkError('');
    setRun({ phase: 'running' }); // clears the previous result and errors
    const started = performance.now();
    let activeEngine = engine;
    if (!activeEngine) {
      try {
        activeEngine = await new Promise<QueryEngine>((resolve, reject) => {
          const onAbort = () => reject({ code: 'CANCELLED' });
          if (abort.signal.aborted) return onAbort();
          abort.signal.addEventListener('abort', onAbort, { once: true });
          ensureEngine!().then(
            (ready) => {
              abort.signal.removeEventListener('abort', onAbort);
              resolve(ready);
            },
            (err) => {
              abort.signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
        });
      } catch (failure) {
        if (id !== runId.current) return;
        controller.current = null;
        const diagnostic: DataDiagnostic =
          (failure as { code?: string })?.code === 'CANCELLED'
            ? queryDiagnostic(failure)
            : {
                level: 'error',
                code: 'ENGINE_ERROR',
                message: `The local engine could not start: ${failure instanceof Error ? failure.message : String(failure)}`,
              };
        setRun({
          phase: 'done',
          id,
          sql: query,
          scope,
          doc,
          table,
          extras: [],
          output: null,
          diagnostics: [diagnostic],
          ms: Math.round(performance.now() - started),
        });
        return;
      }
      if (id !== runId.current) return;
    }
    // After any table step still finishing, with the tables open now.
    await tables.settled();
    const extras = table ? extrasRef.current.map((e) => e.table) : [];
    const outcome = await runQuery(activeEngine, table, query, abort.signal, extras);
    if (id !== runId.current) return; // a newer Run or a new file: discard late output
    controller.current = null;
    setRun({
      phase: 'done',
      id,
      sql: query,
      scope,
      doc,
      table,
      extras,
      output: outcome.ok ? outcome.output : null,
      diagnostics: outcome.diagnostics,
      ms: Math.round(performance.now() - started),
    });
  }, [engine, ensureEngine, reading, table, tables.reading, tables.settled]);

  // "Try a CSV sample" fills in the sample's query and runs it, once for each time it is opened.
  // runSample stays true while the sample is open, and adding a table changes `execute`, so without
  // this a later step would replace the user's query. Reading another table delays the run, and an
  // edit made meanwhile cancels it.
  const sampleImport = useRef<number | null>(null);
  const sampleWaiting = useRef(false);
  useEffect(() => {
    if (!runSample || !table) return;
    const query = sql04Tool.sample.input.sql;
    if (sampleImport.current !== importId) {
      sampleImport.current = importId;
      sampleWaiting.current = true;
      putQuery(query);
    } else if (sql !== query) {
      sampleWaiting.current = false;
    }
    if (!sampleWaiting.current || reading || tables.reading !== '') return;
    sampleWaiting.current = false;
    void execute(query);
  }, [execute, importId, runSample, table]);

  // A finished Run brings the start of its result, or its error, into view (#85), unless the user
  // has moved on to another field meanwhile. Only a new result does: typing never scrolls the page.
  const resultId = result?.id;
  useEffect(() => {
    if (resultId === undefined || !activeRef.current) return;
    if (!mayTakeFocus(document.activeElement, editor.current?.hasFocus() ?? false)) return;
    const [box, row, shown] = [editorBoxRef.current, runRowRef.current, resultRef.current];
    if (box && shown && queryFits(shown.getBoundingClientRect().top - box.getBoundingClientRect().top, window.innerHeight)) {
      bringIntoView(box, shown, RESULT_START_PX);
    } else {
      bringIntoView(row, shown, RESULT_START_PX, EDITOR_END_PX);
    }
  }, [resultId]);

  function runEditor() {
    const scope = editor.current?.scope() ?? runScope(sql, null);
    void execute(scope.sql, scope.scope, sql);
  }

  function pickFromHistory(index: number) {
    const query = history[index];
    if (query === undefined) return;
    putQuery(query);
    setTooLong('');
    sayNote('Put a query from History in the editor. Review it, then press Run.');
    editor.current?.focus();
  }

  async function copyLink() {
    const encoded = encodeToolHash(sql04Tool, { options: { delimiter: 'auto' }, input: { sql } }, { includeInput: consent.included });
    if (!encoded.ok) {
      setLinkMessage(encoded.message);
      return;
    }
    const url = `${window.location.origin}/tools/${sql04Tool.slug}/${consent.included ? encoded.hash : ''}`;
    try {
      await navigator.clipboard.writeText(url);
      setLinkMessage(consent.included ? 'Copied a link with the query. It never includes your file.' : 'Copied a link to SQL Studio without the query.');
    } catch {
      setLinkMessage('Clipboard unavailable.');
    }
  }

  return (
    <div className="studio-sql" ref={panelRef}>
      <div className="result-header">
        <label htmlFor={editorId} className="panel-title">
          SQL query
        </label>
        {table ? (
          <span className="muted-copy sql04-input-hint">
            Your file is <code>"input"</code>{tables.extras.length > 0 ? <>, with {tables.extras.map((e, i) => <span key={e.name}>{i > 0 ? ', ' : ' '}<code>"{e.name}"</code></span>)}</> : null}. One read-only query per Run · Select text to run only that
          </span>
        ) : null}
      </div>
      {/* No file and none being read (the studio's status line reports a read). */}
      {table || reading ? null : (
        <p className="muted-copy" data-field="sql-empty-state">
          <strong>No file is open yet.</strong> Choose a file or the sample above to query it as <code>"input"</code>, or run a standalone query directly.
        </p>
      )}
      <div className={`sql04-workspace${table || history.length > 0 ? ' sql04-workspace-split' : ''}`}>
        <div className="sql04-main">
          {/* Copy sits in the editor's top-right corner and copies the query as it is now (#53). */}
          <div className="sql-editor-box" ref={editorBoxRef}>
            <SqlEditor
              id={editorId}
              handle={editor}
              value={sql}
              pageEdits={pageEdits}
              historyStart={historyStart}
              columns={schema}
              change={(text) => {
                setSql(text);
                setTooLong('');
              }}
              replaced={consent.reset}
              run={(scope) => void execute(scope.sql, scope.scope, sql)}
              selecting={setSelected}
              tooLong={(length) => setTooLong(sqlTooLongNote(length))}
            />
            <CopyButton text={sql} label="Copy SQL query" />
          </div>
          {tooLong && (
            <p className="diagnostic diagnostic-warning" role="alert" data-field="sql-too-long">
              {tooLong}
            </p>
          )}
          <div className="button-row sql04-run-row" ref={runRowRef}>
            {/* While running, aria-disabled rather than disabled, which would drop focus from Run (#220). */}
            <button type="button" className="btn btn-primary" onClick={runEditor} disabled={!canRun} aria-disabled={run.phase === 'running' || undefined}>
              {run.phase === 'running' ? 'Running…' : selected ? 'Run selection' : 'Run'}
            </button>
            <button type="button" className="btn" onClick={() => controller.current?.abort()} disabled={run.phase !== 'running'}>
              Cancel
            </button>
            <RunShortcut />
          </div>
          {linkError && (
            <div className="diagnostic-list" role="alert">
              <p className="diagnostic diagnostic-error">
                <DiagnosticText code="INVALID_HASH" message={linkError} />
              </p>
            </div>
          )}
          <p className="muted-copy" role="status" aria-live="polite">
            {[note, linkMessage].filter(Boolean).join(' ')}
          </p>
          {run.phase === 'running' ? (
            <p className="muted-copy">Running… stops after {TIME_LIMIT_MS / 1000} seconds.</p>
          ) : null}
        </div>
        {table || history.length > 0 ? (
          <div className="sql04-side" data-open={sideOpen || undefined}>
            <button type="button" className="btn btn-subtle sql04-side-toggle" aria-expanded={sideOpen} aria-controls={sideId} onClick={() => setSideOpen(!sideOpen)}>
              {!table ? 'History' : history.length > 0 ? 'Tables, columns and history' : 'Tables and columns'}
            </button>
            <div className="sql04-side-body" id={sideId}>
              {table ? <TablesBox input={table} locked={run.phase === 'running'} {...tables} /> : null}
              {history.length > 0 ? (
                <div className="field-group sql04-history">
                  <label htmlFor={historyId} className="field-label">History</label>
                  <select
                    id={historyId}
                    className="text-input"
                    value=""
                    aria-describedby={historyHintId}
                    onChange={(event) => {
                      if (event.target.value !== '') pickFromHistory(Number(event.target.value));
                    }}
                  >
                    <option value="">{`${history.length} recent ${history.length === 1 ? 'query' : 'queries'}`}</option>
                    {history.map((query, index) => (
                      <option key={query} value={index} title={query.length > 500 ? `${query.slice(0, 500)}…` : query}>
                        {historyLabel(query)}
                      </option>
                    ))}
                  </select>
                  <p id={historyHintId} className="field-hint">
                    The last {MAX_HISTORY} queries run in this tab, newest first. Kept in memory only, never saved.
                  </p>
                  <button type="button" className="btn btn-subtle" onClick={() => setHistory([])}>Clear history</button>
                </div>
              ) : null}
              {table && schema ? (
                <div className="sql04-columns-box">
                  <p className="field-label" id={columnsId}>Columns</p>
                  <p id={columnsHintId} className="field-hint">
                    Select one to insert its quoted name at the cursor{schema.length > 1 ? `; other tables' columns come with the table name` : ''}.
                  </p>
                  <div className="sql04-columns" data-field="sql-columns">
                    {schema.map((group, index) => (
                      <div key={group.name} className="sql04-column-group">
                        {schema.length > 1 && <p className="sql04-column-table mono" id={`${columnsId}-${index}`}>"{group.name}"</p>}
                        <ul
                          aria-labelledby={schema.length > 1 ? `${columnsId}-${index}` : columnsId}
                          aria-describedby={columnsHintId}
                          data-table={group.name}
                        >
                          {group.columns.map((column) => (
                            <li key={column.name}>
                              <button
                                type="button"
                                className="sql04-column"
                                onClick={() => editor.current?.insert(index === 0 ? columnInsertText(column.name) : columnInsertText(column.name, group.name))}
                              >
                                <span className="mono sql04-column-name">{column.name}</span>
                                <span className="sql04-column-type">{displayType(column.type)}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
        {result ? (
          <div className="sql04-result" ref={resultRef} data-field="sql-result">
            <DiagnosticList diagnostics={result.diagnostics} />
            {result.output ? (
              <>
                {result.doc !== sql && <p role="status"><span className="badge">Previous run</span></p>}
                {result.scope === 'selection' && (
                  <p className="result-note" data-field="sql-ran-selection">
                    Ran the selected text only: <code>{historyLabel(result.sql)}</code>
                  </p>
                )}
                <div className="button-row sql04-view" role="group" aria-label="Result view">
                  {(['table', 'chart'] as const).map((v) => (
                    <button key={v} type="button" className="chip" aria-pressed={view === v} onClick={() => setView(v)}>
                      {v === 'table' ? 'Table' : 'Chart'}
                    </button>
                  ))}
                </div>
                {view === 'chart' ? <ChartView key={result.id} output={result.output} /> : null}
                {view === 'table' && shownRows.length < returned.length ? (
                  <p className="result-note" data-field="sql-narrowed">
                    This result has {result.output.schema.length.toLocaleString('en-US')} columns, so the table shows its first {shownRows.length.toLocaleString('en-US')} of{' '}
                    {returned.length.toLocaleString('en-US')} rows, to keep the page quick. The chart uses all {returned.length.toLocaleString('en-US')}, and downloads hold the
                    full result.
                  </p>
                ) : null}
                {view === 'table' ? <ResultTable
                  key={result.id}
                  download={download}
                  columns={result.output.schema.map(([name]) => name)}
                  types={result.output.schema.map(([, type]) => type)}
                  valueTypes={result.output.schema.map(([, type]) => tryParseDuckType(type))}
                  rows={shownRows}
                  caption={resultCaption(shownRows.length, returned.length, returned.length === MAX_ROWS && result.diagnostics.some((d) => d.code === 'ROW_LIMIT'), result.ms)}
                /> : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="sql04-foot">
        <div className="button-row">
          <button type="button" className="btn btn-subtle" onClick={() => void copyLink()}>
            Copy share link
          </button>
          <label className="checkbox-row checkbox-small" htmlFor={shareId}>
            <input
              id={shareId}
              type="checkbox"
              checked={consent.included}
              aria-describedby={shareWarningId}
              onChange={(e) => consent.set(e.target.checked)}
            />
            Include the query in the link
          </label>
        </div>
        <p id={shareWarningId} className="field-hint">
          Anyone with a link that includes the query can read it. The link may appear in browser history or chat logs.
        </p>
        <p className="field-hint sql04-crack">
          <a href={SQL_CRACK_URL} target="_blank" rel="noopener noreferrer">
            Visualize query flow in SQL Crack ↗<span className="visually-hidden"> (opens in a new tab)</span>
          </a>{' '}
          SQL Crack is a separate site that draws a query's structure and lineage; this page runs the query on your file. The link carries none of your SQL.
        </p>
      </div>
    </div>
  );
}

/** The result table's caption and name: "12 rows · 4 ms", or "First 41 of 300 rows · 4 ms" for a wide result. */
function resultCaption(shown: number, returned: number, more: boolean, ms: number): string {
  const n = (v: number) => v.toLocaleString('en-US');
  const rows = shown < returned ? `First ${n(shown)} of ${n(returned)} rows` : `${n(returned)} ${returned === 1 ? 'row' : 'rows'}${more ? ' shown' : ''}`;
  return `${rows}${more ? ' (more were returned)' : ''} · ${n(ms)} ms`;
}

// ownsSample: on SQL Studio, "Load sample data" is the one sample action and only Run runs SQL (#34).
export const sqlPanel: StudioPanel = { id: 'SQL-04', label: 'SQL', Component: SqlPanel, claims: claimsSqlFile, ownsSample: true };
