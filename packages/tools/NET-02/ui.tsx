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
import { type ClassifierOutput } from './logic.ts';
import { net02Tool } from './tool.ts';
import {
  CodeBlock,
  DiagnosticText,
  FieldError,
  LabelRow,
  LiveStatus,
  ResultCue,
  StaleNotice,
  useResultCue,
} from '@dataopskit/ui';
export function Net02ToolUi() {
  const inputId = useId(),
    shareId = useId(),
    errorId = useId();
  const [address, setAddress] = useState(net02Tool.sample.input.address);
  const [result, setResult] = useState<ToolResult<ClassifierOutput> | null>(
    null,
  );
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);
  // Live results (#6): classify once typing pauses. A blank field clears the result.
  const live = useLiveRun(() => {
    if (!address.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
    } else void classify(address, 'live');
  }, [address]);
  /**
   * Fills the form from a #state= link. Never runs the tool (D-012). A link that can't be read
   * changes nothing and says so in an alert; `onValid` runs only once the link has been read, so
   * nothing announces "Loaded" before then.
   */
  function restoreLink(hash: string, onValid?: () => void) {
    const decoded = decodeToolHash(net02Tool, hash);
    if (!decoded.ok) {
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return;
    }
    setLinkError('');
    onValid?.();
    if (decoded.input) {
      // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
      live.pause();
      runId.current++;
      setFieldErrors([]);
      setAddress(decoded.input.address);
      consent.reset();
      setMessage(
        'Loaded the address from the link. Select Classify IPv4 to run.',
      );
    }
  }
  useEffect(() => {
    // A value pasted on the home page (#7) is read once and deleted; a #state= link wins over it.
    const handoff = takeHandoff(sessionStore(), net02Tool);
    const link = decodeToolHash(net02Tool, location.hash);
    restoreLink(location.hash);
    if (link.ok && !link.input && !link.options) {
      if (!handoff.ok) setMessage(`${handoff.message} Nothing ran. (${handoff.code})`);
      else if (handoff.handoff) {
        // Fill the form without a live run: a hand-off waits for one explicit run, as a link does (#6).
        live.pause();
        setAddress(handoff.handoff.input.address);
        setMessage(`Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Select Classify IPv4 to run it.`);
      } else {
        // No link and no hand-off: show the sample's result, as a manual run so no live run follows.
        void classify(net02Tool.sample.input.address);
      }
    }
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      restoreLink(hash, () => {
        setResult(null);
        setMessage('');
      });
    });
  }, []);
  /**
   * A manual run (the button, Try a sample) replaces the result, errors included. A live run that
   * fails keeps the last valid result and shows the errors under the field.
   */
  async function classify(next: string, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') {
      live.handled([next]);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
    }
    const id = ++runId.current;
    setLinkError('');
    const res = await executeTool(net02Tool, { address: next }, {});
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
    cue.arm(classify(address));
  }
  async function copy(value: string, note: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(note);
    } catch {
      setMessage('Clipboard unavailable. Select and copy the output manually.');
    }
  }
  async function share() {
    const encoded = encodeToolHash(
      net02Tool,
      { input: { address }, options: {} },
      { includeInput: consent.included },
    );
    if (!encoded.ok) {
      setMessage(encoded.message);
      return;
    }
    await copy(
      location.origin + location.pathname + encoded.hash,
      encoded.includesInput
        ? 'Link copied with your address.'
        : 'Link copied without your address.',
    );
  }
  const output = result?.ok ? result.output : null;
  const reachability =
    output?.globallyReachable === null
      ? 'Unspecified'
      : output?.globallyReachable
        ? 'Yes'
        : 'No';
  // A kept result is marked while a change waits to run or the input has errors, and it can't be
  // copied until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!output;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!output && !locked });
  return (
    <div className="tool-workbench" data-tool-id="NET-02">
      <form className="tool-panel" onSubmit={run} noValidate>
        <div className="field-group">
          <LabelRow sample={address === net02Tool.sample.input.address}>
            <label className="field-label" htmlFor={inputId}>
              IPv4 address
            </label>
          </LabelRow>
          <input
            id={inputId}
            ref={consent.field}
            className="text-input mono"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={address}
            onChange={(e) => {
              // The result stays until the live run replaces it (#6).
              setAddress(e.target.value);
              setMessage('');
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
            placeholder="100.64.1.20"
          />
          <p className="field-hint">
            Four decimal octets, without spaces, leading zeros, ports or a
            /prefix.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Classify IPv4
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(inputId, net02Tool.sample.input.address);
              setAddress(net02Tool.sample.input.address);
              consent.reset();
              cue.arm(classify(net02Tool.sample.input.address));
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(inputId, '');
              live.handled(['']);
              runId.current++;
              setFieldErrors([]);
              setAddress('');
              setResult(null);
              setMessage('');
              consent.reset();
            }}
          >
            Clear
          </button>
        </div>
        <ResultCue cue={cue} />
        <p className="field-hint">
          For subnet calculations, use the{' '}
          <a href="/tools/ipv4-cidr-calculator/">IPv4 CIDR Calculator</a>.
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
                onChange={(e) => consent.set(e.target.checked)}
              />
              Include my address in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read the address. Links may appear in history or chat logs.'
              : 'Links exclude the address by default. Opened links wait for Classify IPv4.'}
          </p>
        </div>
      </form>
      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="IPv4 classification result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
          <button
            type="button"
            className="btn btn-subtle"
            disabled={!output || locked}
            onClick={() =>
              output &&
              void copy(JSON.stringify(output, null, 2), 'JSON result copied.')
            }
          >
            Copy JSON
          </button>
        </div>
        {!result && (
          <p className="muted-copy">
            Enter an address to classify it as you type, or select Classify
            IPv4. No lookup or live probe runs.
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
        {output && (
          <>
            <dl className="kv-grid">
              <div className="kv-item kv-wide">
                <dt>Canonical IPv4</dt>
                <dd className="mono" data-field="address">
                  {output.address}
                </dd>
              </div>
              <div className="kv-item kv-wide">
                <dt>Category / purpose</dt>
                <dd data-field="scope">{output.scope}</dd>
              </div>
              <div className="kv-item">
                <dt>Matching CIDR block</dt>
                <dd className="mono" data-field="matchedCidr">
                  {output.matchedCidr ?? 'None in snapshot'}
                </dd>
              </div>
              <div className="kv-item">
                <dt>Global forwarding eligibility</dt>
                <dd data-field="globallyReachable">{reachability}</dd>
              </div>
              <div className="kv-item kv-wide">
                <dt>Flag basis</dt>
                <dd data-field="reachabilityBasis">
                  {output.reachabilityBasis}
                </dd>
              </div>
              <div className="kv-item">
                <dt>Unsigned 32-bit integer</dt>
                <dd className="mono" data-field="unsignedInteger">
                  {output.unsignedInteger}
                </dd>
              </div>
              <div className="kv-item">
                <dt>Hexadecimal</dt>
                <dd className="mono" data-field="hex">
                  {output.hex}
                </dd>
              </div>
              <div className="kv-item kv-wide">
                <dt>Dotted binary</dt>
                <dd className="mono" data-field="binary">
                  {output.binary}
                </dd>
              </div>
            </dl>
            <p className="result-note" data-field="note">
              {output.note}
            </p>
            <p className="field-hint">
              References:{' '}
              {output.rfc.map((number, i) => (
                <span key={number}>
                  {i ? ', ' : ''}
                  <a
                    href={'https://www.rfc-editor.org/rfc/rfc' + number}
                    rel="noreferrer"
                  >
                    RFC {number}
                  </a>
                </span>
              ))}
            </p>
            <p className="field-hint">
              Registry updated {output.registryUpdated}; checked{' '}
              {output.checkedOn}.{' '}
              <a
                href="https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml"
                rel="noreferrer"
              >
                IANA registry
              </a>
            </p>
            <details className="raw-json">
              <summary>Raw JSON output</summary>
              <CodeBlock className="mono" label="Raw JSON output" copyLabel="Copy raw JSON" disabled={locked} text={JSON.stringify(output, null, 2)} />
            </details>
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
