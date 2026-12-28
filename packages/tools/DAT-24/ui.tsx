import { useState, useRef, useEffect, useId } from 'react';
import { isSampleHash } from '@dataopskit/core';
import type { DuckDBEngine } from '@dataopskit/engines';
import { importFile, prepareImport, releaseTable, type InputFile, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { workerScanner } from '@dataopskit/tool-dat-03/scan-client';
import { EngineDownload, useEngineProgress } from '@dataopskit/tool-dat-03/studio';
import { CodeBlock, FilePicker, ResultCue, useResultCue } from '@dataopskit/ui';
import { usesDates, mayHoldOnlyDates, analyze, defaults, type Options, type Version } from './logic.ts';
import { sample } from './tool.ts';
function download(rows: unknown[][]) {
  const csv = rows
    .map((row) =>
      row
        .map((value) => {
          const text = String(value ?? '');
          return '"' + (/^\s*[=+@-]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"';
        })
        .join(','),
    )
    .join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'findings.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function Timeline({ versions }: { versions: Version[] }) {
  // An open end runs to the right edge and a -infinity start from the left edge.
  const dates = versions.map(
    (v) => [v.openStart ? -Infinity : v.startMs, v.open ? Infinity : v.endMs] as const,
  );
  if (!dates.some(([start, end]) => !Number.isNaN(start) && !Number.isNaN(end))) return null;
  const finite = dates.flat().filter(Number.isFinite);
  const min = finite.length ? Math.min(...finite) : 0,
    span = finite.length ? Math.max(1, Math.max(...finite) - min) : 1;
  const x = (t: number) => (t === -Infinity ? 0 : t === Infinity ? 300 : ((t - min) * 280) / span);
  return (
    <svg
      viewBox={'0 0 300 ' + versions.length * 10}
      role="img"
      aria-label="Validity windows in table order"
      width="100%"
    >
      {dates.map(([start, end], i) =>
        !Number.isNaN(start) && !Number.isNaN(end) ? (
          <rect
            key={i}
            x={x(start)}
            width={Math.max(2, x(end) - x(start))}
            y={10 * i}
            height="6"
            fill="currentColor"
          >
            <title>
              {versions[i]?.start} to {versions[i]?.end}
            </title>
          </rect>
        ) : null,
      )}
    </svg>
  );
}
export function Dat24ToolUi() {
  const id = useId();
  const [table, setTable] = useState<ImportedTable>();
  const [selection, setSelection] = useState<{name: string; size: number}[]>([]);
  const [o, setO] = useState(defaults);
  const [report, setReport] = useState<Awaited<ReturnType<typeof analyze>>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const cue = useResultCue({ ready: !!report, busy: !!busy });
  const engine = useRef<DuckDBEngine | null>(null);
  const controller = useRef<AbortController | null>(null);
  const { percent, onProgress, clear: hideDownload } = useEngineProgress(setBusy);
  /** Closing ends the worker, so it stops a running query at once and frees every table and file. */
  function closeEngine() {
    void engine.current?.close();
    engine.current = null;
  }
  function stop() {
    controller.current?.abort();
    closeEngine();
  }
  /** Cancel and Clear. */
  function clear() {
    stop();
    hideDownload();
    reset();
  }
  function reset() {
    setTable(undefined);
    setSelection([]);
    setReport(undefined);
    setError('');
    setBusy('');
    setO(defaults);
  }
  async function execute(input?: InputFile, demo = false) {
    if (input) {
      // Never share the engine with a run that is still going.
      if (controller.current) stop();
      reset();
    }
    setReport(undefined);
    setError('');
    const job = new AbortController();
    controller.current = job;
    const { signal } = job;
    try {
      let db = engine.current,
        t = table,
        options = o;
      if (input) {
        setBusy('Opening history…');
        // The engine stays for the next file. The old table goes first, so a file that fails leaves nothing.
        if (db && t) await releaseTable(db, t);
        const prep = await prepareImport(input, { signal }, workerScanner);
        if (!prep.ok) throw Error(prep.diagnostics.map((d) => d.message).join(' '));
        const { DuckDBEngine } = await import('@dataopskit/engines');
        signal.throwIfAborted();
        if (!db) {
          db = new DuckDBEngine({
            onProgress: (progress) => {
              if (!signal.aborted) onProgress(progress);
            },
          });
          engine.current = db;
        }
        try {
          await db.ready();
        } catch (e) {
          // The next file tries again with a new engine.
          if (engine.current === db) closeEngine();
          throw e;
        }
        signal.throwIfAborted();
        hideDownload();
        setBusy('Opening history…');
        const result = await importFile(db, input, { signal, prepared: prep.prepared });
        signal.throwIfAborted();
        if (!result.ok) throw Error(result.diagnostics.map((d) => d.message).join(' '));
        t = result.table;
        setTable(t);
        if (input.file) setSelection([{ name: input.name, size: input.file.size }]);
        const cols = t.columns.map((c) => c.name);
        const find = (s: string) => cols.find((c) => c.toLowerCase() === s) ?? '';
        options = {
          ...defaults,
          keys: find('id') ? [find('id')] : [],
          from: find('valid_from'),
          to: find('valid_to'),
          current: find('is_current'),
        };
        setO(options);
        if (!demo) return;
      }
      if (!t || !db) throw Error('Choose a file first.');
      setBusy('Checking versions…');
      const r = await analyze(db, t, options, signal);
      if (!signal.aborted) setReport(r);
    } catch (e) {
      if (!signal.aborted) setError(String(e));
    } finally {
      if (controller.current === job) controller.current = null;
      if (!signal.aborted) {
        setBusy('');
        hideDownload();
      }
    }
  }
  useEffect(() => {
    if (isSampleHash(location.hash)) void execute(sample, true);
    return stop;
  }, []);
  function change(p: Partial<Options>) {
    setO({ ...o, ...p });
    setReport(undefined);
    setError('');
  }
  return (
    <form
      className="dat24"
      aria-busy={!!busy}
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        cue.arm();
        void execute();
      }}
    >
      <section className="tool-panel">
        <FilePicker label="History file (CSV, Parquet or JSON)" disabled={!!busy} selection={selection} primary={!table}
          sample={!!table && !selection.length}
          onFiles={files => { const file = files[0]!; void execute({ name: file.name, file }); }}
          onReject={message => { setReport(undefined); setError(message); }}
          actions={
            <button
              type="button"
              aria-disabled={!!busy || undefined}
              className="btn"
              onClick={() => {
                if (busy) return;
                cue.arm();
                void execute(sample, true);
              }}
            >
              Try a sample
            </button>
          } />
        <p className="field-hint">
          Use ISO dates (2025-01-31) or timestamps (2025-01-31 23:59:59). Convert ambiguous local date formats before
          importing.
        </p>
        {table && (
          <>
            <p>
              {table.rowCount} versions
            </p>
            {table.diagnostics.map((d, i) => (
              <p key={i}>{d.message}</p>
            ))}
            <fieldset className="dat24-keys" disabled={!!busy}>
              <legend>Business key columns</legend>
              <div className="dat24-key-list">
                {table.columns.map(({ name: k }) => (
                  <label key={k} className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={o.keys.includes(k)}
                      onChange={(e) =>
                        change({ keys: e.target.checked ? [...o.keys, k] : o.keys.filter((v) => v !== k) })
                      }
                    />
                    <span className="mono">{k}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="fields">
              {(['from', 'to', 'current'] as const).map((k) => (
                <div key={k} className="field-group">
                  <label className="field-label" htmlFor={id + k}>
                    {{ from: 'Valid from', to: 'Valid to', current: 'Current flag (optional)' }[k]}
                  </label>
                  <select
                    id={id + k}
                    disabled={!!busy}
                    className="text-input"
                    value={o[k]}
                    onChange={(e) => change({ [k]: e.target.value })}
                  >
                    <option value="">{k === 'current' ? 'Infer from open end' : 'Choose column'}</option>
                    {table.columns.map((c) => (
                      <option key={c.name}>{c.name}</option>
                    ))}
                  </select>
                </div>
              ))}
              <label className="field-group field-label">
                Open end date (plus NULL)
                <input
                  className="text-input"
                  disabled={!!busy}
                  type="date"
                  value={o.sentinel}
                  onChange={(e) => change({ sentinel: e.target.value })}
                />
              </label>
              <label className="field-group field-label">
                Window convention
                <select
                  className="text-input"
                  disabled={!!busy}
                  value={String(o.inclusive)}
                  onChange={(e) => change({ inclusive: e.target.value === 'true' })}
                >
                  <option value="false">[from, to)</option>
                  <option value="true">[from, to]</option>
                </select>
              </label>
              {o.inclusive &&
                (usesDates(table, o) ? (
                  <p className="field-hint">Consecutive dates are adjacent.</p>
                ) : report?.countsDays ? (
                  <p className="field-hint">These columns hold only dates, so consecutive dates are adjacent.</p>
                ) : (
                  <div className="field-group">
                    <label className="field-label" htmlFor={id + 'precision'}>
                      Inclusive timestamp precision
                    </label>
                    <select
                      id={id + 'precision'}
                      aria-describedby={mayHoldOnlyDates(table, o) ? id + 'precision-hint' : undefined}
                      className="text-input"
                      disabled={!!busy}
                      value={o.precision}
                      onChange={(e) => change({ precision: e.target.value as Options['precision'] })}
                    >
                      <option value="second">Seconds</option>
                      <option value="millisecond">Milliseconds</option>
                      <option value="microsecond">Microseconds</option>
                    </select>
                    {mayHoldOnlyDates(table, o) && (
                      <p className="field-hint" id={id + 'precision-hint'}>
                        Only for values with a time. Dates count in days.
                      </p>
                    )}
                  </div>
                ))}
            </div>
          </>
        )}
        {/* While busy, aria-disabled rather than disabled, which would drop focus from the button just used (#220). */}
        <div className="button-row">
          <button type="submit" disabled={!table} aria-disabled={!!busy || undefined} className={table ? 'btn btn-primary' : 'btn'}>
            Check history
          </button>
          <button type="button" className="btn" onClick={clear}>
            {busy ? 'Cancel' : 'Clear'}
          </button>
        </div>
        <ResultCue cue={cue} />
      </section>
      <section ref={cue.resultRef} className="tool-panel result-panel" aria-label="History report">
        <h2 className="panel-title">History checks</h2>
        {busy ? (
          <>
            <p role="status">{busy}</p>
            <EngineDownload percent={percent} />
          </>
        ) : error ? (
          <div className="diagnostic-list" role="alert">
            <p className="diagnostic diagnostic-error">
              <code>HISTORY_CHECK</code> {error}
            </p>
          </div>
        ) : report ? (
          <div className="dat24-results">
            <p role="status">
              {report.problems} flagged {report.problems === 1 ? 'row' : 'rows'} · {report.ranked.length} of{' '}
              {report.keys} keys affected
            </p>
            {report.mixedMarkers && (
              <p>
                Mixed markers across the file.{' '}
                {report.markers.length > 2
                  ? report.markers.slice(0, -1).join(', ') + ' and ' + report.markers.at(-1) + ' all'
                  : 'Both ' + report.markers.join(' and ')}{' '}
                indicate an open end. This warning alone does not flag rows.
              </p>
            )}
            <ul>
              {Array.from(report.counts, ([k, v]) => (
                <li key={k}>
                  {k}: {v} {['No current', 'Multiple current'].includes(k) ? 'key' : 'row'}
                  {v === 1 ? '' : 's'}
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="btn"
              disabled={!report.problems}
              onClick={() =>
                download([
                  ['Source row', 'Issues', ...report.names],
                  ...report.ranked.flatMap((g) =>
                    g.versions.filter((v) => v.issues.length).map((v) => [v.id, v.issues.join(', '), ...v.values]),
                  ),
                ])
              }
            >
              Download problem rows
            </button>
            <details>
              <summary>DuckDB SQL for all checks</summary>
              <CodeBlock label="DuckDB SQL" text={report.sql} />
            </details>
            <details>
              <summary>Warehouse SQL draft</summary>
              <p>
                Replace history_table and source_row_id. Adapt casts, time zone, identifier quoting and window syntax
                for your warehouse. The draft compares ends with TIMESTAMP 'infinity', as PostgreSQL and DuckDB allow.
                Without infinite timestamps, remove those comparisons.
              </p>
              <CodeBlock label="Warehouse SQL draft" text={report.draft} />
            </details>
            {report.ranked.slice(0, 20).map(({ versions, bad }) => (
              <article key={versions[0]!.id}>
                <h3>
                  {versions[0]!.key} · {bad} flagged
                </h3>
                <Timeline versions={versions.slice(0, 50)} />
                <div role="region" aria-label={'Versions for ' + versions[0]!.key} className="scroll" tabIndex={0}>
                  <table>
                    <thead>
                      <tr>
                        <th>Row</th>
                        <th>From</th>
                        <th>To</th>
                        <th>Findings</th>
                      </tr>
                    </thead>
                    <tbody>
                      {versions.slice(0, 50).map((v) => (
                        <tr key={v.id}>
                          <td>{v.id}</td>
                          <td>{v.start}</td>
                          <td>
                            {v.end}
                            {v.open ? ' (open)' : ''}
                          </td>
                          <td>{v.issues.join(', ') || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <p className="muted-copy">Choose a history file or try the customer sample.</p>
        )}
      </section>
    </form>
  );
}
