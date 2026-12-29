/**
 * DAT-07 · Data Diff page: two files, the comparison options and the result.
 *
 * - Each file is read only in this browser: DAT-03's checks run first (the CSV/JSON scan in a
 *   worker), then the locked engine imports it as "left" or "right". The engine starts on the
 *   first file, including the bundled example for #sample.
 * - Only the exact #sample fragment starts the example. No file data goes into a URL.
 * - Values are rendered with React text only (ValueText); never innerHTML.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { isSampleHash, type QueryEngine } from '@dataopskit/core';
import { ResultCue, SampleBadge, useResultCue } from '@dataopskit/ui';
import {
  engineDiagnostic,
  readingDiagnostic,
  ensureInput,
  formatSize,
  inputSize,
  LARGE_FILE_BYTES,
  releaseTable,
  scanFailure,
  type DataDiagnostic,
  type ImportedTable,
  type InputFile,
} from '@dataopskit/tool-dat-03/logic';
import { downloadName, ENGINE_FORMATS } from '@dataopskit/tool-dat-03/export';
import { workerScanner } from '@dataopskit/tool-dat-03/scan-client';
import { BarChart, ProportionStrip, useFrameWidth } from '@dataopskit/charts';
import {
  DiagnosticList,
  DownloadBar,
  EngineDownload,
  ResultTable,
  useEngineOwner,
  useEngineProgress,
  useTwoFileDrop,
  ValueText,
  type DownloadSource,
  type EngineFactory as StudioEngineFactory,
} from '@dataopskit/tool-dat-03/studio';
import {
  columnDrift,
  diffComposition,
  percent,
  compareSchemas,
  DEFAULT_OPTIONS,
  DIFF_PREVIEW_ROWS,
  exportDiff,
  importSide,
  JOIN_CHECKER_PATH,
  MAX_KEYS,
  prepareSide,
  reconcileMeasure,
  runDiff,
  type MeasureChoice,
  type MeasureResult,
  type MeasureRow,
  type MeasureSide,
  suggestKeys,
  type Comparison,
  type DiffOptions,
  type DiffPlan,
  type DiffResult,
  type PreviewTable,
  type SchemaDiff,
  type Side,
} from './logic.ts';
import { SAMPLE_OPTIONS, SAMPLE_PAIR, tag } from './tool.ts';

type Engine = QueryEngine & { ready(): Promise<void> };
type EngineFactory = (...args: Parameters<StudioEngineFactory>) => Promise<Engine>;

const defaultEngine: EngineFactory = async (onProgress) => {
  const { DuckDBEngine } = await import('@dataopskit/engines');
  return new DuckDBEngine(onProgress ? { onProgress } : {});
};

interface SideState {
  name: string;
  /** The file's size before it is imported; what the engine holds after. */
  bytes: number;
  table: ImportedTable | null;
  busy: boolean;
  /** The tool's own sample, which comes as bytes. A person's file always comes as a File. */
  sample: boolean;
  diagnostics: DataDiagnostic[];
}

const EMPTY_SIDE: SideState = { name: '', bytes: 0, table: null, busy: false, sample: false, diagnostics: [] };

const SIDE_LABELS: Record<Side, { title: string; hint: string }> = {
  left: { title: 'Left file (before)', hint: 'The reference: rows only here are removed.' },
  right: { title: 'Right file (after)', hint: 'Compared against the left: rows only here are added.' },
};

const COMPARISON_LABELS: Record<Comparison, string> = {
  same: 'as stored',
  exact: 'as exact numbers',
  double: 'as DOUBLE',
  text: 'as text',
};

const count = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;

