import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  decodeToolHash,
  watchSharedLinks,
  encodeToolHash,
  sendHandoff,
  sessionStore,
  takeHandoff,
  type Diagnostic,
  type ToolResult,
} from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { DiagnosticText, FieldError, LabelRow, LiveStatus, ResultCue, StaleNotice, useResultCue } from '@dataopskit/ui';
import { ChartFrame } from '@dataopskit/charts';
import {
  heatLevel,
  PROFILE_LABELS,
  type Cadence,
  type CronOptions,
  type CronReport,
  type Profile,
} from './logic.ts';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { orc01Tool } from './tool.ts';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the
// Trusted Types policy (#115), so the literal new Worker(new URL(…)) pattern can't be used.
import workerUrl from './worker.ts?worker&url';
import { startPreview } from './preview.ts';

const examples: Record<Profile, string> = {
  unix: '0 9 * * MON-FRI',
  quartz: '0 0 9 ? * MON-FRI',
  airflow: '0 9 * * MON-FRI',
  snowflake: '0 9 * * MON-FRI',
};
function liveOptions(profile: Profile): CronOptions {
  return {
    profile,
    after: new Date().toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  };
}

/** Unix and Airflow cron expressions can go on to the Airflow explainer (#128). Its schedule is at most 256 characters. */
const AIRFLOW_EXPLAINER = { id: 'ORC-02', slug: 'airflow-logical-date-explainer' };
const canExplainInAirflow = (profile: Profile, expression: string) =>
  (profile === 'unix' || profile === 'airflow') && expression.trim().length > 0 && expression.length <= 256;

type Field = 'expression' | 'timezone' | 'after';

/** The field an error is about, so a live run can show it under that field (#6). */
function fieldOf(d: Diagnostic): Field {
  if (d.code === 'INVALID_TIMEZONE' || d.code === 'AIRFLOW_TIMEZONE_LIMIT') return 'timezone';
  if (d.code === 'INVALID_START') return 'after';
  return 'expression';
}

const CELL = 14;
const LABEL_W = 34;
const HEAT_BANDS = ['0', '1', '2–5', '6–15', '16+'];
const hh = (h: number) => String(h).padStart(2, '0');

/**
 * Seven local days × 24 hours of runs (#140). Each cell's shade is a heat band; a dashed red
 * outline marks an hour DST skips, a solid amber one an hour it repeats. Hover or arrow keys read
 * day, hour and the exact count.
 */
function CadenceGrid({ cadence, timezone }: { cadence: Cadence; timezone: string }) {
  const width = LABEL_W + 24 * CELL;
  const height = 7 * CELL + 16;
  const cells = cadence.days.flatMap((d, row) => d.hours.map((count, hour) => ({ d, row, hour, count, dst: d.dst[hour] ?? null })));
  const items = cells.map(
    (c) =>
      `${c.d.weekday} ${c.d.date}, ${hh(c.hour)}:00–${hh(c.hour)}:59: ${c.count.toLocaleString('en-US')} ${c.count === 1 ? 'run' : 'runs'}` +
      (c.dst === 'skipped' ? '. DST skips some or all of this hour.' : c.dst === 'repeated' ? '. DST repeats this hour.' : '.'),
  );
  const dstHours = cells.filter((c) => c.dst);
  return (
    <div className="orc01-cadence" data-field="cadence">
      <h3>Weekly cadence</h3>
      <p className="field-hint">
        Runs per hour over the 7 days from {cadence.days[0]?.date} in {timezone}: {cadence.total.toLocaleString('en-US')} in all, at most{' '}
        {cadence.peak.toLocaleString('en-US')} in one hour.
      </p>
      <ChartFrame
        title={`Runs per hour, ${cadence.days[0]?.date} to ${cadence.days[6]?.date}`}
        desc="Rows are days and columns are hours 00 to 23; darker cells run more often."
        width={width}
        height={height}
        items={items}
        grid
      >
        {(active, set) => (
          <>
            {cadence.days.map((d, row) => (
              <text key={d.date} className="dok-viz-tick" x={0} y={row * CELL + CELL - 3}>
                {d.weekday}
              </text>
            ))}
            {[0, 6, 12, 18, 23].map((h) => (
              <text key={h} className="dok-viz-tick" x={LABEL_W + h * CELL + CELL / 2} y={height - 3} textAnchor="middle">
                {hh(h)}
              </text>
            ))}
            {cells.map((c, i) => (
              <rect
                key={`${c.row}-${c.hour}`}
                className={`orc01-heat orc01-heat-${heatLevel(c.count)}${c.dst ? ` orc01-dst-${c.dst}` : ''}${active === i ? ' dok-viz-active' : ''}`}
                x={LABEL_W + c.hour * CELL + 1}
                y={c.row * CELL + 1}
                width={CELL - 2}
                height={CELL - 2}
                rx={2}
                onPointerEnter={() => set(i)}
              />
            ))}
          </>
        )}
      </ChartFrame>
      <ul className="orc01-heat-legend" aria-label="Runs per hour">
        {HEAT_BANDS.map((b, i) => (
          <li key={b}>
            <span className={`orc01-swatch orc01-heat-${i}`} aria-hidden="true" />
            {b}
          </li>
        ))}
        {dstHours.some((c) => c.dst === 'skipped') && (
          <li>
            <span className="orc01-swatch orc01-dst-skipped" aria-hidden="true" />
            DST skips
          </li>
        )}
        {dstHours.some((c) => c.dst === 'repeated') && (
          <li>
            <span className="orc01-swatch orc01-dst-repeated" aria-hidden="true" />
            DST repeats
          </li>
        )}
      </ul>
    </div>
  );
}

