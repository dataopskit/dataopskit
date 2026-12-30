import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  decodeToolHash,
  watchSharedLinks,
  encodeToolHash,
  executeTool,
  sessionStore,
  takeHandoff,
  type Diagnostic,
  type ToolResult,
} from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { DiagnosticText, FieldError, LabelRow, LiveStatus, StaleNotice } from '@dataopskit/ui';
import { type EpochOptions, type EpochOutput } from './logic.ts';
import { orc04Tool } from './tool.ts';
export function Orc04ToolUi() {
  const inputId = useId(),
    directionId = useId(),
    unitId = useId(),
    shareId = useId(),
    errorId = useId();
  const [value, setValue] = useState(orc04Tool.sample.input.value);
  const [options, setOptions] = useState<EpochOptions>(
    orc04Tool.sample.options,
  );
  const [result, setResult] = useState<ToolResult<EpochOutput> | null>(null);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  /** A link or a handoff filled the form: live runs are off until the first run or Clear. */
  const [waiting, setWaiting] = useState(false);
  const runId = useRef(0);
  // Live results (#6): convert once typing pauses. A blank field clears the result.
  const live = useLiveRun(() => {
    if (!value.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
    } else void convert(value, options, 'live');
  }, [value, options.direction, options.unit]);
  /** Fills the form without a live run: a link or a handoff waits for one explicit run (D-012, #6). */
  function holdForExplicitRun() {
    live.pause();
    setWaiting(true);
    runId.current++;
    setFieldErrors([]);
  }
  /**
   * Fills the form from a #state= link, says which button runs it, and returns true, or returns
   * false when there is none. Never runs.
   */
  function restoreLink(hash: string): boolean {
    const decoded = decodeToolHash(orc04Tool, hash);
    // A link that can't be read leaves the form and result alone and says so in an alert. An
    // earlier "Loaded" notice goes, so the two never show together.
    if (!decoded.ok) {
      setMessage('');
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    if (!decoded.input && !decoded.options) return false;
    holdForExplicitRun();
    setResult(null);
    if (decoded.input) {
      setValue(decoded.input.value);
      consent.reset();
    }
    if (decoded.options) setOptions(decoded.options);
    setMessage(`Loaded the ${decoded.input ? 'value' : 'settings'} from the link. Nothing ran: select Convert epoch to run it.`);
    return true;
  }
  useEffect(() => {
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    const unwatch = watchSharedLinks((hash) => void restoreLink(hash));
    // A value sent from another tool (#128) is read once and deleted; a #state= link wins over it.
    const handoff = takeHandoff(sessionStore(), orc04Tool);
    if (restoreLink(location.hash)) return unwatch;
    if (!handoff.ok) setMessage(`${handoff.message} (${handoff.code})`);
    else if (handoff.handoff) {
      holdForExplicitRun();
      setValue(handoff.handoff.input.value);
      setOptions(handoff.handoff.options);
      setMessage(`Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Select Convert epoch to run it.`);
    } else {
      // No link and no hand-off: show the sample's result, as a manual run so no live run follows.
      void convert(orc04Tool.sample.input.value, orc04Tool.sample.options);
    }
    return unwatch;
  }, []);
  /**
   * A manual run (the button, Try a sample) replaces the result, errors included. A live run that
   * fails keeps the last valid result and shows the errors under the field.
   */
  async function convert(next = value, opt = options, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') {
      live.handled([next, opt.direction, opt.unit]);
      setWaiting(false);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
    }
    const id = ++runId.current;
    setLinkError('');
    const res = await executeTool(orc04Tool, { value: next }, opt);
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
    void convert();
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
    const state = encodeToolHash(
      orc04Tool,
      { input: { value }, options },
      { includeInput: consent.included },
    );
    if (!state.ok) {
      setMessage(state.message);
      return;
    }
    await copy(
      location.origin + location.pathname + state.hash,
      state.includesInput
        ? 'Link copied with input.'
        : 'Link copied without input.',
    );
  }
  const output = result?.ok ? result.output : null;
  // A kept result is marked while a change waits to run or the input has errors, and it can't be
  // copied until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!output;
  const locked = live.pending || stale;
  return (
    <div className="tool-workbench" data-tool-id="ORC-04">
      <form className="tool-panel" onSubmit={run} noValidate>
        <div className="field-group">
          <label className="field-label" htmlFor={directionId}>
            Conversion direction
          </label>
          <select
            id={directionId}
            className="text-input"
            value={options.direction}
            onChange={(e) => {
              setOptions({
                ...options,
                direction: e.target.value as EpochOptions['direction'],
              });
              setMessage('');
            }}
          >
            <option value="epoch-to-iso">Epoch → ISO UTC</option>
            <option value="iso-to-epoch">ISO instant → Epoch</option>
          </select>
        </div>
        <div className="field-group">
          <LabelRow sample={value === orc04Tool.sample.input.value}>
            <label className="field-label" htmlFor={inputId}>
              Epoch integer or ISO instant
            </label>
          </LabelRow>
          <input
            id={inputId}
            ref={consent.field}
            className="text-input mono"
            type="text"
            value={value}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              // The result stays until the live run replaces it (#6).
              setValue(e.target.value);
              setMessage('');
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
          />
          <p className="field-hint">
            Examples: -1 millisecond, or 2024-02-29T12:34:56.123456789Z.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={unitId}>
            Epoch input unit
          </label>
          <select
            id={unitId}
            className="text-input"
            disabled={options.direction === 'iso-to-epoch'}
            value={options.unit}
            onChange={(e) => {
              setOptions({
                ...options,
                unit: e.target.value as EpochOptions['unit'],
              });
              setMessage('');
            }}
          >
            {[
              'seconds',
              'milliseconds',
              'microseconds',
              'nanoseconds',
              'auto',
            ].map((u) => (
              <option key={u} value={u}>
                {u === 'auto' ? 'Auto (magnitude heuristic)' : u}
              </option>
            ))}
          </select>
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Convert epoch
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(inputId, orc04Tool.sample.input.value);
              setValue(orc04Tool.sample.input.value);
              consent.reset();
              setOptions(orc04Tool.sample.options);
              void convert(
                orc04Tool.sample.input.value,
                orc04Tool.sample.options,
              );
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(inputId, '');
              live.handled(['', options.direction, options.unit]);
              setWaiting(false);
              runId.current++;
              setFieldErrors([]);
              setValue('');
              setResult(null);
              setMessage('');
              setLinkError('');
              consent.reset();
            }}
          >
            Clear
          </button>
        </div>
        <div className="share-box">
          <div className="share-row">
            <button
              type="button"
              className="btn btn-subtle"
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
              Include input in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read the input, including in history or chat logs.'
              : 'Links contain options only by default. Opening a link never runs it.'}
          </p>
        </div>
      </form>
      <section
        className="tool-panel result-panel"
        aria-label="Epoch conversion result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
        </div>
        {!result && (
          <p className="muted-copy">
            {waiting
              ? 'Select Convert epoch to see the result.'
              : 'Enter a value to convert it as you type, or select Convert epoch.'}{' '}
            All epoch columns are exact decimal strings.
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
        {output && (
          <>
            <div className="kv-item">
              <h3 className="kpi-label">ISO UTC</h3>
              <p className="mono" data-field="isoUtc">
                {output.isoUtc}
              </p>
              <button
                className="btn btn-subtle"
                type="button"
                disabled={locked}
                onClick={() => void copy(output.isoUtc, 'ISO UTC copied.')}
              >
                Copy ISO UTC
              </button>
            </div>
            <dl className="kv-grid">
              {(
                [
                  'seconds',
                  'milliseconds',
                  'microseconds',
                  'nanoseconds',
                ] as const
              ).map((unit) => (
                <div className="kv-item" key={unit}>
                  <dt>{unit}</dt>
                  <dd className="mono" data-field={unit}>
                    {output[unit]}
                  </dd>
                  <dd className="kv-action">
                    <button
                      type="button"
                      className="btn btn-subtle"
                      disabled={locked}
                      onClick={() => void copy(output[unit], unit + ' copied.')}
                    >
                      Copy {unit}
                    </button>
                  </dd>
                </div>
              ))}
            </dl>
            <p className="result-note" data-field="resolvedUnit">
              {output.resolvedUnit
                ? `${output.assumedUnit ? 'Assumed' : 'Selected'} input unit: ${output.resolvedUnit}`
                : 'Parsed ISO instant with explicit offset.'}
            </p>
            <p data-field="signed32">
              {output.withinSigned32BitSeconds
                ? 'Within signed 32-bit Unix seconds.'
                : 'Outside signed 32-bit Unix seconds (Y2038 range).'}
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
