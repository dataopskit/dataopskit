/**
 * ORC-14 UI: settings, scenario presets, an inline SVG timeline (rows down, runs across) and tables
 * with the same data. No inline style attributes (style-src 'self'): colors come from classes.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useFrameWidth } from '@dataopskit/charts';
import { decodeToolHash, encodeToolHash, executeTool, watchSharedLinks, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import {
  CodeBlock,
  DiagnosticText,
  FieldError,
  LabelRow,
  LiveStatus,
  ResultCue,
  RunShortcut,
  StaleNotice,
  useResultCue,
} from '@dataopskit/ui';
import {
  DIALECT_LABELS,
  DIALECTS,
  MAX_MINUTES,
  SCENARIOS,
  stepRun,
  type Comparison,
  type Cursor,
  type Dialect,
  type Mark,
  type Outcome,
  type RowReport,
  type RunReport,
  type Scenario,
  type Simulation,
  type SimulatorInput,
  type SimulatorOptions,
} from './logic.ts';
import { orc14Tool } from './tool.ts';

const RIGHT = 20;
const TOP = 64;
const ROW = 26;
/** Below this the timeline keeps its size and scrolls in its own frame. */
const MIN_WIDTH = 440;
/** Below this (a phone) the row labels drop their times, so the runs get the room. */
const ROOMY_WIDTH = 600;

const OUTCOME_LABELS: Readonly<Record<Outcome, string>> = {
  once: 'Read once',
  again: 'Read again',
  missed: 'Missed',
  replaced: 'Replaced first',
  waiting: 'Not visible yet',
};

type ReadKind = 'new' | 'again' | 'missed';

/** What each kind looks like: a filled dot, a ring or a cross, so color is never the only sign. */
function Glyph({ kind, x, y }: { kind: ReadKind; x: number; y: number }) {
  if (kind === 'new') return <circle className="orc14-new" cx={x} cy={y} r={6} />;
  if (kind === 'again') return <circle className="orc14-again" cx={x} cy={y} r={5} />;
  return <path className="orc14-missed" d={`M ${x - 5} ${y - 5} l 10 10 M ${x + 5} ${y - 5} l -10 10`} />;
}

const shortId = (id: number) => (id > 99_999 ? `…${String(id).slice(-4)}` : String(id));
/** "12-07 10:00" for a time with a date, "10:00" without. */
const shortTime = (text: string) => text.replace(/^\d{4}-(?=\d{2}-\d{2} )/, '');

function runSummary(run: RunReport): string {
  return `Run ${run.index} at ${run.at.text}: ${run.readNew.length} new, ${run.readAgain.length} again, ${run.missed.length} missed`;
}

/**
 * Rows down, time across. Each run is a button (as ORC-02's rows are): click it, or move with the
 * arrow keys, Home and End. One run is a tab stop: the selected one.
 */
