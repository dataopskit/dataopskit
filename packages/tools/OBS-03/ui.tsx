import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  decodeToolHash,
  watchSharedLinks,
  encodeToolHash,
  executeTool,
  type Diagnostic,
  type ToolResult,
} from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { BarChart, formatNumber, LineChart, useFrameWidth } from '@dataopskit/charts';
import { DiagnosticText, FieldError, LabelRow, LiveStatus, ResultCue, StaleNotice, useResultCue } from '@dataopskit/ui';
import { burnCurves, ninesComparison, visibleShareInput, type SloInput, type SloOptions, type SloOutput } from './logic.ts';

/**
 * Budget burn-down at the reference rates, and downtime per 30 days at common targets (#140).
 * Pictures of the numbers in the tables; the tables stay the exact record.
 */
function BudgetCharts({ out }: { out: SloOutput }) {
  const windowDays = Number(out.windowDays);
  const userRate = out.burnRate === null ? null : Number(out.burnRate);
  const curves = burnCurves(windowDays, userRate);
  const nines = ninesComparison(out.targetPercent);
  // Follow the frame, so a phone draws at its own width and the axis text stays legible (#180).
  const [burnRef, burnWidth] = useFrameWidth(440, 280);
  const [ninesRef, ninesWidth] = useFrameWidth(440, 280);
  const zeroText = curves
    .map((c) => (c.exhaustedAtDays === null ? `${c.label} leaves ${formatNumber(c.points[1]!.y)}% at the window end` : `${c.label} empties it in ${formatNumber(c.exhaustedAtDays)} days`))
    .join('; ');
  return (
    <div className="obs03-charts" data-field="budgetCharts">
      <h3>Budget burn-down over {out.windowDays} days</h3>
      <LineChart
        title={`Error budget left over ${out.windowDays} days at constant burn rates`}
        desc={`Each line starts from a full budget. ${zeroText}.`}
        className="obs03-burn"
        tickSuffix="%"
        frameRef={burnRef}
        width={burnWidth}
        height={230}
        zero
        series={curves.map((c) => ({ key: c.key, label: c.label, points: c.points }))}
        formatX={(v) => `day ${formatNumber(v)}`}
        formatY={(v) => `${formatNumber(v)}% left`}
        download="error-budget-burn-down"
      />
      <p className="field-hint" data-field="exhaustion-days">
        Budget gone: {zeroText}.
      </p>
      <h3>Downtime in minutes per 30 days by target</h3>
      <BarChart
        title="Allowed downtime per 30 days at common SLO targets"
        desc={`Your target, ${out.targetPercent}%, is the highlighted bar.`}
        className="obs03-nines"
        orientation="horizontal"
        frameRef={ninesRef}
        width={ninesWidth}
        height={nines.length * 30 + 34}
        data={nines.map((r) => ({
          key: r.key,
          label: r.label,
          parts: [
            { key: 'common', value: r.current ? 0 : r.minutes },
            { key: 'current', value: r.current ? r.minutes : 0 },
          ],
        }))}
        partLabels={['Common target', 'Your target']}
        format={(v) => `${formatNumber(v)} minutes per 30 days`}
      />
    </div>
  );
}
import { obs03Tool } from './tool.ts';
type Field = 'target' | 'customDays' | 'totalEvents' | 'burnRate';

/** The field an error is about, so a live run can show it under that field (#6). */
function fieldOf(d: Diagnostic, window: SloOptions['window']): Field {
  if (d.code === 'INVALID_WINDOW') return window === 'custom' ? 'customDays' : 'target';
  if (d.code === 'INVALID_EVENT_COUNT') return 'totalEvents';
  if (d.code === 'INVALID_BURN_RATE' || d.code === 'IMPOSSIBLE_BURN_RATE') return 'burnRate';
  return 'target';
}

