/** SQL-04 · the SQL panel of Data Studio: one read-only query per Run, on "input". */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { decodeToolHash, watchSharedLinks, encodeToolHash } from '@dataopskit/core';
import type { DataDiagnostic, ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { DiagnosticList, ResultTable, type DownloadSource, type StudioPanel, type StudioPanelProps } from '@dataopskit/tool-dat-03/studio';
import { downloadName, ENGINE_FORMATS, EXPORT_ROW_CAP } from '@dataopskit/tool-dat-03/export';
import { claimsSqlFile, DEFAULT_QUERY, exportQuery, MAX_ROWS, MAX_SQL_CHARS, runQuery, TIME_LIMIT_MS, type QueryOutput } from './logic.ts';
import { sql04Tool } from './tool.ts';
import { SqlEditor } from './editor-control.tsx';
import { ChartView } from './chart-view.tsx';

type RunState =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'done'; id: number; sql: string; table: ImportedTable; output: QueryOutput | null; diagnostics: DataDiagnostic[]; ms: number };

export function SqlPanel({ engine, table, importId, incoming, runSample }: StudioPanelProps) {
  const [sql, setSql] = useState(DEFAULT_QUERY);
  const [run, setRun] = useState<RunState>({ phase: 'idle' });
  const [note, setNote] = useState('');
  const [shareQuery, setShareQuery] = useState(false);
  const [linkMessage, setLinkMessage] = useState('');
  // Table is the default; a choice of Chart lasts across Runs.
  const [view, setView] = useState<'table' | 'chart'>('table');
  const controller = useRef<AbortController | null>(null);
  const runId = useRef(0);
  const editorId = useId();
  const shareId = useId();
  const shareWarningId = useId();

  // A shared link fills the editor only; it never runs anything.
  /** Fills the form from a #state= link. Never runs the tool (D-012). */
  function restoreLink(hash: string) {
    const decoded = decodeToolHash(sql04Tool, hash);
    if (decoded.ok && decoded.input?.sql !== undefined) {
      setSql(decoded.input.sql);
      setNote('Opened the query from the link. Review it, then press Run.');
    } else if (!decoded.ok) {
      setNote(`The link's query could not be read: ${decoded.message}`);
    }
  }
  useEffect(() => {
    restoreLink(location.hash);
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      // The old result (and any Run still in flight) belonged to the old query.
      runId.current += 1;
      controller.current?.abort();
      controller.current = null;
      setRun({ phase: 'idle' });
      restoreLink(hash);
    });
  }, []);

  // A dropped .sql file fills the editor only.
  useEffect(() => {
    if (!incoming) return;
    const text = incoming.text.replace(/^﻿/, '');
    if (text.length > MAX_SQL_CHARS) {
      setNote(`${incoming.name} is longer than ${MAX_SQL_CHARS.toLocaleString('en-US')} characters, so it was not opened.`);
      return;
    }
    setSql(text);
    setNote(`Opened ${incoming.name} in the editor. Review it, then press Run.`);
  }, [incoming]);

  // A new file discards results (and any late output of a Run still in flight).
  useEffect(() => {
    runId.current += 1;
    controller.current?.abort();
    controller.current = null;
    setRun({ phase: 'idle' });
  }, [importId]);

  const canRun = Boolean(engine && table) && run.phase !== 'running';
  const result = run.phase === 'done' && run.table === table ? run : null;

  const download: DownloadSource | undefined =
    engine && result?.output
      ? {
          scope: `Save the full result (up to ${EXPORT_ROW_CAP.toLocaleString('en-US')} rows) as`,
          formats: ENGINE_FORMATS,
          fileName: (format) => downloadName(result.table.file.name, '-query', format),
          build: (format, signal) => exportQuery(engine, result.table, result.sql, format, { signal }),
        }
      : undefined;

  const execute = useCallback(async (query: string) => {
    if (!engine || !table || controller.current) return;
    const id = ++runId.current;
    const abort = new AbortController();
    controller.current = abort;
    setNote('');
    setRun({ phase: 'running' }); // clears the previous result and errors
    const started = performance.now();
    const outcome = await runQuery(engine, table, query, abort.signal);
    if (id !== runId.current) return; // a newer Run or a new file: discard late output
    controller.current = null;
    setRun({
      phase: 'done',
      id,
      sql: query,
      table,
      output: outcome.ok ? outcome.output : null,
      diagnostics: outcome.diagnostics,
      ms: Math.round(performance.now() - started),
    });
  }, [engine, table]);

  useEffect(() => {
    if (!runSample || !table) return;
    const query = sql04Tool.sample.input.sql;
    setSql(query);
    void execute(query);
  }, [execute, runSample, table]);

  async function copyLink() {
    const encoded = encodeToolHash(sql04Tool, { options: { delimiter: 'auto' }, input: { sql } }, { includeInput: shareQuery });
    if (!encoded.ok) {
      setLinkMessage(encoded.message);
      return;
    }
    const url = `${window.location.origin}${window.location.pathname}${shareQuery ? encoded.hash : ''}`;
    try {
      await navigator.clipboard.writeText(url);
      setLinkMessage(shareQuery ? 'Copied a link with the query. It never includes your file.' : 'Copied a link to this page, without the query.');
    } catch {
      setLinkMessage('Clipboard unavailable.');
    }
  }

  return (
    <div className="studio-sql">
      <div className="result-header">
        <label htmlFor={editorId} className="panel-title">
          SQL query
        </label>
        <span className="muted-copy">
          {table ? (
            <>
              Your file is <code>"input"</code>. One read-only query per Run · Ctrl/⌘ + Enter
            </>
          ) : (
            'Open a file first. It becomes the table "input".'
          )}
        </span>
      </div>
      <SqlEditor id={editorId} value={sql} columns={table?.columns} change={setSql} run={(query) => void execute(query)} />
      <div className="button-row">
        <button type="button" className="btn btn-primary" onClick={() => void execute(sql)} disabled={!canRun}>
          {run.phase === 'running' ? 'Running…' : 'Run'}
        </button>
        <button type="button" className="btn" onClick={() => controller.current?.abort()} disabled={run.phase !== 'running'}>
          Cancel
        </button>
        <button type="button" className="btn btn-subtle" onClick={() => void copyLink()}>
          Copy link
        </button>
        <label className="checkbox-row checkbox-small" htmlFor={shareId}>
          <input
            id={shareId}
            type="checkbox"
            checked={shareQuery}
            aria-describedby={shareWarningId}
            onChange={(e) => setShareQuery(e.target.checked)}
          />
          Include the query in the link
        </label>
      </div>
      <p id={shareWarningId} className="field-hint">
        Anyone with a link that includes the query can read it. The link may appear in browser history or chat logs.
      </p>
      <p className="muted-copy" role="status" aria-live="polite">
        {[note, linkMessage].filter(Boolean).join(' ')}
      </p>
      {table && run.phase === 'running' ? (
        <p className="muted-copy">Running… stops after {TIME_LIMIT_MS / 1000} seconds.</p>
      ) : null}
      {result ? (
        <>
          <DiagnosticList diagnostics={result.diagnostics} />
          {result.output ? (
            <>
              {result.sql !== sql && <p role="status"><span className="badge">Previous run</span></p>}
              <div className="button-row sql04-view" role="group" aria-label="Result view">
                {(['table', 'chart'] as const).map((v) => (
                  <button key={v} type="button" className="chip" aria-pressed={view === v} onClick={() => setView(v)}>
                    {v === 'table' ? 'Table' : 'Chart'}
                  </button>
                ))}
              </div>
              {view === 'chart' ? <ChartView key={result.id} output={result.output} /> : null}
              {view === 'table' ? <ResultTable
                key={result.id}
                download={download}
                columns={result.output.schema.map(([name]) => name)}
                types={result.output.schema.map(([, type]) => type)}
                rows={result.output.rows}
                caption={`${result.output.rows.length.toLocaleString('en-US')} ${result.output.rows.length === 1 ? 'row' : 'rows'}${
                  result.output.rows.length === MAX_ROWS && result.diagnostics.some((d) => d.code === 'ROW_LIMIT') ? ' shown (more were returned)' : ''
                } · ${result.ms.toLocaleString('en-US')} ms`}
              /> : null}
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export const sqlPanel: StudioPanel = { id: 'SQL-04', label: 'SQL', Component: SqlPanel, claims: claimsSqlFile };
