import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { executeTool, sendHandoff, sessionStore, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { ChartFrame, colorClass } from '@dataopskit/charts';
import { layoutSegments } from '@dataopskit/charts/geometry';
import { decodedJson, segmentLengths, tokenLifetime, type Lifetime, type SegmentLengths } from './logic.ts';
import type { JwtOutput } from './logic.ts';
import { idn01Tool } from './tool.ts';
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

/** Where a numeric date claim can go (#128). Only the number is sent, never the token. */
const EPOCH_CONVERTER = { id: 'ORC-04', slug: 'unix-epoch-converter' };
const DATE_CLAIMS = [
  ['exp', 'Expires (exp)', 'expiry'],
  ['nbf', 'Not before (nbf)', 'notBefore'],
  ['iat', 'Issued at (iat)', 'issuedAt'],
] as const;

const STRIP_W = 560;
const SEGMENTS = [
  { key: 'header', label: 'Header', target: 'idn01-header' },
  { key: 'payload', label: 'Payload (claims)', target: 'idn01-claims' },
  { key: 'signature', label: 'Signature', target: 'idn01-signature' },
] as const;

/**
 * The token's three parts to scale by length (#140). Selecting one (click, or Enter on the
 * active part) moves focus to its decoded section. Only lengths are drawn: no token text.
 */
function SegmentStrip({ lengths }: { lengths: SegmentLengths }) {
  const activeRef = useRef<number | null>(null);
  const boxes = layoutSegments(
    SEGMENTS.map((s) => ({ key: s.key, label: s.label, value: lengths[s.key] })),
    STRIP_W,
    3,
  );
  const jump = (i: number | null) => {
    const target = i === null ? null : SEGMENTS[i];
    if (target) document.getElementById(target.target)?.focus();
  };
  const total = lengths.header + lengths.payload + lengths.signature;
  return (
    <div
      className="idn01-strip"
      data-field="segments"
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && activeRef.current !== null) {
          e.preventDefault();
          jump(activeRef.current);
        }
      }}
    >
      <ChartFrame
        title="Token parts by length"
        desc={`Header ${lengths.header}, payload ${lengths.payload} and signature ${lengths.signature} base64url characters.`}
        width={STRIP_W}
        height={18}
        items={SEGMENTS.map((s) => {
          const n = lengths[s.key];
          return `${s.label}: ${n.toLocaleString('en-US')} characters (${total ? Math.round((n / total) * 1000) / 10 : 0}%). Select to jump to it.`;
        })}
        legend={SEGMENTS.map((s, i) => ({ label: s.label, color: i }))}
      >
        {(active, set) => {
          activeRef.current = active;
          return boxes.map((b, i) =>
            b.width > 0 ? (
              <rect
                key={b.key}
                className={`dok-viz-mark idn01-segment ${colorClass(i)}${active === i ? ' dok-viz-active' : ''}`}
                data-segment={b.key}
                x={b.x}
                y={0}
                width={b.width}
                height={18}
                onPointerEnter={() => set(i)}
                onClick={() => jump(i)}
              />
            ) : null,
          );
        }}
      </ChartFrame>
    </div>
  );
}

const MARK_LABEL: Record<string, string> = { iat: 'Issued (iat)', nbf: 'Valid from (nbf)', now: 'Now', exp: 'Expires (exp)' };
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');

/** Relative time in the largest whole unit, e.g. "in 3 h" or "2 d ago". */
function relative(seconds: number): string {
  const a = Math.abs(seconds);
  const [n, unit] = a >= 86400 ? [a / 86400, 'd'] : a >= 3600 ? [a / 3600, 'h'] : a >= 60 ? [a / 60, 'min'] : [a, 's'];
  const text = `${Math.floor(n)} ${unit}`;
  return seconds >= 0 ? `in ${text}` : `${text} ago`;
}