export function Obs03ToolUi() {
  const targetId = useId(),
    windowId = useId(),
    daysId = useId(),
    eventsId = useId(),
    burnId = useId(),
    shareId = useId(),
    errorIds = { target: useId(), customDays: useId(), totalEvents: useId(), burnRate: useId() };
  const [input, setInput] = useState<SloInput>(obs03Tool.sample.input),
    [options, setOptions] = useState<SloOptions>(obs03Tool.sample.options);
  const [result, setResult] = useState<ToolResult<SloOutput> | null>(null),
    [message, setMessage] = useState('');
  const consent = useShareConsent();
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under their fields while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  /** A link filled the form: live runs are off until the first run or Clear. */
  const [waiting, setWaiting] = useState(false);
  const runId = useRef(0);
  // Live results (#6): calculate once typing pauses. A blank target clears the result.
  const live = useLiveRun(() => {
    if (!input.target.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
    } else void calculate(input, options, 'live');
  }, [input.target, input.customDays, input.totalEvents, input.burnRate, options.window]);
  const errorsFor = (field: Field) => fieldErrors.filter((d) => fieldOf(d, options.window) === field);
  /** The props that tie a field to its live-run errors. */
  const describe = (field: Field) =>
    errorsFor(field).length > 0 ? { 'aria-invalid': true, 'aria-describedby': errorIds[field] } : {};
  /**
   * Fills the form from a #state= link and says which button runs it. Never runs the tool (D-012).
   * A link that can't be read leaves the form and result alone and says so in an alert; an earlier
   * "Loaded" notice goes, so the two never show together. Returns false when the page has no link
   * state to restore.
   */
  function restoreLink(hash: string): boolean {
    const d = decodeToolHash(obs03Tool, hash);
    if (!d.ok) {
      setMessage('');
      setLinkError(`${d.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    if (!d.input && !d.options) return false;
    // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
    live.pause();
    setWaiting(true);
    runId.current++;
    setFieldErrors([]);
    setResult(null);
    if (d.input) {
      setInput(d.input);
      consent.reset();
    }
    if (d.options) setOptions(d.options);
    setMessage(`Loaded the ${d.input ? 'inputs' : 'settings'} from the link. Nothing ran: select Calculate budget to run it.`);
    return true;
  }
  useEffect(() => {
    // No link: show the sample's result, as a manual run so no live run follows.
    if (!restoreLink(location.hash)) void calculate(obs03Tool.sample.input, obs03Tool.sample.options);
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => void restoreLink(hash));
  }, []);
  // An edit keeps the result until the live run replaces it (#6).
  function change(key: keyof SloInput, value: string) {
    setInput({ ...input, [key]: value });
    setMessage('');
  }
  /**
   * A manual run (the button, a target preset, Try a sample) replaces the result, errors included.
   * A live run that fails keeps the last valid result and shows the errors under their fields.
   */
  async function calculate(next = input, opt = options, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') {
      live.handled([next.target, next.customDays, next.totalEvents, next.burnRate, opt.window]);
      setWaiting(false);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
    }
    const id = ++runId.current;
    setLinkError('');
    const res = await executeTool(obs03Tool, next, opt);
    if (id !== runId.current) return;
    if (mode === 'live' && !res.ok) {
      setFieldErrors(res.diagnostics);
      setResult((current) => (current?.ok ? current : null));
      return;
    }
    setFieldErrors([]);
    setResult(res);
  }
  function run(e: FormEvent) {
    e.preventDefault();
    cue.arm(calculate());
  }
  async function copy(text: string, note: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(note);
    } catch {
      setMessage('Clipboard unavailable. Select and copy the result manually.');
    }
  }
  async function share() {
    // Switching from a custom window to a preset leaves customDays in state; omit it from shared links.
    const visible = visibleShareInput(input, options);
    const s = encodeToolHash(
      obs03Tool,
      { input: consent.included ? visible : undefined, options },
      { includeInput: consent.included },
    );
    if (!s.ok) {
      setMessage(s.message);
      return;
    }
    await copy(
      location.origin + location.pathname + s.hash,
      s.includesInput
        ? 'Link copied with inputs.'
        : 'Link copied without inputs.',
    );
  }
  const out = result?.ok ? result.output : null;
  // A kept result is marked while a change waits to run or the input has errors, and it can't be
  // copied until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!out;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!out && !locked });
  // Only the fields on screen count: a link for a preset window leaves the hidden custom days blank.
  const shown = visibleShareInput(input, options);
  const sampleShown = visibleShareInput(obs03Tool.sample.input, options);
  const isSample = (Object.keys(shown) as (keyof SloInput)[]).every((k) => shown[k] === sampleShown[k]);
  return (
    <div className="tool-workbench obs03-workbench" data-tool-id="OBS-03">
      <form className="tool-panel" onSubmit={run} noValidate>
        <div className="field-group">
          <LabelRow sample={isSample}>
            <label className="field-label" htmlFor={targetId}>
              SLO target percentage
            </label>
          </LabelRow>
          <input
            id={targetId}
            ref={consent.field}
            className="text-input mono"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={input.target}
            onChange={(e) => change('target', e.target.value)}
            {...describe('target')}
          />
          <p className="field-hint">
            Greater than 0, less than 100. Up to 9 decimal places, without the %
            sign.
          </p>
          <FieldError id={errorIds.target} problems={errorsFor('target')} />
        </div>
        <div
          className="button-row"
          role="group"
          aria-label="Common SLO targets"
        >
          {['99', '99.5', '99.9', '99.95', '99.99'].map((p) => (
            <button
              className="btn btn-subtle"
              key={p}
              type="button"
              onClick={() => {
                const next = { ...input, target: p };
                setInput(next);
                consent.reset();
                cue.arm(calculate(next));
              }}
            >
              {p}%
            </button>
          ))}
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={windowId}>
            Compliance window
          </label>
          <select
            id={windowId}
            className="text-input"
            value={options.window}
            onChange={(e) => {
              setOptions({ window: e.target.value as SloOptions['window'] });
              setMessage('');
            }}
          >
            {['7d', '28d', '30d', '90d', '365d', 'custom'].map((w) => (
              <option key={w} value={w}>
                {w === 'custom' ? 'Custom fixed days' : w.replace('d', ' days')}
              </option>
            ))}
          </select>
        </div>
        {options.window === 'custom' && (
          <div className="field-group">
            <label className="field-label" htmlFor={daysId}>
              Custom days
            </label>
            <input
              id={daysId}
              ref={consent.field}
              className="text-input mono"
              type="text"
              inputMode="numeric"
              value={input.customDays}
              onChange={(e) => change('customDays', e.target.value)}
              {...describe('customDays')}
            />
            <FieldError id={errorIds.customDays} problems={errorsFor('customDays')} />
          </div>
        )}
        <div className="field-group">
          <label className="field-label" htmlFor={eventsId}>
            Total events (optional)
          </label>
          <input
            id={eventsId}
            ref={consent.field}
            className="text-input mono"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={input.totalEvents}
            onChange={(e) => change('totalEvents', e.target.value)}
            {...describe('totalEvents')}
          />
          <p className="field-hint">
            Whole events over the window. Allowed bad events are rounded down.
          </p>
          <FieldError id={errorIds.totalEvents} problems={errorsFor('totalEvents')} />
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={burnId}>
            Current burn rate (optional)
          </label>
          <input
            id={burnId}
            ref={consent.field}
            className="text-input mono"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={input.burnRate}
            onChange={(e) => change('burnRate', e.target.value)}
            {...describe('burnRate')}
          />
          <p className="field-hint">
            A multiplier: 2 means consuming budget twice as fast as the SLO
            rate.
          </p>
          <FieldError id={errorIds.burnRate} problems={errorsFor('burnRate')} />
        </div>
        <div className="button-row">
          <button className="btn btn-primary" type="submit">
            Calculate budget
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setInput(obs03Tool.sample.input);
              consent.reset();
              setOptions(obs03Tool.sample.options);
              cue.arm(calculate(obs03Tool.sample.input, obs03Tool.sample.options));
            }}
          >
            Try a sample
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              live.handled(['', '', '', '', options.window]);
              setWaiting(false);
              runId.current++;
              setFieldErrors([]);
              setInput({
                target: '',
                customDays: '',
                totalEvents: '',
                burnRate: '',
              });
              setResult(null);
              setMessage('');
              setLinkError('');
              consent.reset();
            }}
          >
            Clear
          </button>
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button
              className="btn btn-subtle"
              type="button"
              onClick={() => void share()}
            >
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={shareId}>
              <input
                id={shareId}
                type="checkbox"
                checked={consent.included}
                onChange={(e) => consent.set(e.target.checked)}
              />
              Include inputs in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read these inputs, including in history or chat logs.'
              : 'Default links share the window preset, without target, custom days, volume or burn rate. Opening a link never runs it.'}
          </p>
        </div>
      </form>
      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="SLO budget result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header obs03-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
          <div className="button-row">
            <button
              className="btn btn-subtle"
              type="button"
              disabled={!out || locked}
              onClick={() =>
                out &&
                void copy(JSON.stringify(out, null, 2), 'JSON result copied.')
              }
            >
              Copy JSON
            </button>
            <button
              className="btn btn-subtle"
              type="button"
              disabled={!out || locked}
              onClick={() => out && void copy(out.summary, 'Summary copied.')}
            >
              Copy summary
            </button>
          </div>
        </div>
        {!result && (
          <p className="muted-copy">
            {waiting
              ? 'Select Calculate budget to see the result.'
              : 'Choose an SLO and window to calculate a local scenario.'}
          </p>
        )}
        {result && !result.ok && (
          <div className="diagnostic-list" role="alert">
            {result.diagnostics.map((d) => (
              <p className="diagnostic diagnostic-error" key={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        <StaleNotice stale={stale} />
        {out && (
          <>
            <dl className="kpi-grid">
              <div className="kpi-card kpi-card-primary">
                <dt className="kpi-label">Error budget</dt>
                <dd className="kpi-value" data-field="budgetPercent">
                  {out.errorBudgetPercent}%
                </dd>
                <dd className="kpi-sub" data-field="budgetFraction">
                  Fraction: {out.errorBudgetFraction}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Time-based allowance</dt>
                <dd className="kpi-value" data-field="downtime">
                  {out.allowedDowntime.human}
                </dd>
                <dd className="kpi-sub" data-field="downtimeMs">
                  {out.allowedDowntime.totalMilliseconds} ms
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Event-based bad event limit</dt>
                <dd className="kpi-value" data-field="badEvents">
                  {out.allowedBadEvents ?? 'No volume supplied'}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Full-budget exhaustion</dt>
                <dd className="kpi-value" data-field="exhaustion">
                  {out.timeToExhaustion?.human ??
                    (out.zeroBurn
                      ? 'No exhaustion at zero burn'
                      : 'No burn rate supplied')}
                </dd>
              </div>
            </dl>
            <p className="result-note">
              Time and event allowances are different SLI interpretations.
              Exhaustion starts from a full unused budget at constant burn;
              event-based timing also assumes steady traffic. No used budget is
              measured.
            </p>
            <BudgetCharts out={out} />
            <h3>Burn-rate reference for {out.windowDays} fixed days</h3>
            <p className="field-hint">
              Long and short lookbacks scale from 30-day examples. Compare both
              windows at the same burn threshold; these are not alert hold
              durations. The full-budget row is a baseline only.
            </p>
            <div
              className="code-block obs03-reference"
              role="region"
              aria-label="Burn-rate reference table"
              tabIndex={0}
            >
              <table>
                <caption>Computed lookbacks and full-budget exhaustion</caption>
                <thead>
                  <tr>
                    <th scope="col">Burn</th>
                    <th scope="col">Budget</th>
                    <th scope="col">Long lookback</th>
                    <th scope="col">Short lookback</th>
                    <th scope="col">Full exhaustion</th>
                    <th scope="col">Use</th>
                  </tr>
                </thead>
                <tbody>
                  {out.references.map((r, i) => (
                    <tr key={i}>
                      <th scope="row">{r.rate}×</th>
                      <td>{r.budgetPercent}%</td>
                      <td>{r.longWindow.human}</td>
                      <td>{r.shortWindow?.human ?? '—'}</td>
                      <td>{r.timeToExhaustion.human}</td>
                      <td>
                        {r.feasible ? r.kind : 'Unattainable at this target'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="field-hint">
              Reference:{' '}
              <a
                href="https://sre.google/workbook/alerting-on-slos/"
                rel="noreferrer"
              >
                Google SRE Workbook — Alerting on SLOs
              </a>
              . Adapt thresholds and lookbacks to your service.
            </p>
            {result?.diagnostics.map((d) => (
              <p className="result-note" key={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </>
        )}
        {linkError && (
          <div className="diagnostic-list" role="alert">
            <p className="diagnostic diagnostic-error">
              <DiagnosticText code="INVALID_HASH" message={linkError} />
            </p>
          </div>
        )}
        <p className="toast-status" role="status" aria-live="polite">
          {message}
        </p>
      </section>
    </div>
  );
}
