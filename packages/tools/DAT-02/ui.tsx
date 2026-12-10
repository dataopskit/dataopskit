import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  decodeToolHash,
  watchSharedLinks,
  encodeToolHash,
  sessionStore,
  takeHandoff,
  type ToolResult,
} from '@dataopskit/core';
import {
  findSecretHints,
  MAX_INPUT_BYTES,
  TIMEOUT_MS,
  type JsonOptions,
  type JsonOutput,
} from './logic.ts';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import { dat02Tool } from './tool.ts';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the
// Trusted Types policy (#115), so the literal new Worker(new URL(…)) pattern can't be used.
import workerUrl from './worker.ts?worker&url';

type Reply =
  { type: 'ready' } | { type: 'result'; result: ToolResult<JsonOutput> };
export function Dat02ToolUi() {
  const inputId = useId(),
    modeId = useId(),
    indentId = useId(),
    sortId = useId(),
    shareId = useId(),
    secretId = useId(),
    outputId = useId();
  const [text, setText] = useState(dat02Tool.sample.input.text);
  const [options, setOptions] = useState<JsonOptions>(dat02Tool.sample.options);
  const [result, setResult] = useState<ToolResult<JsonOutput> | null>(null);
  const [includeInput, setIncludeInput] = useState(false);
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const worker = useRef<Worker | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const secrets = useMemo(() => findSecretHints(text), [text]);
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
    if (decoded.input) setText(decoded.input.text);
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
      if (!handoff.ok) setMessage(`${handoff.code}: ${handoff.message} Nothing ran.`);
      else if (handoff.handoff) {
        setText(handoff.handoff.input.text);
        setOptions(handoff.handoff.options);
        setMessage(`Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Select Format JSON to run it.`);
      }
    }
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      // Stops a format in flight and clears the old result; the worker restarts.
      restoreLink(hash, () => stop('Loaded the settings from the new link. Nothing ran.'));
    });
  }, []);
  useEffect(() => {
    setReady(false);
    const active = trustedWorker(workerUrl, { type: 'module' });
    worker.current = active;
    active.onmessage = (event: MessageEvent<Reply>) => {
      if (worker.current !== active) return;
      if (event.data.type === 'ready') setReady(true);
      else {
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
        setBusy(false);
        setResult(event.data.result);
      }
    };
    active.onerror = () => {
      if (worker.current !== active) return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      setBusy(false);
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
  function stop(note: string) {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    worker.current?.terminate();
    worker.current = null;
    setReady(false);
    setBusy(false);
    setResult(null);
    setMessage(note);
    setGeneration((n) => n + 1);
  }
  function format(text: string, options: JsonOptions) {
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
    setResult(null);
    setMessage('');
    setLinkError('');
    setBusy(true);
    timer.current = setTimeout(
      () =>
        stop(
          'TIME_LIMIT: formatting stopped after 5 seconds. Try a smaller document.',
        ),
      TIMEOUT_MS,
    );
    worker.current.postMessage({ input: { text }, options });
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
      { includeInput },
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
  const change = (next: string) => {
    setText(next);
    setResult(null);
    setMessage('');
  };
  return (
    <div className="tool-workbench" data-tool-id="DAT-02">
      <form className="tool-panel" onSubmit={(event: FormEvent) => {
        event.preventDefault();
        format(text, options);
      }} noValidate>
        <div className="field-group">
          <label className="field-label" htmlFor={inputId}>
            JSON document
          </label>
          <textarea
            id={inputId}
            className="text-input mono"
            rows={14}
            spellCheck={false}
            autoComplete="off"
            value={text}
            disabled={busy}
            onChange={(e) => change(e.target.value)}
          />
          <p className="field-hint">
            Strict JSON. Up to 4 MiB of UTF-8 text. Inputs stay in this tab.
          </p>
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
              setResult(null);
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
              setResult(null);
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
                setResult(null);
              }}
            />
            Sort object keys recursively
          </label>
        </div>
        <div className="button-row">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!ready || busy}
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
            disabled={!ready || busy}
            onClick={() => {
              const { input, options } = dat02Tool.sample;
              setText(input.text);
              setOptions(options);
              format(input.text, options);
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (busy) stop('');
              change('');
              setIncludeInput(false);
            }}
          >
            Clear
          </button>
        </div>
        <p className="field-hint">
          {ready
            ? 'Local formatter ready. Run explicitly to validate and format.'
            : 'Starting the local formatter…'}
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
                checked={includeInput}
                aria-describedby={secrets ? secretId : undefined}
                onChange={(e) => setIncludeInput(e.target.checked)}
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
            {includeInput
              ? 'Anyone with the link can read the JSON. Links may appear in history or chat logs.'
              : 'Links include formatting options only by default. Opened links wait for Run.'}
          </p>
        </div>
      </form>
      <section
        className="tool-panel result-panel"
        aria-label="JSON formatting result"
      >
        <div className="result-header">
          <h2 className="panel-title">Local result</h2>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={!result?.ok}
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
            Paste JSON, choose options and select Format JSON.
          </p>
        )}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p className="diagnostic diagnostic-error" key={d.code}>
                <strong>{d.code}</strong>: {d.message}
              </p>
            ))}
          </div>
        )}
        {result?.ok && (
          <>
            <p role="status">Valid JSON.</p>
            <dl className="kv-grid">
              {[
                ['Root type', result.output.rootType],
                ['Input bytes (UTF-8)', result.output.inputBytes],
                ['Output bytes (UTF-8)', result.output.outputBytes],
                ['Parsed keys', result.output.keyCount],
                ['Objects', result.output.objectCount],
                ['Arrays', result.output.arrayCount],
                ['Max container depth', result.output.maxDepth],
              ].map(([label, value]) => (
                <div className="kv-item" key={label}>
                  <dt>{label}</dt>
                  <dd data-field={label}>{value}</dd>
                </div>
              ))}
            </dl>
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
            {result.diagnostics.map((d) => (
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