export function Orc01ToolUi() {
  const [expression, setExpression] = useState(
    orc01Tool.sample.input.expression,
  );
  const [options, setOptions] = useState<CronOptions>(orc01Tool.sample.options);
  const [result, setResult] = useState<ToolResult<CronReport> | null>(null);
  const [shown, setShown] = useState<{ expression: string; options: CronOptions }>({
    expression: orc01Tool.sample.input.expression,
    options: orc01Tool.sample.options,
  });
  const [busy, setBusy] = useState(false);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  const worker = useRef<Worker | null>(null);
  const ids = useId();
  /** Errors from a live run, shown under their fields while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  /** A live run is in the worker: the result shown is about to be replaced. */
  const [updating, setUpdating] = useState(false);
  // Live results (#6): preview in the worker once typing pauses. A blank expression
  // clears the result.
  const live = useLiveRun(() => {
    if (!expression.trim()) {
      cancel();
      setFieldErrors([]);
      setResult(null);
    } else run(expression, options, 'live');
  }, [expression, options.profile, options.timezone, options.after]);
  const errorsFor = (field: Field) => fieldErrors.filter((d) => fieldOf(d) === field);
  /** The props that tie a field to its live-run errors. */
  const describe = (field: Field) =>
    errorsFor(field).length > 0 ? { 'aria-invalid': true, 'aria-describedby': `${ids}-${field}-error` } : {};
  /**
   * Fills the form from a #state= link, or the sample's options when there is none. Never runs.
   * A link that can't be read changes nothing and says so in an alert; `onValid` runs only once
   * the link has been read, so nothing announces "Loaded" before then.
   */
  function restoreLink(hash: string, onValid?: () => void, mount = false) {
    const restored = decodeToolHash(orc01Tool, hash);
    if (!restored.ok) {
      setLinkError(`${restored.message} Nothing was loaded from it, and nothing ran.`);
      if (mount) settle(expression, liveOptions(orc01Tool.sample.options.profile));
      return;
    }
    setLinkError('');
    onValid?.();
    if (!restored.input && !restored.options) {
      // No link: start from now in the browser's timezone, without a live run.
      settle(expression, liveOptions(orc01Tool.sample.options.profile));
      return;
    }
    // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
    live.pause();
    cancel();
    setFieldErrors([]);
    if (restored.input) {
      setExpression(restored.input.expression);
      consent.reset();
    }
    setOptions(restored.options ?? liveOptions(orc01Tool.sample.options.profile));
  }
  /** Sets the options without counting it as an edit, so no live run follows. */
  function settle(nextExpression: string, nextOptions: CronOptions) {
    live.handled([nextExpression, nextOptions.profile, nextOptions.timezone, nextOptions.after]);
    setOptions(nextOptions);
  }
  useEffect(() => {
    // A value pasted on the home page (#7) is read once and deleted; a #state= link wins over it.
    const handoff = takeHandoff(sessionStore(), orc01Tool);
    const link = decodeToolHash(orc01Tool, location.hash);
    restoreLink(location.hash, undefined, true);
    if (link.ok && !link.input && !link.options) {
      if (!handoff.ok) setMessage(`${handoff.message} Nothing ran. (${handoff.code})`);
      else if (handoff.handoff) {
        // Fill the form without a live run: a hand-off waits for one explicit run, as a link does (#6).
        live.pause();
        setExpression(handoff.handoff.input.expression);
        // The sent profile, from now in this browser's timezone, as the form starts without a link.
        setOptions(liveOptions(handoff.handoff.options.profile));
        setMessage(`Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Select Explain and preview to run it.`);
      } else {
        // The page's own example, not something sent here, so it's explained at once.
        const start = liveOptions(orc01Tool.sample.options.profile);
        settle(expression, start);
        run(expression, start, 'live');
      }
    }
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    const unwatch = watchSharedLinks((hash) => {
      restoreLink(hash, () => {
        cancel();
        setResult(null);
        setMessage('Loaded the new link. Nothing ran: run it when you are ready.');
      });
    });
    return () => {
      unwatch();
      worker.current?.terminate();
    };
  }, []);
  function cancel() {
    worker.current?.terminate();
    worker.current = null;
    setBusy(false);
    setUpdating(false);
  }
  /**
   * A manual run (the button, Try a sample) clears the result, shows "Calculating locally…" and
   * offers Cancel. A live run keeps the result on screen, marked as updating, and a live run that
   * fails keeps the last valid result and shows the errors under their fields (#6).
   */
  function run(expression: string, options: CronOptions, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') live.handled([expression, options.profile, options.timezone, options.after]);
    cancel();
    setLinkError('');
    if (mode === 'manual') {
      cue.arm();
      setResult(null);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
      setBusy(true);
    } else setUpdating(true);
    // A worker that cannot be created (or fails to load) clears the busy state and says so,
    // rather than leaving the button disabled with "Calculating locally…" (#5).
    worker.current = startPreview<ToolResult<CronReport>, Worker>(
      () => trustedWorker(workerUrl, { type: 'module' }),
      { input: { expression }, options },
      {
        onResult(value, active) {
          if (worker.current !== active) return;
          if (mode === 'live' && !value.ok) {
            setFieldErrors(value.diagnostics);
            setResult((current) => (current?.ok ? current : null));
          } else {
            setFieldErrors([]);
            setResult(value);
            if (value.ok) setShown({ expression, options });
          }
          cancel();
        },
        onFail(active) {
          if (active && worker.current !== active) return;
          setMessage(
            'Could not start the local preview worker. Reload and try again.',
          );
          cancel();
        },
      },
    );
  }
  async function copyLink() {
    const state = encodeToolHash(
      orc01Tool,
      { input: { expression }, options },
      { includeInput: consent.included },
    );
    if (!state.ok) {
      setMessage(state.message);
      return;
    }
    try {
      await navigator.clipboard.writeText(
        location.origin + location.pathname + state.hash,
      );
      setMessage('Link copied.');
    } catch {
      setMessage('Clipboard unavailable.');
    }
  }
  function sendToAirflow() {
    const sent = sendHandoff(sessionStore(), orc01Tool.id, AIRFLOW_EXPLAINER, {
      input: { schedule: expression.trim() },
      options: { timezone: options.timezone || 'UTC' },
      what: `the cron expression from ${orc01Tool.name}`,
    });
    if (sent.ok) location.assign(sent.href);
    else setMessage(sent.message);
  }
  // A kept result is marked while a change waits to run or the expression has errors (#6, #81).
  const pendingRun = live.pending || updating;
  const stale = fieldErrors.length > 0 && !!result?.ok;
  const cue = useResultCue({ ready: !!result?.ok && !pendingRun && !stale, busy });

  return (
    <div className="tool-workbench orc01" data-tool-id="ORC-01">
      <form
        className="tool-panel"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (!busy) run(expression, options);
        }}
      >
        <div className="field-group">
          <label className="field-label" htmlFor={`${ids}-profile`}>
            Scheduler profile
          </label>
          <select
            className="text-input"
            id={`${ids}-profile`}
            value={options.profile}
            onChange={(e) => {
              cancel();
              setOptions({ ...options, profile: e.target.value as Profile });
              setMessage('');
            }}
          >
            {Object.entries(PROFILE_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="field-group">
          <LabelRow sample={expression === examples[options.profile]}>
            <label className="field-label" htmlFor={`${ids}-expression`}>
              Cron expression
            </label>
          </LabelRow>
          <input
            id={`${ids}-expression`}
            ref={consent.field}
            className="text-input mono"
            value={expression}
            onChange={(e) => {
              cancel();
              setExpression(e.target.value);
              setMessage('');
            }}
            maxLength={1024}
            autoComplete="off"
            spellCheck={false}
            {...describe('expression')}
          />
          <FieldError id={`${ids}-expression-error`} problems={errorsFor('expression')} />
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={`${ids}-zone`}>
            IANA timezone
          </label>
          <input
            id={`${ids}-zone`}
            className="text-input"
            value={options.timezone}
            onChange={(e) => {
              cancel();
              setOptions({ ...options, timezone: e.target.value });
              setMessage('');
            }}
            maxLength={128}
            autoComplete="off"
            spellCheck={false}
            {...describe('timezone')}
          />
          <FieldError id={`${ids}-timezone-error`} problems={errorsFor('timezone')} />
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={`${ids}-start`}>
            After (ISO instant with offset)
          </label>
          <input
            id={`${ids}-start`}
            className="text-input mono"
            value={options.after}
            onChange={(e) => {
              cancel();
              setOptions({ ...options, after: e.target.value });
              setMessage('');
            }}
            maxLength={80}
            autoComplete="off"
            spellCheck={false}
            {...describe('after')}
          />
          <FieldError id={`${ids}-after-error`} problems={errorsFor('after')} />
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary" aria-disabled={busy || undefined}>
            Explain and preview
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              const next = liveOptions(options.profile);
              // Airflow preview supports UTC only.
              if (next.profile === 'airflow') next.timezone = 'UTC';
              const example = examples[next.profile];
              replaceFieldText(`${ids}-expression`, example);
              setExpression(example);
              consent.reset();
              setOptions(next);
              run(example, next);
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(`${ids}-expression`, '');
              live.handled(['', options.profile, options.timezone, options.after]);
              cancel();
              setFieldErrors([]);
              setResult(null);
              setExpression('');
              setMessage('');
              setLinkError('');
              consent.reset();
            }}
          >
            Clear
          </button>
          {busy && (
            <button type="button" className="btn" onClick={cancel}>
              Cancel
            </button>
          )}
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={() => void copyLink()}>
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={`${ids}-share`}>
              <input
                id={`${ids}-share`}
                type="checkbox"
                checked={consent.included}
                onChange={(e) => consent.set(e.target.checked)}
              />
              Include cron expression in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read the expression, including in history or chat logs.'
              : 'Links contain the profile, timezone and start only. Opening a link never runs it.'}
          </p>
        </div>
      </form>
      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Cron explanation"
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
            Enter a cron expression to explain it as you type, or select Explain and preview.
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
        {result?.ok && (
          <>
            {result.diagnostics.map((d) => (
              <p key={d.code} className="result-note">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
            <div className="orc01-section">
              <h3>Field interpretation</h3>
              <p>{result.output.dayRule}</p>
              <dl className="kv-list" data-field="fields">
                {result.output.fields.map((f) => (
                  <div key={f.name}>
                    <dt>
                      {f.name} <code className="mono">{f.source}</code>
                    </dt>
                    <dd>{f.meaning}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <CadenceGrid cadence={result.output.cadence} timezone={shown.options.timezone} />
            <div className="orc01-section">
              <h3>Next schedule matches</h3>
              <p className="field-hint">
                Strictly after {shown.options.after}. Each row shows UTC and the local offset.
              </p>
              {result.output.matches.length ? (
                <ol className="orc01-matches mono" data-field="matches">
                  {result.output.matches.map((m) => (
                    <li key={m.utc}>
                      <time dateTime={m.utc}>{m.utc}</time>
                      {' → '}
                      <span>{m.local}</span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p>No matches in the preview horizon.</p>
              )}
            </div>
            {result.output.notes.map((note) => (
              <p key={note} className="result-note">
                {note}
              </p>
            ))}
            {canExplainInAirflow(shown.options.profile, shown.expression) && (
              <div className="button-row">
                <button type="button" className="btn btn-subtle" disabled={pendingRun || stale} onClick={sendToAirflow}>
                  Explain in Airflow logical_date Explainer <span aria-hidden="true">→</span>
                </button>
              </div>
            )}
          </>
        )}
        <p className="toast-status" role="status" aria-live="polite">
          {busy ? 'Calculating locally…' : message}
        </p>
      </section>
    </div>
  );
}