function Timeline({ report, selected, onSelect, width }: { report: Simulation; selected: number; onSelect: (index: number) => void; width: number }) {
  const refs = useRef<(SVGGElement | null)[]>([]);
  const titleId = useId();
  const descId = useId();
  const { rows, runs } = report;
  const roomy = width >= ROOMY_WIDTH;
  const left = roomy ? 108 : 72;
  const times = [...rows.flatMap((r) => [r.updatedAt.us, r.visibleAt.us]), ...runs.map((r) => r.at.us)];
  const lo = Math.min(...times);
  const span = Math.max(...times) - lo || 1;
  // Half a label's width on each side, so the first and last run labels stay in the frame.
  const inset = 34;
  const x = (us: number) => left + inset + ((us - lo) / span) * (width - left - RIGHT - inset * 2);
  const clampX = (us: number) => Math.max(left, Math.min(width - RIGHT, x(us)));
  const bottom = TOP + rows.length * ROW + 6;
  const xs = runs.map((r) => x(r.at.us));
  const run = runs[selected]!;
  const reads = (row: RowReport): Array<{ run: number; kind: ReadKind }> => [
    ...row.readBy.map((n, i) => ({ run: n, kind: i === 0 ? ('new' as const) : ('again' as const) })),
    ...(row.missedBy === null ? [] : [{ run: row.missedBy, kind: 'missed' as const }]),
  ];
  // Runs close together would print their labels over each other: the selected one always shows.
  const labelWidth = Math.max(...runs.map((r) => shortTime(r.at.text).length)) * 7.5 + 8;
  const labelled = new Set([selected]);
  for (const i of runs.keys()) if ([...labelled].every((j) => Math.abs(xs[j]! - xs[i]!) >= labelWidth)) labelled.add(i);
  const from = run.from ? clampX(run.from.us) : left;
  return (
    <svg className="orc14-timeline" width={width} height={bottom + 10} viewBox={`0 0 ${width} ${bottom + 10}`} role="group" aria-labelledby={titleId} aria-describedby={descId}>
      {/* A <title> takes one string child, or React renders it empty on the server. */}
      <title id={titleId}>{`Timeline of ${rows.length} rows and ${runs.length} runs`}</title>
      <desc id={descId}>
        Each line is one row version: a bar at updated_at and a dashed line to the moment it becomes visible. Each column is a run, with a filled dot for a row read for the first time, a ring for a row read again and a cross for a row missed. Select a run to show its filter. The tables below have the same data.
      </desc>
      <rect className="orc14-window" x={from} y={TOP - 4} width={Math.max(0, width - RIGHT - from)} height={bottom - TOP + 4} />
      {run.from ? <line className="orc14-from" x1={from} x2={from} y1={TOP - 4} y2={bottom} /> : null}
      {runs.map((r, i) => {
        const half = (j: number, fallback: number) => (xs[j] === undefined ? fallback : Math.min(fallback, Math.abs(xs[j]! - xs[i]!) / 2));
        const x1 = xs[i]! - half(i - 1, 34);
        const x2 = xs[i]! + half(i + 1, 34);
        return (
          <g
            key={r.index}
            ref={(el) => {
              refs.current[i] = el;
            }}
            role="button"
            tabIndex={i === selected ? 0 : -1}
            aria-pressed={i === selected}
            aria-label={runSummary(r)}
            className={`orc14-run${i === selected ? ' is-selected' : ''}`}
            data-run={r.index}
            onClick={() => onSelect(i)}
            onKeyDown={(e: KeyboardEvent<SVGGElement>) => {
              const next = e.key === 'Enter' || e.key === ' ' ? i : stepRun(e.key, i, runs.length);
              if (next === null) return;
              e.preventDefault();
              onSelect(next);
              refs.current[next]?.focus();
            }}
          >
            <rect className="orc14-run-hit" x={x1} y={4} width={x2 - x1} height={bottom - 4} rx={4} />
            <line className="orc14-run-line" x1={xs[i]} x2={xs[i]} y1={TOP - 14} y2={bottom} />
            {labelled.has(i) ? (
              <>
                <text className="orc14-run-label" x={xs[i]} y={24} textAnchor="middle">
                  {`Run ${r.index}`}
                </text>
                <text x={xs[i]} y={41} textAnchor="middle">
                  {shortTime(r.at.text)}
                </text>
              </>
            ) : null}
          </g>
        );
      })}
      <g className="orc14-lanes" aria-hidden="true">
        {rows.map((row, i) => {
          const y = TOP + i * ROW + ROW / 2;
          const dated = row.updatedAt.text.includes('-');
          return (
            <g key={row.index}>
              <text className="orc14-row-label" x={8} y={y + 4}>
                {`Row ${shortId(row.id)}${dated || !roomy || row.id > 99_999 ? '' : `, ${row.updatedAt.text.slice(0, 5)}`}`}
              </text>
              {row.visibleAt.us === row.updatedAt.us ? null : <line className="orc14-delay" x1={x(row.updatedAt.us)} x2={x(row.visibleAt.us)} y1={y} y2={y} />}
              {row.visibleAt.us === row.updatedAt.us ? null : <path className="orc14-visible" d={`M ${x(row.visibleAt.us)} ${y - 5} v 10`} />}
              <rect className="orc14-updated" x={x(row.updatedAt.us) - 1.5} y={y - 9} width={3} height={18} rx={1} />
              {reads(row).map(({ run: n, kind }) => (
                <Glyph key={n} kind={kind} x={xs[n - 1]!} y={y} />
              ))}
            </g>
          );
        })}
      </g>
    </svg>
  );
}

const LEGEND: ReadonlyArray<readonly [ReadKind, string]> = [
  ['new', 'Read for the first time'],
  ['again', 'Read again'],
  ['missed', 'Missed for good'],
];

