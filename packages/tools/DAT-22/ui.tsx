/**
 * DAT-22 · Duplicate Finder page: open one CSV, Parquet or JSON file, pick key columns (or whole row),
 * inspect repeated groups with differing columns highlighted, and download repeated or deduplicated rows.
 */
import { useCallback, useEffect, useId, useRef, useState, type DragEvent } from 'react';
import { isSampleHash, type QueryEngine } from '@dataopskit/core';
import {
  engineDiagnostic,
  formatSize,
  inputSize,
  LARGE_FILE_BYTES,
  releaseTable,
  scanFailure,
  type DataDiagnostic,
  type ImportedTable,
  type InputFile,
} from '@dataopskit/tool-dat-03/logic';
import { downloadName, ENGINE_FORMATS, FORMAT_LABELS, type ExportFormat } from '@dataopskit/tool-dat-03/export';
import { workerScanner } from '@dataopskit/tool-dat-03/scan-client';
import {
  DiagnosticList,
  EngineDownload,
  useEngineOwner,
  useEngineProgress,
  ValueText,
  type EngineFactory as StudioEngineFactory,
} from '@dataopskit/tool-dat-03/studio';
import {
  analyzeDuplicates,
  columnDisplayType,
  DEFAULT_OPTIONS,
  exportDuplicateResult,
  importSource,
  MAX_KEYS,
  prepareFile,
  suggestKey,
  type DuplicateOptions,
  type DuplicateReport,
  type KeepRule,
  type KeyMode,
  type NullMode,
} from './logic.ts';
import { SAMPLE_CSV, SAMPLE_FILE_NAME, SAMPLE_OPTIONS } from './tool.ts';

type Engine = QueryEngine & { ready(): Promise<void> };
type EngineFactory = (...args: Parameters<StudioEngineFactory>) => Promise<Engine>;

const defaultEngine: EngineFactory = async (onProgress) => {
  const { DuckDBEngine } = await import('@dataopskit/engines');
  return new DuckDBEngine(onProgress ? { onProgress } : {});
};

const KEEP_RULE_LABELS: Readonly<Record<KeepRule, string>> = {
  first: 'First row in file',
  last: 'Last row in file',
  max: 'Largest value in column…',
  min: 'Smallest value in column…',
};

const count = (n: number) => n.toLocaleString('en-US');

function keepSummary(options: DuplicateOptions): string {
  switch (options.keepRule) {
    case 'first':
      return 'first row in the file';
    case 'last':
      return 'last row in the file';
    case 'max':
      return `largest "${options.orderColumn}" (ties keep first in file)`;
    case 'min':
      return `smallest "${options.orderColumn}" (ties keep first in file)`;
  }
}

