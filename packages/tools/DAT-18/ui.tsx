/**
 * DAT-18 · Join Checker page: two files, the join keys and the report.
 *
 * - Each file is read only in this browser: DAT-03's checks run first (the CSV/JSON scan in a
 *   worker), then the locked engine imports it as "left" or "right". The engine starts on the
 *   first file, including the bundled example for #sample.
 * - Only the exact #sample fragment starts the example. No file data goes into a URL.
 * - Values are rendered with React text only; never innerHTML.
 */
import { SampleBadge } from '@dataopskit/ui';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { isSampleHash, type QueryEngine } from '@dataopskit/core';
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
import { workerScanner } from '@dataopskit/tool-dat-03/scan-client';
import { DiagnosticList, EngineDownload, ResultTable, useEngineOwner, useEngineProgress, useTwoFileDrop, type EngineFactory as StudioEngineFactory } from '@dataopskit/tool-dat-03/studio';
import {
  CARDINALITY_TEXT,
  checkJoin,
  DEFAULT_OPTIONS,
  extraLeftRows,
  growth,
  leftJoinSummary,
  HYGIENE_CHECKS,
  HYGIENE_LABELS,
  importSide,
  keysText,
  keyText,
  MAX_KEYS,
  ORPHAN_EXAMPLES,
  prepareSide,
  suggestKeyChoices,
  type JoinOptions,
  type JoinReport,
  type KeyChoice,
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
  left: { title: 'Left table', hint: 'The table before JOIN, such as orders.' },
  right: { title: 'Right table', hint: 'The table after JOIN, such as customers.' },
};

const count = (n: number | bigint) => n.toLocaleString('en-US');
const plural = (n: number | bigint, word: string) => `${count(n)} ${word}${n === 1 || n === 1n ? '' : 's'}`;

