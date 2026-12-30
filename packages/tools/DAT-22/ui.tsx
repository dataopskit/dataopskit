import { FilePicker, ResultCue, useFileDrop, useResultCue, type FileDropOptions } from '@dataopskit/ui';
/**
 * DAT-22 · Duplicate Finder page: open one CSV, Parquet or JSON file, pick key columns (or whole row),
 * inspect repeated groups with differing columns highlighted, and download repeated or deduplicated rows.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { isSampleHash, type QueryEngine } from '@dataopskit/core';
import {
  readingDiagnostic,
  formatSize,
  inputSize,
  LARGE_FILE_BYTES,
  releaseTable,
  scanFailure,
  type DataDiagnostic,
  type ImportedTable,
  type InputFile,
} from '@dataopskit/tool-dat-03/logic';
import {
  downloadName,
  ENGINE_FORMATS,
  exportDiagnostic,
  FORMAT_LABELS,
  type ExportFormat,
} from '@dataopskit/tool-dat-03/export';
import { workerScanner } from '@dataopskit/tool-dat-03/scan-client';
import {
  CSV_FORMULA_NOTE,
  DiagnosticList,
  EngineDownload,
  useEngineOwner,
  useEngineProgress,
  ValueText,
  type EngineFactory as StudioEngineFactory,
} from '@dataopskit/tool-dat-03/studio';
import {
  FILE_LIMITS,
  formatLimit,
  analyzeDuplicates,
  columnDisplayType,
  DEFAULT_OPTIONS,
  duplicateEngineDiagnostic,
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

export function Dat22ToolUi({ createEngine = defaultEngine, initialFile }: { createEngine?: EngineFactory; initialFile?: File }) {
  const ids = useId();
  const engineRef = useRef<Promise<Engine> | null>(null);
  const queue = useRef(Promise.resolve());
  const tableRef = useRef<ImportedTable | null>(null);
  const reportRef = useRef<DuplicateReport | null>(null);
  const loadSeq = useRef(0);
  const loadAbort = useRef<AbortController | null>(null);
  const runSeq = useRef(0);
  const runAbort = useRef<AbortController | null>(null);
  const exportSeq = useRef(0);
  const exportAbort = useRef<AbortController | null>(null);
  const runBtnRef = useRef<HTMLButtonElement | null>(null);
  const exportBtnRef = useRef<HTMLButtonElement | null>(null);

  const [fileName, setFileName] = useState('');
  const [sampleOpen, setSampleOpen] = useState(false);
  const [fileBytes, setFileBytes] = useState(0);
  const [table, setTable] = useState<ImportedTable | null>(null);
  const [options, setOptions] = useState<DuplicateOptions>(DEFAULT_OPTIONS);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const picker: FileDropOptions = {
    mode: 'single',
    onFiles: (list) => void openFile({ name: list[0]!.name, file: list[0]! }),
    onReject: (message) => setAnalysisDiagnostics([{ level: 'error', code: 'FILE_INPUT', message }]),
  };
  const { dragging, dropProps } = useFileDrop(picker);
  const [exportingKind, setExportingKind] = useState<'repeated' | 'deduplicated' | null>(null);
  const exporting = exportingKind !== null;
  const [status, setStatus] = useState('');
  const { percent: enginePercent, onProgress: onEngineProgress, clear: clearEngineProgress } = useEngineProgress(setStatus);
  /** File-level import warnings (e.g. PRECISION_LOSS, HEADER_RENAMED) stay visible until a new file is loaded or cleared. */
  const [fileDiagnostics, setFileDiagnostics] = useState<DataDiagnostic[]>([]);
  /** Run-level diagnostics (cleared whenever settings change before rerunning). */
  const [analysisDiagnostics, setAnalysisDiagnostics] = useState<DataDiagnostic[]>([]);
  const [report, setReport] = useState<DuplicateReport | null>(null);
  const busy = loading || running;
  const cue = useResultCue({ ready: !!report, busy });

  const setLoadedTable = useCallback((next: ImportedTable | null) => {
    tableRef.current = next;
    setTable(next);
  }, []);

  const setCurrentReport = useCallback((next: DuplicateReport | null) => {
    reportRef.current = next;
    setReport(next);
  }, []);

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

  const releaseIfStarted = useCallback(
    (prev: ImportedTable | null) => {
      const started = engineRef.current;
      if (!prev || !started) return;
      void serial(async () => {
        const eng = await started.catch(() => null);
        if (eng) await releaseTable(eng, prev);
      });
    },
    [serial],
  );

  const stopExport = useCallback(() => {
    exportAbort.current?.abort();
    exportAbort.current = null;
    exportSeq.current += 1;
    setExportingKind(null);
  }, []);

  const clearReport = useCallback(() => {
    stopExport();
    runAbort.current?.abort();
    runAbort.current = null;
    runSeq.current += 1;
    setRunning(false);
    setCurrentReport(null);
    setAnalysisDiagnostics([]);
    setStatus('');
  }, [setCurrentReport, stopExport]);

  const cancelRun = useCallback(() => {
    runAbort.current?.abort();
    runAbort.current = null;
    runSeq.current += 1;
    setRunning(false);
    const note: DataDiagnostic = {
      level: 'info',
      code: 'CANCELLED',
      message: 'Duplicate check cancelled. Your file and settings are still loaded.',
    };
    setAnalysisDiagnostics([...(reportRef.current?.diagnostics ?? []), note]);
    setStatus(note.message);
    runBtnRef.current?.focus();
  }, []);

  const cancelExport = useCallback(() => {
    stopExport();
    const note: DataDiagnostic = {
      level: 'info',
      code: 'CANCELLED',
      message: 'Download cancelled. Your file and settings are still loaded.',
    };
    setAnalysisDiagnostics([...(reportRef.current?.diagnostics ?? []), note]);
    setStatus(note.message);
    exportBtnRef.current?.focus();
  }, [stopExport]);

  const runAnalysis = useCallback(
    async (targetTable: ImportedTable, nextOptions: DuplicateOptions) => {
      stopExport();
      const id = ++runSeq.current;
      runAbort.current?.abort();
      const controller = new AbortController();
      runAbort.current = controller;
      setRunning(true);
      setAnalysisDiagnostics([...(reportRef.current?.diagnostics ?? [])]);
      setStatus('Checking for duplicates…');
      try {
        const outcome = await serial(async () => {
          if (id !== runSeq.current) return null;
          let eng: Engine;
          try {
            eng = await startEngine();
          } catch (failure) {
            return {
              ok: false as const,
              diagnostics: [
                {
                  level: 'error' as const,
                  code: 'ENGINE_ERROR',
                  message: `The local engine could not start: ${failure instanceof Error ? failure.message : String(failure)}`,
                },
              ],
            };
          }
          if (id !== runSeq.current) return null;
          return analyzeDuplicates(eng, targetTable, nextOptions, controller.signal);
        });
        if (id !== runSeq.current || !outcome) return;
        if (!outcome.ok) {
          setCurrentReport(null);
          setAnalysisDiagnostics(outcome.diagnostics);
          setStatus('');
          return;
        }
        setCurrentReport(outcome.report);
        setAnalysisDiagnostics(outcome.report.diagnostics);
        setStatus(
          outcome.report.duplicateGroups === 0
            ? `Checked ${count(outcome.report.totalRows)} rows — no duplicates found.`
            : `Found ${count(outcome.report.duplicateGroups)} repeated ${outcome.report.duplicateGroups === 1 ? 'key' : 'keys'} across ${count(outcome.report.duplicateRows)} rows.`,
        );
      } catch (e) {
        if (id !== runSeq.current) return;
        setCurrentReport(null);
        setAnalysisDiagnostics([duplicateEngineDiagnostic(e, 'Checking for duplicates')]);
        setStatus('');
      } finally {
        if (runAbort.current === controller) runAbort.current = null;
        if (id === runSeq.current) setRunning(false);
      }
    },
    [serial, setCurrentReport, startEngine, stopExport],
  );

  const openFile = useCallback(
    async (input: InputFile, autoRunOptions?: DuplicateOptions) => {
      const id = ++loadSeq.current;
      loadAbort.current?.abort();
      const controller = new AbortController();
      loadAbort.current = controller;
      cue.arm();
      clearReport();
      const previous = tableRef.current;
      setLoadedTable(null);
      releaseIfStarted(previous);
      setLoading(true);
      setFileName(input.name);
      setSampleOpen(!input.file);
      const size = inputSize(input);
      setFileBytes(size);
      setFileDiagnostics([]);
      setAnalysisDiagnostics([]);
      setStatus(size >= LARGE_FILE_BYTES ? `Reading ${input.name} (${formatSize(size)})…` : `Reading ${input.name}…`);

      const failLoad = (diags: DataDiagnostic[]) => {
        if (id !== loadSeq.current) return;
        setLoadedTable(null);
        setFileName('');
        setFileBytes(0);
        setAnalysisDiagnostics(diags);
        setStatus('');
      };

      try {
        let prepared;
        try {
          const checked = await prepareFile(input, workerScanner, controller.signal);
          if (id !== loadSeq.current) return;
          if (!checked.ok) {
            failLoad(checked.diagnostics);
            return;
          }
          prepared = checked.prepared;
        } catch (e) {
          failLoad([scanFailure(e, size)]);
          return;
        }

        setStatus(`Loading ${input.name} into DuckDB…`);
        let imported;
        try {
          imported = await serial(async () => {
            if (id !== loadSeq.current) return null;
            let eng: Engine;
            try {
              eng = await startEngine();
            } catch (failure) {
              return {
                ok: false as const,
                diagnostics: [
                  {
                    level: 'error' as const,
                    code: 'ENGINE_ERROR',
                    message: `The local engine could not start: ${failure instanceof Error ? failure.message : String(failure)}`,
                  },
                ],
              };
            }
            if (id !== loadSeq.current) return null;
            const outcome = await importSource(eng, input, prepared, controller.signal);
            if (id !== loadSeq.current) {
              if (outcome.ok) await releaseTable(eng, outcome.table);
              return null;
            }
            return outcome;
          });
        } catch (e) {
          failLoad([readingDiagnostic(e)]);
          return;
        }

        if (id !== loadSeq.current || !imported) return;
        if (!imported.ok) {
          failLoad(imported.diagnostics);
          return;
        }
        const loaded = imported.table;
        setLoadedTable(loaded);
        setFileBytes(loaded.dataBytes ?? size);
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
      } finally {
        if (loadAbort.current === controller) loadAbort.current = null;
        if (id === loadSeq.current) setLoading(false);
      }
    },
    [clearReport, cue.arm, releaseIfStarted, runAnalysis, serial, setLoadedTable, startEngine],
  );

  const loadSample = useCallback(() => {
    const bytes = new TextEncoder().encode(SAMPLE_CSV);
    void openFile({ name: SAMPLE_FILE_NAME, bytes }, SAMPLE_OPTIONS);
  }, [openFile]);

  const handleDownload = useCallback(
    async (kind: 'repeated' | 'deduplicated', fmt: ExportFormat, trigger?: HTMLButtonElement | null) => {
      if (!report || exporting || busy) return;
      if (kind === 'deduplicated' && report.dedupBlockedReason) return;
      exportBtnRef.current = trigger ?? null;
      const id = ++exportSeq.current;
      exportAbort.current?.abort();
      const controller = new AbortController();
      exportAbort.current = controller;
      setExportingKind(kind);
      setAnalysisDiagnostics([...report.diagnostics]);
      setStatus(`Building ${kind} ${FORMAT_LABELS[fmt]}…`);
      try {
        const outcome = await serial(async () => {
          if (id !== exportSeq.current) return null;
          let eng: Engine;
          try {
            eng = await startEngine();
          } catch (failure) {
            return {
              ok: false as const,
              diagnostics: [
                {
                  level: 'error' as const,
                  code: 'ENGINE_ERROR',
                  message: `The local engine could not start: ${failure instanceof Error ? failure.message : String(failure)}`,
                },
              ],
            };
          }
          if (id !== exportSeq.current) return null;
          return exportDuplicateResult(eng, report, kind, fmt, controller.signal);
        });
        if (id !== exportSeq.current || !outcome) return;
        if (!outcome.ok) {
          setAnalysisDiagnostics([...report.diagnostics, ...outcome.diagnostics]);
          setStatus('Download failed.');
          return;
        }
        const blob = new Blob([outcome.file.bytes.slice().buffer], { type: outcome.file.mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = downloadName(fileName, kind === 'deduplicated' ? '-deduplicated' : '-duplicates', fmt);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setStatus(`Downloaded ${kind} ${FORMAT_LABELS[fmt]}.`);
      } catch (e) {
        if (id !== exportSeq.current) return;
        setAnalysisDiagnostics([...report.diagnostics, exportDiagnostic(e)]);
        setStatus('Download failed.');
      } finally {
        if (exportAbort.current === controller) exportAbort.current = null;
        if (id === exportSeq.current) setExportingKind(null);
      }
    },
    [busy, exporting, fileName, report, serial, startEngine],
  );

  const handleClear = useCallback(() => {
    loadSeq.current += 1;
    loadAbort.current?.abort();
    loadAbort.current = null;
    clearReport();
    const prev = tableRef.current;
    setLoadedTable(null);
    setLoading(false);
    setFileName('');
    setFileBytes(0);
    setOptions(DEFAULT_OPTIONS);
    setFileDiagnostics([]);
    setAnalysisDiagnostics([]);
    setStatus('');
    releaseIfStarted(prev);
  }, [clearReport, releaseIfStarted, setLoadedTable]);

  useEffect(() => {
    if (initialFile) {
      void openFile({ name: initialFile.name, file: initialFile });
      return;
    }
    if (isSampleHash(window.location.hash)) {
      loadSample();
    }
  }, [initialFile, loadSample, openFile]);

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

  const diagnostics = [...fileDiagnostics, ...analysisDiagnostics];

  return (
    <div className="dat22 tool-stack" data-tool-id="DAT-22">
      <section
        className={`tool-panel dat22-drop${dragging ? ' dat22-drop-active' : ''}`}
        aria-label="File and duplicate key settings"
        {...dropProps}
      >
        <FilePicker {...picker} label="Open a CSV, Parquet or JSON file" primary={!table}
          accept=".csv,.tsv,.parquet,.json,.ndjson,.jsonl,text/csv,application/json"
          hint={`Parquet up to ${formatLimit(FILE_LIMITS.Parquet)}, CSV and JSON up to ${formatLimit(FILE_LIMITS.CSV)}.`}
          selection={table && !loading ? [{ name: fileName, size: fileBytes }] : []}
          sample={!!table && !loading && sampleOpen}
          actions={
            <button
              type="button"
              className="btn"
              aria-disabled={busy || exporting || undefined}
              onClick={() => !busy && !exporting && loadSample()}
            >
              Try a sample
            </button>
          }
        />

        {table && (
          <p className="dat22-file-meta">
            {count(table.rowCount)} rows · {table.columns.length} columns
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

        {/* While busy, aria-disabled rather than disabled, which would drop focus from the button just used (#220). */}
        <div className="button-row">
          <button
            ref={runBtnRef}
            type="button"
            className={table ? 'btn btn-primary' : 'btn'}
            disabled={!table}
            aria-disabled={busy || exporting || undefined}
            onClick={() => {
              if (!table || busy || exporting) return;
              cue.arm();
              void runAnalysis(table, options);
            }}
          >
            {running ? 'Checking…' : 'Find duplicates'}
          </button>
          {running && (
            <button type="button" className="btn btn-subtle" onClick={cancelRun}>
              Cancel
            </button>
          )}
          <button type="button" className="btn" disabled={(busy || exporting) && !table} onClick={handleClear}>
            Clear
          </button>
        </div>
        <ResultCue cue={cue} />

        <EngineDownload percent={enginePercent} />
      </section>

      <section ref={cue.resultRef} className="tool-panel result-panel" aria-label="Duplicate finder result" aria-busy={busy}>
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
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
                    <div className="button-row">
                      {ENGINE_FORMATS.map((fmt) => (
                        <button
                          key={fmt}
                          type="button"
                          className="btn btn-subtle"
                          disabled={Boolean(report.dedupBlockedReason)}
                          aria-disabled={exporting || busy || undefined}
                          onClick={(e) => void handleDownload('deduplicated', fmt, e.currentTarget)}
                        >
                          Download deduplicated {FORMAT_LABELS[fmt]}
                        </button>
                      ))}
                      {exportingKind === 'deduplicated' && (
                        <button type="button" className="btn btn-subtle" onClick={cancelExport}>
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="dat22-download-box">
                    <h3>Download repeated rows</h3>
                    <p className="field-hint">
                      All <strong>{count(report.duplicateRows)}</strong> rows that share a repeated key, in file order.
                    </p>
                    <div className="button-row">
                      {ENGINE_FORMATS.map((fmt) => (
                        <button
                          key={fmt}
                          type="button"
                          className="btn btn-subtle"
                          aria-disabled={exporting || busy || undefined}
                          onClick={(e) => void handleDownload('repeated', fmt, e.currentTarget)}
                        >
                          Download repeated {FORMAT_LABELS[fmt]}
                        </button>
                      ))}
                      {exportingKind === 'repeated' && (
                        <button type="button" className="btn btn-subtle" onClick={cancelExport}>
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                <p className="field-hint">{CSV_FORMULA_NOTE}</p>

                <div className="dat22-section">
                  <h3>
                    Most repeated keys (showing {report.groups.length} of {count(report.duplicateGroups)})
                  </h3>
                  <div className="dat22-groups" role="region" aria-label="Repeated key groups">
                    {report.groups.map((grp, idx) => {
                      const keyLabel = report.activeKeys
                        .map((k) => {
                          const v = Object.hasOwn(grp.keyValues, k) ? grp.keyValues[k] : null;
                          return `${k}=${v === null ? 'NULL' : String(v)}`;
                        })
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
                                        <ValueText value={Object.hasOwn(r.values, c.name) ? r.values[c.name] : null} type={c.type} />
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
