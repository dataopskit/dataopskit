import { useState, useEffect, useId } from 'react';
import { decodeToolHash, encodeToolHash, sessionStore, takeHandoff, watchSharedLinks, type Diagnostic } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { CodeBlock, DiagnosticText, FieldError, LabelRow, LiveStatus, StaleNotice } from '@dataopskit/ui';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { blank, run, parts, partitions, type Input, type Options } from './logic.ts';
import { cld03Tool } from './tool.ts';
const tool = cld03Tool;

const labels = {
  arn: 'AWS ARN',
  partition: 'Partition',
  service: 'Service',
  region: 'Region',
  account: 'Account ID',
  resource: 'Resource',
};
/** The sample as Build shows it: the parts Parse reads from its ARN. */
const parsedSample = run(tool.sample.input, { mode: 'parse' });
const sampleFields: Input = parsedSample.ok ? { ...tool.sample.input, ...parsedSample.output } : tool.sample.input;

export function Cld03ToolUi() {
  const id = useId();
  const [input, setInput] = useState(tool.sample.input);
  const [mode, setMode] = useState<Options['mode']>('parse');
  const [result, setResult] = useState<ReturnType<typeof run> | null>(null);
  const [errors, setErrors] = useState<Diagnostic[]>([]);
  const consent = useShareConsent();
  const [message, say] = useState('');
  const live = useLiveRun(() => {
    if (mode === 'parse' && !input.arn.trim()) {
      setErrors([]);
      setResult(null);
      return;
    }
    const r = run(input, { mode });
    setErrors(r.ok ? [] : r.diagnostics);
    setResult((prev) => (r.ok ? r : prev?.ok ? prev : null));
  }, [input, mode]);
  function apply(next: Input, m: Options['mode'], clear = false) {
    live.handled([next, m]);
    setInput(next);
    setMode(m);
    setErrors([]);
    consent.reset();
    say('');
    setResult(clear ? null : run(next, { mode: m }));
  }
  useEffect(() => {
    function restoreLink(hash: string, checkHandoff = false) {
      const state = decodeToolHash(tool, hash);
      if (state.ok && !state.input && !state.options) {
        if (checkHandoff) {
          const h = takeHandoff(sessionStore(), cld03Tool);
          if (!h.ok) {
            live.pause();
            consent.reset();
            setErrors([]);
            setResult(null);
            say(`${h.message} (${h.code})`);
            return;
          }
          if (h.handoff) {
            live.pause();
            consent.reset();
            setErrors([]);
            setResult(null);
            setInput(h.handoff.input);
            setMode(h.handoff.options.mode);
            say(`Opened ${h.handoff.what ?? 'from your paste'}. Run to check the ARN.`);
            return;
          }
        }
        apply(tool.sample.input, 'parse');
        return;
      }
      live.pause();
      consent.reset();
      setErrors([]);
      setResult(null);
      if (!state.ok) {
        setResult({ ok: false, diagnostics: [{ level: 'error', code: 'INVALID_HASH', message: state.message }] });
        return;
      }
      if (state.input) setInput(state.input);
      setMode(state.options?.mode ?? 'parse');
      say('Shared settings loaded. Run to check the ARN.');
    }
    restoreLink(window.location.hash, true);
    return watchSharedLinks((hash) => restoreLink(hash, false));
  }, []);
  const stale = errors.length > 0 && !!result?.ok;
  const locked = stale || live.pending;
  const out = result?.ok ? result.output : null;
  /** Only the fields of the current mode are on the page, so undo covers those. */
  function replaceFields(next: Input) {
    for (const key of Object.keys(next) as (keyof Input)[]) replaceFieldText(id + key, next[key]);
  }
  async function share() {
    // A mode switch can leave previous values in hidden fields. Only share the visible form.
    const visible = mode === 'parse' ? { ...blank, arn: input.arn } : { ...input, arn: '' };
    const state = encodeToolHash(
      tool,
      { options: { mode }, input: consent.included ? visible : undefined },
      { includeInput: consent.included },
    );
    if (!state.ok) return say(state.message);
    try {
      await navigator.clipboard.writeText(location.origin + location.pathname + state.hash);
      say(consent.included ? 'Link copied with ARN fields.' : 'Link copied without input.');
    } catch {
      say('Clipboard unavailable.');
    }
  }
  const shownFields = mode === 'parse' ? ['arn' as const] : parts;
  const isSample = shownFields.every((k) => input[k] === sampleFields[k]);
  return (
    <div className="cld03 tool-stack">
      <form
        className="tool-panel"
        onSubmit={(e) => {
          e.preventDefault();
          apply(input, mode);
        }}
      >
        <div className="field-group">
          <label className="field-label" htmlFor={id}>
            Mode
          </label>
          <select
            id={id}
            className="text-input"
            value={mode}
            onChange={(e) => {
              const m = e.target.value as Options['mode'];
              const parsed = run(input, { mode });
              const next = parsed.ok
                ? (Object.fromEntries(
                    Object.keys(blank).map((k) => [k, parsed.output[k as keyof Input]]),
                  ) as Input)
                : input;
              apply(next, m, !parsed.ok);
            }}
          >
            <option value="parse">Parse an ARN</option>
            <option value="build">Build from fields</option>
          </select>
        </div>
        <div className="fields">
          {shownFields.map((k) => {
            const attrs = {
              id: id + k,
              value: input[k],
              className: 'text-input mono',
              'aria-invalid': errors.length ? true : undefined,
              'aria-describedby': id + 'errors',
              onChange: (e: { target: { value: string } }) => {
                setInput({ ...input, [k]: e.target.value });
                say('');
              },
            };
            return (
              <div key={k} className="field-group">
                <LabelRow sample={isSample && k === shownFields[0]}>
                  <label className="field-label" htmlFor={id + k}>
                    {labels[k]}
                  </label>
                </LabelRow>
                {k === 'partition' ? (
                  <select {...attrs}>
                    {partitions.map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                ) : (
                  <input {...attrs} ref={consent.field} spellCheck={false} autoComplete="off" />
                )}
              </div>
            );
          })}
        </div>
        <p className="field-hint">
          Keep empty fields for global resources. For S3 objects, enter the bucket and key together in Resource.
        </p>
        <FieldError id={id + 'errors'} problems={errors} />
        <div className="button-row">
          <button className="btn btn-primary" type="submit">
            {mode === 'parse' ? 'Parse ARN' : 'Build ARN'}
          </button>
          <button className="btn" type="button" onClick={() => { replaceFields(tool.sample.input); apply(tool.sample.input, 'parse'); }}>
            Try a sample
          </button>
          <button className="btn" type="button" onClick={() => { replaceFields(blank); apply(blank, mode, true); }}>
            Clear
          </button>
        </div>
        <div className="share-box">
          <div className="share-row">
            <button className="btn btn-subtle" type="button" onClick={share}>
              Copy share link
            </button>
            <label>
              <input
                type="checkbox"
                checked={consent.included}
                onChange={(e) => {
                  consent.set(e.target.checked);
                  say('');
                }}
              />{' '}
              Include input in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can see the ARN fields, including account IDs.'
              : 'Only the mode is shared.'}
          </p>
        </div>
      </form>
      <section
        className="tool-panel result-panel"
        aria-label="ARN result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
        </div>
        {stale && <StaleNotice stale />}
        {!result && <p className="muted-copy">Paste an ARN or build one from fields.</p>}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p key={d.code} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        {out && (
          <>
            <CodeBlock label="ARN" data-field="arn" text={out.arn} disabled={locked} />
            {result?.diagnostics.map((d) => (
              <p key={d.code} className="result-note">
                {d.message}
              </p>
            ))}
            <dl className="kv-list">
              {parts.map((k) => (
                <div key={k}>
                  <dt>{labels[k]}</dt>
                  <dd className="mono">{out[k] || 'Empty'}</dd>
                </div>
              ))}
              {out.resourceType && (
                <div>
                  <dt>Resource type</dt>
                  <dd>
                    {out.resourceType} (separator {out.separator})
                  </dd>
                </div>
              )}
              <div>
                <dt>Resource ID or path</dt>
                <dd className="mono">{out.identifier}</dd>
              </div>
            </dl>
          </>
        )}
        <p role="status" className="toast-status">
          {message}
        </p>
      </section>
    </div>
  );
}