export function Dat07ToolUi({ createEngine = defaultEngine }: { createEngine?: EngineFactory }) {
  const ids = useId();
  const engineRef = useRef<Promise<Engine> | null>(null);
  const queue = useRef(Promise.resolve());
  const sideSeq = useRef<Record<Side, number>>({ left: 0, right: 0 });
  const sideAbort = useRef<Record<Side, AbortController | null>>({ left: null, right: null });
  const runAbort = useRef<AbortController | null>(null);
  const runSeq = useRef(0);
  const fileInputs = useRef<Record<Side, HTMLInputElement | null>>({ left: null, right: null });

  const [engine, setEngine] = useState<Engine | null>(null);
  const [sides, setSides] = useState<Record<Side, SideState>>({ left: EMPTY_SIDE, right: EMPTY_SIDE });
  const sidesRef = useRef(sides);
  sidesRef.current = sides;
  const [options, setOptions] = useState<DiffOptions>(DEFAULT_OPTIONS);
  const [choice, setChoice] = useState<MeasureChoice>({ measure: '', group: '' });
  const [totals, setTotals] = useState<MeasureResult | null>(null);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('');
  const { percent: enginePercent, onProgress: onEngineProgress, clear: clearEngineProgress } = useEngineProgress(setStatus);
  const [diagnostics, setDiagnostics] = useState<DataDiagnostic[]>([]);
  const [result, setResult] = useState<{ result: DiffResult; plan: DiffPlan; left: ImportedTable; right: ImportedTable } | null>(null);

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

  /** Imports, releases and diffs all change the engine's relations: one at a time. */
  const serial = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const task = queue.current.then(work);
    queue.current = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }, []);

  const patchSide = useCallback((side: Side, patch: Partial<SideState>) => {
    const next = { ...sidesRef.current, [side]: { ...sidesRef.current[side], ...patch } };
    sidesRef.current = next;
    setSides(next);
  }, []);

  const clearResult = useCallback(() => {
    runAbort.current?.abort();
    runAbort.current = null;
    runSeq.current += 1;
    setRunning(false);
    setResult(null);
    setTotals(null);
  }, []);

  /** Reads one file into its side. Returns the table, or null when it failed or was superseded. */
  const loadSide = useCallback(
    async (side: Side, input: InputFile, otherBytesHint?: number, replaced = ''): Promise<ImportedTable | null> => {
      setChoice({ measure: '', group: '' });
      const id = ++sideSeq.current[side];
      sideAbort.current[side]?.abort();
      const controller = new AbortController();
      sideAbort.current[side] = controller;
      clearResult();
      setDiagnostics([]);
      const previous = sidesRef.current[side].table;
      const wasOpening = !previous && sidesRef.current[side].busy;
      const removed = replaced || (previous || wasOpening ? sidesRef.current[side].name : '');
      const size = inputSize(input);
      const sideLabel = side === 'left' ? 'Left' : 'Right';
      patchSide(side, { name: input.name, bytes: size, table: null, busy: true, sample: !input.file, diagnostics: [] });
      setStatus(
        replaced
          ? `Replaced ${sideLabel} (${replaced}) with ${input.name}. Reading…`
          : size >= LARGE_FILE_BYTES
            ? `Reading ${input.name} (${formatSize(size)}). A file this large takes a while.`
            : `Reading ${input.name}…`,
      );
      const started = engineRef.current;
      if (previous && started) void serial(async () => releaseTable(await started, previous));

      const other = sidesRef.current[side === 'left' ? 'right' : 'left'];
      const otherBytes = otherBytesHint ?? (other.table ? (other.table.dataBytes ?? other.bytes) : other.busy ? other.bytes : 0);
      const fail = (errors: DataDiagnostic[]) => {
        if (id !== sideSeq.current[side]) return null;
        const removedMessage = wasOpening
          ? `Stopped opening ${sideLabel} file (${removed}).`
          : `Removed previous ${sideLabel} file (${removed}).`;
        const removalNote: DataDiagnostic[] = removed
          ? [{ level: 'info', code: 'PREVIOUS_REMOVED', message: removedMessage }]
          : [];
        patchSide(side, { busy: false, bytes: 0, table: null, diagnostics: tag([...errors, ...removalNote], side) });
        setStatus(
          removed
            ? `Could not open ${input.name}. ${removedMessage}`
            : `Could not open ${input.name}.`,
        );
        return null;
      };

      let prepared;
      try {
        const checked = await prepareSide(input, otherBytes, { signal: controller.signal }, workerScanner);
        if (id !== sideSeq.current[side]) return null;
        if (!checked.ok) return fail(checked.diagnostics);
        prepared = checked.prepared;
      } catch (failure) {
        return fail([scanFailure(failure, size)]);
      }

      return serial(async () => {
        if (id !== sideSeq.current[side]) return null;
        let ready: Engine;
        try {
          if (!engineRef.current) setStatus('Starting the local engine…');
          ready = await startEngine();
        } catch (failure) {
          return fail([{ level: 'error', code: 'ENGINE_ERROR', message: `The local engine could not start: ${failure instanceof Error ? failure.message : String(failure)}` }]);
        }
        if (id !== sideSeq.current[side]) return null;
        setStatus(`Reading ${input.name} into the local engine…`);
        const latestOther = sidesRef.current[side === 'left' ? 'right' : 'left'];
        const room = latestOther.table
          ? (latestOther.table.dataBytes ?? latestOther.bytes)
          : latestOther.busy
            ? Math.max(latestOther.bytes, otherBytesHint ?? 0)
            : 0;
        const outcome = await importSide(ready, side, input, room, { signal: controller.signal, prepared });
        if (id !== sideSeq.current[side]) {
          if (outcome.ok) await releaseTable(ready, outcome.table);
          return null;
        }
        if (!outcome.ok) return fail(outcome.diagnostics);
        const table = outcome.table;
        setEngine(ready);
        patchSide(side, { busy: false, table, bytes: table.dataBytes ?? size, diagnostics: tag(table.diagnostics, side) });
        setStatus(
          replaced
            ? `Replaced ${sideLabel} (${replaced}) with ${input.name}: ${plural(table.rowCount, 'record')}, ${plural(table.columns.length, 'column')}.`
            : `${input.name}: ${plural(table.rowCount, 'record')}, ${plural(table.columns.length, 'column')}.`,
        );
        return table;
      }).catch((failure: unknown) => fail([readingDiagnostic(failure)]));
    },
    [clearResult, serial, startEngine],
  );

  const left = sides.left.table;
  const right = sides.right.table;
  const schema: SchemaDiff | null = left && right ? compareSchemas(left, right) : null;

  // A new pair of files starts from the suggested key, unless the chosen keys still fit.
  const pairKey = left && right ? `${left.file.path}|${right.file.path}` : '';
  useEffect(() => {
    if (!schema) return;
    setOptions((prev) => {
      const common = new Set(schema.common.map((c) => c.name));
      if (prev.keys.length > 0 && prev.keys.every((k) => common.has(k))) return prev;
      return { ...prev, keys: suggestKeys(schema) };
    });
    // schema is derived from pairKey.
  }, [pairKey]);

  const compare = useCallback(
    async (l: ImportedTable, r: ImportedTable, opts: DiffOptions, selected?: MeasureChoice) => {
      clearResult();
      const id = runSeq.current;
      const controller = new AbortController();
      runAbort.current = controller;
      setRunning(true);
      setDiagnostics([]);
      setStatus('Comparing…');
      await serial(async () => {
        if (id !== runSeq.current) return;
        const ready = await startEngine();
        // The engine restarts after a cancel: rebuild the two relations if they are gone.
        await ensureInput(ready, l, controller.signal);
        await ensureInput(ready, r, controller.signal);
        // Totals use the original files. Publish them even when the row diff refuses a key.
        let measures: MeasureResult | null = null;
        const measureErrors: DataDiagnostic[] = [];
        if (selected?.measure) {
          try {
            measures = await reconcileMeasure(ready, l, r, selected, controller.signal);
          } catch (failure) {
            if (controller.signal.aborted) return;
            const error = engineDiagnostic(failure, 'Aggregation');
            measureErrors.push({ ...error, message: 'Measure totals unavailable. ' + error.message });
          }
        }
        if (id !== runSeq.current) return;
        setTotals(measures);
        const outcome = await runDiff(ready, l, r, opts, controller.signal);
        if (id !== runSeq.current) return;
        setRunning(false);
        runAbort.current = null;
        if (!outcome.ok) {
          setDiagnostics([...measureErrors, ...outcome.diagnostics]);
          setStatus(measures ? 'Measure totals ready. Rows could not be compared.' : 'Nothing was compared.');
          return;
        }
        const s = outcome.result.summary;
        setResult({ result: outcome.result, plan: outcome.plan, left: l, right: r });
        setDiagnostics([...measureErrors, ...outcome.result.diagnostics]);
        setStatus(
          `Compared: ${plural(s.changed, 'changed row')}, ${plural(s.removed, 'removed row')}, ${plural(s.added, 'added row')}, ${plural(s.unchanged, 'unchanged row')}.`,
        );
      }).catch((failure: unknown) => {
        if (id !== runSeq.current) return;
        setRunning(false);
        runAbort.current = null;
        setDiagnostics([engineDiagnostic(failure, 'The comparison')]);
        setStatus('The comparison stopped.');
      });
    },
    [clearResult, serial, startEngine],
  );

  async function trySample() {
    const l = SAMPLE_PAIR.left();
    const r = SAMPLE_PAIR.right();
    setOptions(SAMPLE_OPTIONS);
    const pair = Promise.all([loadSide('left', l, r.bytes.byteLength), loadSide('right', r, l.bytes.byteLength)]);
    // A user can replace the first table while the second one is still loading.
    const sampleRun = runSeq.current;
    const [lt, rt] = await pair;
    if (sampleRun === runSeq.current && lt && rt) await compare(lt, rt, SAMPLE_OPTIONS);
  }

  useEffect(() => {
    // Opening only. A later file, Clear or hash change must never replay the sample.
    if (runSeq.current === 0 && isSampleHash(location.hash)) void trySample();
  }, []);

  function closeAll() {
    clearResult();
    for (const side of ['left', 'right'] as const) {
      sideSeq.current[side] += 1;
      sideAbort.current[side]?.abort();
      const table = sidesRef.current[side].table;
      const started = engineRef.current;
      if (table && started) void serial(async () => releaseTable(await started, table));
    }
    sidesRef.current = { left: EMPTY_SIDE, right: EMPTY_SIDE };
    setSides(sidesRef.current);
    setOptions(DEFAULT_OPTIONS);
    setDiagnostics([]);
    setStatus('Files closed. Results cleared.');
  }

  const setOption = (patch: Partial<DiffOptions>) => {
    clearResult();
    setOptions((prev) => ({ ...prev, ...patch }));
  };

  const anyBusy = sides.left.busy || sides.right.busy || running;
  const cue = useResultCue({ ready: !!(result || totals), busy: anyBusy });
  const nullsName = `${ids}-nulls`;
  const { dragTarget, zoneProps, sideProps } = useTwoFileDrop({
    currentNames: () => ({
      left: sidesRef.current.left.table || sidesRef.current.left.busy ? sidesRef.current.left.name : '',
      right: sidesRef.current.right.table || sidesRef.current.right.busy ? sidesRef.current.right.name : '',
    }),
    onLoad: (assignments, notice) => {
      if (assignments.length === 2) {
        const [a, b] = assignments as [typeof assignments[0], typeof assignments[0]];
        const wasOpening = {
          left: !sidesRef.current.left.table && sidesRef.current.left.busy,
          right: !sidesRef.current.right.table && sidesRef.current.right.busy,
        };
        const pA = loadSide(a.side, { name: a.file.name, file: a.file }, a.otherBytesHint, a.replaced);
        const pB = loadSide(b.side, { name: b.file.name, file: b.file }, b.otherBytesHint, b.replaced);
        const seqA = sideSeq.current[a.side];
        const seqB = sideSeq.current[b.side];
        void Promise.all([pA, pB]).then(([lt, rt]) => {
          if (sideSeq.current[a.side] !== seqA || sideSeq.current[b.side] !== seqB) return;
          if (lt && rt) {
            if (notice) setStatus(notice);
            return;
          }
          if (lt || rt) {
            const okSide = lt ? a : b;
            const badSide = lt ? b : a;
            const okLabel = okSide.side === 'left' ? 'Left' : 'Right';
            const badLabel = badSide.side === 'left' ? 'Left' : 'Right';
            const okPart = okSide.replaced
              ? `Replaced ${okLabel} (${okSide.replaced}) with ${okSide.file.name}.`
              : `Loaded ${okLabel}: ${okSide.file.name}.`;
            const badPart = badSide.replaced
              ? wasOpening[badSide.side]
                ? `Could not open ${badSide.file.name} (stopped opening ${badLabel} file ${badSide.replaced}).`
                : `Could not open ${badSide.file.name} (removed previous ${badLabel} file ${badSide.replaced}).`
              : `Could not open ${badSide.file.name}.`;
            setStatus(`${badPart} ${okPart}`);
          }
        });
      } else {
        const [a] = assignments as [typeof assignments[0]];
        void loadSide(a.side, { name: a.file.name, file: a.file }, a.otherBytesHint, a.replaced);
      }
    },
    onReject: (code, message) => {
      setDiagnostics([{ level: 'error', code, message }]);
      setStatus(message);
    },
    onOutsideDrop: () => {
      setStatus('Drop files onto Left or Right to open them.');
    },
  });

  return (
    <div className="data-studio diff-tool" data-phase={running ? 'comparing' : result || totals ? 'ready' : 'idle'}>
      <div className={`studio-dropzone${dragTarget === 'zone' ? ' studio-dropzone-active' : ''}`} {...zoneProps}>
        <p className="studio-drop-title">
          <strong>Drop Parquet, CSV or JSON files onto Left or Right</strong> (two files fill Left, then Right), or choose them.
        </p>
        {/* While busy, aria-disabled rather than disabled, which would drop focus from the button just used (#220). */}
        <div className="button-row">
          {/* The sample is two files and then a comparison, so the cue waits for the whole promise. */}
          <button type="button" className="btn" onClick={() => !anyBusy && cue.arm(trySample())} aria-disabled={anyBusy || undefined}>
            Try a sample
          </button>
          {sides.left.name || sides.right.name ? (
            <button type="button" className="btn btn-subtle" onClick={closeAll}>
              Close files and clear results
            </button>
          ) : null}
        </div>
        <div className="diff-sides">
          {(['left', 'right'] as const).map((side) => {
            const state = sides[side];
            const labelId = `${ids}-${side}-label`;
            const nextSide = !left ? 'left' : !right ? 'right' : null;
            return (
              <section key={side} className="diff-side" aria-labelledby={labelId} data-side={side} {...sideProps(side)}>
                <h2 id={labelId} className="diff-side-title">
                  {SIDE_LABELS[side].title}
                </h2>
                <button type="button" className={nextSide === side ? 'btn btn-primary' : 'btn'} onClick={() => fileInputs.current[side]?.click()}>
                  {state.name ? `Choose another ${side} file` : `Choose the ${side} file`}
                </button>
                <p className="field-hint">{SIDE_LABELS[side].hint} Drop a file here or choose one.</p>
                <input
                  ref={(el) => {
                    fileInputs.current[side] = el;
                  }}
                  type="file"
                  className="studio-file-input"
                  accept=".parquet,.csv,.tsv,.txt,.json,.ndjson,.jsonl"
                  tabIndex={-1}
                  aria-hidden="true"
                  data-side-input={side}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void loadSide(side, { name: file.name, file });
                  }}
                />
                <p className="diff-side-file">
                  {state.busy ? (
                    <>Reading {state.name}…</>
                  ) : state.table ? (
                    <>
                      <span className="mono">{state.name}</span> · {plural(state.table.rowCount, 'record')} · {plural(state.table.columns.length, 'column')}{' '}
                      <SampleBadge show={state.sample} />
                    </>
                  ) : state.name ? (
                    <>
                      <span className="mono">{state.name}</span> was not opened.
                    </>
                  ) : (
                    'No file yet.'
                  )}
                </p>
                <DiagnosticList diagnostics={state.diagnostics} />
              </section>
            );
          })}
        </div>
      </div>

      <p className="studio-status" role="status" aria-live="polite">
        {status}
      </p>
      <EngineDownload percent={enginePercent} />

      {schema ? <SchemaSection schema={schema} /> : null}

      {schema ? (
        <form
          className="diff-options"
          aria-label="Comparison options"
          onSubmit={(e) => {
            e.preventDefault();
            if (left && right && !anyBusy) cue.arm(compare(left, right, options, choice));
          }}
        >
          <KeyColumns key={pairKey} names={schema.common.map((c) => c.name)} selected={options.keys} onChange={(keys) => setOption({ keys })} />
          <fieldset className="diff-nulls">
            <legend className="field-label">NULLs</legend>
            <label>
              <input type="radio" name={nullsName} checked={options.nulls === 'equal'} onChange={() => setOption({ nulls: 'equal' })} /> NULL matches NULL
            </label>
            <label>
              <input type="radio" name={nullsName} checked={options.nulls === 'distinct'} onChange={() => setOption({ nulls: 'distinct' })} /> NULL never matches (SQL =)
            </label>
          </fieldset>
          <div className="diff-tolerance">
            <label className="field-label" htmlFor={`${ids}-abs`}>
              Absolute tolerance
            </label>
            <input
              id={`${ids}-abs`}
              className="text-input mono"
              inputMode="decimal"
              placeholder="none, e.g. 0.01"
              value={options.absTolerance}
              onChange={(e) => setOption({ absTolerance: e.target.value })}
            />
            <label className="field-label" htmlFor={`${ids}-rel`}>
              Relative tolerance
            </label>
            <input
              id={`${ids}-rel`}
              className="text-input mono"
              inputMode="decimal"
              placeholder="none, e.g. 0.001 for 0.1%"
              value={options.relTolerance}
              onChange={(e) => setOption({ relTolerance: e.target.value })}
            />
            <p className="field-hint">Numeric columns only. Two numbers match when they differ by at most either tolerance.</p>
          </div>
          <fieldset className="diff-measure">
            <legend className="field-label">Measure reconciliation (optional)</legend>
            <p className="field-hint">Compare sums even when repeated keys block the row comparison.</p>
            <div className="diff-sides">
              <div className="field-group">
                <label className="field-label" htmlFor={`${ids}-measure`}>Numeric measure</label>
                <select
                  className="text-input"
                  id={`${ids}-measure`}
                  value={choice.measure}
                  onChange={(e) => {
                    clearResult();
                    setChoice({ measure: e.target.value, group: '' });
                  }}
                >
                  <option value="">No measure</option>
                  {schema.common.filter((c) => c.numeric).map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                </select>
              </div>
              {choice.measure && (
                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-group`}>Group by</label>
                  <select
                    className="text-input"
                    id={`${ids}-group`}
                    value={choice.group}
                    onChange={(e) => {
                      clearResult();
                      setChoice({ ...choice, group: e.target.value });
                    }}
                  >
                    <option value="">Overall only</option>
                    {schema.common.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                  </select>
                </div>
              )}
            </div>
          </fieldset>
          <div className="button-row">
            <button type="submit" className="btn btn-primary" disabled={!left || !right} aria-disabled={anyBusy || undefined}>
              {running ? 'Comparing…' : 'Compare'}
            </button>
            {running ? (
              <button type="button" className="btn btn-subtle" onClick={clearResult}>
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      ) : null}

      <ResultCue cue={cue} />
      <DiagnosticList diagnostics={diagnostics} />
      {diagnostics.some((d) => d.code === 'DUPLICATE_KEYS') ? (
        <p className="result-note">
          To see the cardinality, the row count of each join type and the keys that fan out, open <a href={JOIN_CHECKER_PATH}>Join Checker</a> with the same two files.
        </p>
      ) : null}

      {totals && <MeasureView result={totals} resultRef={cue.resultRef} />}
      {result ? <DiffResultView key={runSeq.current} view={result} engine={engine} resultRef={totals ? undefined : cue.resultRef} /> : null}
    </div>
  );
}

function MeasureView({ result, resultRef }: { result: MeasureResult; resultRef?: Ref<HTMLElement> }) {
  const { overall, groups, group, measure } = result;
  const sum = (side: MeasureSide | null) => {
    if (!side) return 'Absent';
    return side.rows === 0 ? 'Empty file' : side.sum ?? 'All NULL';
  };
  const cells = (row: MeasureRow) => {
    const delta = row.delta;
    const signed = delta === null ? 'Unknown' : /^\d/.test(delta) && !/^0(?:\.0+)?$/.test(delta) ? '+' + delta : delta;
    return [
      sum(row.left), sum(row.right), signed,
      count(row.left?.nonNull ?? 0), count(row.right?.nonNull ?? 0),
      count(row.left?.rows ?? 0), count(row.right?.rows ?? 0),
    ];
  };
  const columns = ['Left sum', 'Right sum', 'Change', 'Left non-NULL', 'Right non-NULL', 'Left rows', 'Right rows'];
  return (
    <section ref={resultRef} className="diff-result" aria-label="Measure results">
      <h2>Measure reconciliation</h2>
      <p>
        Sum of <strong>{measure}</strong>. Change is right minus left, before row tolerances.
        {result.approximate && ' At least one file uses floating point, so DOUBLE totals and changes are approximate.'}
      </p>
      <ResultTable caption="Overall totals" columns={columns} rows={[cells(overall)]} />
      {group && (
        <>
          <h3>By {group}</h3>
          <DiagnosticList diagnostics={result.groupDiagnostics} />
          <p className="muted-copy">
            {result.truncated ? `Showing the first ${DIFF_PREVIEW_ROWS} groups by absolute change. ` : 'Largest absolute changes first. '}
            Opposite changes can cancel out in the overall total. Absent groups contribute zero.
            All-NULL measures have an unknown change. NULL group keys are grouped together.
          </p>
          <ResultTable
            caption="Group totals"
            columns={['Group', ...columns]}
            rows={groups.map((r) => [r.group === null ? 'NULL' : JSON.stringify(r.group), ...cells(r)])}
          />
        </>
      )}
    </section>
  );
}

function SchemaSection({ schema }: { schema: SchemaDiff }) {
  const rows: Array<[string, string, ReactNode]> = [
    ...schema.removed.map((c): [string, string, ReactNode] => [c.name, 'Removed (left only)', c.type]),
    ...schema.added.map((c): [string, string, ReactNode] => [c.name, 'Added (right only)', c.type]),
    ...schema.typeChanged.map((c): [string, string, ReactNode] => [c.name, `Type changed, compared ${COMPARISON_LABELS[c.comparison]}`, `${c.left} → ${c.right}`]),
  ];
  return (
    <section className="diff-section" aria-label="Schema comparison">
      <h2>Schema</h2>
      <p className="muted-copy">
        {plural(schema.common.length, 'column')} in both files
        {rows.length === 0 ? ', with the same types. No schema change.' : `; ${plural(rows.length, 'change')}:`}
      </p>
      {rows.length > 0 ? (
        <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Schema changes">
          <table className="studio-table">
            <caption>Schema changes</caption>
            <thead>
              <tr>
                <th scope="col">Column</th>
                <th scope="col">Change</th>
                <th scope="col">Type</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([name, change, type], i) => (
                <tr key={i}>
                  <td>
                    <span className="dv-text">{name}</span>
                  </td>
                  <td>{change}</td>
                  <td className="mono">{type}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function DiffResultView({ view, engine, resultRef }: { view: { result: DiffResult; plan: DiffPlan; left: ImportedTable; right: ImportedTable }; engine: Engine | null; resultRef?: Ref<HTMLElement> }) {
  const { result, plan, left, right } = view;
  const s = result.summary;
  const kpis: Array<[string, number, string]> = [
    ['Changed', s.changed, 'matched rows with a difference'],
    ['Removed', s.removed, 'only in the left file'],
    ['Added', s.added, 'only in the right file'],
    ['Unchanged', s.unchanged, 'matched rows that are the same'],
  ];
  const download: DownloadSource | undefined = engine
    ? {
        scope: 'Save every differing row (up to 1,000,000) as',
        formats: ENGINE_FORMATS,
        fileName: (format) => downloadName(left.file.name, '-diff', format),
        async build(format, signal) {
          try {
            await ensureInput(engine, left, signal);
            await ensureInput(engine, right, signal);
          } catch (failure) {
            return { ok: false, diagnostics: [engineDiagnostic(failure, 'Writing the file')] };
          }
          return exportDiff(engine, plan, format, { signal });
        },
      }
    : undefined;
  return (
    <section ref={resultRef} className="diff-result" aria-label="Comparison result">
      <h2>Result</h2>
      <div className="kpi-grid diff-kpis">
        {kpis.map(([label, value, sub]) => (
          <div key={label} className="kpi-card" data-kpi={label.toLowerCase()}>
            <span className="kpi-label">{label}</span>
            <span className="kpi-value">{count(value)}</span>
            <span className="kpi-sub">{sub}</span>
          </div>
        ))}
      </div>
      <DiffVisuals summary={s} />
      <p className="muted-copy">
        Left: {plural(s.leftRows, 'record')}. Right: {plural(s.rightRows, 'record')}. Keyed on{' '}
        {result.options.keys.map((k, i) => (
          <span key={k}>
            {i > 0 ? ', ' : ''}
            <span className="mono">{k}</span>
          </span>
        ))}
        ; NULL {result.options.nulls === 'equal' ? 'matches NULL' : 'never matches'}.
      </p>
      {download ? (
        <DownloadBar
          source={download}
          columns={['Result', 'Rows']}
          rows={kpis.map(([label, value]) => [label, String(value)])}
          markdownLabel="Copy summary as Markdown"
        />
      ) : null}

      {s.columns.length > 0 ? (
        <ResultTable
          caption="Changed rows per column"
          columns={['Column', 'Compared', 'Changed rows']}
          rows={s.columns.map((c) => [c.name, COMPARISON_LABELS[c.comparison], count(c.changed)])}
        />
      ) : (
        <p className="muted-copy">The files share no column besides the keys, so matched rows can't differ.</p>
      )}

      <h3>Changed rows</h3>
      <ChangedTable table={result.changed} total={s.changed} />
      <h3>Removed rows</h3>
      <PreviewBlock table={result.removed} total={s.removed} what="removed" />
      <h3>Added rows</h3>
      <PreviewBlock table={result.added} total={s.added} what="added" />
    </section>
  );
}

const DRIFT_BARS = 20;

/** #142: what share of the keys changed, and which columns drive the change. */
function DiffVisuals({ summary }: { summary: DiffResult['summary'] }) {
  const parts = diffComposition(summary);
  const keys = parts.reduce((t, p) => t + p.value, 0);
  const all = columnDrift(summary);
  const drift = all.slice(0, DRIFT_BARS);
  const matched = summary.changed + summary.unchanged;
  // Follow the frame, so a phone draws at its own width and the labels stay legible (#180).
  const [stripRef, stripWidth] = useFrameWidth(600, 280);
  const [driftRef, driftWidth] = useFrameWidth(600, 280);
  return (
    <div className="diff-visuals">
      {keys > 0 ? (
        <ProportionStrip
          title={`Composition of ${plural(keys, 'distinct key')}`}
          className="diff-composition"
          segments={parts}
          frameRef={stripRef}
          width={stripWidth}
          height={18}
          format={(v) => plural(v, 'row')}
        />
      ) : null}
      {drift.length > 0 ? (
        <>
          <h3>Columns that differ (% of {plural(matched, 'matched row')})</h3>
          <BarChart
            title={`Columns that differ, by share of ${plural(matched, 'matched row')}`}
            className="diff-drift"
            tickSuffix="%"
            orientation="horizontal"
            data={drift.map((d) => ({ key: d.name, label: d.name, value: d.share * 100 }))}
            frameRef={driftRef}
            width={driftWidth}
            height={drift.length * 22 + 40}
            format={(v) => {
              const d = drift.find((x) => x.share * 100 === v);
              return d ? `${percent(d.share)}, ${plural(d.changed, 'row')}` : `${v}%`;
            }}
          />
        </>
      ) : null}
      {all.length > drift.length ? (
        <p className="muted-copy">
          The {DRIFT_BARS} columns that differ most of {all.length}. The table below lists them all.
        </p>
      ) : null}
    </div>
  );
}

const KEY_PAGE_SIZE = 20;

function KeyColumns({ names, selected, onChange }: { names: string[]; selected: readonly string[]; onChange: (keys: string[]) => void }) {
  const [filter, setFilter] = useState('');
  const [start, setStart] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const atLimit = selected.length >= MAX_KEYS;
  const wide = names.length > KEY_PAGE_SIZE;
  const query = filter.trim().toLowerCase();
  const matches = query ? names.filter((name) => name.toLowerCase().includes(query)) : names;
  const page = matches.slice(start, start + KEY_PAGE_SIZE);
  const pinned = wide ? selected.filter((name) => names.includes(name) && !page.includes(name)) : [];
  const hasNext = start + page.length < matches.length;
  return (
    <fieldset className="diff-keys">
      <legend className="field-label">Key columns</legend>
      <p className="field-hint">The columns that identify the same record in both files. Only columns of both files can be keys.</p>
      {names.length === 0 ? <p className="muted-copy">The files share no column, so there is no key to compare by.</p> : null}
      {wide ? (
        <>
          <label className="field-group">
            <span className="field-label">Find key columns</span>
            <input
              ref={search}
              className="text-input"
              type="search"
              value={filter}
              onChange={(e) => { setFilter(e.target.value); setStart(0); }}
              onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
            />
          </label>
          <p className="field-hint" role="status">
            {matches.length === 0
              ? 'No matching columns.'
              : `Showing ${count(start + 1)}–${count(start + page.length)} of ${plural(matches.length, query ? 'matching column' : 'column')}.`}
            {pinned.length ? ' Selected keys outside this list appear first.' : ''}
          </p>
        </>
      ) : null}
      {names.length > 0 ? (
        <p className="field-hint" aria-live="polite" aria-atomic="true">
          {selected.length} of {MAX_KEYS} selected.{atLimit ? ' Uncheck a key to choose another.' : ''}
        </p>
      ) : null}
      <div className="diff-key-list">
        {[...pinned, ...page].map((name) => (
          <label key={name} className="diff-key">
            <input
              type="checkbox"
              checked={selected.includes(name)}
              disabled={atLimit && !selected.includes(name)}
              onChange={(e) => {
                if (pinned.includes(name)) search.current?.focus();
                onChange(e.target.checked ? names.filter((n) => n === name || selected.includes(n)) : selected.filter((n) => n !== name));
              }}
            />{' '}
            <span className="mono">{name}</span>
          </label>
        ))}
      </div>
      {matches.length > KEY_PAGE_SIZE ? (
        <div className="button-row">
          <button type="button" className="btn btn-subtle" aria-disabled={start === 0} onClick={() => start > 0 && setStart(start - KEY_PAGE_SIZE)}>
            Previous columns
          </button>
          <button type="button" className="btn btn-subtle" aria-disabled={!hasNext} onClick={() => hasNext && setStart(start + KEY_PAGE_SIZE)}>
            Next columns
          </button>
        </div>
      ) : null}
    </fieldset>
  );
}

function shownNote(total: number, table: PreviewTable): string {
  const rows = total > table.rows.length;
  const columns = table.totalColumns > table.columns.length;
  if (!columns) return rows ? `The first ${count(table.rows.length)} of ${count(total)}, in file order. Downloads hold all of them.` : '';
  const rowNote = rows ? `First ${count(table.rows.length)} of ${count(total)} rows in file order. ` : '';
  return `${rowNote}Showing 1–${count(table.columns.length)} of ${count(table.totalColumns)} columns. Downloads include all differing rows and all columns.`;
}

function PreviewBlock({ table, total, what }: { table: PreviewTable; total: number; what: string }) {
  if (total === 0) return <p className="muted-copy">No {what} rows.</p>;
  return (
    <>
      <p className="muted-copy">{shownNote(total, table)}</p>
      <ResultTable caption={`${what[0]!.toUpperCase()}${what.slice(1)} rows, first ${DIFF_PREVIEW_ROWS}`} columns={table.columns} valueTypes={table.types} rows={table.rows} />
    </>
  );
}

function ChangedTable({ table, total }: { table: PreviewTable; total: number }) {
  if (total === 0) return <p className="muted-copy">No changed rows.</p>;
  return (
    <>
      <p className="muted-copy">
        Each differing value shows left → right. Only columns that differ somewhere are shown. {shownNote(total, table)}
      </p>
      <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Changed rows">
        <table className="studio-table diff-changed-table">
          <caption>Changed rows, first {DIFF_PREVIEW_ROWS}</caption>
          <thead>
            <tr>
              <th scope="col" className="studio-rownum">
                #
              </th>
              {table.columns.map((name, i) => (
                <th key={i} scope="col">
                  <span className="dv-colname">{name}</span>
                  {i < table.keyCount ? <span className="dv-coltype">key</span> : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, r) => (
              <tr key={r}>
                <td className="studio-rownum">{r + 1}</td>
                {table.columns.map((_, c) =>
                  table.changed?.[r]?.[c] ? (
                    <td key={c} className="diff-cell-changed">
                      <span className="diff-before">
                        <ValueText value={table.before?.[r]?.[c]} type={table.beforeTypes?.[c]} />
                      </span>
                      <span aria-hidden="true"> → </span>
                      <span className="visually-hidden"> changed to </span>
                      <span className="diff-after">
                        <ValueText value={row[c]} type={table.types[c]} />
                      </span>
                    </td>
                  ) : (
                    <td key={c}>
                      <ValueText value={row[c]} type={table.types[c]} />
                      {c === 0 && table.totalColumns > table.columns.length && table.changed?.[r]?.every((flag) => !flag) ? (
                        <span className="diff-preview-note">
                          Changed outside the preview. See <code>changed_columns</code> in the download.
                        </span>
                      ) : null}
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
