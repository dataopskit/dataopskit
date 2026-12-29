/**
 * Data Studio lite: the shell every Data Studio tool page shares (issue #15).
 *
 * - One drop zone, file picker and sample per page. A file is read only in this browser.
 * - The locked DuckDB engine (D-016) starts on the first file, never on page load. No engine
 *   action is offered before it is ready.
 * - Each file is imported once (DAT-03's contract) into the relation "input"; the panels
 *   (Preview, Profile, DDL, SQL) all work on it, so file → profile → DDL is one page.
 * - Panels are tabs. A panel may also claim dropped files of its own (SQL-04 takes .sql).
 */
import { useCallback, useEffect, useId, useReducer, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import type { QueryEngine } from '@dataopskit/core';
import { planTwoFileDrop, type DropSide, type DropTarget } from './two-file-drop.ts';
import { downloadPercent, progressMessage, type EngineProgress } from '@dataopskit/engines';
import { DiagnosticText, SampleBadge } from '@dataopskit/ui';
import {
  cellText,
  claimedFileText,
  DELIMITERS,
  DELIMITER_NAMES,
  describeFormat,
  readingDiagnostic,
  engineOwner,
  FILE_LOAD_DOCTOR_PATH,
  formatSize,
  importFile,
  inputSize,
  isBlobValue,
  LARGE_FILE_BYTES,
  MAX_CLAIMED_BYTES,
  PARQUET_DATA_LIMIT,
  prepareImport,
  releaseTable,
  scanFailure,
  type DataDiagnostic,
  type Delimiter,
  type ImportedTable,
  type InputFile,
  type PreparedImport,
} from './logic.ts';
import { workerScanner } from './scan-client.ts';
import { combinedLimitDiagnostic, STUDIO_COMBINED_LIMIT } from './budget.ts';
import { SAMPLE_FILES } from './tool.ts';
import type { TypeNode } from './types.ts';
import { FORMAT_LABELS, MARKDOWN_ROWS, markdownTable, type ExportedFile, type ExportFormat, type ExportOutcome, type ValueTypes } from './export.ts';

export interface IncomingText {
  name: string;
  text: string;
  /** Changes on every delivery, so the same file dropped twice still arrives. */
  seq: number;
}

export interface StudioPanelProps {
  /** The locked engine, once it has started. */
  engine: QueryEngine | null;
  /** Starts the locked engine on demand (e.g. when SQL Studio runs a query with no file open). */
  ensureEngine?: () => Promise<QueryEngine>;
  /** The imported file, or null before the first import or after a failed one. */
  table: ImportedTable | null;
  /** Changes on every import, so panels can reset their results. */
  importId: number;
  /** True while this panel's tab is shown. Panels compute lazily, on first activation. */
  active: boolean;
  /** A file this panel claimed (see StudioPanel.claims). */
  incoming: IncomingText | null;
  /** The user chose the CSV sample from this panel for the current import. */
  runSample?: boolean;
  /**
   * Re-imports the current CSV file with `column` read as `type` (one of the column's choices),
   * so every panel sees the new type. The inferred type clears the override.
   */
  retype?: (column: string, type: string) => void;
  /** A file is being read; the studio's status line says so. */
  reading?: boolean;
  /** Where the studio is with its file (StudioPhase). Panels with no table show noFileText for it. */
  phase?: StudioPhase;
  /**
   * Loads the CSV sample without running anything for this panel. Resolves true once the sample is the
   * active file; false if it failed or another file replaced it first (issue #40).
   */
  loadSample?: () => Promise<boolean>;
  /** Goes up each time "Load sample data" is clicked in the drop bar (see StudioPanel.ownsSample). */
  sampleClicks?: number;
  /** True for the panel the page opened at: the tool page's own panel (SQL-04 reads `#sample` only then). */
  startPanel?: boolean;
  /**
   * What a panel holds in the engine beside "input" (SQL-04's extra tables, issue #8), in data bytes.
   * While it is above 0, a new file for "input" must fit with it in STUDIO_COMBINED_LIMIT.
   */
  reserveBytes?: (bytes: number) => void;
  /** Changes when the user closes the file: panels drop what they opened beside it. */
  session?: number;
}

export interface StudioPanel {
  id: string;
  label: string;
  Component: (props: StudioPanelProps) => ReactNode;
  /** Files this panel takes itself instead of importing them as data, e.g. .sql. */
  claims?: (fileName: string) => boolean;
  /**
   * The panel loads the CSV sample itself, without running it (SQL-04, issue #34). On the page that
   * opens at this panel the drop bar has one sample button, "Load sample data", which asks the panel
   * to do that. Other pages keep "Try a CSV sample", which runs it, and the Parquet sample.
   */
  ownsSample?: boolean;
}

/**
 * Where the studio is with its file. The status line above the tabs says it, as the one live region
 * for it: "Reading orders.csv…", "Starting the local engine…" (with the download bar the first time),
 * "orders.csv: 6 records, 4 columns.", "Could not open orders.csv. No file is active." or, when Close
 * stops a read, "Stopped opening orders.csv. No file is active." A tab with no table shows noFileText for
 * the phase, never a live region; its own work ("Profiling all 6 records…") follows once a file is open.
 */
export type StudioPhase = 'empty' | 'starting' | 'reading' | 'ready' | 'failed';

/**
 * What a tab with no file says. `purpose` finishes "try a sample to …", such as "see its schema".
 * Only "empty" says "No file yet": while a file opens the tab says so instead.
 */
export function noFileText(phase: StudioPhase | undefined, purpose: string): string {
  if (phase === 'reading' || phase === 'starting' || phase === 'ready') return 'Opening the file…';
  if (phase === 'failed') return `No file is open. Choose another file or try a sample to ${purpose}.`;
  return `No file yet. Drop a file, choose one or try a sample to ${purpose}.`;
}

/** A tab's line while no file is open: noFileText, not announced (the status line does that). */
export function NoFile({ phase, purpose }: { phase: StudioPhase | undefined; purpose: string }) {
  return (
    <p className="muted-copy" data-field="studio-no-file">
      {noFileText(phase, purpose)}
    </p>
  );
}

/** Makes the engine. `onProgress` reports the first start's download (#188); it is called during ready() only. */
export type EngineFactory = (
  onProgress?: (progress: EngineProgress) => void,
) => Promise<QueryEngine & { ready(): Promise<void> }>;

const defaultEngine: EngineFactory = async (onProgress) => {
  const { DuckDBEngine } = await import('@dataopskit/engines');
  return new DuckDBEngine(onProgress ? { onProgress } : {});
};

/**
 * The engine's first-start progress as UI state (#188): the status line names the download and
 * its size, and `percent` drives <EngineDownload>. `clear()` hides the bar once the start ends.
 */
export function useEngineProgress(setStatus: (status: string) => void) {
  const [percent, setPercent] = useState<number | null>(null);
  const onProgress = useCallback(
    (progress: EngineProgress) => {
      setPercent(progress.phase === 'download' ? downloadPercent(progress.loaded, progress.total) : null);
      setStatus(progressMessage(progress));
    },
    [setStatus],
  );
  const clear = useCallback(() => setPercent(null), []);
  return { percent, onProgress, clear };
}

/**
 * Closes the page's engine when the page unmounts (#5). Pass every engine the page creates to the
 * returned `adopt` before awaiting ready(); it returns false, having closed the engine, if the page
 * is already gone. `onUnmount` forgets the page's own reference, so nothing reuses a closed engine.
 */
export function useEngineOwner(onUnmount: () => void): (engine: unknown) => boolean {
  const owner = useRef<ReturnType<typeof engineOwner> | null>(null);
  owner.current ??= engineOwner();
  const forget = useRef(onUnmount);
  forget.current = onUnmount;
  useEffect(() => {
    const current = owner.current!;
    current.open();
    return () => {
      current.close();
      forget.current();
    };
  }, []);
  return useCallback((engine: unknown) => owner.current!.adopt(engine), []);
}

/**
 * The download bar: a native <progress>, so its width needs no inline style under the CSP. Kept
 * out of the status live region; the bar itself carries the value for assistive technology.
 * Indeterminate (no value) until DuckDB's first byte count arrives, which can be never on a
 * steady connection: the browser then animates it, so the page never looks stuck at 0%.
 */
export function EngineDownload({ percent }: { percent: number | null }) {
  if (percent === null) return null;
  const known = percent > 0;
  return (
    <div className="engine-download">
      {known ? (
        <progress className="engine-download-bar" max={100} value={percent} aria-label="Query engine download" />
      ) : (
        <progress className="engine-download-bar" aria-label="Query engine download" />
      )}
      {known ? (
        <span className="engine-download-percent mono" aria-hidden="true">
          {percent}%
        </span>
      ) : null}
    </div>
  );
}

export function DiagnosticList({ diagnostics }: { diagnostics: readonly DataDiagnostic[] }) {
  if (diagnostics.length === 0) return null;
  const errors = diagnostics.some((d) => d.level === 'error');
  return (
    <ul className="diagnostic-list" role={errors ? 'alert' : 'status'}>
      {diagnostics.map((d, i) => (
        <li key={`${d.code}-${i}`} className={`diagnostic diagnostic-${d.level}`}>
          <DiagnosticText code={d.code} message={d.message} level={d.level} />
          {d.doctor ? (
            <>
              {' '}
              <a href={FILE_LOAD_DOCTOR_PATH}>Open the CSV File Load Doctor</a>
              {d.code === 'PIPE_SEPARATED' ? ', which reads pipes and can save the file with commas.' : ' to see why and repair the file.'}
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function DataStudio({
  panels,
  initialPanel,
  createEngine = defaultEngine,
  initialFile,
}: {
  panels: readonly StudioPanel[];
  initialPanel: string;
  createEngine?: EngineFactory;
  /** A file to open on mount, as if dropped: the home page's drop zone hands one over (issue #62). */
  initialFile?: File;
}) {
  const ids = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const engineRef = useRef<Promise<QueryEngine & { ready(): Promise<void> }> | null>(null);
  const activeFile = useRef<{ engine: QueryEngine; table: ImportedTable; controller: AbortController } | null>(null);
  const pendingImport = useRef<AbortController | null>(null);
  // The name of the file being opened, for the message when Close or a .sql file stops it.
  const pendingName = useRef('');
  const selection = useRef(0);
  const relationQueue = useRef(Promise.resolve());
  // Data bytes panels hold beside "input" (budget.ts); 0 keeps Data Studio's per-file limits only.
  const reservedBytes = useRef(0);
  const reserveBytes = useCallback((bytes: number) => {
    reservedBytes.current = Math.max(0, bytes);
  }, []);

  const [activeId, setActiveId] = useState(panels.some((p) => p.id === initialPanel) ? initialPanel : panels[0]!.id);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set([activeId]));
  const [engine, setEngine] = useState<QueryEngine | null>(null);
  const [table, setTable] = useState<ImportedTable | null>(null);
  const [samplePanel, setSamplePanel] = useState<string>();
  const [importId, setImportId] = useState(0);
  // A file handed over by the home page opens as the studio mounts: say so from the first paint.
  const [phase, setPhase] = useState<StudioPhase>(() =>
    initialFile && !panels.some((p) => p.claims?.(initialFile.name)) ? 'reading' : 'empty',
  );
  const [status, setStatus] = useState('');
  const [engineStarting, setEngineStarting] = useState(false);
  const { percent: enginePercent, onProgress: onEngineProgress, clear: clearEngineProgress } = useEngineProgress(setStatus);
  const [diagnostics, setDiagnostics] = useState<DataDiagnostic[]>([]);
  const [lastFile, setLastFile] = useState<InputFile | null>(null);
  const [delimiter, setDelimiter] = useState<Delimiter | 'auto'>('auto');
  // CSV type overrides for the current file and delimiter (issue #55); a new file or delimiter clears them.
  const [columnTypes, setColumnTypes] = useState<Readonly<Record<string, string>>>({});
  const [dragging, setDragging] = useState(false);
  const [incoming, setIncoming] = useState<Record<string, IncomingText>>({});
  const [session, setSession] = useState(0);

  const activate = useCallback((id: string) => {
    setActiveId(id);
    setSeen((prev) => (prev.has(id) ? prev : new Set([...prev, id])));
  }, []);

  // The engine closes with the page, even mid-boot (#5).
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

  const ensureEngine = useCallback(async () => {
    if (engineRef.current) {
      const ready = await engineRef.current;
      setEngine(ready);
      return ready;
    }
    const startedSelection = selection.current;
    setEngineStarting(true);
    setStatus('Starting the local engine…');
    try {
      const ready = await startEngine();
      setEngine(ready);
      if (selection.current === startedSelection) setStatus('');
      return ready;
    } catch (failure) {
      if (selection.current === startedSelection) setStatus('');
      throw failure;
    } finally {
      setEngineStarting(false);
    }
  }, [startEngine]);

  // Imports and releases mutate the same DuckDB relations. Let file reads overlap,
  // but finish each engine mutation and its cleanup before starting the next one.
  const mutateRelation = useCallback((mutate: () => Promise<void>) => {
    const task = relationQueue.current.then(mutate);
    relationQueue.current = task.catch(() => undefined);
    return task;
  }, []);

  const clearDataset = useCallback((id: number) => {
    pendingImport.current?.abort();
    pendingImport.current = null;
    const previous = activeFile.current;
    activeFile.current = null;
    previous?.controller.abort();
    setTable(null);
    setSamplePanel(undefined);
    setLastFile(null);
    setColumnTypes({});
    setImportId(id);
    if (previous) void mutateRelation(() => releaseTable(previous.engine, previous.table));
  }, [mutateRelation]);

  const load = useCallback(
    async (
      source: InputFile | File,
      nextDelimiter: Delimiter | 'auto',
      types: Readonly<Record<string, string>> = {},
      runForPanel?: string,
    ): Promise<boolean> => {
      // With tables open beside "input" (issue #8), a new file must fit with them. Checked before the
      // current file is closed, so a file that doesn't fit leaves everything as it was.
      const reserved = reservedBytes.current;
      const sourceSize = source instanceof File ? source.size : inputSize(source);
      if (reserved > 0 && sourceSize + reserved > STUDIO_COMBINED_LIMIT) {
        const open = activeFile.current?.table.file.name;
        setDiagnostics([combinedLimitDiagnostic(sourceSize + reserved)]);
        setStatus(open ? `${source.name} was not opened, so ${open} is still the active file.` : `${source.name} was not opened.`);
        return false;
      }
      const id = ++selection.current;
      // True once this file is the active one; a failure or a newer selection leaves it false (#40).
      let opened = false;
      clearDataset(id);
      const controller = new AbortController();
      pendingImport.current = controller;
      const { name } = source;
      pendingName.current = name;
      setDelimiter(nextDelimiter);
      setColumnTypes(types);
      setDiagnostics([]);
      setPhase('reading');
      setStatus(`Reading ${name}…`);

      const fail = (errors: DataDiagnostic[]) => {
        if (id !== selection.current) return;
        pendingImport.current = null;
        setPhase('failed');
        setStatus(`Could not open ${name}. No file is active.`);
        setDiagnostics(errors);
      };

      // A picked or dropped file is never read whole here (issue #57): prepareImport reads its
      // first and last bytes, the scan worker reads a CSV or JSON file, and the engine reads it in place.
      const input: InputFile = source instanceof File ? { name, file: source } : source;
      const size = inputSize(input);
      if (size >= LARGE_FILE_BYTES) {
        setStatus(`Reading ${name} (${formatSize(size)}). A file this large takes a while and uses a lot of this browser's memory.`);
      }

      // The size, format and CSV/JSON checks run before the engine (issue #89): a file they
      // refuse never starts it. The scan runs in a worker, so a large file doesn't block the page.
      let prepared: PreparedImport;
      try {
        const checked = await prepareImport(input, { delimiter: nextDelimiter, columnTypes: types, signal: controller.signal }, workerScanner);
        if (id !== selection.current) return false;
        if (!checked.ok) {
          if (checked.diagnostics.some((d) => d.code === 'AMBIGUOUS_DIALECT')) setLastFile(input);
          fail(checked.diagnostics);
          return false;
        }
        prepared = checked.prepared;
      } catch (failure) {
        // A superseded selection aborts its scan; fail() ignores it then.
        fail([scanFailure(failure, size)]);
        return false;
      }

      await mutateRelation(async () => {
        if (id !== selection.current) return;
        let ready: QueryEngine;
        try {
          if (!engineRef.current) {
            setPhase('starting');
            setStatus('Starting the local engine…');
          }
          ready = await startEngine();
        } catch (failure) {
          fail([{
            level: 'error',
            code: 'ENGINE_ERROR',
            message: `The local engine could not start: ${failure instanceof Error ? failure.message : String(failure)}`,
          }]);
          return;
        }
        if (id !== selection.current) return;
        setPhase('reading');
        setStatus(size >= LARGE_FILE_BYTES ? `Reading ${name} (${formatSize(size)}) into the local engine…` : `Reading ${name}…`);

        const outcome = await importFile(ready, input, {
          delimiter: nextDelimiter,
          columnTypes: types,
          signal: controller.signal,
          prepared,
          // A Parquet file may hold only what the open tables leave (read from its footer).
          ...(reserved > 0 ? { parquetDataLimit: Math.min(PARQUET_DATA_LIMIT, STUDIO_COMBINED_LIMIT - reserved) } : {}),
        });
        if (id !== selection.current) {
          if (outcome.ok) await releaseTable(ready, outcome.table);
          return;
        }
        if (outcome.ok && reserved > 0 && (outcome.table.dataBytes ?? size) + reserved > STUDIO_COMBINED_LIMIT) {
          await releaseTable(ready, outcome.table);
          fail([combinedLimitDiagnostic((outcome.table.dataBytes ?? size) + reserved)]);
          return;
        }
        if (!outcome.ok) {
          if (outcome.diagnostics.some((d) => d.code === 'AMBIGUOUS_DIALECT')) setLastFile(input);
          // A Parquet file over what the open tables leave is over the combined limit, not its own.
          const overCombined = reserved > 0 && outcome.diagnostics.some((d) => d.code === 'FILE_LIMIT' && /once uncompressed/.test(d.message));
          fail(overCombined ? [combinedLimitDiagnostic(null)] : outcome.diagnostics);
          return;
        }

        const loaded = { ...outcome.table, sessionSignal: controller.signal };
        pendingImport.current = null;
        activeFile.current = { engine: ready, table: loaded, controller };
        setEngine(ready);
        setTable(loaded);
        setSamplePanel(runForPanel);
        setLastFile(input);
        setDiagnostics(loaded.diagnostics);
        opened = true;
        setPhase('ready');
        setStatus(
          `${name}: ${loaded.rowCount.toLocaleString('en-US')} ${loaded.rowCount === 1 ? 'record' : 'records'}, ${loaded.columns.length.toLocaleString('en-US')} ${
            loaded.columns.length === 1 ? 'column' : 'columns'
          }.`,
        );
      }).catch((failure) => fail([readingDiagnostic(failure)]));
      return opened && id === selection.current;
    },
    [clearDataset, mutateRelation, startEngine],
  );

  const retype = useCallback(
    (column: string, type: string) => {
      const current = activeFile.current?.table.columns.find((c) => c.name === column);
      if (!lastFile || !current) return;
      const next = { ...columnTypes };
      if (type === current.inferred) delete next[column];
      else Object.defineProperty(next, column, { value: type, enumerable: true, writable: true, configurable: true });
      void load(lastFile, delimiter, next);
    },
    [columnTypes, delimiter, lastFile, load],
  );

  const takeFile = useCallback(
    async (file: File) => {
      const claimant = panels.find((p) => p.claims?.(file.name));
      if (!claimant) {
        await load(file, 'auto');
        return;
      }

      // A panel-owned file supersedes pending reads without unloading an active dataset.
      const id = ++selection.current;
      if (pendingImport.current) {
        pendingImport.current.abort();
        pendingImport.current = null;
        setPhase('empty');
        setStatus(`Stopped opening ${pendingName.current}. No file is active.`);
      }
      if (file.size > MAX_CLAIMED_BYTES) {
        setDiagnostics([{ level: 'error', code: 'FILE_LIMIT', message: `${file.name} is larger than 1 MiB.` }]);
        return;
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (id !== selection.current) return;
        // Strict UTF-8: a UTF-16 or legacy-encoded file is refused with a reason, not garbled (#5).
        const decoded = claimedFileText(file.name, bytes);
        if (!decoded.ok) {
          setDiagnostics([decoded.diagnostic]);
          return;
        }
        const text = decoded.text;
        setDiagnostics([]);
        setIncoming((prev) => ({ ...prev, [claimant.id]: { name: file.name, text, seq: id } }));
        activate(claimant.id);
        setStatus(`Opened ${file.name} in ${claimant.label}.`);
      } catch (failure) {
        if (id === selection.current) setDiagnostics([readingDiagnostic(failure)]);
      }
    },
    [activate, load, panels],
  );

  // The home page's drop zone mounts the studio with the file it was given, once.
  const delivered = useRef<File | null>(null);
  useEffect(() => {
    if (!initialFile || delivered.current === initialFile) return;
    delivered.current = initialFile;
    void takeFile(initialFile);
  }, [initialFile, takeFile]);

  function closeFile() {
    // Close while a file is still opening stops it; that file never became the active one.
    const stopped = pendingImport.current ? pendingName.current : '';
    clearDataset(++selection.current);
    // Panels release what they opened beside the file (SQL-04's tables) when the session changes.
    reservedBytes.current = 0;
    setSession((n) => n + 1);
    setPhase('empty');
    setStatus(stopped ? `Stopped opening ${stopped}. No file is active.` : 'File closed. Results cleared.');
    setDiagnostics([]);
    setDelimiter('auto');
    setIncoming({});
    chooseButton.current?.focus();
  }

  // A file dropped anywhere on the page comes here, instead of the browser opening it.
  useEffect(() => {
    const over = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    const drop = (e: globalThis.DragEvent) => {
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      e.preventDefault();
      setDragging(false);
      void takeFile(file);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [takeFile]);

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = panels.length - 1;
    const next =
      e.key === 'ArrowRight' ? (index === last ? 0 : index + 1) : e.key === 'ArrowLeft' ? (index === 0 ? last : index - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? last : -1;
    if (next < 0) return;
    e.preventDefault();
    activate(panels[next]!.id);
    tabRefs.current[next]?.focus();
  };

  const busy = phase === 'starting' || phase === 'reading';
  const loadSample = useCallback(() => load(SAMPLE_FILES.csv(), 'auto'), [load]);
  const [sampleClicks, setSampleClicks] = useState(0);
  const panelOwnsSample = panels.some((p) => p.id === initialPanel && p.ownsSample);
  // SQL Studio runs queries with or without a file, so Run leads there; other studio panels lead with choosing a file whenever no file is open (empty or failed).
  const chooseLeads = (phase === 'empty' || phase === 'failed') && activeId !== 'SQL-04';
  const isCsv = table?.format.kind === 'CSV' || diagnostics.some((d) => d.code === 'AMBIGUOUS_DIALECT');
  const delimiterId = `${ids}-delimiter`;

  return (
    <div className="data-studio" data-phase={phase}>
      <div
        className={`studio-dropzone${dragging ? ' studio-dropzone-active' : ''}`}
        onDragEnter={(e: DragEvent) => {
          if (e.dataTransfer.types.includes('Files')) setDragging(true);
        }}
        onDragLeave={(e: DragEvent) => {
          if (e.currentTarget === e.target) setDragging(false);
        }}
      >
        <p className="studio-drop-title">
          <strong>Drop a Parquet, CSV or JSON file</strong> anywhere on this page, or choose one.
        </p>
        <div className="button-row">
          <button ref={chooseButton} type="button" className={chooseLeads ? 'btn btn-primary' : 'btn'} onClick={() => fileInput.current?.click()}>
            Choose a file
          </button>
          {panelOwnsSample ? (
            <button type="button" className="btn" onClick={() => setSampleClicks((n) => n + 1)}>
              Load sample data
            </button>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => void load(SAMPLE_FILES.csv(), 'auto', {}, activeId)}>
                Try a CSV sample
              </button>
              <button type="button" className="btn" onClick={() => void load(SAMPLE_FILES.parquet(), 'auto')}>
                Try a Parquet sample
              </button>
            </>
          )}
          {phase !== 'empty' && (
            <button type="button" className="btn btn-subtle" onClick={closeFile}>
              Close file and clear results
            </button>
          )}
        </div>
        <input
          ref={fileInput}
          type="file"
          className="studio-file-input"
          accept=".parquet,.csv,.tsv,.txt,.json,.ndjson,.jsonl,.sql"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void takeFile(file);
          }}
        />
        {isCsv && lastFile ? (
          <div className="studio-delimiter">
            <label htmlFor={delimiterId} className="field-label">
              Delimiter
            </label>
            <select
              id={delimiterId}
              className="text-input"
              value={delimiter}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value as Delimiter | 'auto';
                void load(lastFile, next);
              }}
            >
              <option value="auto">Detect from the header</option>
              {DELIMITERS.map((d) => (
                <option key={d} value={d}>
                  {DELIMITER_NAMES[d][0]!.toUpperCase() + DELIMITER_NAMES[d].slice(1)}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </div>

      <p className="studio-status" role="status" aria-live="polite">
        {status}
        {table && phase === 'ready' ? <span className="studio-format"> {describeFormat(table.format)}</span> : null}
      </p>
      {phase === 'starting' || engineStarting ? <EngineDownload percent={enginePercent} /> : null}
      <DiagnosticList diagnostics={diagnostics} />

      <div className="studio-tabs" role="tablist" aria-label="File tools">
        {panels.map((panel, index) => (
          <button
            key={panel.id}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            type="button"
            role="tab"
            id={`${ids}-tab-${panel.id}`}
            aria-controls={`${ids}-panel-${panel.id}`}
            aria-selected={panel.id === activeId}
            tabIndex={panel.id === activeId ? 0 : -1}
            className="studio-tab"
            data-tool-id={panel.id}
            onClick={() => activate(panel.id)}
            onKeyDown={(e) => onTabKey(e, index)}
          >
            {panel.label}
          </button>
        ))}
      </div>
      {panels.map((panel) => (
        <div
          key={panel.id}
          role="tabpanel"
          id={`${ids}-panel-${panel.id}`}
          aria-labelledby={`${ids}-tab-${panel.id}`}
          hidden={panel.id !== activeId}
          className="studio-panel"
          tabIndex={0}
        >
          {table && <p className="field-hint"><strong>Active file</strong>{' '}{table.file.name}{' '}<SampleBadge show={!!lastFile && !lastFile.file} /></p>}
          {seen.has(panel.id) ? (
            <panel.Component
              engine={engine}
              ensureEngine={ensureEngine}
              table={table}
              importId={importId}
              runSample={panel.id === samplePanel}
              active={panel.id === activeId}
              incoming={incoming[panel.id] ?? null}
              retype={busy ? undefined : retype}
              reading={busy}
              phase={phase}
              loadSample={loadSample}
              sampleClicks={panel.id === initialPanel ? sampleClicks : 0}
              startPanel={panel.id === initialPanel}
              reserveBytes={reserveBytes}
              session={session}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/**
 * One value as text. React escapes it (never innerHTML). SQL NULL and the empty string are
 * marked so they can't be mistaken for the text "NULL" or for a blank. Pass the column's `type`
 * so numbers inside a list, struct or map show as numbers (#133).
 */
export function ValueText({ value, type }: { value: unknown; type?: TypeNode }) {
  if (value === null || value === undefined) {
    return (
      <span className="dv-null" title="SQL NULL">
        NULL
      </span>
    );
  }
  if (value === '') {
    return (
      <span className="dv-empty" title="Empty text">
        empty
      </span>
    );
  }
  if (isBlobValue(value)) {
    return (
      <span className="dv-nested mono" title={`BLOB, ${value.length.toLocaleString('en-US')} bytes`}>
        {cellText(value)}
      </span>
    );
  }
  if (typeof value === 'object') return <span className="dv-nested mono">{cellText(value, type)}</span>;
  return <span className="dv-text">{String(value)}</span>;
}

/** What a panel offers to download (issue #58). */
export interface DownloadSource {
  /** Shown before the buttons, e.g. "Save the full result (up to 1,000,000 rows) as". */
  scope: string;
  formats: readonly ExportFormat[];
  fileName(format: ExportFormat): string;
  /** Builds the whole file. Engine exports cover the full result, not the rows on screen. */
  build(format: ExportFormat, signal: AbortSignal): Promise<ExportOutcome>;
}

/**
 * Saves a file built in this tab through a Blob URL. Nothing is uploaded: the browser writes the
 * bytes it already holds to the Downloads folder.
 */
export function saveFile(file: ExportedFile, name: string): void {
  saveBytes(file.bytes, file.mime, name);
}

/** saveFile for bytes that are not one of the export formats, such as a Markdown file. */
export function saveBytes(bytes: Uint8Array, mime: string, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked later, not at once: some browsers read the URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Shown beside every CSV download whose cells can hold text from a file. The file itself is never changed. */
export const CSV_FORMULA_NOTE = 'Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.';

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

/** Download buttons for every format a source offers, plus "Copy as Markdown" for the rows on screen. */
export function DownloadBar({
  source,
  columns,
  rows,
  valueTypes,
  markdownLabel: customMarkdownLabel,
  csvNote = source.formats.includes('csv'),
}: {
  source: DownloadSource;
  columns: readonly string[];
  rows: readonly (readonly unknown[])[];
  /** For Copy as Markdown: see ResultTable, or ValueTypes for a type per cell. */
  valueTypes?: ValueTypes;
  /** Optional custom label when the Markdown table summarizes rather than mirrors the downloaded rows. */
  markdownLabel?: string;
  /** False when CSV_FORMULA_NOTE, or the same words, already stand right below this bar. */
  csvNote?: boolean;
}) {
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const [message, setMessage] = useState('');
  const [diagnostics, setDiagnostics] = useState<DataDiagnostic[]>([]);
  const controller = useRef<AbortController | null>(null);

  // A newer result or a new file unmounts the bar: stop its download.
  useEffect(() => () => controller.current?.abort(), []);

  async function download(format: ExportFormat) {
    if (busy) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(format);
    setDiagnostics([]);
    setMessage(`Writing ${FORMAT_LABELS[format]}…`);
    const outcome = await source.build(format, abort.signal);
    controller.current = null;
    setBusy(null);
    if (!outcome.ok) {
      setMessage('');
      setDiagnostics(outcome.diagnostics);
      return;
    }
    const name = source.fileName(format);
    saveFile(outcome.file, name);
    setMessage(`Saved ${name}: ${plural(outcome.file.rows, 'row')}, ${formatBytes(outcome.file.bytes.byteLength)}.`);
  }

  async function copyMarkdown() {
    const shown = Math.min(rows.length, MARKDOWN_ROWS);
    try {
      await navigator.clipboard.writeText(markdownTable(columns, rows, MARKDOWN_ROWS, valueTypes));
      setDiagnostics([]);
      setMessage(`Copied a Markdown table of ${plural(shown, 'row')}${rows.length > shown ? ` (the first ${shown})` : ''}.`);
    } catch {
      setMessage('Clipboard unavailable.');
    }
  }

  const markdownLabel = customMarkdownLabel ?? (rows.length > MARKDOWN_ROWS ? `Copy first ${MARKDOWN_ROWS} rows as Markdown` : 'Copy as Markdown');
  return (
    <div className="studio-download">
      <div className="button-row" role="group" aria-label="Download">
        <span className="muted-copy">{source.scope}</span>
        {source.formats.map((format) => (
          <button
            key={format}
            type="button"
            className="btn btn-subtle"
            aria-label={`Download ${FORMAT_LABELS[format]}`}
            disabled={busy !== null}
            onClick={() => void download(format)}
          >
            {busy === format ? `${FORMAT_LABELS[format]}…` : FORMAT_LABELS[format]}
          </button>
        ))}
        {busy ? (
          <button type="button" className="btn btn-subtle" onClick={() => controller.current?.abort()}>
            Cancel download
          </button>
        ) : null}
        <button type="button" className="btn btn-subtle" onClick={() => void copyMarkdown()}>
          {markdownLabel}
        </button>
      </div>
      {csvNote ? <p className="field-hint">{CSV_FORMULA_NOTE}</p> : null}
      <p className="muted-copy studio-download-status" role="status" aria-live="polite">
        {message}
      </p>
      <DiagnosticList diagnostics={diagnostics} />
    </div>
  );
}

/** "1.2 KiB": the size of a saved file. */
export function formatBytes(n: number): string {
  if (n < 1024) return plural(n, 'byte');
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

export function ResultTable({
  columns,
  types,
  valueTypes,
  rows,
  caption,
  download,
}: {
  columns: readonly string[];
  /** The type names shown under the column names. */
  types?: readonly string[];
  /** The columns' types, for tables that can hold nested values: their numbers then show as numbers (#133). */
  valueTypes?: readonly (TypeNode | undefined)[];
  rows: readonly (readonly unknown[])[];
  caption: string;
  /** Offers downloads of the full result above the table. */
  download?: DownloadSource;
}) {
  return (
    <>
      {download ? <DownloadBar source={download} columns={columns} rows={rows} valueTypes={valueTypes} /> : null}
      <div className="studio-table-wrap" tabIndex={0} role="region" aria-label={caption}>
        <table className="studio-table">
          <caption>{caption}</caption>
          <thead>
            <tr>
              <th scope="col" className="studio-rownum">
                #
              </th>
              {columns.map((name, i) => (
                <th key={i} scope="col">
                  <span className="dv-colname">{name}</span>
                  {types?.[i] ? <span className="dv-coltype mono">{types[i]}</span> : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                <td className="studio-rownum">{r + 1}</td>
                {columns.map((_, c) => (
                  <td key={c}>
                    <ValueText value={row[c]} type={valueTypes?.[c]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export interface ComputationState<T> {
  value: T | null;
  error: unknown;
  loading: boolean;
}

/**
 * The state behind useOncePerImport, apart from React so it can be tested without a DOM.
 * A computation starts once per import, when its panel is first shown. Leaving the panel does
 * not abandon it: the result is kept and shown on return. Only a newer import discards it.
 */
export class ImportComputation<T> {
  private started = -1;
  private state: ComputationState<T> & { id: number } = { id: -1, value: null, error: null, loading: false };

  constructor(private readonly notify: () => void) {}

  request(
    engine: QueryEngine | null,
    table: ImportedTable | null,
    importId: number,
    active: boolean,
    compute: (engine: QueryEngine, table: ImportedTable) => Promise<T>,
  ): void {
    if (!active || !engine || !table || this.started === importId) return;
    this.started = importId;
    this.state = { id: importId, value: null, error: null, loading: true };
    this.notify();
    compute(engine, table).then(
      (value) => this.settle(importId, value, null),
      (error: unknown) => this.settle(importId, null, error),
    );
  }

  private settle(id: number, value: T | null, error: unknown): void {
    if (this.started !== id) return; // a newer import took over
    this.state = { id, value, error, loading: false };
    this.notify();
  }

  view(importId: number, table: ImportedTable | null, ready: boolean): ComputationState<T> {
    if (this.state.id !== importId || !table) return { value: null, error: null, loading: ready };
    const { value, error, loading } = this.state;
    return { value, error, loading };
  }
}

/** Runs `compute` once per import, from the first time the panel is shown; see ImportComputation. */
export function useOncePerImport<T>(
  props: Pick<StudioPanelProps, 'engine' | 'table' | 'importId' | 'active'>,
  compute: (engine: QueryEngine, table: ImportedTable) => Promise<T>,
): ComputationState<T> {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const computation = useRef<ImportComputation<T> | null>(null);
  computation.current ??= new ImportComputation<T>(rerender);
  const { engine, table, importId, active } = props;
  useEffect(() => {
    computation.current!.request(engine, table, importId, active, compute);
    // compute is a stable module function in every panel.
  }, [engine, table, importId, active]);
  return computation.current.view(importId, table, Boolean(active && engine && table));
}

export { planTwoFileDrop, type DropSide, type DropTarget } from './two-file-drop.ts';

/**
 * Drag-and-drop wiring for two-file tools (DAT-07 Data Diff and DAT-18 Join Checker).
 * Highlights the hovered side, prevents the browser from opening files dropped beside the targets,
 * and delegates routing/refusal rules to pure `planTwoFileDrop`.
 */
export function useTwoFileDrop(opts: {
  currentNames: () => { left: string; right: string };
  onLoad: (assignments: Array<{ side: DropSide; file: File; otherBytesHint?: number; replaced: string }>, notice: string) => void;
  onReject: (code: 'TOO_MANY_FILES' | 'UNSUPPORTED_FILE' | 'BOTH_SIDES_FILLED', message: string) => void;
  onOutsideDrop: () => void;
}) {
  const zoneRef = useRef<HTMLDivElement>(null);
  const [dragTarget, setDragTarget] = useState<DropTarget | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    const over = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    const drop = (e: globalThis.DragEvent) => {
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      setDragTarget(null);
      if (zoneRef.current?.contains(e.target as Node)) return;
      optsRef.current.onOutsideDrop();
    };
    const leaveWindow = (e: globalThis.DragEvent) => {
      if (e.relatedTarget === null) setDragTarget(null);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    window.addEventListener('dragleave', leaveWindow);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
      window.removeEventListener('dragleave', leaveWindow);
    };
  }, []);

  const handleFiles = useCallback((list: FileList | null | undefined, target: DropTarget) => {
    setDragTarget(null);
    if (!list || list.length === 0) return;
    const files = Array.from(list);
    const plan = planTwoFileDrop(
      files.map((f) => ({ name: f.name, size: f.size })),
      target,
      optsRef.current.currentNames(),
    );
    if (!plan) return;
    if (!plan.ok) {
      optsRef.current.onReject(plan.code, plan.message);
      return;
    }
    const assignments = plan.assignments.map((a) => ({
      side: a.side,
      file: files[a.index]!,
      otherBytesHint: files.length === 2 ? files[1 - a.index]!.size : undefined,
      replaced: a.replaced,
    }));
    optsRef.current.onLoad(assignments, plan.notice);
  }, []);

  const zoneProps = {
    ref: zoneRef,
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      if (dragTarget === null) setDragTarget('zone');
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragTarget(null);
    },
    onDrop: (e: DragEvent) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      e.stopPropagation();
      handleFiles(e.dataTransfer.files, 'zone');
    },
  };

  const sideProps = (side: DropSide) => ({
    'data-drop-target': side,
    'data-drop-active': dragTarget === side ? 'true' : undefined,
    onDragEnter: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      setDragTarget(side);
    },
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      if (dragTarget !== side) setDragTarget(side);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setDragTarget((prev) => (prev === side ? 'zone' : prev));
      }
    },
    onDrop: (e: DragEvent) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      e.stopPropagation();
      handleFiles(e.dataTransfer.files, side);
    },
  });

  return { dragTarget, zoneProps, sideProps };
}
