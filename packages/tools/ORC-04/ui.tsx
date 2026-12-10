import { useEffect, useId, useState, type FormEvent } from 'react';
import {
  decodeToolHash,
  watchSharedLinks,
  encodeToolHash,
  executeTool,
  sessionStore,
  takeHandoff,
  type ToolResult,
} from '@dataopskit/core';
import { type EpochOptions, type EpochOutput } from './logic.ts';
import { orc04Tool } from './tool.ts';
export function Orc04ToolUi() {
  const inputId = useId(),
    directionId = useId(),
    unitId = useId(),
    shareId = useId();
  const [value, setValue] = useState(orc04Tool.sample.input.value);
  const [options, setOptions] = useState<EpochOptions>(
    orc04Tool.sample.options,
  );
  const [result, setResult] = useState<ToolResult<EpochOutput> | null>(null);
  const [includeInput, setIncludeInput] = useState(false),
    [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Fills the form from a #state= link and returns true, or returns false when there is none. Never runs. */
  function restoreLink(hash: string, onValid?: () => void): boolean {
    const decoded = decodeToolHash(orc04Tool, hash);
    // A link that can't be read changes nothing and says so in an alert; `onValid` runs only once
    // the link has been read, so nothing announces "Loaded" before then.
    if (!decoded.ok) {
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    onValid?.();
    if (decoded.input || decoded.options) {
      if (decoded.input) setValue(decoded.input.value);
      if (decoded.options) setOptions(decoded.options);
    } else return false;
    return true;
  }
  useEffect(() => {
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    const unwatch = watchSharedLinks((hash) => {
      restoreLink(hash, () => {
        setResult(null);
        setMessage('Loaded the new link. Nothing ran: select Convert epoch to run it.');
      });
    });
    // A value sent from another tool (#128) is read once and deleted; a #state= link wins over it.
    const handoff = takeHandoff(sessionStore(), orc04Tool);
    if (restoreLink(location.hash)) return unwatch;
    if (!handoff.ok) setMessage(`${handoff.code}: ${handoff.message}`);
    else if (handoff.handoff) {
      setValue(handoff.handoff.input.value);
      setOptions(handoff.handoff.options);
      setMessage(`Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Select Convert epoch to run it.`);
    }
    return unwatch;
  }, []);
  async function convert(next = value, opt = options) {
    setMessage('');
    setLinkError('');
    setResult(await executeTool(orc04Tool, { value: next }, opt));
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
      { includeInput },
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
              setResult(null);
            }}
          >
            <option value="epoch-to-iso">Epoch → ISO UTC</option>
            <option value="iso-to-epoch">ISO instant → Epoch</option>
          </select>
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={inputId}>
            Epoch integer or ISO instant
          </label>
          <input
            id={inputId}
            className="text-input mono"
            type="text"
            value={value}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setValue(e.target.value);
              setResult(null);
              setMessage('');
            }}
          />
          <p className="field-hint">
            Examples: -1 millisecond, or 2024-02-29T12:34:56.123456789Z.
          </p>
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
              setResult(null);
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
              setValue(orc04Tool.sample.input.value);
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
              setValue('');
              setResult(null);
              setMessage('');
              setIncludeInput(false);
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
                checked={includeInput}
                onChange={(e) => setIncludeInput(e.target.checked)}
              />
              Include input in link
            </label>
          </div>
          <p className="field-hint">
            {includeInput
              ? 'Anyone with the link can read the input, including in history or chat logs.'
              : 'Links contain options only by default. Opening a link never runs it.'}
          </p>
        </div>
      </form>
      <section
        className="tool-panel result-panel"
        aria-label="Epoch conversion result"
      >
        <h2 className="panel-title">Local result</h2>
        {!result && (
          <p className="muted-copy">
            Select a unit and convert explicitly. All epoch columns are exact
            decimal strings.
          </p>
        )}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p key={d.code} className="diagnostic diagnostic-error">
                <strong>{d.code}</strong>: {d.message}
              </p>
            ))}
          </div>
        )}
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
                <strong>{d.code}</strong>: {d.message}
              </p>
            ))}
          </>
        )}
        {linkError && (
          <div className="diagnostic-list" role="alert">
            <p className="diagnostic diagnostic-error">
              <strong>INVALID_HASH</strong>: {linkError}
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
