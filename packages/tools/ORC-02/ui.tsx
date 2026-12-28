/**
 * ORC-02 UI: form, scenario presets, an inline SVG timeline and an accessible table.
 * No inline style attributes (style-src 'self'): every color and size comes from classes.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { decodeToolHash, watchSharedLinks, encodeToolHash, sessionStore, takeHandoff, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { DiagnosticText, FieldError, LabelRow, LiveStatus, ResultCue, StaleNotice, useResultCue } from '@dataopskit/ui';
import { trustedWorker } from '@dataopskit/core/trusted-types';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the Trusted
// Types policy (#115), as in ORC-01.
import workerUrl from './worker.ts?worker&url';
import type { ExplainReply, ExplainRequest } from './worker-protocol.ts';
import {
  MAX_RUNS,
  MIN_RUNS,
  SCENARIOS,
  stepRun,
  TIMETABLES,
  TIMETABLE_LABELS,
  type DagRun,
  type ScheduleInput,
  type ScheduleOptions,
  type ScheduleReport,
  type Timetable,
} from './logic.ts';
import { orc02Tool } from './tool.ts';

const W = 1000;
const LEFT = 64;
const RIGHT = 16;
const ROW = 30;
const TOP = 34;

function shortUtc(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}Z`;
}

/**
 * The runs on one time axis. Each row is a button (#140): click it, or move with the arrow keys,
 * Home and End and press Enter or Space, to select that run for the Jinja table below. One row
 * is a tab stop: the selected one.
 */