/** Where now sits in the token's lifetime (#140): elapsed, remaining, or past exp in red. */
function LifetimeStrip({ life }: { life: Lifetime }) {
  const span = life.domain.end - life.domain.start || 1;
  const x = (t: number) => Math.round(((t - life.domain.start) / span) * STRIP_W * 100) / 100;
  const stateText =
    life.state === 'expired'
      ? `Expired ${relative(life.end - life.now)}.`
      : life.state === 'not-yet-valid'
        ? `Not valid yet: nbf is ${relative(life.marks.find((m) => m.key === 'nbf')!.at - life.now)}.`
        : `${life.elapsedPercent}% of the lifetime has passed; it expires ${relative(life.end - life.now)}.`;
  return (
    <div className="idn01-strip" data-field="lifetime" data-state={life.state}>
      <ChartFrame
        title="Token lifetime"
        desc={stateText}
        width={STRIP_W}
        height={22}
        items={life.marks.map((m) => `${MARK_LABEL[m.key]}: ${iso(m.at)}${m.key === 'now' ? '' : ` (${relative(m.at - life.now)})`}`)}
      >
        {(active, set) => (
          <>
            <rect className="idn01-track" x={x(life.start)} y={6} width={Math.max(1, x(life.end) - x(life.start))} height={10} rx={2} />
            {life.now > life.start && (
              <rect className="dok-viz-mark dok-viz-c1" x={x(life.start)} y={6} width={Math.max(1, x(Math.min(life.now, life.end)) - x(life.start))} height={10} rx={2} />
            )}
            {life.state === 'expired' && <rect className="dok-viz-negative" x={x(life.end)} y={6} width={Math.max(1, x(life.now) - x(life.end))} height={10} rx={2} />}
            {life.marks.map((m, i) => (
              <g key={m.key} className={`idn01-mark idn01-mark-${m.key}${active === i ? ' dok-viz-active' : ''}`} onPointerEnter={() => set(i)}>
                <line x1={x(m.at)} x2={x(m.at)} y1={0} y2={22} />
                <rect className="dok-viz-hit" x={x(m.at) - 6} y={0} width={12} height={22} />
              </g>
            ))}
          </>
        )}
      </ChartFrame>
      <p className="idn01-life-note" data-field="lifetimeState">
        {stateText}
      </p>
    </div>
  );
}

/**
 * `initialToken` replaces the sample on mount: the home page's drop zone hands over a JWT file's text
 * (issue #62). A `pasted` token (issue #7) is filled in but not decoded until the user asks.
 */
