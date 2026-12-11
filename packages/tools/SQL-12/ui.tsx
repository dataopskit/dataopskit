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
import { FieldError, LiveStatus, StaleNotice } from '@dataopskit/ui';
import {
  DIALECTS,
  DIALECT_LABELS,
  type Dialect,
  type TargetStatus,
  type TranslateOptions,
  type TranslateOutput,
} from './logic.ts';
import { sql12Tool } from './tool.ts';

const STATUS_TEXT: Record<TargetStatus, string> = {
  exact: 'Exact',
  lossy: 'Check notes',
  incomplete: 'Incomplete',
};

/** Shows spaces and line breaks in sample output, which matter in padded names. */
const visible = (s: string) => s.replace(/ /g, '·').replace(/\n/g, '↵').replace(/\t/g, '⇥');

export function Sql12ToolUi() {
  const patternId = useId(),
    fromId = useId(),
    shareId = useId(),
    errorId = useId();
  const [pattern, setPattern] = useState(sql12Tool.sample.input.pattern);
  const [options, setOptions] = useState<TranslateOptions>(sql12Tool.sample.options);
  const [result, setResult] = useState<ToolResult<TranslateOutput> | null>(null);
  const [includeInput, setIncludeInput] = useState(false),
    [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);
  // Live results (#6): translate once typing pauses. A blank field just clears its errors.
  const live = useLiveRun(() => {
    if (!pattern.trim()) setFieldErrors([]);
    else void translate(pattern, options, 'live');
  }, [pattern, options.from]);
  /**
   * Fills the form from a #state= link. Never runs the tool (D-012). A link that can't be read
   * changes nothing and says so in an alert; `onValid` runs only once the link has been read, so
   * nothing announces "Loaded" before then.
   */
  function restoreLink(hash: string, onValid?: () => void) {
    const decoded = decodeToolHash(sql12Tool, hash);
    if (!decoded.ok) {
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return;
    }
    setLinkError('');
    onValid?.();
    if (decoded.input || decoded.options) {
      // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
      live.pause();
      runId.current++;
      setFieldErrors([]);
    }
    if (decoded.input) setPattern(decoded.input.pattern);
    if (decoded.options) setOptions(decoded.options);
  }
  useEffect(() => {
    restoreLink(location.hash);
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      restoreLink(hash, () => {
        setResult(null);
        setMessage('Loaded the new link. Nothing ran: run it when you are ready.');
      });
    });
  }, []);
  /**
   * A manual run (the button, Try a sample) replaces the result, errors included, and announces a
   * summary. A live run stays quiet; one that fails keeps the last valid result and shows the
   * errors under the field (#6).
   */
  async function translate(next = pattern, opt = options, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') live.handled([next, opt.from]);
    const id = ++runId.current;
    setLinkError('');
    const r = await executeTool(sql12Tool, { pattern: next }, opt);
    if (id !== runId.current) return;
    if (mode === 'live') {
      setMessage('');
      if (r.ok) {
        setFieldErrors([]);
        setResult(r);
      } else {
        setFieldErrors(r.diagnostics);
        setResult((current) => (current?.ok ? current : null));
      }
      return;
    }
    setFieldErrors([]);
    setResult(r);
    if (r.ok) {
      const n = (s: TargetStatus) => r.output.targets.filter((t) => t.status === s).length;
      setMessage(
        `Translated from ${DIALECT_LABELS[opt.from]} to ${r.output.targets.length} dialects: ${n('exact')} exact, ${n('lossy')} with notes, ${n('incomplete')} incomplete.`,
      );
    } else setMessage('');
  }
  function run(e: FormEvent) {
    e.preventDefault();
    void translate();
  }
  async function copy(text: string, note: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(note);
    } catch {
      setMessage('Clipboard unavailable. Select and copy the pattern manually.');
    }
  }
  async function share() {
    const state = encodeToolHash(sql12Tool, { input: { pattern }, options }, { includeInput });
    if (!state.ok) {
      setMessage(state.message);
      return;
    }
    await copy(
      location.origin + location.pathname + state.hash,
      state.includesInput ? 'Link copied with input.' : 'Link copied without input.',
    );
  }
  const output = result?.ok ? result.output : null;
  const targetDialects = output ? output.targets.map((t) => t.dialect) : [];
  // A kept result is marked while a change waits to run or the input has errors, and it can't be
  // copied until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!output;
  const locked = live.pending || stale;
  return (
    <div className="tool-workbench sql12" data-tool-id="SQL-12">
      <form className="tool-panel" onSubmit={run} noValidate>
        <div className="field-group">
          <label className="field-label" htmlFor={fromId}>
            Source dialect
          </label>
          <select
            id={fromId}
            className="text-input"
            value={options.from}
            onChange={(e) => setOptions({ from: e.target.value as Dialect })}
          >
            {DIALECTS.map((d) => (
              <option key={d} value={d}>
                {DIALECT_LABELS[d]}
              </option>
            ))}
          </select>
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={patternId}>
            Date format string
          </label>
          <input
            id={patternId}
            className="text-input mono"
            type="text"
            value={pattern}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              // The result stays until the live run replaces it (#6).
              setPattern(e.target.value);
              setMessage('');
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
          />
          <p className="field-hint">
            Examples: YYYY-MM-DD HH24:MI:SS (Snowflake), yyyy-MM-dd&apos;T&apos;HH:mm:ss (Spark), %Y-%m-%d
            %H:%M:%S (Python).
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Translate format
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setPattern(sql12Tool.sample.input.pattern);
              setOptions(sql12Tool.sample.options);
              void translate(sql12Tool.sample.input.pattern, sql12Tool.sample.options);
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              live.handled(['', options.from]);
              runId.current++;
              setFieldErrors([]);
              setPattern('');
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
            <button type="button" className="btn btn-subtle" onClick={() => void share()}>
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
              ? 'Anyone with the link can read the format string, including in history or chat logs.'
              : 'Links contain the source dialect only by default. Opening a link never runs it.'}
          </p>
        </div>
      </form>
      <section
        className="tool-panel result-panel"
        aria-label="Translated date formats"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Local result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
        </div>
        {!result && (
          <p className="muted-copy">
            Pick the source dialect and translate. Every result is checked on one fixed timestamp, and
            tokens without an exact equivalent are flagged, never guessed.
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
        <StaleNotice stale={stale} />
        {output && (
          <>
            <div className="kv-item">
              <h3 className="kpi-label">Sample in {DIALECT_LABELS[output.from]}</h3>
              <p className="mono sql12-sample" data-field="sourceSample">
                {visible(output.sourceSample)}
              </p>
              <p className="field-hint">{output.sampleLabel}. A middle dot (·) marks a space.</p>
            </div>
            {result?.diagnostics.length ? (
              <div className="diagnostic-list" data-field="sourceDiagnostics">
                {result.diagnostics.map((d, i) => (
                  <p key={i} className={`diagnostic diagnostic-${d.level}`}>
                    <strong>{d.code}</strong>: {d.message}
                  </p>
                ))}
              </div>
            ) : null}
            <ul className="sql12-targets">
              {output.targets.map((t) => (
                <li key={t.dialect} className="kv-item sql12-target" data-target={t.dialect}>
                  <div className="sql12-target-head">
                    <h3 className="kpi-label">{t.label}</h3>
                    <span className={`sql12-status sql12-status-${t.status}`} data-field="status">
                      {STATUS_TEXT[t.status]}
                    </span>
                  </div>
                  <p className="mono sql12-pattern" data-field="pattern">
                    {t.pattern || '(nothing translatable)'}
                  </p>
                  <p className="mono sql12-sample" data-field="sample">
                    <span className="visually-hidden">Sample output: </span>
                    {visible(t.sample)}
                  </p>
                  {t.dialect !== 'iso8601' && t.pattern && (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      disabled={locked}
                      onClick={() => void copy(t.pattern, `${t.label} pattern copied.`)}
                    >
                      Copy {t.label}
                    </button>
                  )}
                  {t.diagnostics.length > 0 && (
                    <ul className="sql12-notes">
                      {t.diagnostics.map((d, i) => (
                        <li key={i} className={`diagnostic diagnostic-${d.level}`}>
                          <strong>{d.code}</strong>: {d.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
            <h3 className="kpi-label">Token by token</h3>
            <div
              className="sql12-table-wrap"
              role="region"
              aria-label="Token breakdown table"
              tabIndex={0}
            >
              <table className="sql12-table">
                <caption>
                  Each token of the {DIALECT_LABELS[output.from]} pattern, its meaning, its sample output and its
                  equivalent in every other dialect. — means no equivalent; ≈ means the output differs.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Token</th>
                    <th scope="col">Meaning</th>
                    <th scope="col">Sample</th>
                    {targetDialects.map((d) => (
                      <th scope="col" key={d}>
                        {DIALECT_LABELS[d]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {output.tokens.map((row, i) => (
                    <tr key={i} data-kind={row.kind}>
                      <th scope="row" className="mono">
                        {visible(row.raw)}
                      </th>
                      <td>{row.meaning}</td>
                      <td className="mono">{visible(row.sample)}</td>
                      {targetDialects.map((d) => {
                        const e = row.equivalents[d];
                        if (!e) return <td key={d} />;
                        if (e.code === null)
                          return (
                            <td key={d} className="sql12-none" title={e.reason}>
                              —<span className="visually-hidden"> no equivalent: {e.reason}</span>
                            </td>
                          );
                        return (
                          <td key={d} className={`mono${e.status === 'lossy' ? ' sql12-lossy' : ''}`} title={e.reason}>
                            {e.status === 'lossy' ? '≈ ' : ''}
                            {visible(e.code)}
                            {e.status === 'lossy' && <span className="visually-hidden"> (differs: {e.reason})</span>}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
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