function Legend() {
  return (
    <ul className="orc14-legend">
      {LEGEND.map(([kind, text]) => (
        <li key={kind}>
          <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true">
            <Glyph kind={kind} x={8} y={8} />
          </svg>
          {text}
        </li>
      ))}
      <li>
        <svg width={30} height={18} viewBox="0 0 30 18" aria-hidden="true">
          <rect className="orc14-updated" x={1} y={0} width={3} height={18} rx={1} />
          <line className="orc14-delay" x1={4} x2={27} y1={9} y2={9} />
          <path className="orc14-visible" d="M 27 4 v 10" />
        </svg>
        updated_at, then visible
      </li>
      <li>
        <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true">
          <rect className="orc14-window" x={0} y={0} width={16} height={16} />
        </svg>
        Let through by the selected run’s filter
      </li>
    </ul>
  );
}

const sample = SCENARIOS[0]!;
const FIELDS = ['rows', 'runs', 'lookbackMinutes', 'lateMinutes'] as const;
type Field = (typeof FIELDS)[number];
/** The field an error is about, so a live run can show it there. */
const fieldOf = (d: Diagnostic): Field => FIELDS.find((f) => f === d.path) ?? 'rows';

/** A minutes box as a number: blank, a fraction or a word becomes NaN, which the schema refuses. */
const toMinutes = (text: string) => (/^\s*\d+\s*$/.test(text) ? Number(text) : NaN);

interface Form {
  rows: string;
  runs: string;
  cursor: Cursor;
  comparison: Comparison;
  lookback: string;
  late: string;
}

const toForm = (input: SimulatorInput, o: SimulatorOptions): Form => ({
  rows: input.rows,
  runs: o.runs,
  cursor: o.cursor,
  comparison: o.comparison,
  lookback: String(o.lookbackMinutes),
  late: String(o.lateMinutes),
});
const toOptions = (f: Form, dialect: Dialect): SimulatorOptions => ({
  runs: f.runs,
  cursor: f.cursor,
  comparison: f.comparison,
  lookbackMinutes: toMinutes(f.lookback),
  lateMinutes: toMinutes(f.late),
  dialect,
});
const liveValues = (f: Form) => [f.rows, f.runs, f.cursor, f.comparison, f.lookback, f.late];

/** The run worth reading first: the first that misses a row, else the first that repeats one. */
function firstOfInterest(runs: readonly RunReport[]): number {
  const missed = runs.findIndex((r) => r.missed.length > 0);
  if (missed >= 0) return missed;
  return Math.max(0, runs.findIndex((r) => r.readAgain.length > 0));
}