export function Timeline({
  report,
  nowMs,
  selected = 0,
  onSelect,
}: {
  report: ScheduleReport;
  nowMs: number | null;
  selected?: number;
  onSelect?: (index: number) => void;
}) {
  const rowRefs = useRef<(SVGGElement | null)[]>([]);
  const titleId = useId();
  const descId = useId();
  const { runs } = report;
  const times = runs.flatMap((r) => [r.dataIntervalStart.epochMs, r.runAfter.epochMs]);
  let lo = Math.min(...times);
  let hi = Math.max(...times);
  const showNow = nowMs !== null && nowMs >= lo - (hi - lo) * 0.25 && nowMs <= hi + (hi - lo) * 0.25;
  if (showNow) {
    lo = Math.min(lo, nowMs);
    hi = Math.max(hi, nowMs);
  }
  const pad = Math.max((hi - lo) * 0.04, 60_000);
  lo -= pad;
  hi += pad;
  const x = (ms: number) => LEFT + ((ms - lo) / (hi - lo)) * (W - LEFT - RIGHT);
  const height = TOP + runs.length * ROW + 30;
  const axisY = TOP + runs.length * ROW + 6;
  return (
    <svg
      className="orc02-timeline"
      viewBox={`0 0 ${W} ${height}`}
      role={onSelect ? 'group' : 'img'}
      aria-labelledby={titleId}
      aria-describedby={descId}
    >
      {/* A <title> takes one string child, or React renders it empty on the server. */}
      <title id={titleId}>{`Timeline of ${runs.length} DAG runs`}</title>
      <desc id={descId}>
        Each row is one run: a bar from data_interval_start to data_interval_end, a diamond at logical_date and a circle at run_after, when the run may start. Select a row to show its template values. The table below has the same data.
      </desc>
      <g className="orc02-legend" aria-hidden="true">
        <rect className="orc02-bar" x={LEFT} y={6} width={22} height={10} rx={2} />
        <text x={LEFT + 28} y={15}>data interval</text>
        <path className="orc02-logical" d={`M ${LEFT + 160} 5 l 6 6 l -6 6 l -6 -6 z`} />
        <text x={LEFT + 172} y={15}>logical_date</text>
        <circle className="orc02-trigger" cx={LEFT + 290} cy={11} r={5} />
        <text x={LEFT + 300} y={15}>run_after (starts)</text>
        {showNow ? (
          <>
            <line className="orc02-now" x1={LEFT + 450} x2={LEFT + 450} y1={4} y2={18} />
            <text x={LEFT + 458} y={15}>now</text>
          </>
        ) : null}
      </g>
      {showNow ? <line className="orc02-now" x1={x(nowMs)} x2={x(nowMs)} y1={TOP - 6} y2={axisY} /> : null}
      {runs.map((r, i) => {
        const y = TOP + i * ROW;
        const x1 = x(r.dataIntervalStart.epochMs);
        const x2 = x(r.dataIntervalEnd.epochMs);
        const cls = `orc02-bar${r.dst === 'short' ? ' orc02-bar-short' : r.dst === 'long' ? ' orc02-bar-long' : ''}${r.due ? '' : ' orc02-bar-future'}`;
        const lx = x(r.logicalDate.epochMs);
        const isSelected = i === selected;
        const select = onSelect
          ? {
              ref: (el: SVGGElement | null) => {
                rowRefs.current[i] = el;
              },
              role: 'button',
              tabIndex: isSelected ? 0 : -1,
              'aria-pressed': isSelected,
              'aria-label': `Run ${r.index}: logical_date ${r.logicalDate.utc}, interval ${shortUtc(r.dataIntervalStart.epochMs)} to ${shortUtc(r.dataIntervalEnd.epochMs)}`,
              className: `orc02-run-row${isSelected ? ' is-selected' : ''}`,
              'data-run': r.index,
              onClick: () => onSelect(i),
              onKeyDown: (e: KeyboardEvent<SVGGElement>) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect(i);
                  return;
                }
                const next = stepRun(e.key, i, runs.length);
                if (next === null) return;
                e.preventDefault();
                onSelect(next);
                rowRefs.current[next]?.focus();
              },
            }
          : {};
        return (
          <g key={r.index} {...select}>
            {onSelect ? <rect className="orc02-row-hit" x={0} y={y} width={W} height={ROW} rx={4} /> : null}
            <text className="orc02-row-label" x={4} y={y + 15}>
              Run {r.index}
            </text>
            {x2 - x1 >= 1 ? <rect className={cls} x={x1} y={y + 5} width={x2 - x1} height={12} rx={2} /> : <line className="orc02-zero" x1={x1} x2={x1} y1={y + 2} y2={y + 20} />}
            <path className="orc02-logical" d={`M ${lx} ${y + 4} l 7 7 l -7 7 l -7 -7 z`} />
            <circle className="orc02-trigger" cx={x(r.runAfter.epochMs)} cy={y + 11} r={6} />
            {r.dst ? (
              <text className="orc02-dst" x={Math.min(x2 + 10, W - RIGHT - 40)} y={y + 15}>
                {r.intervalHours} h
              </text>
            ) : null}
          </g>
        );
      })}
      <line className="orc02-axis" x1={LEFT} x2={W - RIGHT} y1={axisY} y2={axisY} />
      <text className="orc02-axis-label" x={LEFT} y={axisY + 18}>
        {shortUtc(lo + pad)}
      </text>
      <text className="orc02-axis-label" x={W - RIGHT} y={axisY + 18} textAnchor="end">
        {shortUtc(hi - pad)}
      </text>
    </svg>
  );
}