export function Idn01ToolUi({ initialToken, pasted = false }: { initialToken?: string; pasted?: boolean }) {
  const inputId = useId();
  const errorId = useId();
  const [token, setToken] = useState<string>(initialToken ?? idn01Tool.sample.input.token);
  /** Incremented on Clear so the browser drops the previous textarea's native undo stack. */
  const [clearGen, setClearGen] = useState(0);
  const [result, setResult] = useState<ToolResult<JwtOutput> | null>(null);
  const [copyMessage, setCopyMessage] = useState<string>(
    pasted ? 'Filled in with the pasted JWT. Select Decode to inspect it.' : '',
  );
  const [resultStatus, setResultStatus] = useState<string>('');
  /** Segment lengths and the decode time, kept with the result. The token text is not copied. */
  const [shape, setShape] = useState<{ lengths: SegmentLengths | null; now: number }>({ lengths: null, now: 0 });

  /** Errors from a live decode, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);

  // Live results (#6): decode once typing pauses. A blank field clears the result.
  const live = useLiveRun(() => {
    if (!token.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
      setResultStatus('');
    } else void runDecode(token, 'live');
  }, [token]);

  /**
   * A manual decode (the button, Ctrl+Enter, Try a sample) replaces the result, errors included.
   * A live decode that fails keeps the last valid result and shows the errors under the field.
   */
  async function runDecode(nextToken: string, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') live.handled([nextToken]);
    const id = ++runId.current;
    setCopyMessage('');
    const res = await executeTool(idn01Tool, { token: nextToken }, {});
    if (id !== runId.current) return;
    if (mode === 'live' && !res.ok) {
      setFieldErrors(res.diagnostics);
      setResult((current) => (current?.ok ? current : null));
      return;
    }
    setFieldErrors([]);
    setShape({ lengths: segmentLengths(nextToken), now: Date.now() / 1000 });
    setResult(res);
    if (res.ok) {
      const count = Object.keys(res.output.claims).length;
      setResultStatus(`Decoded JWT: ${count} ${count === 1 ? 'claim' : 'claims'}, signature not verified.`);
    } else {
      setResultStatus('');
    }
  }

  useEffect(() => {
    if (!pasted) void runDecode(initialToken ?? idn01Tool.sample.input.token);
    // Runs once, on mount.
  }, []);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    cue.arm(runDecode(token));
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      cue.arm(runDecode(token));
    }
  }

  function handleTrySample() {
    const sampleToken = idn01Tool.sample.input.token;
    replaceFieldText(inputId, sampleToken);
    setToken(sampleToken);
    cue.arm(runDecode(sampleToken));
  }

  function handleClear() {
    live.handled(['']);
    runId.current++;
    setFieldErrors([]);
    setToken('');
    setClearGen((n) => n + 1);
    setShape({ lengths: null, now: 0 });
    setResult(null);
    setResultStatus('');
    setCopyMessage('');
  }

  function sendClaim(claim: string, seconds: number) {
    const sent = sendHandoff(sessionStore(), idn01Tool.id, EPOCH_CONVERTER, {
      input: { value: String(seconds) },
      options: { direction: 'epoch-to-iso', unit: 'seconds' },
      what: `the ${claim} claim from ${idn01Tool.name}`,
    });
    if (sent.ok) location.assign(sent.href);
    else setCopyMessage(sent.message);
  }

  async function handleCopyJson() {
    if (!result || !result.ok) return;
    try {
      await navigator.clipboard.writeText(decodedJson(result.output));
      setCopyMessage('Copied decoded JSON to clipboard.');
    } catch {
      setCopyMessage('Clipboard unavailable. Select and copy the JSON output manually.');
    }
  }

  // A kept result is marked while a change waits to run or the token has errors, and nothing in it
  // can be copied or sent on until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!result?.ok;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!result?.ok && !locked });

  return (
    <div className="tool-workbench" data-tool-id="IDN-01">
      <form className="tool-panel" onSubmit={handleSubmit} noValidate>
        <div className="diagnostic diagnostic-warning" role="note">
          <strong>Decoded only — signature is NOT verified.</strong> Never treat decoded claims as
          trusted authentication or authorization.
        </div>

        <div className="field-group">
          <LabelRow sample={token === idn01Tool.sample.input.token}>
            <label className="field-label" htmlFor={inputId}>
              JWT / JWS token (3-part dot-separated)
            </label>
          </LabelRow>
          <textarea
            key={clearGen}
            id={inputId}
            name="token"
            className="text-input mono"
            rows={6}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            onKeyDown={handleKeyDown}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
            placeholder="header.payload.signature"
            spellCheck={false}
            autoComplete="off"
          />
          <p className="field-hint">
            Use a synthetic or redacted token. Limit: 128 KiB. Encrypted 5-part JWE tokens are not
            supported.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>

        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Decode
          </button>
          <button type="button" className="btn" onClick={handleTrySample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={handleClear}>
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />

        <p className="field-hint">
          Share links cannot include your token.
          Tokens are never written to the URL hash or browser storage.
        </p>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Decoded JWT result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Decoded claims</h2>
          <LiveStatus updating={live.pending} stale={stale} />
          <button
            type="button"
            className="btn btn-subtle"
            onClick={handleCopyJson}
            disabled={!result?.ok || locked}
          >
            Copy JSON
          </button>
        </div>

        {!result && (
          <p className="muted-copy" role="status" aria-live="polite">
            Paste a 3-part JWS/JWT or click Try a sample.
          </p>
        )}

        {result && !result.ok && (
          <div className="diagnostic-list" role="alert">
            {result.diagnostics.map((d, idx) => (
              <div key={`${d.code}-${idx}`} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </div>
            ))}
          </div>
        )}

        <StaleNotice stale={stale} />
        {result && result.ok && (
          <div className="result-content">
            <div className="diagnostic-list">
              {result.diagnostics.map((d, idx) => (
                <div key={`${d.code}-${idx}`} className={`diagnostic diagnostic-${d.level}`}>
                  <DiagnosticText code={d.code} message={d.message} level={d.level} />
                </div>
              ))}
            </div>

            {shape.lengths && <SegmentStrip lengths={shape.lengths} />}
            {(() => {
              const life = tokenLifetime(result.output.claims, shape.now);
              return life && <LifetimeStrip life={life} />;
            })()}

            <dl className="kv-grid">
              <div className="kv-item" id="idn01-signature" tabIndex={-1}>
                <dt>Signature segment</dt>
                <dd data-field="signatureSegment">{result.output.signaturePresent ? 'Present' : 'Empty'}</dd>
              </div>
              <div className="kv-item">
                <dt>Expiry observation</dt>
                <dd data-field="expiryObservation">{result.output.expiryObservation}</dd>
              </div>
              {DATE_CLAIMS.map(([claim, label, field]) => {
                const seconds = result.output.claims[claim];
                return (
                  <div className="kv-item" key={claim}>
                    <dt>{label}</dt>
                    <dd className="mono" data-field={field}>{result.output[field]}</dd>
                    {Number.isSafeInteger(seconds) && (
                      <dd className="kv-action">
                        <button type="button" className="btn btn-subtle" disabled={locked} onClick={() => sendClaim(claim, seconds as number)}>
                          Send {claim} to Epoch Converter <span aria-hidden="true">→</span>
                        </button>
                      </dd>
                    )}
                  </div>
                );
              })}
              <div className="kv-item">
                <dt>Not-before observation</dt>
                <dd data-field="notBeforeObservation">{result.output.notBeforeObservation}</dd>
              </div>
            </dl>

            <div>
              <h3 className="panel-title">Header</h3>
              <CodeBlock className="mono" data-field="header" id="idn01-header" tabIndex={-1} label="Header" copyLabel="Copy header JSON" disabled={locked} text={result.output.headerJson} />
            </div>

            <div>
              <h3 className="panel-title">Claims</h3>
              <CodeBlock className="mono" data-field="claims" id="idn01-claims" tabIndex={-1} label="Claims" copyLabel="Copy claims JSON" disabled={locked} text={result.output.claimsJson} />
            </div>
          </div>
        )}

        <p className="visually-hidden" role="status" data-field="resultStatus">
          {resultStatus}
        </p>

        <p className="toast-status" role="status" aria-live="polite">
          {copyMessage}
        </p>
      </section>
    </div>
  );
}

export default Idn01ToolUi;