export function Dat22ToolUi({ createEngine = defaultEngine }: { createEngine?: EngineFactory }) {
  const ids = useId();
  const engineRef = useRef<Promise<Engine> | null>(null);
  const queue = useRef(Promise.resolve());
  const loadSeq = useRef(0);
  const loadAbort = useRef<AbortController | null>(null);
  const runSeq = useRef(0);
  const runAbort = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [engine, setEngine] = useState<Engine | null>(null);
  const [fileName, setFileName] = useState('');
  const [fileBytes, setFileBytes] = useState(0);
  const [table, setTable] = useState<ImportedTable | null>(null);
  const [options, setOptions] = useState<DuplicateOptions>(DEFAULT_OPTIONS);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [status, setStatus] = useState('');
  const { percent: enginePercent, onProgress: onEngineProgress, clear: clearEngineProgress } = useEngineProgress(setStatus);
  /** File-level import warnings (e.g. PRECISION_LOSS, HEADER_RENAMED) stay visible until a new file is loaded or cleared. */
  const [fileDiagnostics, setFileDiagnostics] = useState<DataDiagnostic[]>([]);
  /** Run-level diagnostics (cleared whenever settings change before rerunning). */
  const [analysisDiagnostics, setAnalysisDiagnostics] = useState<DataDiagnostic[]>([]);
  const [report, setReport] = useState<DuplicateReport | null>(null);

  const adoptEngine = useEngineOwner(() => {
    engineRef.current = null;
  });

  const startEngine = useCallback(async () => {
    if (!engineRef.current) {
      engineRef.current = (async () => {
        try {
          const created = await createEngine(onEngineProgress);
          if (!adoptEngine(created)) throw new Error('The page was closed.');
          await created.ready();
          setEngine(created);
          return created;
        } finally {
          clearEngineProgress();
        }
      })();
      engineRef.current.catch(() => {
        engineRef.current = null;
      });
    }
    return engineRef.current;
  }, [createEngine, onEngineProgress, clearEngineProgress, adoptEngine]);

  const serial = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const task = queue.current.then(work);
    queue.current = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }, []);

  const clearReport = useCallback(() => {
    runAbort.current?.abort();
    runAbort.current = null;
    runSeq.current += 1;
    setRunning(false);
    setReport(null);
    setAnalysisDiagnostics([]);
    setStatus('');
  }, []);

  const runAnalysis = useCallback(
    async (targetTable: ImportedTable, nextOptions: DuplicateOptions) => {
      const id = ++runSeq.current;
      runAbort.current?.abort();
      const controller = new AbortController();
      runAbort.current = controller;
      setRunning(true);
      setAnalysisDiagnostics([]);
      setStatus('Checking for duplicates…');
      try {
        const outcome = await serial(async () => {
          const eng = await startEngine();
          return analyzeDuplicates(eng, targetTable, nextOptions, controller.signal);
        });
        if (id !== runSeq.current) return;
        if (!outcome.ok) {
          setReport(null);
          setAnalysisDiagnostics(outcome.diagnostics);
          setStatus('');
          return;
        }
        setReport(outcome.report);
        setAnalysisDiagnostics(outcome.report.diagnostics);
        setStatus(
          outcome.report.duplicateGroups === 0
            ? `Checked ${count(outcome.report.totalRows)} rows — no duplicates found.`
            : `Found ${count(outcome.report.duplicateGroups)} repeated ${outcome.report.duplicateGroups === 1 ? 'key' : 'keys'} across ${count(outcome.report.duplicateRows)} rows.`,
        );
      } catch (e) {
        if (id !== runSeq.current) return;
        setReport(null);
        setAnalysisDiagnostics([engineDiagnostic(e, 'Checking for duplicates')]);
        setStatus('');
      } finally {
        if (id === runSeq.current) setRunning(false);
      }
    },
    [serial, startEngine],
  );

  const openFile = useCallback(
    async (input: InputFile, autoRunOptions?: DuplicateOptions) => {
      const id = ++loadSeq.current;
      loadAbort.current?.abort();
      const controller = new AbortController();
      loadAbort.current = controller;
      clearReport();
      setLoading(true);
      setFileName(input.name);
      const size = inputSize(input);
      setFileBytes(size);
      setFileDiagnostics([]);
      setAnalysisDiagnostics([]);
      setStatus(size >= LARGE_FILE_BYTES ? `Reading ${input.name} (${formatSize(size)})…` : `Reading ${input.name}…`);

      try {
        const prepared = await prepareFile(input, workerScanner, controller.signal);
        if (id !== loadSeq.current) return;
        if (!prepared.ok) {
          setTable(null);
          setAnalysisDiagnostics(prepared.diagnostics);
          setStatus('');
          return;
        }
        setStatus(`Loading ${input.name} into DuckDB…`);
        const imported = await serial(async () => {
          const eng = await startEngine();
          return importSource(eng, input, prepared.prepared, controller.signal);
        });
        if (id !== loadSeq.current) return;
        if (!imported.ok) {
          setTable(null);
          setAnalysisDiagnostics(imported.diagnostics);
          setStatus('');
          return;
        }
        const loaded = imported.table;
        setTable(loaded);
        setFileDiagnostics(loaded.diagnostics);
        const suggested = suggestKey(loaded);
        const nextOpts: DuplicateOptions = autoRunOptions ?? {
          ...DEFAULT_OPTIONS,
          keys: suggested,
          orderColumn: loaded.columns[loaded.columns.length - 1]?.name ?? '',
        };
        setOptions(nextOpts);
        setLoading(false);
        await runAnalysis(loaded, nextOpts);
      } catch (e) {
        if (id !== loadSeq.current) return;
        setTable(null);
        setAnalysisDiagnostics([scanFailure(e, size)]);
        setStatus('');
      } finally {
        if (id === loadSeq.current) setLoading(false);
      }
    },
    [clearReport, runAnalysis, serial, startEngine],
  );

  const loadSample = useCallback(() => {
    const bytes = new TextEncoder().encode(SAMPLE_CSV);
    void openFile({ name: SAMPLE_FILE_NAME, bytes }, SAMPLE_OPTIONS);
  }, [openFile]);

  const handleDownload = useCallback(
    async (kind: 'repeated' | 'deduplicated', fmt: ExportFormat) => {
      if (!report || !engine || exporting) return;
      setExporting(true);
      setStatus(`Building ${kind} ${FORMAT_LABELS[fmt]}…`);
      try {
        const outcome = await serial(() => exportDuplicateResult(engine, report, kind, fmt));
        if (!outcome.ok) {
          setAnalysisDiagnostics((prev) => [...prev, ...outcome.diagnostics]);
          setStatus('Download failed.');
          return;
        }
        const blob = new Blob([outcome.file.bytes.slice().buffer], { type: outcome.file.mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = downloadName(fileName, kind === 'deduplicated' ? 'deduplicated' : 'duplicates', fmt);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus(`Downloaded ${kind} ${FORMAT_LABELS[fmt]}.`);
      } finally {
        setExporting(false);
      }
    },
    [engine, exporting, fileName, report, serial],
  );

  const handleClear = useCallback(() => {
    loadSeq.current += 1;
    loadAbort.current?.abort();
    clearReport();
    const prev = table;
    setTable(null);
    setFileName('');
    setFileBytes(0);
    setOptions(DEFAULT_OPTIONS);
    setFileDiagnostics([]);
    setAnalysisDiagnostics([]);
    setStatus('');
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (prev && engineRef.current) {
      void serial(async () => {
        const eng = await engineRef.current!;
        await releaseTable(eng, prev);
      });
    }
  }, [clearReport, serial, table]);

  useEffect(() => {
    if (isSampleHash(window.location.hash)) {
      loadSample();
    }
  }, [loadSample]);

  useEffect(() => {
    const prevent = (e: globalThis.DragEvent) => e.preventDefault();
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  function toggleKey(col: string, checked: boolean) {
    setOptions((prev) => {
      const nextKeys = checked ? [...prev.keys, col] : prev.keys.filter((k) => k !== col);
      return { ...prev, keys: nextKeys };
    });
    clearReport();
  }

  function updateOptions(patch: Partial<DuplicateOptions>) {
    setOptions((prev) => ({ ...prev, ...patch }));
    clearReport();
  }

  const busy = loading || running;
  const diagnostics = [...fileDiagnostics, ...analysisDiagnostics];

  return (
    <div className="dat22 tool-stack" data-tool-id="DAT-22">
      <section
        className={`tool-panel dat22-drop${dragging ? ' dat22-drop-active' : ''}`}
        aria-label="File and duplicate key settings"
        onDragOver={(e: DragEvent) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e: DragEvent) => {
          setDragging(false);
          const file = e.dataTransfer.files[0];
          if (!file) return;
          e.preventDefault();
          void openFile({ name: file.name, file });
        }}
      >
        <div className="field-group">
          <label className="field-label" htmlFor={`${ids}-file`}>
            Open a CSV, Parquet or JSON file
          </label>
          <input
            ref={fileInputRef}
            id={`${ids}-file`}
            className="dat22-file-input"
            type="file"
            accept=".csv,.tsv,.parquet,.json,.ndjson,.jsonl,text/csv,application/json"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void openFile({ name: file.name, file });
            }}
          />
          <p className="field-hint">
            Drop a file here or pick one above. Runs locally in DuckDB-WASM — files never leave this tab.
          </p>
        </div>

        {table && (
          <p className="dat22-file-meta">
            Loaded <strong className="mono">{fileName}</strong> ({formatSize(fileBytes)} · {count(table.rowCount)} rows ·{' '}
            {table.columns.length} columns)
          </p>
        )}

        {table && (
          <div className="dat22-controls">
            <div className="dat22-grid">
              <div className="field-group">
                <label className="field-label" htmlFor={`${ids}-key-mode`}>
                  Check uniqueness on
                </label>
                <select
                  id={`${ids}-key-mode`}
                  className="text-input"
                  value={options.keyMode}
                  onChange={(e) => updateOptions({ keyMode: e.target.value as KeyMode })}
                >
                  <option value="columns">Selected key columns</option>
                  <option value="whole-row">Whole row (all {table.columns.length} columns)</option>
                </select>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor={`${ids}-nulls`}>
                  NULL key values
                </label>
                <select
                  id={`${ids}-nulls`}
                  className="text-input"
                  value={options.nulls}
                  onChange={(e) => updateOptions({ nulls: e.target.value as NullMode })}
                >
                  <option value="equal">NULL equals NULL (group NULL keys together)</option>
                  <option value="distinct">NULL is distinct (NULL keys never repeat)</option>
                </select>
              </div>

              <div className="field-group">
                <label className="field-label" htmlFor={`${ids}-keep`}>
                  Row to keep when deduplicating
                </label>
                <select
                  id={`${ids}-keep`}
                  className="text-input"
                  value={options.keepRule}
                  onChange={(e) => updateOptions({ keepRule: e.target.value as KeepRule })}
                >
                  {(Object.keys(KEEP_RULE_LABELS) as KeepRule[]).map((rule) => (
                    <option key={rule} value={rule}>
                      {KEEP_RULE_LABELS[rule]}
                    </option>
                  ))}
                </select>
              </div>

              {(options.keepRule === 'max' || options.keepRule === 'min') && (
                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-order-col`}>
                    Order column ({options.keepRule === 'max' ? 'largest' : 'smallest'})
                  </label>
                  <select
                    id={`${ids}-order-col`}
                    className="text-input mono"
                    value={options.orderColumn}
                    onChange={(e) => updateOptions({ orderColumn: e.target.value })}
                  >
                    {table.columns.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name} ({columnDisplayType(c.type)})
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {options.keyMode === 'columns' && (
              <fieldset className="dat22-fieldset">
                <legend className="field-label">
                  Key columns ({options.keys.length} of {MAX_KEYS} max selected)
                </legend>
                <div className="dat22-key-list">
                  {table.columns.map((col) => {
                    const checked = options.keys.includes(col.name);
                    const disabled = !checked && options.keys.length >= MAX_KEYS;
                    return (
                      <label key={col.name} className="checkbox-row dat22-key-chip">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={(e) => toggleKey(col.name, e.target.checked)}
                        />
                        <span className="mono">{col.name}</span>
                        <span className="dat22-col-type">{columnDisplayType(col.type)}</span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            )}
          </div>
        )}

        <div className="button-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!table || busy}
            onClick={() => {
              if (table) void runAnalysis(table, options);
            }}
          >
            Find duplicates
          </button>
          <button type="button" className="btn" disabled={busy} onClick={loadSample}>
            Try a sample
          </button>
          <button type="button" className="btn" disabled={busy && !table} onClick={handleClear}>
            Clear
          </button>
        </div>

        <EngineDownload percent={enginePercent} />
      </section>

      <section className="tool-panel result-panel" aria-label="Duplicate finder result" aria-busy={busy}>
        <div className="result-header">
          <h2 className="panel-title">Local result</h2>
        </div>

        {diagnostics.length > 0 && <DiagnosticList diagnostics={diagnostics} />}

        {!report && !busy && diagnostics.filter((d) => d.level === 'error').length === 0 && (
          <p className="muted-copy">
            {table
              ? 'Adjust key columns or deduplication settings, then select Find duplicates.'
              : 'Open a CSV, Parquet or JSON file, or select Try a sample.'}
          </p>
        )}

        {busy && <p className="muted-copy">{status || 'Working…'}</p>}

        {report && (
          <div className="result-content dat22-report">
            <dl className="kpi-grid">
              <div className="kpi-card">
                <dt className="kpi-label">Total rows</dt>
                <dd className="kpi-value mono" data-field="totalRows">
                  {count(report.totalRows)}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Repeated keys</dt>
                <dd className="kpi-value mono" data-field="duplicateGroups">
                  {count(report.duplicateGroups)}
                </dd>
                <dd className="kpi-sub">{count(report.duplicateRows)} rows covered</dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Extra rows to remove</dt>
                <dd className="kpi-value mono" data-field="extraRows">
                  {count(report.extraRows)}
                </dd>
                <dd className="kpi-sub">{count(report.keptRows)} rows kept</dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Conflicting groups</dt>
                <dd className="kpi-value mono" data-field="conflictingGroups">
                  {count(report.conflictingGroups)}
                </dd>
                <dd className="kpi-sub">Other columns differ</dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Near-match keys</dt>
                <dd className="kpi-value mono" data-field="nearMatchGroups">
                  {count(report.nearMatchGroups)}
                </dd>
                <dd className="kpi-sub">Case or space differences</dd>
              </div>
            </dl>

            {report.duplicateGroups === 0 ? (
              <p className="result-note" data-field="clean">
                No duplicate rows found for {report.options.keyMode === 'whole-row' ? 'whole row' : report.activeKeys.join(', ')}.
              </p>
            ) : (
              <>
                <div className="dat22-downloads">
                  <div className="dat22-download-box">
                    <h3>Download deduplicated file</h3>
                    {report.dedupBlockedReason ? (
                      <p className="field-hint" data-field="dedup-blocked">
                        {report.dedupBlockedReason}
                      </p>
                    ) : (
                      <p className="field-hint" data-field="dedup-plan">
                        Keeps <strong>{count(report.keptRows)}</strong> rows and removes{' '}
                        <strong>{count(report.extraRows)}</strong> extra {report.extraRows === 1 ? 'row' : 'rows'} using{' '}
                        <strong>{keepSummary(report.options)}</strong>.
                      </p>
                    )}
                    {engine && (
                      <div className="button-row">
                        {ENGINE_FORMATS.map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            className="btn btn-subtle"
                            disabled={exporting || busy || Boolean(report.dedupBlockedReason)}
                            onClick={() => void handleDownload('deduplicated', fmt)}
                          >
                            Download deduplicated {FORMAT_LABELS[fmt]}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="dat22-download-box">
                    <h3>Download repeated rows</h3>
                    <p className="field-hint">
                      All <strong>{count(report.duplicateRows)}</strong> rows that share a repeated key, in file order.
                    </p>
                    {engine && (
                      <div className="button-row">
                        {ENGINE_FORMATS.map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            className="btn btn-subtle"
                            disabled={exporting || busy}
                            onClick={() => void handleDownload('repeated', fmt)}
                          >
                            Download repeated {FORMAT_LABELS[fmt]}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                <div className="dat22-section">
                  <h3>
                    Most repeated keys (showing {report.groups.length} of {count(report.duplicateGroups)})
                  </h3>
                  <div className="dat22-groups" role="region" aria-label="Repeated key groups">
                    {report.groups.map((grp, idx) => {
                      const keyLabel = report.activeKeys
                        .map((k) => `${k}=${grp.keyValues[k] === null ? 'NULL' : String(grp.keyValues[k])}`)
                        .join(', ');
                      const diffSet = new Set(grp.differingColumns);
                      return (
                        <div key={idx} className="dat22-group-card">
                          <div className="dat22-group-head">
                            <span className="mono dat22-group-key">{keyLabel}</span>
                            <span className="dat22-group-meta">
                              {count(grp.count)} rows
                              {grp.hasConflicts
                                ? ` · differs in ${grp.differingColumns.join(', ')}`
                                : ' · identical copies'}
                            </span>
                          </div>
                          <div className="studio-table-wrap" tabIndex={0} role="region" aria-label={`Rows for ${keyLabel}`}>
                            <table className="studio-table">
                              <thead>
                                <tr>
                                  <th scope="col">Row #</th>
                                  {report.table.columns.map((c) => (
                                    <th
                                      key={c.name}
                                      scope="col"
                                      className={`mono${diffSet.has(c.name) ? ' dat22-diff-head' : ''}`}
                                    >
                                      {c.name}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {grp.rows.map((r) => (
                                  <tr key={r.rowNumber}>
                                    <td className="mono">{count(r.rowNumber)}</td>
                                    {report.table.columns.map((c) => (
                                      <td key={c.name} className={diffSet.has(c.name) ? 'dat22-diff-cell' : undefined}>
                                        <ValueText value={r.values[c.name]} type={c.type} />
                                      </td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {grp.truncatedRows && (
                            <p className="field-hint">
                              Showing first {grp.rows.length} of {count(grp.count)} rows for this key.
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {report.nearMatchExamples.length > 0 && (
              <div className="dat22-section">
                <h3>Near-match keys ({count(report.nearMatchGroups)} groups)</h3>
                <p className="field-hint">
                  Exact matching treats these keys as distinct because letter case or surrounding spaces differ.
                </p>
                <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Near-match keys table">
                  <table className="studio-table">
                    <thead>
                      <tr>
                        <th scope="col">Normalized</th>
                        <th scope="col">Exact variants found</th>
                        <th scope="col">Rows</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.nearMatchExamples.map((ex) => (
                        <tr key={ex.normalized}>
                          <td className="mono">{ex.normalized}</td>
                          <td className="mono">{ex.variants.join(' ↔ ')}</td>
                          <td className="mono">{count(ex.rowCount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        <p className="toast-status" role="status" aria-live="polite">
          {status}
        </p>
      </section>
    </div>
  );
}
