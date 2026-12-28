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
import { useShareConsent } from '@dataopskit/core/share-consent';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { DiagnosticText, FieldError, LabelRow, LiveStatus, ResultCue, StaleNotice, useResultCue } from '@dataopskit/ui';
import {
  DIALECT_LABELS,
  EPOCH_TOOL_PATH,
  EXAMPLE,
  SOURCES,
  SOURCE_LABELS,
  type ExampleReading,
  type Source,
  type TargetResult,
  type TargetStatus,
  type TokenRow,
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

const counts = (targets: TargetResult[]) => {
  const n = (s: TargetStatus) => targets.filter((t) => t.status === s).length;
  return `${n('exact')} exact, ${n('lossy')} with notes, ${n('incomplete')} incomplete`;
};

/**
 * What to do next for two errors (#150): a date pasted under a dialect can switch to An example
 * date, and an epoch number goes to the Unix Epoch Converter.
 */
function ErrorActions({ problems, onSwitch }: { problems: Diagnostic[]; onSwitch: () => void }) {
  const codes = new Set(problems.map((p) => p.code));
  return (
    <>
      {codes.has('LOOKS_LIKE_A_DATE') && (
        <p className="sql12-error-action">
          <button type="button" className="btn btn-subtle" onClick={onSwitch}>
            Use {SOURCE_LABELS[EXAMPLE]}
          </button>
        </p>
      )}
      {codes.has('EPOCH_NUMBER') && (
        <p className="sql12-error-action">
          Open the <a href={EPOCH_TOOL_PATH}>Unix Epoch Converter</a>.
        </p>
      )}
    </>
  );
}

export function Sql12ToolUi() {
  const patternId = useId(),
    fromId = useId(),
    shareId = useId(),
    errorId = useId(),
    readingName = useId();
  const [pattern, setPattern] = useState(sql12Tool.sample.input.pattern);
  const [options, setOptions] = useState<TranslateOptions>(sql12Tool.sample.options);
  const [result, setResult] = useState<ToolResult<TranslateOutput> | null>(null);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  /**
   * The reading of an ambiguous example the user chose, by its order ("Day, month, year"). It
   * stays while they edit, as long as the new example has a reading in that order (#150).
   */
  const [chosenOrder, setChosenOrder] = useState<string | null>(null);
  const runId = useRef(0);
  // Live results (#6): translate once typing pauses. A blank field clears the result.
  const live = useLiveRun(() => {
    if (!pattern.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
    } else void translate(pattern, options, 'live');
  }, [pattern, options.from]);
  /**
   * Fills the form from a #state= link. Never runs the tool (D-012). A link that can't be read
   * changes nothing and says so in an alert; `onValid` runs only once the link has been read, so
   * nothing announces "Loaded" before then. Returns false when the page has no link state to restore.
   */
  function restoreLink(hash: string, onValid?: () => void): boolean {
    const decoded = decodeToolHash(sql12Tool, hash);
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
      setPattern(decoded.input.pattern);
      consent.reset();
    }
    if (decoded.options) setOptions(decoded.options);
    return !!(decoded.input || decoded.options);
  }
  useEffect(() => {
    // No link: show the sample's result, as a manual run so no live run follows.
    if (!restoreLink(location.hash)) void translate(sql12Tool.sample.input.pattern, sql12Tool.sample.options);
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
    if (!r.ok) setMessage('');
    else if (!r.output.readings)
      setMessage(`Translated from ${SOURCE_LABELS[opt.from]} to ${r.output.targets.length} dialects: ${counts(r.output.targets)}.`);
    else if (r.output.readings.length === 1)
      setMessage(`Worked out the format of the example for ${r.output.targets.length} dialects: ${counts(r.output.targets)}.`);
    else
      setMessage(`The example can be read ${r.output.readings.length} ways. Choose the one you meant to see its formats.`);
  }
  function switchToExample() {
    const next: TranslateOptions = { from: EXAMPLE };
    setOptions(next);
    cue.arm(translate(pattern, next));
  }
  function choose(r: ExampleReading) {
    setChosenOrder(r.order);
    setMessage(`Showing the reading ${r.order.toLowerCase()}, ${r.date}: ${counts(r.targets)}.`);
  }
  function run(e: FormEvent) {
    e.preventDefault();
    cue.arm(translate());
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
    const state = encodeToolHash(sql12Tool, { input: { pattern }, options }, { includeInput: consent.included });
    if (!state.ok) {
      setMessage(state.message);
      return;
    }
    await copy(
      location.origin + location.pathname + state.hash,
      state.includesInput ? 'Link copied with input.' : 'Link copied without input.',
    );
  }
  const isExample = options.from === EXAMPLE;
  const output = result?.ok ? result.output : null;
  // An example with several readings shows its formats only once the user chooses one (#150).
  const readingList = output?.readings;
  const reading = readingList
    ? readingList.length === 1
      ? readingList[0]!
      : (readingList.find((r) => r.order === chosenOrder) ?? null)
    : null;
  const view: { tokens: TokenRow[]; targets: TargetResult[]; diagnostics: Diagnostic[] } | null = !output
    ? null
    : readingList
      ? reading && { tokens: reading.tokens, targets: reading.targets, diagnostics: reading.diagnostics }
      : { tokens: output.tokens, targets: output.targets, diagnostics: result?.ok ? result.diagnostics : [] };
  const targetDialects = view ? view.targets.map((t) => t.dialect) : [];
  // A kept result is marked while a change waits to run or the input has errors, and it can't be
  // copied until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!output;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!output && !locked });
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
            onChange={(e) => {
              setOptions({ from: e.target.value as Source });
              setMessage('');
            }}
          >
            {SOURCES.map((d) => (
              <option key={d} value={d}>
                {SOURCE_LABELS[d]}
              </option>
            ))}
          </select>
        </div>
        <div className="field-group">
          <LabelRow sample={pattern === sql12Tool.sample.input.pattern}>
            <label className="field-label" htmlFor={patternId}>
              {isExample ? 'Example date or time' : 'Date format string'}
            </label>
          </LabelRow>
          <input
            id={patternId}
            ref={consent.field}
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
            {isExample ? (
              <>Examples: 2026-12-12, 03/04/2026 15:04, Sat, 12 Dec 2026 10:30:00 +0000, 3:04 PM.</>
            ) : (
              <>
                Examples: YYYY-MM-DD HH24:MI:SS (Snowflake), yyyy-MM-dd&apos;T&apos;HH:mm:ss (Spark), %Y-%m-%d
                %H:%M:%S (Python). Have a date instead? Choose {SOURCE_LABELS[EXAMPLE]}.
              </>
            )}
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
          <ErrorActions problems={fieldErrors} onSwitch={switchToExample} />
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Translate format
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(patternId, sql12Tool.sample.input.pattern);
              setPattern(sql12Tool.sample.input.pattern);
              consent.reset();
              setOptions(sql12Tool.sample.options);
              cue.arm(translate(sql12Tool.sample.input.pattern, sql12Tool.sample.options));
            }}
          >
            Try a sample
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(patternId, '');
              live.handled(['', options.from]);
              runId.current++;
              setFieldErrors([]);
              setPattern('');
              setResult(null);
              setChosenOrder(null);
              setMessage('');
              consent.reset();
            }}
          >
            Clear
          </button>
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={() => void share()}>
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
              ? `Anyone with the link can read the ${isExample ? 'example date' : 'format string'}, including in history or chat logs.`
              : 'Links contain the source dialect only by default. Opening a link never runs it.'}
          </p>
        </div>
      </form>
      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Translated date formats"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
        </div>
        {!result && (
          <p className="muted-copy">
            Pick the source dialect and translate, or choose {SOURCE_LABELS[EXAMPLE]} to work out the format of a date
            you have. Every result is checked on a date, and tokens without an exact equivalent are flagged, never
            guessed.
          </p>
        )}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p key={d.code} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
            <ErrorActions problems={result.diagnostics} onSwitch={switchToExample} />
          </div>
        )}
        <StaleNotice stale={stale} />
        {output && readingList && (
          <>
            <div className="kv-item">
              <h3 className="kpi-label">Your example</h3>
              <p className="mono sql12-sample" data-field="sourceSample">
                {visible(output.sourceSample)}
              </p>
              {reading && (
                <p className="field-hint" data-field="readAs">
                  Read as {reading.date}. A middle dot (·) marks a space.
                </p>
              )}
            </div>
            <p className="result-note" data-field="writeOnly">
              These formats write a date as text (TO_CHAR, date_format, strftime). Reading text into a date (TO_DATE,
              to_timestamp, strptime) can follow different rules, such as lenient widths or the century of a two-digit
              year.
            </p>
            {readingList.length > 1 && (
              <fieldset className="sql12-readings" data-field="readings">
                <legend className="field-label">
                  This example can be read {readingList.length} ways. Choose the one you meant.
                </legend>
                {readingList.map((r) => (
                  <label key={r.order} className="checkbox-row">
                    <input
                      type="radio"
                      name={readingName}
                      checked={reading === r}
                      onChange={() => choose(r)}
                    />{' '}
                    {r.order}: {r.date}
                  </label>
                ))}
              </fieldset>
            )}
          </>
        )}
        {output && !readingList && (
          <div className="kv-item">
            <h3 className="kpi-label">Sample in {SOURCE_LABELS[output.from]}</h3>
            <p className="mono sql12-sample" data-field="sourceSample">
              {visible(output.sourceSample)}
            </p>
            <p className="field-hint">{output.sampleLabel}. A middle dot (·) marks a space.</p>
          </div>
        )}
        {output && view && (
          <>
            {view.diagnostics.length ? (
              <div className="diagnostic-list" data-field="sourceDiagnostics">
                {view.diagnostics.map((d, i) => (
                  <p key={i} className={`diagnostic diagnostic-${d.level}`}>
                    <DiagnosticText code={d.code} message={d.message} level={d.level} />
                  </p>
                ))}
              </div>
            ) : null}
            <ul className="sql12-targets">
              {view.targets.map((t) => (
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
                          <DiagnosticText code={d.code} message={d.message} level={d.level} />
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
            <h3 className="kpi-label">Token by token</h3>
            <div
              className="sql12-table-wrap table-scroll-edges"
              role="region"
              aria-label="Token breakdown table"
              tabIndex={0}
            >
              <table className="sql12-table">
                <caption>
                  {readingList
                    ? 'Each part of the example, what it was read as, and its equivalent in every dialect.'
                    : `Each token of the ${SOURCE_LABELS[output.from]} pattern, its meaning, its sample output and its equivalent in every other dialect.`}{' '}
                  — means no equivalent; ≈ means the output differs.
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
                  {view.tokens.map((row, i) => (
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