function Templates({ run }: { run: DagRun }) {
  const rows: Array<[string, string]> = [
    ['{{ ds }}', run.templates.ds],
    ['{{ ds_nodash }}', run.templates.ds_nodash],
    ['{{ ts }}', run.templates.ts],
    ['{{ logical_date }}', run.templates.logical_date],
    ['{{ data_interval_start }}', run.templates.data_interval_start],
    ['{{ data_interval_end }}', run.templates.data_interval_end],
  ];
  return (
    <table className="orc02-table orc02-templates">
      <caption>Template values for run {run.index}</caption>
      <thead>
        <tr>
          <th scope="col">Template</th>
          <th scope="col">Renders as</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <th scope="row" className="mono">
              {k}
            </th>
            <td className="mono">{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Stamp({ s }: { s: DagRun['logicalDate'] }) {
  return (
    <>
      <time className="mono" dateTime={s.utc}>
        {s.utc}
      </time>
      {s.local.endsWith('+00:00') && s.utc.endsWith('Z') && s.local.slice(0, 19) === s.utc.slice(0, 19) ? null : (
        <span className="mono orc02-local">{s.local}</span>
      )}
    </>
  );
}

const sample = SCENARIOS[0]!;

type Field = 'schedule' | 'start' | 'tz' | 'now' | 'runs';

/** The field an error is about, so a live run can show it under that field (#6). */
function fieldOf(d: Diagnostic): Field {
  if (d.code === 'INVALID_TIMEZONE') return 'tz';
  if (d.code === 'INVALID_RUNS' || d.path === 'runs') return 'runs';
  if (d.code === 'INVALID_INSTANT') return d.message.startsWith('Now') ? 'now' : 'start';
  if (d.code === 'OUT_OF_RANGE') return 'start';
  return 'schedule';
}

/** The runs box as a number for a run: a fraction or blank becomes NaN, which the schema refuses. */
function withRuns(options: ScheduleOptions, runsText: string): ScheduleOptions {
  const runs = Number(runsText);
  return { ...options, runs: Number.isInteger(runs) ? runs : NaN };
}

export function Orc02ToolUi() {
  const [input, setInput] = useState<ScheduleInput>(sample.input);
  const [options, setOptions] = useState<ScheduleOptions>(sample.options);
  const [runsText, setRunsText] = useState(String(sample.options.runs));
  const [result, setResult] = useState<ToolResult<ScheduleReport> | null>(null);
  const [shown, setShown] = useState<{ input: ScheduleInput; options: ScheduleOptions }>({ input: sample.input, options: sample.options });
  const [selected, setSelected] = useState(0);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  const [busy, setBusy] = useState(false);
  const worker = useRef<Worker | null>(null);
  const latest = useRef(0);
  const ids = useId();
  /** Errors from a live run, shown under their fields while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  /** A live run is in the worker: the runs shown are about to be replaced. */
  const [updating, setUpdating] = useState(false);
  const liveValues = (i: ScheduleInput, o: ScheduleOptions, runs: string) => [i.schedule, i.startDate, o.timetable, o.timezone, o.now, runs, o.catchup];
  // Live results (#6): explain in the worker once typing pauses. A blank schedule clears the
  // result.
  const live = useLiveRun(() => {
    if (!input.schedule.trim()) {
      stop();
      setFieldErrors([]);
      setResult(null);
    } else explain(input, withRuns(options, runsText), 'live');
  }, liveValues(input, options, runsText));
  const errorsFor = (field: Field) => fieldErrors.filter((d) => fieldOf(d) === field);
  /** The props that tie a field to its live-run errors. */
  const describe = (field: Field) =>
    errorsFor(field).length > 0 ? { 'aria-invalid': true, 'aria-describedby': `${ids}-${field}-error` } : {};
  /** Fills the form without a live run: a link or a handoff waits for one explicit run (D-012, #6). */
  function holdForExplicitRun() {
    live.pause();
    stop();
    setFieldErrors([]);
  }

  // A dense schedule takes over a second, so explainSchedule runs in a worker (#146). A newer
  // request, an edit or leaving the page stops the one in flight.
  function stop() {
    latest.current += 1;
    worker.current?.terminate();
    worker.current = null;
    setBusy(false);
    setUpdating(false);
  }

  useEffect(() => () => worker.current?.terminate(), []);

  /** Fills the form from a #state= link and returns true, or returns false when there is none. Never runs. */
  function restoreLink(hash: string, onValid?: () => void): boolean {
    const restored = decodeToolHash(orc02Tool, hash);
    // A link that can't be read changes nothing and says so in an alert; `onValid` runs only once
    // the link has been read.
    if (!restored.ok) {
      setLinkError(`${restored.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    onValid?.();
    if (!restored.input && !restored.options) return false;
    holdForExplicitRun();
    if (restored.input) {
      setInput(restored.input);
      consent.reset();
    }
    if (restored.options) {
      setOptions(restored.options);
      setRunsText(String(restored.options.runs));
    }
    setResult(null);
    setMessage('Settings loaded from the link. Click Explain runs to see them.');
    return true;
  }

  useEffect(() => {
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    const unwatch = watchSharedLinks((hash) => {
      restoreLink(hash, stop);
    });
    // A shared link fills the form but never runs on its own. So does a value sent from another
    // tool (#128), which is read once and deleted; the link wins over it.
    const handoff = takeHandoff(sessionStore(), orc02Tool);
    if (restoreLink(location.hash)) return unwatch;
    if (!handoff.ok) {
      setMessage(`${handoff.message} (${handoff.code})`);
    } else if (handoff.handoff) {
      holdForExplicitRun();
      setInput(handoff.handoff.input);
      setOptions(handoff.handoff.options);
      setRunsText(String(handoff.handoff.options.runs));
      setResult(null);
      setMessage(`Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Click Explain runs to see them.`);
    }
    return unwatch;
  }, []);

  /** An edit stops a run in flight and keeps the result until the live run replaces it (#6). */
  function edit(change: () => void) {
    change();
    if (worker.current) stop();
    setMessage('');
  }

  /**
   * A manual run (the button, a scenario, Try a sample) clears the runs and offers Cancel. A live
   * run keeps them on screen, marked as updating, and a live run that fails keeps the last valid
   * runs and shows the errors under their fields (#6).
   */
  function explain(nextInput: ScheduleInput, nextOptions: ScheduleOptions, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') live.handled(liveValues(nextInput, nextOptions, String(nextOptions.runs)));
    stop();
    setLinkError('');
    const id = latest.current;
    if (mode === 'manual') {
      cue.arm();
      setResult(null);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
      setBusy(true);
    } else setUpdating(true);
    let active: Worker;
    try {
      active = trustedWorker(workerUrl, { type: 'module' });
    } catch {
      setBusy(false);
      setUpdating(false);
      setMessage('Could not start the local worker. Reload and try again.');
      return;
    }
    worker.current = active;
    active.onmessage = (event: MessageEvent<ExplainReply>) => {
      if (event.data.id !== id || latest.current !== id) return;
      stop();
      if (mode === 'live' && !event.data.result.ok) {
        setFieldErrors(event.data.result.diagnostics);
        setResult((current) => (current?.ok ? current : null));
        return;
      }
      setFieldErrors([]);
      setResult(event.data.result);
      setShown({ input: nextInput, options: nextOptions });
      setSelected(0);
    };
    active.onerror = () => {
      if (latest.current !== id) return;
      stop();
      setMessage('Could not start the local worker. Reload and try again.');
    };
    const request: ExplainRequest = { id, input: nextInput, options: nextOptions };
    active.postMessage(request);
  }

  function applyScenario(scenario: typeof sample) {
    setInput(scenario.input);
    consent.reset();
    setOptions(scenario.options);
    setRunsText(String(scenario.options.runs));
    explain(scenario.input, scenario.options);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const next = withRuns(options, runsText);
    setOptions(next);
    explain(input, next);
  }

  /** Clear empties the schedule and the result and unticks "Include … in link"; the settings stay. */
  function clear() {
    const next = { ...input, schedule: '' };
    live.handled(liveValues(next, options, runsText));
    stop();
    setFieldErrors([]);
    setResult(null);
    setInput(next);
    setSelected(0);
    setMessage('');
    setLinkError('');
    consent.reset();
  }

  async function copyLink() {
    const runs = Number(runsText);
    const state = encodeToolHash(orc02Tool, { input, options: { ...options, runs: Number.isInteger(runs) ? runs : options.runs } }, { includeInput: consent.included });
    if (!state.ok) {
      setMessage(state.message);
      return;
    }
    try {
      await navigator.clipboard.writeText(location.origin + location.pathname + state.hash);
      setMessage('Link copied.');
    } catch {
      setMessage('Clipboard unavailable.');
    }
  }

  const report = result?.ok ? result.output : null;
  const run = report?.runs[Math.min(selected, report.runs.length - 1)];
  const nowMs = (() => {
    const t = Date.parse(shown.options.now);
    return Number.isNaN(t) ? null : t;
  })();

  // A kept result is marked while a change waits to run or the input has errors (#6, #81).
  const pendingRun = live.pending || updating;
  const stale = fieldErrors.length > 0 && !!result?.ok;
  const cue = useResultCue({ ready: !!result?.ok && !pendingRun && !stale, busy });
  return (
    <div className="tool-workbench orc02" data-tool-id="ORC-02">
      <form onSubmit={submit} className="tool-panel">
        <div className="orc02-scenarios" role="group" aria-label="Scenarios">
          {SCENARIOS.map((s) => (
            <button
              key={s.id}
              type="button"
              className="btn btn-subtle"
              onClick={() => applyScenario(s)}
            >
              {s.label}
            </button>
          ))}
        </div>
        <div className="orc02-form">
          <div className="field-group">
            <LabelRow sample={SCENARIOS.some((s) => s.input.schedule === input.schedule && s.input.startDate === input.startDate)}>
              <label className="field-label" htmlFor={`${ids}-schedule`}>
                Schedule (cron or preset)
              </label>
            </LabelRow>
            <input
              id={`${ids}-schedule`}
              ref={consent.field}
              className="text-input mono"
              value={input.schedule}
              maxLength={256}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => edit(() => setInput({ ...input, schedule: e.target.value }))}
              {...describe('schedule')}
            />
            <FieldError id={`${ids}-schedule-error`} problems={errorsFor('schedule')} />
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-timetable`}>
              Timetable
            </label>
            <select
              id={`${ids}-timetable`}
              className="text-input"
              value={options.timetable}
              onChange={(e) => edit(() => setOptions({ ...options, timetable: e.target.value as Timetable }))}
            >
              {TIMETABLES.map((t) => (
                <option key={t} value={t}>
                  {TIMETABLE_LABELS[t]}
                </option>
              ))}
            </select>
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-start`}>
              start_date (ISO instant with offset)
            </label>
            <input
              id={`${ids}-start`}
              ref={consent.field}
              className="text-input mono"
              value={input.startDate}
              maxLength={80}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => edit(() => setInput({ ...input, startDate: e.target.value }))}
              {...describe('start')}
            />
            <FieldError id={`${ids}-start-error`} problems={errorsFor('start')} />
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-tz`}>
              DAG time zone (IANA)
            </label>
            <input
              id={`${ids}-tz`}
              className="text-input"
              value={options.timezone}
              maxLength={128}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => edit(() => setOptions({ ...options, timezone: e.target.value }))}
              {...describe('tz')}
            />
            <FieldError id={`${ids}-tz-error`} problems={errorsFor('tz')} />
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-now`}>
              Now (when the DAG is first scheduled)
            </label>
            <input
              id={`${ids}-now`}
              className="text-input mono"
              value={options.now}
              maxLength={80}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => edit(() => setOptions({ ...options, now: e.target.value }))}
              {...describe('now')}
            />
            <FieldError id={`${ids}-now-error`} problems={errorsFor('now')} />
            <button
              type="button"
              className="btn btn-subtle orc02-inline-btn"
              onClick={() => edit(() => setOptions({ ...options, now: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }))}
            >
              Use the current time
            </button>
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-runs`}>
              Runs to preview ({MIN_RUNS}–{MAX_RUNS})
            </label>
            <input
              id={`${ids}-runs`}
              className="text-input mono orc02-runs"
              type="number"
              inputMode="numeric"
              min={MIN_RUNS}
              max={MAX_RUNS}
              value={runsText}
              onChange={(e) => edit(() => setRunsText(e.target.value))}
              {...describe('runs')}
            />
            <FieldError id={`${ids}-runs-error`} problems={errorsFor('runs')} />
          </div>
          <label className="checkbox-row">
            <input type="checkbox" checked={options.catchup} onChange={(e) => edit(() => setOptions({ ...options, catchup: e.target.checked }))} /> catchup
          </label>
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary" aria-describedby={busy ? `${ids}-busy` : undefined}>
            Explain runs
          </button>
          <button type="button" className="btn" onClick={() => applyScenario(sample)}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={clear}>
            Clear
          </button>
          {busy ? (
            <button type="button" className="btn" onClick={stop}>
              Cancel
            </button>
          ) : null}
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={() => void copyLink()}>
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={`${ids}-share`}>
              <input id={`${ids}-share`} type="checkbox" checked={consent.included} onChange={(e) => consent.set(e.target.checked)} />
              Include schedule and start_date in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read the schedule and start_date, including in history or chat logs.'
              : 'Links contain the timetable, time zone, now, runs and catchup only. Opening a link fills the form; it never runs.'}
          </p>
        </div>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel orc02-result"
        aria-label="DAG runs"
        data-live={pendingRun ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={pendingRun} stale={stale} />
        </div>
        {linkError && (
          <div className="diagnostic-list" role="alert">
            <p className="diagnostic diagnostic-error">
              <DiagnosticText code="INVALID_HASH" message={linkError} />
            </p>
          </div>
        )}
        {!result && !busy && (
          <p className="muted-copy">
            Enter a schedule to see its DAG runs as you type, or select Explain runs. The scenarios above show the
            usual traps.
          </p>
        )}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p key={d.code} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        <StaleNotice stale={stale} />
        {report && run ? (
          <div className="orc02-report">
            {result?.ok && result.diagnostics.length > 0 && (
              <div className="diagnostic-list">
                {result.diagnostics.map((d) => (
                  <p key={d.code} className={`diagnostic diagnostic-${d.level}`}>
                    <DiagnosticText code={d.code} message={d.message} level={d.level} />
                  </p>
                ))}
              </div>
            )}
            <h3 data-field="summary">
              {report.runs.length} {report.runs.length === 1 ? 'run' : 'runs'} of <code>{report.expression}</code> in {report.timezone}
            </h3>
            <p>{report.firstRun}</p>
            <div className="orc02-timeline-wrap" tabIndex={0} role="region" aria-label="Timeline">
              <Timeline report={report} nowMs={nowMs} selected={Math.min(selected, report.runs.length - 1)} onSelect={setSelected} />
            </div>
            <div className="orc02-table-wrap" tabIndex={0} role="region" aria-label="DAG run table">
              <table className="orc02-table">
                <caption>
                  {TIMETABLE_LABELS[report.timetable]}, catchup {shown.options.catchup ? 'on' : 'off'}, now {shown.options.now}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Run</th>
                    <th scope="col">logical_date</th>
                    <th scope="col">data_interval_start</th>
                    <th scope="col">data_interval_end</th>
                    <th scope="col">Starts (run_after)</th>
                    <th scope="col">Interval</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {report.runs.map((r, i) => (
                    <tr key={r.index} className={i === selected ? 'orc02-selected' : undefined}>
                      <th scope="row">
                        <button type="button" className="btn btn-subtle orc02-run-btn" aria-pressed={i === selected} onClick={() => setSelected(i)}>
                          Run {r.index}
                        </button>
                      </th>
                      <td>
                        <Stamp s={r.logicalDate} />
                      </td>
                      <td>
                        <Stamp s={r.dataIntervalStart} />
                      </td>
                      <td>
                        <Stamp s={r.dataIntervalEnd} />
                      </td>
                      <td>
                        <Stamp s={r.runAfter} />
                      </td>
                      <td className={r.dst ? 'orc02-dst-cell' : undefined}>
                        {r.intervalHours} h{r.dst ? (r.dst === 'short' ? ' (DST: clocks forward)' : ' (DST: clocks back)') : ''}
                      </td>
                      <td>{r.due ? 'Due by now' : 'Future'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3>Run {run.index}</h3>
            <p className="mono orc02-runid">{run.runId}</p>
            <p>{run.explanation}</p>
            <Templates run={run} />
            <ul className="orc02-notes">
              {report.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <p className="toast-status" role="status" aria-live="polite" id={`${ids}-busy`} aria-busy={busy}>
          {busy ? 'Working out the runs…' : message}
        </p>
      </section>
    </div>
  );
}