export function Orc14ToolUi() {
  const ids = useId();
  const [form, setForm] = useState<Form>(() => toForm(sample.input, sample.options));
  const [dialect, setDialect] = useState<Dialect>(sample.options.dialect);
  const [result, setResult] = useState<ToolResult<Simulation> | null>(null);
  /** The run picked in the timeline or table; null shows the first one of interest. */
  const [picked, setPicked] = useState<number | null>(null);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under their fields while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const [frameRef, frameWidth] = useFrameWidth(ROOMY_WIDTH, MIN_WIDTH);
  const runId = useRef(0);

  // Live results (#6): simulate once typing pauses. Blank rows clear the result.
  const live = useLiveRun(() => {
    if (!form.rows.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
      setPicked(null);
    } else void run(form, 'live');
  }, liveValues(form));

  /** Fills the form from a #state= link and returns true, or returns false when there is none. Never runs. */
  function restoreLink(hash: string): boolean {
    const decoded = decodeToolHash(orc14Tool, hash);
    if (!decoded.ok) {
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    const { input, options } = decoded;
    if (!input && !options) return false;
    live.pause();
    runId.current++;
    setFieldErrors([]);
    setResult(null);
    setPicked(null);
    setForm((current) => ({
      ...(options ? toForm({ rows: current.rows }, options) : current),
      ...(input ? { rows: input.rows } : {}),
    }));
    if (options) setDialect(options.dialect);
    if (input) consent.reset();
    setMessage('Loaded from the link. Nothing ran: select Simulate runs to run it.');
    return true;
  }

  useEffect(() => {
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    const unwatch = watchSharedLinks(restoreLink);
    // No link: show the sample's result, as a manual run so no live run follows.
    if (!restoreLink(location.hash)) void run(toForm(sample.input, sample.options));
    return unwatch;
  }, []);

  /**
   * A manual run (the button, a scenario, Try a sample) replaces the result, errors included. A
   * live run that fails keeps the last valid result and shows the errors under their fields.
   */
  async function run(next: Form, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') {
      live.handled(liveValues(next));
      setPicked(null);
      // Not on a live run: it would wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
    }
    const id = ++runId.current;
    setLinkError('');
    const res = await executeTool(orc14Tool, { rows: next.rows }, toOptions(next, dialect));
    if (id !== runId.current) return;
    if (mode === 'live' && !res.ok) {
      setFieldErrors(res.diagnostics);
      setResult((current) => (current?.ok ? current : null));
      return;
    }
    setFieldErrors([]);
    setResult(res);
  }

  function edit(change: Partial<Form>) {
    setForm({ ...form, ...change });
    setMessage('');
  }

  function apply(scenario: Scenario) {
    const next = toForm(scenario.input, scenario.options);
    replaceFieldText(`${ids}-rows`, next.rows);
    setForm(next);
    consent.reset();
    cue.arm(run(next));
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    cue.arm(run(form));
  }

  /** Clear empties the rows and the result and unticks "Include rows in link"; the settings stay. */
  function clear() {
    replaceFieldText(`${ids}-rows`, '');
    const next = { ...form, rows: '' };
    live.handled(liveValues(next));
    runId.current++;
    setForm(next);
    setFieldErrors([]);
    setResult(null);
    setPicked(null);
    setMessage('');
    setLinkError('');
    consent.reset();
  }

  async function share() {
    const state = encodeToolHash(orc14Tool, { input: { rows: form.rows }, options: toOptions(form, dialect) }, { includeInput: consent.included });
    if (!state.ok) {
      setMessage(state.message);
      return;
    }
    try {
      await navigator.clipboard.writeText(location.origin + location.pathname + state.hash);
      setMessage(state.includesInput ? 'Link copied with the rows.' : 'Link copied without the rows.');
    } catch {
      setMessage('Clipboard unavailable.');
    }
  }

  const errorsFor = (field: Field) => fieldErrors.filter((d) => fieldOf(d) === field);
  /** The props that tie a field to its hint and its live-run errors. */
  const describe = (field: Field, hint = false) => {
    const failed = errorsFor(field).length > 0;
    const by = [hint ? `${ids}-${field}-hint` : '', failed ? `${ids}-${field}-error` : ''].filter(Boolean).join(' ');
    return { 'aria-invalid': failed || undefined, 'aria-describedby': by || undefined };
  };

  const report = result?.ok ? result.output : null;
  const stale = fieldErrors.length > 0 && !!report;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!report && !locked });
  const selected = report ? Math.min(picked ?? firstOfInterest(report.runs), report.runs.length - 1) : 0;
  const current = report?.runs[selected];
  const rowNames = (list: readonly number[]) =>
    list.length && report ? list.map((i) => `${report.rows[i]!.id} (${report.rows[i]!.updatedAt.text})`).join(', ') : 'None';
  const markText = (mark: Mark | null) => (mark ? (report?.cursor === 'updated_at_id' ? `${mark.updatedAt.text}, id ${mark.id}` : mark.updatedAt.text) : 'None');

  return (
    <div className="tool-workbench orc14" data-tool-id="ORC-14">
      <form className="tool-panel" onSubmit={submit} noValidate>
        <div className="orc14-scenarios" role="group" aria-label="Scenarios">
          {SCENARIOS.map((s) => (
            <button key={s.id} type="button" className="btn btn-subtle" onClick={() => apply(s)}>
              {s.label}
            </button>
          ))}
        </div>
        <div className="orc14-form">
          <div className="field-group">
            <LabelRow sample={SCENARIOS.some((s) => s.input.rows === form.rows)}>
              <label className="field-label" htmlFor={`${ids}-rows`}>
                Rows: id, updated_at, visible_at
              </label>
            </LabelRow>
            <textarea
              id={`${ids}-rows`}
              ref={consent.field}
              className="text-input mono orc14-rows"
              rows={11}
              value={form.rows}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => edit({ rows: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  cue.arm(run(form));
                }
              }}
              {...describe('rows', true)}
            />
            <p className="field-hint" id={`${ids}-rows-hint`}>
              visible_at is when a query can see the row: a time, a delay such as <code>+5m</code>, or <code>late</code>. Leave it out if it
              is the same as updated_at. Repeat an id to update the row.
            </p>
            <FieldError id={`${ids}-rows-error`} problems={errorsFor('rows')} />
          </div>
          <div className="orc14-settings">
            <div className="field-group orc14-wide">
              <label className="field-label" htmlFor={`${ids}-runs`}>
                Run times
              </label>
              <input
                id={`${ids}-runs`}
                className="text-input mono"
                value={form.runs}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => edit({ runs: e.target.value })}
                {...describe('runs', true)}
              />
              <p className="field-hint" id={`${ids}-runs-hint`}>
                In order, separated by commas. To use dates, write all times as 2026-12-07 10:00.
              </p>
              <FieldError id={`${ids}-runs-error`} problems={errorsFor('runs')} />
            </div>
            <div className="field-group">
              <label className="field-label" htmlFor={`${ids}-cursor`}>
                Cursor
              </label>
              <select id={`${ids}-cursor`} className="text-input" value={form.cursor} onChange={(e) => edit({ cursor: e.target.value as Cursor })}>
                <option value="updated_at">updated_at</option>
                <option value="updated_at_id">(updated_at, id)</option>
              </select>
            </div>
            <div className="field-group">
              <label className="field-label" htmlFor={`${ids}-comparison`}>
                Comparison
              </label>
              <select id={`${ids}-comparison`} className="text-input" value={form.comparison} onChange={(e) => edit({ comparison: e.target.value as Comparison })}>
                <option value=">">&gt; (after the saved value)</option>
                <option value=">=">&gt;= (at or after it)</option>
              </select>
            </div>
            {(
              [
                ['lookback', 'lookbackMinutes', 'Lookback (minutes)', 'Subtracted from the saved value.'],
                ['late', 'lateMinutes', 'Late rows arrive after (minutes)', 'Delay for rows marked late.'],
              ] as const
            ).map(([key, field, label, hint]) => (
              <div className="field-group" key={key}>
                <label className="field-label" htmlFor={`${ids}-${field}`}>
                  {label}
                </label>
                <input
                  id={`${ids}-${field}`}
                  className="text-input mono"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={MAX_MINUTES}
                  value={form[key]}
                  onChange={(e) => edit({ [key]: e.target.value })}
                  {...describe(field, true)}
                />
                <p className="field-hint" id={`${ids}-${field}-hint`}>
                  {hint}
                </p>
                <FieldError id={`${ids}-${field}-error`} problems={errorsFor(field)} />
              </div>
            ))}
          </div>
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Simulate runs
          </button>
          <button type="button" className="btn" onClick={() => apply(sample)}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={clear}>
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={() => void share()}>
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={`${ids}-share`}>
              <input id={`${ids}-share`} type="checkbox" checked={consent.included} onChange={(e) => consent.set(e.target.checked)} />
              Include rows in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read the rows, including in history or chat logs.'
              : 'Links contain the settings only, run times included. Opening a link never runs it.'}
          </p>
        </div>
      </form>

      <section ref={cue.resultRef} className="tool-panel result-panel" aria-label="Simulated runs" data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}>
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
        </div>
        {linkError && (
          <div className="diagnostic-list" role="alert">
            <p className="diagnostic diagnostic-error">
              <DiagnosticText code="INVALID_HASH" message={linkError} />
            </p>
          </div>
        )}
        {!result && <p className="muted-copy">Enter rows to simulate the runs as you type, or select Simulate runs.</p>}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d, i) => (
              <p key={`${d.code}-${i}`} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        <StaleNotice stale={stale} />
        {report && current ? (
          <div className="orc14-report">
            <p className="orc14-verdict" data-field="verdict">
              {report.verdict}
            </p>
            <dl className="kpi-grid">
              <div className="kpi-card kpi-card-primary">
                <dt className="kpi-label">Missed</dt>
                <dd className="kpi-value" data-field="missed">
                  {report.counts.missed}
                </dd>
                <dd className="kpi-sub">of {report.rows.length} row versions</dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Read again</dt>
                <dd className="kpi-value" data-field="repeatReads">
                  {report.repeatReads}
                </dd>
                <dd className="kpi-sub">repeat reads, all runs</dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Rows read</dt>
                <dd className="kpi-value" data-field="rowsRead">
                  {report.rowsRead}
                </dd>
                <dd className="kpi-sub">repeats included</dd>
              </div>
            </dl>
            {report.notes.map((note) => (
              <p className="result-note" key={note}>
                {note}
              </p>
            ))}

            <h3>Timeline</h3>
            <Legend />
            <div className="orc14-scroll orc14-stage" ref={frameRef} tabIndex={0} role="region" aria-label="Timeline">
              <Timeline report={report} selected={selected} onSelect={setPicked} width={frameWidth} />
            </div>

            <h3>
              Run {current.index} at {current.at.text}
            </h3>
            <dl className="kv-list" data-field="run-detail">
              <div>
                <dt>Filter</dt>
                <dd className="mono">{current.filter}</dd>
              </div>
              <div>
                <dt>Saved value before</dt>
                <dd className="mono">{markText(current.markBefore)}</dd>
              </div>
              <div>
                <dt>Read for the first time</dt>
                <dd>{rowNames(current.readNew)}</dd>
              </div>
              <div>
                <dt>Read again</dt>
                <dd>{rowNames(current.readAgain)}</dd>
              </div>
              <div>
                <dt>Missed</dt>
                <dd>{rowNames(current.missed)}</dd>
              </div>
              <div>
                <dt>Saved value after</dt>
                <dd className="mono">{markText(current.markAfter)}</dd>
              </div>
            </dl>

            <div className="orc14-scroll" tabIndex={0} role="region" aria-label="Run table">
              <table className="orc14-table">
                <caption>Rows read and missed by each run</caption>
                <thead>
                  <tr>
                    <th scope="col">Run</th>
                    <th scope="col">Time</th>
                    <th scope="col">Filter</th>
                    <th scope="col">New</th>
                    <th scope="col">Again</th>
                    <th scope="col">Missed</th>
                  </tr>
                </thead>
                <tbody>
                  {report.runs.map((r, i) => (
                    <tr key={r.index} className={i === selected ? 'orc14-selected' : undefined}>
                      <th scope="row">
                        <button type="button" className="btn btn-subtle" aria-pressed={i === selected} onClick={() => setPicked(i)}>
                          Run {r.index}
                        </button>
                      </th>
                      <td className="mono">{r.at.text}</td>
                      <td className="mono">{r.filter}</td>
                      <td>{r.readNew.length}</td>
                      <td>{r.readAgain.length}</td>
                      <td className={r.missed.length ? 'orc14-bad' : undefined}>{r.missed.length}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h3>Rows</h3>
            <div className="orc14-scroll" tabIndex={0} role="region" aria-label="Row table">
              <table className="orc14-table">
                <caption>What became of each row version</caption>
                <thead>
                  <tr>
                    <th scope="col">id</th>
                    <th scope="col">updated_at</th>
                    <th scope="col">Visible at</th>
                    <th scope="col">Result</th>
                    <th scope="col">Why</th>
                  </tr>
                </thead>
                <tbody>
                  {report.rows.map((r) => (
                    <tr key={r.index} data-outcome={r.outcome}>
                      <th scope="row" className="mono">
                        {r.id}
                      </th>
                      <td className="mono">{r.updatedAt.text}</td>
                      <td className="mono">{r.visibleAt.text}</td>
                      <td className={r.outcome === 'missed' ? 'orc14-bad' : undefined}>{OUTCOME_LABELS[r.outcome]}</td>
                      <td className="orc14-why">{r.explanation}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <h3>WHERE clause</h3>
            <div className="field-group orc14-dialect">
              <label className="field-label" htmlFor={`${ids}-dialect`}>
                SQL dialect
              </label>
              <select id={`${ids}-dialect`} className="text-input" value={dialect} onChange={(e) => setDialect(e.target.value as Dialect)}>
                {DIALECTS.map((d) => (
                  <option key={d} value={d}>
                    {DIALECT_LABELS[d]}
                  </option>
                ))}
              </select>
            </div>
            <CodeBlock className="mono" data-field="where" label="WHERE clause" disabled={locked} text={report.where[dialect]} />
            <p className="field-hint">
              Bind each parameter with its column’s own type. Save the largest value from the rows you read, not the clock time. The first
              run has no saved value, so leave the filter out.
            </p>

            <h3>What this filter still cannot catch</h3>
            <ul className="orc14-notes">
              <li>Hard deletes: a deleted row is no longer there to read. Use soft deletes, change data capture or a periodic key comparison.</li>
              <li>Changes that leave updated_at alone, such as a manual fix or a bulk load that skips the trigger.</li>
              <li>Clock skew between writers: one fast clock moves the saved value ahead of everyone else’s rows.</li>
              <li>Rows that arrive later than the lookback. Pair the load with a regular reconciliation or a full refresh.</li>
            </ul>
          </div>
        ) : null}
        <p className="toast-status" role="status" aria-live="polite">
          {message}
        </p>
      </section>
    </div>
  );
}
