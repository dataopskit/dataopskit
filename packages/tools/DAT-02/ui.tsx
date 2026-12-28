import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  decodeToolHash,
  watchSharedLinks,
  encodeToolHash,
  sessionStore,
  takeHandoff,
  type Diagnostic,
  type ToolResult,
} from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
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
import {
  findSecretHints,
  liveSized,
  MAX_INPUT_BYTES,
  TIMEOUT_MS,
  type JsonOptions,
  type JsonOutput,
} from './logic.ts';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { dat02Tool } from './tool.ts';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the
// Trusted Types policy (#115), so the literal new Worker(new URL(…)) pattern can't be used.
import workerUrl from './worker.ts?worker&url';

type Reply =
  | { type: 'ready' }
  | { type: 'result'; id: number; result: ToolResult<JsonOutput> };

export function Dat02ToolUi() {
  const inputId = useId(),
    modeId = useId(),
    indentId = useId(),
    sortId = useId(),
    shareId = useId(),
    secretId = useId(),
    outputId = useId(),
    errorId = useId();
  const [text, setText] = useState(dat02Tool.sample.input.text);
  const [options, setOptions] = useState<JsonOptions>(dat02Tool.sample.options);
  const [result, setResult] = useState<ToolResult<JsonOutput> | null>(null);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const worker = useRef<Worker | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const secrets = useMemo(() => findSecretHints(text), [text]);
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  /** A live run is in the worker: the result shown is about to be replaced. */
  const [updating, setUpdating] = useState(false);
  /** The latest request: a reply to any other is dropped. */
  const request = useRef<{ id: number; mode: 'manual' | 'live' }>({ id: 0, mode: 'manual' });
  /** A page opened with no link or hand-off runs the sample once the worker is ready. */
  const runOnReady = useRef(false);
  const small = useMemo(() => liveSized(text), [text]);
  const liveValues = (t: string, o: JsonOptions) => [t, o.mode, o.indent, o.sortKeys];
  // Live results (#6): format in the worker once typing pauses, but only below 64 KiB. A blank
  // box clears the result.
  const live = useLiveRun(
    () => {
      if (!text.trim()) {
        dropRequest();
        setFieldErrors([]);
        setResult(null);
      } else format(text, options, 'live');
    },
    liveValues(text, options),
    { enabled: small },
  );
  /**
   * Fills the form from a #state= link. Never runs the tool (D-012). A link that can't be read
   * changes nothing and says so in an alert; `onValid` runs only once the link has been read, so
   * nothing announces "Loaded" before then.
   */
  function restoreLink(hash: string, onValid?: () => void) {
    const decoded = decodeToolHash(dat02Tool, hash);
    if (!decoded.ok) {
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return;
    }
    setLinkError('');
    onValid?.();
    if (decoded.input || decoded.options) {
      // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
      live.pause();
      runOnReady.current = false;
      dropRequest();
      setFieldErrors([]);
    }
    if (decoded.input) {
      setText(decoded.input.text);
      consent.reset();
    }
    if (decoded.options) setOptions(decoded.options);
    if (decoded.input)
      setMessage('Loaded JSON from the link. Select Format JSON to run.');
  }
  useEffect(() => {
    // A value pasted on the home page (#7) is read once and deleted; a #state= link wins over it.
    const handoff = takeHandoff(sessionStore(), dat02Tool);
    const link = decodeToolHash(dat02Tool, location.hash);
    restoreLink(location.hash);
    if (link.ok && !link.input && !link.options) {
      if (!handoff.ok) setMessage(`${handoff.message} Nothing ran. (${handoff.code})`);
      else if (handoff.handoff) {
        // Fill the form without a live run: a hand-off waits for one explicit run, as a link does (#6).
        live.pause();
        setText(handoff.handoff.input.text);
        setOptions(handoff.handoff.options);
        setMessage(`Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Select Format JSON to run it.`);
      } else runOnReady.current = true;
    }
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      // Stops a format in flight and clears the old result; the worker restarts.
      restoreLink(hash, () => stop('Loaded the settings from the new link. Nothing ran.'));
    });
  }, []);
  useEffect(() => {
    // No link and no hand-off: show the sample's result once the worker can format it, as a manual
    // run so no live run follows. It runs what the box holds then, and nothing if it was cleared.
    if (!ready || !runOnReady.current) return;
    runOnReady.current = false;
    if (text.trim()) format(text, options);
  }, [ready]);
  useEffect(() => {
    setReady(false);
    const active = trustedWorker(workerUrl, { type: 'module' });
    worker.current = active;
    active.onmessage = (event: MessageEvent<Reply>) => {
      if (worker.current !== active) return;
      if (event.data.type === 'ready') setReady(true);
      else {
        if (event.data.id !== request.current.id) return;
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
        setBusy(false);
        setUpdating(false);
        const reply = event.data.result;
        if (request.current.mode === 'live' && !reply.ok) {
          setFieldErrors(reply.diagnostics);
          setResult((current) => (current?.ok ? current : null));
        } else {
          setFieldErrors([]);
          setResult(reply);
        }
      }
    };
    active.onerror = () => {
      if (worker.current !== active) return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      setBusy(false);
      setUpdating(false);
      setReady(false);
      setMessage(
        'The local formatter worker could not start. Reload this page to retry.',
      );
    };
    return () => {
      if (timer.current) clearTimeout(timer.current);
      active.terminate();
      if (worker.current === active) worker.current = null;
    };
  }, [generation]);
  /** Drops the live run in flight, its time limit included: its reply is ignored. The worker stays. */
  function dropRequest() {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    request.current = { id: request.current.id + 1, mode: 'manual' };
    setUpdating(false);
  }
  function stop(note: string) {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    worker.current?.terminate();
    worker.current = null;
    setReady(false);
    setBusy(false);
    setUpdating(false);
    setResult(null);
    setMessage(note);
    setGeneration((n) => n + 1);
  }
  /**
   * A manual run (the button, Try a sample) clears the result, locks the form and offers Cancel. A
   * live run leaves the form editable and the result on screen, marked as updating; one that fails
   * keeps the last valid result and shows the errors under the field (#6). Both stop at 5 seconds.
   */
  function format(text: string, options: JsonOptions, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') live.handled(liveValues(text, options));
    if (!ready || busy || !worker.current) return;
    if (
      text.length > MAX_INPUT_BYTES ||
      new TextEncoder().encode(text).byteLength > MAX_INPUT_BYTES
    ) {
      setResult({
        ok: false,
        diagnostics: [
          {
            level: 'error',
            code: 'INPUT_LIMIT',
            message: 'Input exceeds 4 MiB of UTF-8 text.',
          },
        ],
      });
      return;
    }
    if (mode === 'manual') {
      setResult(null);
      setBusy(true);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
    } else setUpdating(true);
    setLinkError('');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(
      () =>
        stop(
          'TIME_LIMIT: formatting stopped after 5 seconds. Try a smaller document.',
        ),
      TIMEOUT_MS,
    );
    request.current = { id: request.current.id + 1, mode };
    worker.current.postMessage({ id: request.current.id, input: { text }, options });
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
    const encoded = encodeToolHash(
      dat02Tool,
      { input: { text }, options },
      { includeInput: consent.included },
    );
    if (!encoded.ok) {
      setMessage(encoded.message);
      return;
    }
    await copy(
      location.origin + location.pathname + encoded.hash,
      encoded.includesInput
        ? 'Link copied with your JSON.'
        : 'Link copied without your JSON.',
    );
  }
  // A kept result is marked while a change waits to run or the input has errors, and its output
  // can't be copied until it matches the input again (#81).
  const pendingRun = live.pending || updating;
  const stale = fieldErrors.length > 0 && !!result?.ok;
  const cue = useResultCue({ ready: !!result?.ok && !pendingRun && !stale, busy });
  const warnings = result?.ok ? result.diagnostics.filter((d) => d.level === 'warning') : [];
  // Below 64 KiB an edit keeps the result until the live run replaces it (#6). Above, nothing
  // runs until Format JSON, so the old result goes, as before.
  const edited = (nextText: string) => {
    if (!liveSized(nextText)) setResult(null);
    setMessage('');
  };
  const change = (next: string) => {
    setText(next);
    edited(next);
  };
  return (
    <div className="tool-workbench" data-tool-id="DAT-02">
      <form className="tool-panel" onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (!ready || busy) return;
        cue.arm();
        format(text, options);
      }} noValidate>
        <div className="field-group">
          <LabelRow sample={text === dat02Tool.sample.input.text}>
            <label className="field-label" htmlFor={inputId}>
              JSON document
            </label>
          </LabelRow>
          <textarea
            id={inputId}
            ref={consent.field}
            className="text-input mono"
            rows={14}
            spellCheck={false}
            autoComplete="off"
            value={text}
            readOnly={busy}
            onChange={(e) => change(e.target.value)}
            onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (!ready || busy) return;
                cue.arm();
                format(text, options);
              }
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
          />
          <p className="field-hint">
            Strict JSON. Up to 4 MiB of UTF-8 text.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={modeId}>
            Output style
          </label>
          <select
            id={modeId}
            className="text-input"
            value={options.mode}
            disabled={busy}
            onChange={(e) => {
              setOptions({
                ...options,
                mode: e.target.value as JsonOptions['mode'],
              });
              edited(text);
            }}
          >
            <option value="pretty">Pretty print</option>
            <option value="compact">Compact (minify)</option>
          </select>
          <label className="field-label" htmlFor={indentId}>
            Indentation
          </label>
          <select
            id={indentId}
            className="text-input"
            value={options.indent}
            disabled={busy || options.mode === 'compact'}
            onChange={(e) => {
              setOptions({
                ...options,
                indent: e.target.value as JsonOptions['indent'],
              });
              edited(text);
            }}
          >
            <option value="2">2 spaces</option>
            <option value="4">4 spaces</option>
            <option value="tab">Tab</option>
          </select>
          <label className="checkbox-row" htmlFor={sortId}>
            <input
              id={sortId}
              type="checkbox"
              checked={options.sortKeys}
              disabled={busy}
              onChange={(e) => {
                setOptions({ ...options, sortKeys: e.target.checked });
                edited(text);
              }}
            />
            Sort object keys recursively
          </label>
        </div>
        {/* While busy, aria-disabled rather than disabled, which would drop focus from the button just used (#220). */}
        <div className="button-row">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!ready}
            aria-disabled={busy || undefined}
          >
            {busy ? 'Formatting…' : 'Format JSON'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!busy}
            onClick={() => stop('Formatting cancelled.')}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={!ready}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (busy) return;
              const { input, options } = dat02Tool.sample;
              replaceFieldText(inputId, input.text);
              setText(input.text);
              consent.reset();
              setOptions(options);
              cue.arm();
              format(input.text, options);
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(inputId, '');
              if (busy) stop('');
              live.handled(liveValues('', options));
              dropRequest();
              setFieldErrors([]);
              setResult(null);
              change('');
              consent.reset();
            }}
          >
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
        <p className="field-hint">
          {!ready
            ? 'Starting the local formatter…'
            : small
              ? 'Local formatter ready. It formats as you type; Format JSON runs at once.'
              : 'Over 64 KiB: formatting as you type is off. Select Format JSON to run.'}
        </p>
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
                aria-describedby={secrets ? secretId : undefined}
                onChange={(e) => consent.set(e.target.checked)}
              />
              Include my JSON in link
            </label>
          </div>
          {secrets && (
            <p id={secretId} className="share-warning" role="note">
              <strong>This JSON may hold a secret:</strong>{' '}
              {[
                ...(secrets.words.length
                  ? [
                      'key names containing ' +
                        secrets.words.map((word) => `“${word}”`).join(', '),
                    ]
                  : []),
                ...(secrets.jwt ? ['a JWT-shaped value'] : []),
              ].join('; and ')}
              . Anyone with a link that includes your JSON can read it. This
              local check can miss secrets and flag harmless names.
            </p>
          )}
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read the JSON. Links may appear in history or chat logs.'
              : 'Links include formatting options only by default. Opened links wait for Run.'}
          </p>
        </div>
      </form>
      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="JSON formatting result"
        data-live={pendingRun ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={pendingRun} stale={stale} />
          <button
            type="button"
            className="btn btn-subtle"
            disabled={!result?.ok || pendingRun || stale}
            onClick={() =>
              result?.ok &&
              void copy(result.output.formatted, 'Formatted JSON copied.')
            }
          >
            Copy formatted output
          </button>
        </div>
        {!result && (
          <p className="muted-copy">
            Paste JSON: it formats as you type, or select Format JSON.
          </p>
        )}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p className="diagnostic diagnostic-error" key={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        {result?.ok && (
          <>
            {stale ? (
              <StaleNotice stale />
            ) : (
              <p role="status">
                {warnings.length
                  ? `Valid JSON, with ${warnings.length === 1 ? '1 warning' : `${warnings.length} warnings`}.`
                  : 'Valid JSON.'}
              </p>
            )}
            {warnings.map((d) => (
              <p className="diagnostic diagnostic-warning" key={d.code} data-warning-code={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
            <label className="field-label" htmlFor={outputId}>
              Formatted JSON
            </label>
            <textarea
              id={outputId}
              className="text-input mono"
              rows={18}
              readOnly
              spellCheck={false}
              value={result.output.formatted}
            />
            {result.diagnostics.filter((d) => d.level !== 'warning').map((d) => (
              <p className="result-note" key={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
            {/* Below the JSON, which is what people came for. */}
            <dl className="kv-line">
              {[
                ['Root type', result.output.rootType],
                ['Input bytes (UTF-8)', result.output.inputBytes],
                ['Output bytes (UTF-8)', result.output.outputBytes],
                ['Parsed keys', result.output.keyCount],
                ['Objects', result.output.objectCount],
                ['Arrays', result.output.arrayCount],
                ['Max container depth', result.output.maxDepth],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd data-field={label}>{value}</dd>
                </div>
              ))}
            </dl>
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
