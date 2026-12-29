import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { decodeToolHash, watchSharedLinks, encodeToolHash, executeTool, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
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
import {
  CONCEPTS,
  matrixRow,
  PLATFORM_NAMES,
  PLATFORMS,
  RATING_NAMES,
  RATINGS,
  searchConcepts,
  type MapperOptions,
  type MapperOutput,
  type Note,
  type Platform,
  type Rating,
} from './logic.ts';
import { sql13Tool } from './tool.ts';
import { keepSelectAllInside } from '@dataopskit/ui/select-all';

function RatingBadge({ rating }: { rating: Rating }) {
  return <span className={`sql13-rating sql13-rating-${rating}`}>{RATING_NAMES[rating]}</span>;
}

function Notes({ notes }: { notes: readonly Note[] }) {
  if (!notes.length) return null;
  return (
    <ul className="sql13-notes">
      {notes.map((n) => (
        <li key={n.code} className={n.level === 'info' ? 'sql13-note-info' : 'sql13-note'} data-code={n.code}>
          {n.message}
        </li>
      ))}
    </ul>
  );
}

function PlatformSelect({ id, label, value, onChange }: { id: string; label: string; value: Platform; onChange: (p: Platform) => void }) {
  return (
    <div className="field-group">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select id={id} className="text-input" value={value} onChange={(e) => onChange(e.target.value as Platform)}>
        {PLATFORMS.map((p) => (
          <option key={p} value={p}>
            {PLATFORM_NAMES[p]}
          </option>
        ))}
      </select>
    </div>
  );
}

function Matrix() {
  const searchId = useId();
  const [query, setQuery] = useState('');
  const rows = useMemo(() => searchConcepts(query).map((c) => ({ concept: c, cells: matrixRow(c) })), [query]);
  return (
    <section className="tool-panel sql13-matrix" aria-labelledby="sql13-matrix-heading">
      <h2 id="sql13-matrix-heading" className="panel-title">
        Reference matrix
      </h2>
      <p className="muted-copy">
        {CONCEPTS.length} common types on all six platforms. A label under a type says what to check; open it for the reason.
      </p>
      <div className="field-group">
        <label className="field-label" htmlFor={searchId}>
          Search types
        </label>
        <input
          id={searchId}
          className="text-input"
          type="search"
          value={query}
          placeholder="timestamp, DATETIME, decimal…"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <p className="field-hint" data-field="matrixCount" aria-live="polite">
        {rows.length === CONCEPTS.length ? `Showing all ${rows.length} types.` : `Showing ${rows.length} of ${CONCEPTS.length} types.`}
      </p>
      {rows.length > 0 && (
        <div className="sql13-table-wrap" role="region" aria-label="Type matrix table" tabIndex={0}>
          <table className="sql13-table">
            <thead>
              <tr>
                <th scope="col">Type</th>
                {PLATFORMS.map((p) => (
                  <th scope="col" key={p}>
                    {PLATFORM_NAMES[p]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ concept, cells }) => (
                <tr key={concept.id} data-concept={concept.id}>
                  <th scope="row">
                    {concept.label}
                    <span className="sql13-group">{concept.group}</span>
                  </th>
                  {PLATFORMS.map((p) => {
                    const cell = cells[p];
                    const why = cell.notes.filter((n) => n.level !== 'info');
                    return (
                      <td key={p} data-platform={p} data-rating={cell.rating}>
                        <code className="sql13-type">{cell.sql}</code>
                        {cell.rating !== 'exact' && (
                          <details className="sql13-why">
                            <summary>
                              <RatingBadge rating={cell.rating} />
                            </summary>
                            <Notes notes={why} />
                          </details>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function Sql13ToolUi() {
  const typesId = useId(),
    sourceId = useId(),
    targetId = useId(),
    shareId = useId(),
    errorId = useId();
  const [types, setTypes] = useState(sql13Tool.sample.input.types);
  const [options, setOptions] = useState<MapperOptions>(sql13Tool.sample.options);
  const [result, setResult] = useState<ToolResult<MapperOutput> | null>(null);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);
  // Live results (#6): map once typing pauses. A blank box clears the result.
  const live = useLiveRun(() => {
    if (!types.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
    } else void mapNow(types, options, 'live');
  }, [types, options.source, options.target]);

  /**
   * Fills the form from a #state= link. Never runs the tool (D-012). A link that can't be read
   * changes nothing and says so in an alert; `onValid` runs only once the link has been read, so
   * nothing announces "Loaded" before then. Returns false when the page has no link state to restore.
   */
  function restoreLink(hash: string, onValid?: () => void): boolean {
    const decoded = decodeToolHash(sql13Tool, hash);
    if (!decoded.ok) {
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    onValid?.();
    if (decoded.input || decoded.options) {
      // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
      live.pause();
      runId.current++;
      setFieldErrors([]);
    }
    if (decoded.input) {
      setTypes(decoded.input.types);
      consent.reset();
    }
    if (decoded.options) setOptions(decoded.options);
    return !!(decoded.input || decoded.options);
  }
  useEffect(() => {
    // No link: show the sample's result, as a manual run so no live run follows.
    if (!restoreLink(location.hash)) void mapNow(sql13Tool.sample.input.types, sql13Tool.sample.options);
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
  async function mapNow(next = types, opt = options, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') live.handled([next, opt.source, opt.target]);
    const id = ++runId.current;
    setLinkError('');
    const r = await executeTool(sql13Tool, { types: next }, opt);
    if (id !== runId.current) return;
    if (mode === 'live') {
      // The message stays: it may be "Link copied" from a copy right after the edit. The edit itself
      // cleared any older one.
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
      const { lines, failed } = r.output;
      const flagged = lines.length - failed - r.output.counts.exact;
      setMessage(
        `Mapped ${lines.length - failed} ${lines.length - failed === 1 ? 'type' : 'types'} from ${PLATFORM_NAMES[opt.source]} to ${PLATFORM_NAMES[opt.target]}: ${r.output.counts.exact} exact, ${flagged} to check${failed ? `, ${failed} not read` : ''}.`,
      );
    } else setMessage('');
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    cue.arm(mapNow());
  }

  /** A platform change keeps the result until the live run replaces it (#6). */
  function setPlatforms(next: MapperOptions) {
    setOptions(next);
    setMessage('');
  }

  async function copy(text: string, note: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(note);
    } catch {
      setMessage('Clipboard unavailable. Select and copy the text manually.');
    }
  }

  async function share() {
    const state = encodeToolHash(sql13Tool, { input: { types }, options }, { includeInput: consent.included });
    if (!state.ok) {
      setMessage(state.message);
      return;
    }
    await copy(location.origin + location.pathname + state.hash, state.includesInput ? 'Link copied with input.' : 'Link copied without input.');
  }

  const output = result?.ok ? result.output : null;
  // A kept result is marked while a change waits to run or the input has errors, and it can't be
  // copied until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!output;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!output && !locked });
  return (
    <div className="tool-workbench sql13" data-tool-id="SQL-13">
      <form className="tool-panel" onSubmit={submit} noValidate aria-label="Types to map">
        <div className="sql13-platforms">
          <PlatformSelect id={sourceId} label="From" value={options.source} onChange={(source) => setPlatforms({ ...options, source })} />
          <button
            type="button"
            className="btn btn-subtle sql13-swap"
            onClick={() => setPlatforms({ source: options.target, target: options.source })}
          >
            Swap
          </button>
          <PlatformSelect id={targetId} label="To" value={options.target} onChange={(target) => setPlatforms({ ...options, target })} />
        </div>
        <div className="field-group">
          <LabelRow sample={types === sql13Tool.sample.input.types}>
            <label className="field-label" htmlFor={typesId}>
              Types or a column list
            </label>
          </LabelRow>
          <textarea
            id={typesId}
            ref={consent.field}
            className="text-input mono sql13-input"
            rows={10}
            value={types}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setTypes(e.target.value);
              setMessage('');
            }}
            onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                cue.arm(mapNow());
              }
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
          />
          <p className="field-hint">
            One type per line, such as NUMBER(12,2), or column_name TYPE. A pasted CREATE TABLE works too: constraints,
            defaults and comments are left out.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Map types
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(typesId, sql13Tool.sample.input.types);
              setTypes(sql13Tool.sample.input.types);
              consent.reset();
              setOptions(sql13Tool.sample.options);
              cue.arm(mapNow(sql13Tool.sample.input.types, sql13Tool.sample.options));
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(typesId, '');
              live.handled(['', options.source, options.target]);
              runId.current++;
              setFieldErrors([]);
              setTypes('');
              setResult(null);
              setMessage('');
              consent.reset();
            }}
          >
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={() => void share()}>
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={shareId}>
              <input id={shareId} type="checkbox" checked={consent.included} onChange={(e) => consent.set(e.target.checked)} />
              Include input in link
            </label>
          </div>
          <p className="field-hint">
            {consent.included
              ? 'Anyone with the link can read the types and column names, including in history or chat logs.'
              : 'Links contain the two platforms only by default. Opening a link never runs it.'}
          </p>
        </div>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Mapped types"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
        </div>
        {!result && (
          <p className="muted-copy">
            Pick the two platforms and map the types. Each one is rated exact, check precision, behaves differently or no
            equivalent, with the reason.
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
            <dl className="kpi-grid">
              {RATINGS.map((r, i) => (
                <div key={r} className={i === 0 ? 'kpi-card kpi-card-primary' : 'kpi-card'}>
                  <dt className="kpi-label">{RATING_NAMES[r]}</dt>
                  <dd className="kpi-value" data-field={`count-${r}`}>
                    {output.counts[r]}
                  </dd>
                </div>
              ))}
            </dl>
            {result?.diagnostics.length ? (
              <div className="diagnostic-list">
                {result.diagnostics.map((d) => (
                  <p key={d.code} className={`diagnostic diagnostic-${d.level}`} data-code={d.code}>
                    {d.message}
                  </p>
                ))}
              </div>
            ) : null}
            <div className="sql13-table-wrap" role="region" aria-label="Mapped types table" tabIndex={0}>
              <table className="sql13-table">
                <thead>
                  <tr>
                    <th scope="col">Column</th>
                    <th scope="col">{PLATFORM_NAMES[output.source]}</th>
                    <th scope="col">{PLATFORM_NAMES[output.target]}</th>
                    <th scope="col">Rating and notes</th>
                  </tr>
                </thead>
                <tbody>
                  {output.lines.map((l, index) => (
                    <tr key={index} data-line={l.line} data-rating={l.rating ?? 'error'}>
                      <th scope="row" className="mono">
                        {l.column ?? `Line ${l.line}`}
                      </th>
                      <td>
                        <code className="sql13-type">{l.sourceType}</code>
                      </td>
                      <td>{l.ok ? <code className="sql13-type">{l.sql}</code> : '—'}</td>
                      <td>
                        {l.rating ? (
                          <>
                            <RatingBadge rating={l.rating} />
                            <Notes notes={l.notes} />
                          </>
                        ) : (
                          <p className="sql13-error">Not read: {l.error}</p>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {output.columnList && (
              <div className="kv-item">
                <h3 className="kpi-label">Column list for {PLATFORM_NAMES[output.target]}</h3>
                {/* Focusable, so Cmd/Ctrl + A selects only the list (#53); Copy column list is below. */}
                <pre
                  className="mono sql13-columns"
                  data-field="columnList"
                  role="region"
                  aria-label={`Column list for ${PLATFORM_NAMES[output.target]}`}
                  tabIndex={0}
                  onKeyDown={(event) => keepSelectAllInside(event, event.currentTarget)}
                >
                  {output.columnList}
                </pre>
                <button
                  type="button"
                  className="btn btn-subtle"
                  disabled={locked || result?.diagnostics.some(d => d.code === 'COLUMN_NAME_COLLISION')}
                  onClick={() => void copy(output.columnList, 'Column list copied.')}
                >
                  Copy column list
                </button>
              </div>
            )}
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

      <Matrix />
    </div>
  );
}
