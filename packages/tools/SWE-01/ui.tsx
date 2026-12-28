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
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import {
  DiagnosticText,
  FieldError,
  LabelRow,
  LiveStatus,
  ResultCue,
  RunShortcut,
  StaleNotice,
  useResultCue,
} from '@dataopskit/ui';
import { type CodecOptions, type CodecOutput } from './logic.ts';
import { swe01Tool } from './tool.ts';
export function Swe01ToolUi() {
  const inputId = useId(),
    outId = useId(),
    variantId = useId(),
    directionId = useId(),
    paddingId = useId(),
    whiteId = useId(),
    strictId = useId(),
    errorId = useId();
  const [text, setText] = useState(swe01Tool.sample.input.text),
    [options, setOptions] = useState<CodecOptions>(swe01Tool.sample.options),
    [result, setResult] = useState<ToolResult<CodecOutput> | null>(null),
    [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);
  const liveValues = (t: string, o: CodecOptions) => [t, o.variant, o.direction, o.padding, o.stripWhitespace, o.rfc3986];
  // Live results (#6): run the codec once typing pauses. Empty text is valid input here, so it
  // runs too.
  const live = useLiveRun(() => void transform(text, options, 'live'), liveValues(text, options));
  /**
   * Fills the form from a #state= link. Never runs the tool (D-012). A link that can't be read
   * changes nothing and says so in an alert; `onValid` runs only once the link has been read, so
   * nothing announces "Loaded" before then. Returns false when the page has no link state to restore.
   */
  function restoreLink(hash: string, onValid?: () => void): boolean {
    const d = decodeToolHash(swe01Tool, hash);
    if (!d.ok) {
      setLinkError(`${d.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    onValid?.();
    // shareInput "never": only options come back, even from an older link that carries input.
    if (d.options) {
      // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
      live.pause();
      runId.current++;
      setFieldErrors([]);
      setOptions(d.options);
    }
    return !!d.options;
  }
  useEffect(() => {
    // No link: show the sample's result, as a manual run so no live run follows.
    if (!restoreLink(location.hash)) void transform(swe01Tool.sample.input.text, swe01Tool.sample.options);
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      restoreLink(hash, () => {
        setResult(null);
        setMessage('Loaded the settings from the new link. Nothing ran: run it when you are ready.');
      });
    });
  }, []);
  /** An option change keeps the result until the live run replaces it (#6). */
  function change(next: CodecOptions) {
    setOptions(next);
    setMessage('');
  }
  /**
   * A manual run (the button, Ctrl/⌘+Enter, Try a sample) replaces the result, errors included. A
   * live run that fails keeps the last valid result and shows the errors under the field.
   */
  async function transform(next = text, opt = options, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') {
      live.handled(liveValues(next, opt));
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
    }
    const id = ++runId.current;
    setLinkError('');
    const res = await executeTool(swe01Tool, { text: next }, opt);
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
    cue.arm(transform());
  }
  async function copy(value: string, note: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(note);
    } catch {
      setMessage('Clipboard unavailable. Select and copy the text manually.');
    }
  }
  async function share() {
    const s = encodeToolHash(swe01Tool, { options });
    if (!s.ok) {
      setMessage(s.message);
      return;
    }
    await copy(
      location.origin + location.pathname + s.hash,
      'Link copied without input.',
    );
  }
  const out = result?.ok ? result.output : null;
  // A kept result is marked while a change waits to run or the input has errors, and its output
  // can't be copied or reused until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!out;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!out && !locked });
  return (
    <div className="tool-workbench" data-tool-id="SWE-01">
      <form className="tool-panel" onSubmit={run} noValidate>
        <div className="field-group">
          <label className="field-label" htmlFor={variantId}>
            Encoding variant
          </label>
          <select
            id={variantId}
            className="text-input"
            value={options.variant}
            onChange={(e) =>
              change({
                ...options,
                variant: e.target.value as CodecOptions['variant'],
              })
            }
          >
            <option value="base64">Base64</option>
            <option value="base64url">Base64URL</option>
            <option value="url">URL component</option>
            <option value="form">Form URL-encoded value</option>
          </select>
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={directionId}>
            Codec direction
          </label>
          <select
            id={directionId}
            className="text-input"
            value={options.direction}
            onChange={(e) =>
              change({
                ...options,
                direction: e.target.value as CodecOptions['direction'],
              })
            }
          >
            <option value="encode">Encode</option>
            <option value="decode">Decode</option>
          </select>
        </div>
        <div className="field-group">
          <LabelRow sample={text === swe01Tool.sample.input.text}>
            <label className="field-label" htmlFor={inputId}>
              Input text
            </label>
          </LabelRow>
          <textarea
            id={inputId}
            className="text-input mono"
            rows={8}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                cue.arm(transform());
              }
            }}
            value={text}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              // The result stays until the live run replaces it (#6).
              setText(e.target.value);
              setMessage('');
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
          />
          <p className="field-hint">
            UTF-8 text only, up to 2 MiB. Empty text is valid.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>
        <label className="checkbox-row" htmlFor={paddingId}>
          <input
            id={paddingId}
            type="checkbox"
            checked={options.padding}
            disabled={
              options.variant !== 'base64url' || options.direction !== 'encode'
            }
            onChange={(e) => change({ ...options, padding: e.target.checked })}
          />
          Include Base64URL padding
        </label>
        <label className="checkbox-row" htmlFor={whiteId}>
          <input
            id={whiteId}
            type="checkbox"
            checked={options.stripWhitespace}
            disabled={
              !['base64', 'base64url'].includes(options.variant) ||
              options.direction !== 'decode'
            }
            onChange={(e) =>
              change({ ...options, stripWhitespace: e.target.checked })
            }
          />
          Strip ASCII whitespace before Base64 decode
        </label>
        <label className="checkbox-row" htmlFor={strictId}>
          <input
            id={strictId}
            type="checkbox"
            checked={options.rfc3986}
            disabled={
              options.variant !== 'url' || options.direction !== 'encode'
            }
            onChange={(e) => change({ ...options, rfc3986: e.target.checked })}
          />
          RFC 3986 component escaping
        </label>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            {options.direction === 'encode' ? 'Encode' : 'Decode'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(inputId, swe01Tool.sample.input.text);
              setText(swe01Tool.sample.input.text);
              setOptions(swe01Tool.sample.options);
              cue.arm(
                transform(
                  swe01Tool.sample.input.text,
                  swe01Tool.sample.options,
                ),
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
              live.handled(liveValues('', options));
              runId.current++;
              setFieldErrors([]);
              setText('');
              setResult(null);
              setMessage('');
            }}
          >
            Clear
          </button>
          <RunShortcut />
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
          </div>
          <p className="field-hint">
            Links share codec options only, never your input. Opening a link
            never runs it.
          </p>
        </div>
      </form>
      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Codec result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
        </div>
        {!result && (
          <p className="muted-copy">
            Choose a variant and direction, then run the codec. Decoding never
            executes the output.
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
              <div className="kpi-card">
                <dt className="kpi-label">Input UTF-8 bytes</dt>
                <dd className="kpi-value" data-field="inputBytes">
                  {out.inputBytes}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Output UTF-8 bytes</dt>
                <dd className="kpi-value" data-field="outputBytes">
                  {out.outputBytes}
                </dd>
              </div>
            </dl>
            <label className="field-label" htmlFor={outId}>
              Output text
            </label>
            <textarea
              id={outId}
              className="text-input mono"
              rows={12}
              readOnly
              spellCheck={false}
              value={out.text}
              data-field="text"
            />
            <div className="button-row">
              <button
                className="btn btn-subtle"
                type="button"
                disabled={locked}
                onClick={() => void copy(out.text, 'Output copied.')}
              >
                Copy output
              </button>
              <button
                className="btn btn-subtle"
                type="button"
                disabled={locked}
                onClick={() => {
                  setText(out.text);
                  change({
                    ...options,
                    direction:
                      options.direction === 'encode' ? 'decode' : 'encode',
                  });
                }}
              >
                Swap output → input
              </button>
            </div>
            <p className="result-note">
              {options.variant === 'base64'
                ? 'Standard Base64 uses canonical padding.'
                : options.variant === 'base64url'
                  ? 'Base64URL accepts optional padding on decode.'
                  : options.variant === 'form'
                    ? 'One form value: + means space, while %2B means literal plus.'
                    : 'One URL component: + stays a literal plus on decode.'}
            </p>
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