export function Dat18ToolUi({ createEngine = defaultEngine }: { createEngine?: EngineFactory }) {
  const ids = useId();
  const engineRef = useRef<Promise<Engine> | null>(null);
  const queue = useRef(Promise.resolve());
  const sideSeq = useRef<Record<Side, number>>({ left: 0, right: 0 });
  const sideAbort = useRef<Record<Side, AbortController | null>>({ left: null, right: null });
  const runAbort = useRef<AbortController | null>(null);
  const runSeq = useRef(0);
  const fileInputs = useRef<Record<Side, HTMLInputElement | null>>({ left: null, right: null });

  const [sides, setSides] = useState<Record<Side, SideState>>({ left: EMPTY_SIDE, right: EMPTY_SIDE });
  const sidesRef = useRef(sides);
  sidesRef.current = sides;
  const [options, setOptions] = useState<JoinOptions>(DEFAULT_OPTIONS);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('');
  const { percent: enginePercent, onProgress: onEngineProgress, clear: clearEngineProgress } = useEngineProgress(setStatus);
  const [diagnostics, setDiagnostics] = useState<DataDiagnostic[]>([]);
  const [report, setReport] = useState<JoinReport | null>(null);

  const resultRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const panel = resultRef.current;
    if (!report || !panel) return;
    // Leave focus alone, especially if the user has moved on during the check.
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches('.join-tool [data-check-action]')) return;
    const { top } = panel.getBoundingClientRect();
    // Account for the sticky header and show at least the first few lines, as in SQL Studio.
    if (top >= 72 && top + 160 <= window.innerHeight) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    panel.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
  }, [report]);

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

  /** Imports, releases and checks all change the engine's relations: one at a time. */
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
    setReport(null);
  }, []);

  /** Reads one file into its side. Returns the table, or null when it failed or was superseded. */
  const loadSide = useCallback(
    async (side: Side, input: InputFile, otherBytesHint?: number, replaced = ''): Promise<ImportedTable | null> => {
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

  // A new pair of files starts from the suggested key, unless the chosen keys still fit.
  const pairKey = left && right ? `${left.file.path}|${right.file.path}` : '';
  useEffect(() => {
    if (!left || !right) return;
    setOptions((prev) => {
      const l = new Set(left.columns.map((c) => c.name));
      const r = new Set(right.columns.map((c) => c.name));
      if (prev.keys.length > 0 && prev.keys.every((k) => l.has(k.left) && r.has(k.right))) return prev;
      return { ...prev, keys: suggestKeyChoices(left, right) };
    });
    // left and right follow pairKey.
  }, [pairKey]);

  const runCheck = useCallback(
    async (l: ImportedTable, r: ImportedTable, opts: JoinOptions) => {
      clearResult();
      const id = runSeq.current;
      const controller = new AbortController();
      runAbort.current = controller;
      setRunning(true);
      setDiagnostics([]);
      setStatus('Checking the join…');
      await serial(async () => {
        if (id !== runSeq.current) return;
        const ready = await startEngine();
        // The engine restarts after a cancel: rebuild the two relations if they are gone.
        await ensureInput(ready, l, controller.signal);
        await ensureInput(ready, r, controller.signal);
        const outcome = await checkJoin(ready, l, r, opts, controller.signal);
        if (id !== runSeq.current) return;
        setRunning(false);
        runAbort.current = null;
        if (!outcome.ok) {
          setDiagnostics(outcome.diagnostics);
          setStatus('Nothing was checked.');
          return;
        }
        setReport(outcome.report);
        setDiagnostics(outcome.report.diagnostics);
        setStatus('Join checked. See Result.');
      }).catch((failure: unknown) => {
        if (id !== runSeq.current) return;
        setRunning(false);
        runAbort.current = null;
        setDiagnostics([engineDiagnostic(failure, 'The join check')]);
        setStatus('The check stopped.');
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
    if (sampleRun === runSeq.current && lt && rt) await runCheck(lt, rt, SAMPLE_OPTIONS);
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

  const setOption = (patch: Partial<JoinOptions>) => {
    clearResult();
    setDiagnostics([]);
    setOptions((prev) => ({ ...prev, ...patch }));
  };
  const suggestion = left && right ? suggestKeyChoices(left, right)[0] : undefined;
  const keys = options.keys.length ? options.keys : [{ left: '', right: '' }];
  const missingKey = keys.findIndex((k) => !k.left || !k.right);
  const complete = missingKey === -1;
  const setKey = (i: number, patch: Partial<KeyChoice>) => setOption({ keys: keys.map((k, j) => (j === i ? { ...k, ...patch } : k)) });

  const anyBusy = sides.left.busy || sides.right.busy || running;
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
    <div className="data-studio join-tool" data-phase={running ? 'checking' : report ? 'ready' : 'idle'}>
      <div className={`studio-dropzone${dragTarget === 'zone' ? ' studio-dropzone-active' : ''}`} {...zoneProps}>
        <p className="studio-drop-title">
          <strong>Drop Parquet, CSV or JSON files onto Left or Right</strong> (two files fill Left, then Right), or choose them.
        </p>
        {/* While busy, aria-disabled rather than disabled, which would drop focus from the button just used (#220). */}
        <div className="button-row">
          <button type="button" className="btn" data-check-action onClick={() => !anyBusy && void trySample()} aria-disabled={anyBusy || undefined}>
            Try a sample
          </button>
          {sides.left.name || sides.right.name ? (
            <button type="button" className="btn btn-subtle" onClick={closeAll}>
              Close files and clear results
            </button>
          ) : null}
        </div>
        <div className="join-sides">
          {(['left', 'right'] as const).map((side) => {
            const state = sides[side];
            const labelId = `${ids}-${side}-label`;
            const nextSide = !left ? 'left' : !right ? 'right' : null;
            return (
              <section key={side} className="join-side" aria-labelledby={labelId} data-side={side} {...sideProps(side)}>
                <h2 id={labelId} className="join-side-title">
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
                <p className="join-side-file">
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

      {left && right ? (
        <form
          className="join-options"
          aria-label="Join options"
          onSubmit={(e) => {
            e.preventDefault();
            if (complete && !anyBusy) void runCheck(left, right, options);
          }}
        >
          <fieldset className="join-keys">
            <legend className="field-label">Join keys</legend>
            <p className="field-hint">Each key is a column of the left file equal to a column of the right file: ON left.a = right.b AND …</p>
            {!complete && (keys.length > 1 || suggestion) ? (
              <p className="field-hint" role="status">Choose both columns for key {missingKey + 1} to check the join.</p>
            ) : !suggestion && !complete ? (
              <p className="field-hint">These files have no matching column names. Choose the two columns that represent the same information.</p>
            ) : suggestion && keys[0]?.left === suggestion.left && keys[0]?.right === suggestion.right ? (
              <p className="field-hint">Suggested key: <strong>{suggestion.left}</strong>. Check that it means the same thing in both files.</p>
            ) : null}
            {keys.map((k, i) => (
              <div key={i} className="join-key-row" data-key-row={i}>
                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-l${i}`}>
                    Left column{options.keys.length > 1 ? ` ${i + 1}` : ''}
                  </label>
                  <select id={`${ids}-l${i}`} className="text-input mono" value={k.left} onChange={(e) => setKey(i, { left: e.target.value })}>
                    <option value="" disabled>Choose a column</option>
                    {left.columns.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <span className="join-key-eq" aria-hidden="true">
                  =
                </span>
                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-r${i}`}>
                    Right column{options.keys.length > 1 ? ` ${i + 1}` : ''}
                  </label>
                  <select id={`${ids}-r${i}`} className="text-input mono" value={k.right} onChange={(e) => setKey(i, { right: e.target.value })}>
                    <option value="" disabled>Choose a column</option>
                    {right.columns.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                {options.keys.length > 1 ? (
                  <button type="button" className="btn btn-subtle join-key-remove" onClick={() => setOption({ keys: options.keys.filter((_, j) => j !== i) })}>
                    Remove key {i + 1}
                  </button>
                ) : null}
              </div>
            ))}
            {complete && options.keys.length < MAX_KEYS ? (
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => setOption({ keys: [...options.keys, { left: '', right: '' }] })}
              >
                Add a key column
              </button>
            ) : null}
          </fieldset>
          <fieldset className="join-nulls">
            <legend className="field-label">NULL keys</legend>
            <label>
              <input type="radio" name={nullsName} checked={options.nulls === 'distinct'} onChange={() => setOption({ nulls: 'distinct' })} /> NULL never matches (SQL =)
            </label>
            <label>
              <input type="radio" name={nullsName} checked={options.nulls === 'equal'} onChange={() => setOption({ nulls: 'equal' })} /> NULL matches NULL (IS NOT DISTINCT FROM)
            </label>
          </fieldset>
          <div className="button-row">
            <button type="submit" data-check-action className="btn btn-primary" disabled={!complete} aria-disabled={anyBusy || undefined}>
              {running ? 'Checking…' : 'Check join'}
            </button>
            {running ? (
              <button type="button" className="btn btn-subtle" onClick={clearResult}>
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      ) : null}

      <section ref={resultRef} className="tool-panel result-panel join-result" aria-label="Join check result">
        <h2 className="panel-title">Result</h2>
        {report && <LeftJoinExplanation report={report} left={sides.left.name} right={sides.right.name} />}
        <DiagnosticList diagnostics={diagnostics} />
        {report ? <JoinReportView report={report} /> : <p className="muted-copy">Choose two files and the keys, then select Check join. The join itself never runs.</p>}
      </section>
    </div>
  );
}

function LeftJoinExplanation({ report, left, right }: { report: JoinReport; left: string; right: string }) {
  const top = report.fanout[0];
  const base = report.sides.left.rows;
  return (
    <div className="join-explanation">
      <p><strong>{leftJoinSummary(report.counts.left, base)}</strong></p>
      {top && extraLeftRows(top) > 0n && (
        <>
          <p>
            For <span className="mono">{report.keys.map((k, i) => `${JSON.stringify(k.name)}: ${keyText([top.key[i]!])}`).join(', ')}</span>,{' '}
            {plural(top.left, 'record')} on the left ({left}) {top.left === 1 ? 'matches' : 'each match'} {plural(top.right, 'record')} on the right ({right}).
            {' '}That produces {plural(top.rows, 'row')} for this key, adding {count(extraLeftRows(top))} to the total.
          </p>
          <p>
            If you expected one row per left record, check the repeated keys before summing a left column.
            Each extra match counts that record’s value again.
          </p>
          <h3>How can I fix this?</h3>
          <ul>
            <li>Check whether the join needs another key column.</li>
            <li>If the right file contains several versions, decide which version should match.</li>
            <li>Avoid hiding unexpected matches with <code>DISTINCT</code>. It can also remove valid rows.</li>
          </ul>
        </>
      )}
    </div>
  );
}

function JoinReportView({ report }: { report: JoinReport }) {
  const { counts, sides } = report;
  const kpis: Array<[string, string, bigint, string]> = [
    ['inner', 'INNER JOIN', counts.inner, `${plural(report.matchedKeys, 'matched key')}`],
    ['left', 'LEFT JOIN', counts.left, growth(counts.left, sides.left.rows, 'left')],
    ['right', 'RIGHT JOIN', counts.right, growth(counts.right, sides.right.rows, 'right')],
    ['full', 'FULL OUTER JOIN', counts.full, `${plural(sides.left.orphanRows + sides.right.orphanRows, 'unmatched record')}`],
  ];
  const measures: Array<[string, number, number]> = [
    ['Records', sides.left.rows, sides.right.rows],
    ['Distinct keys', sides.left.distinctKeys, sides.right.distinctKeys],
    ['Most records for one key', sides.left.maxPerKey, sides.right.maxPerKey],
    ['Keys that repeat', sides.left.duplicates.groups, sides.right.duplicates.groups],
    ['Records with a NULL key', sides.left.nullKeyRows, sides.right.nullKeyRows],
    ['Unmatched keys', sides.left.orphanKeys, sides.right.orphanKeys],
    ['Unmatched records', sides.left.orphanRows, sides.right.orphanRows],
  ];
  return (
    <>
      <dl className="kpi-grid join-kpis">
        <div className="kpi-card kpi-card-primary" data-kpi="cardinality">
          <dt className="kpi-label">Cardinality</dt>
          <dd className="kpi-value mono">{report.cardinality}</dd>
          <dd className="kpi-sub">{CARDINALITY_TEXT[report.cardinality]}</dd>
        </div>
        {kpis.map(([key, label, value, sub]) => (
          <div key={key} className="kpi-card" data-kpi={key}>
            <dt className="kpi-label">{label}</dt>
            <dd className="kpi-value">{count(value)}</dd>
            <dd className="kpi-sub">{sub}</dd>
          </div>
        ))}
      </dl>
      <p className="muted-copy">
        Row counts each join type would return, from grouped key counts: the join was not run. Keyed on <span className="mono">{keysText(report.keys)}</span>; NULL{' '}
        {report.options.nulls === 'distinct' ? 'never matches' : 'matches NULL'}.
      </p>
      {report.manyToManyKeys > 0 ? (
        <p className="result-note" data-field="many-to-many">
          {plural(report.manyToManyKeys, 'matched key')} {report.manyToManyKeys === 1 ? 'repeats' : 'repeat'} on both sides, so each copy on the left pairs with each copy on
          the right.
        </p>
      ) : null}

      <h3>Per side</h3>
      <ResultTable caption="Keys per side" columns={['Measure', 'Left', 'Right']} rows={measures.map(([m, l, r]) => [m, count(l), count(r)])} />

      <h3>Repeated keys</h3>
      {report.fanout.length === 0 ? (
        <p className="muted-copy">No matched key repeats on either side: every matched record pairs with exactly one record.</p>
      ) : (
        <>
          <p className="muted-copy">
            Showing {count(report.fanout.length)} of {plural(report.fanoutKeys, 'matched key')} that repeat on either side,
            ranked by extra LEFT JOIN rows.
          </p>
          <ResultTable
            caption="Repeated keys"
            columns={['Key', 'Left records', 'Right records', 'Joined rows', 'Extra LEFT JOIN rows']}
            rows={report.fanout.map((f) => [keyText(f.key), count(f.left), count(f.right), count(f.rows), count(extraLeftRows(f))])}
          />
        </>
      )}

      <h3>Unmatched keys</h3>
      {(['left', 'right'] as const).map((side) => {
        const s = sides[side];
        const title = `${side === 'left' ? 'Left' : 'Right'} keys with no match`;
        if (s.orphanKeys === 0) return <p key={side} className="muted-copy">Every {side} key has a match.</p>;
        return (
          <div key={side}>
            <p className="muted-copy">
              {plural(s.orphanKeys, `${side} key`)} on {plural(s.orphanRows, 'record')}: an INNER JOIN drops them
              {side === 'left' ? '; a LEFT JOIN keeps them with NULLs on the right' : '; a RIGHT JOIN keeps them with NULLs on the left'}.
              {s.orphanKeys > s.orphans.length ? ` The first ${ORPHAN_EXAMPLES}, in file order:` : ''}
            </p>
            <ResultTable caption={title} columns={['Key', 'Records']} rows={s.orphans.map((o) => [keyText(o.key), count(o.count)])} />
          </div>
        );
      })}

      <h3>Key hygiene</h3>
      <HygieneView report={report} />
    </>
  );
}

function HygieneView({ report }: { report: JoinReport }) {
  const rows = HYGIENE_CHECKS.flatMap((check) => {
    const found = report.hygiene.filter((h) => h.check === check);
    if (found.length === 0) return [];
    const of = (side: Side) => {
      const h = found.find((x) => x.side === side);
      return h ? `${plural(h.keys, 'key')} (${plural(h.rows, 'record')})` : '0';
    };
    const ex = found[0]!.examples[0];
    const example = ex ? `${keyText(ex.key)} (${found[0]!.side}) would match ${keyText(ex.other)}` : '';
    return [[HYGIENE_LABELS[check], of('left'), of('right'), example]];
  });
  const typeNotes = report.diagnostics.filter((d) => d.code === 'KEY_TYPE_MISMATCH');
  return (
    <>
      {rows.length === 0 ? (
        <p className="muted-copy">No unmatched key would match after trimming whitespace, ignoring case or dropping leading zeros.</p>
      ) : (
        <>
          <p className="muted-copy">Unmatched keys that would match the other side if keys were compared more loosely, one check at a time.</p>
          <ResultTable caption="Key hygiene" columns={['Check', 'Left unmatched', 'Right unmatched', 'Example']} rows={rows} />
        </>
      )}
      <p className="result-note" data-field="key-types">
        {typeNotes.length === 0
          ? 'Key types: each key has one type on both sides, or two integer types, so numbers and text are never mixed.'
          : `Key types: ${typeNotes.length === 1 ? 'one key is' : `${typeNotes.length} keys are`} matched as text because the two files type ${typeNotes.length === 1 ? 'it' : 'them'} differently. See KEY_TYPE_MISMATCH above.`}
      </p>
    </>
  );
}
