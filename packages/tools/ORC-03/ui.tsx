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
import { conversionKey, conversionOptions, type Occurrence, type TimezoneOutput } from './logic.ts';
import { orc03Tool } from './tool.ts';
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

const COMMON_ZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Kolkata',
  'Asia/Kathmandu',
  'Asia/Tokyo',
  'Australia/Lord_Howe',
] as const;

export function Orc03ToolUi() {
  const instantId = useId();
  const zoneId = useId();
  const zoneListId = useId();
  const sourceZoneId = useId();
  const occurrenceId = useId();
  const shareInputId = useId();
  const instantErrorId = useId();
  const sourceErrorId = useId();
  const zoneErrorId = useId();

  const [instant, setInstant] = useState<string>(orc03Tool.sample.input.instant);
  const [timezone, setTimezone] = useState<string>(orc03Tool.sample.options.timezone);
  const [sourceTimezone, setSourceTimezone] = useState<string>('');
  const [occurrence, setOccurrence] = useState<Occurrence>('earlier');
  const consent = useShareConsent();
  /** The last run and the inputs it was for. */
  const [run, setRun] = useState<{ key: string; result: ToolResult<TimezoneOutput> } | null>(null);
  const [resultStatus, setResultStatus] = useState<string>('');
  const [copyMessage, setCopyMessage] = useState<string>('');
  /** What opening a #state= link did: filled the form (info), or could not be read (error). */
  const [linkNotice, setLinkNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  /** Errors from a live run, shown under their fields while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);

  // Live results (#6): convert once typing pauses. A blank instant just clears the errors.
  const live = useLiveRun(() => {
    if (!instant.trim()) setFieldErrors([]);
    else void runConversion(instant, timezone, sourceTimezone, occurrence, 'live');
  }, [instant, timezone, sourceTimezone, occurrence]);

  // A result shows while the form still holds the inputs it came from. After an edit, a good
  // result stays, marked, while the change waits to run or while the new input has errors (#6);
  // otherwise it hides until the next run, and putting the old values back shows it again.
  const current = run !== null && run.key === conversionKey(instant, conversionOptions(timezone, sourceTimezone, occurrence));
  const kept = !current && run !== null && run.result.ok && (live.pending || fieldErrors.length > 0);
  const result = current || kept ? run!.result : null;
  const stale = run !== null && result === null;
  const cue = useResultCue({ ready: current && !!result?.ok && !live.pending });
  // A kept result's output can't be copied, and an invalid input says so in the result (#81).
  const invalidKept = kept && fieldErrors.length > 0;
  // Each error goes under its own field; anything without one goes under the instant.
  const fieldOf = (d: Diagnostic) => (d.path === 'sourceTimezone' || d.path === 'timezone' ? d.path : 'instant');
  const errorsFor = (field: 'instant' | 'sourceTimezone' | 'timezone') => fieldErrors.filter((d) => fieldOf(d) === field);

  /**
   * A manual run (the button, Try a sample) shows its result, errors included. A live run that
   * fails keeps the last valid result and shows the errors under their fields.
   */
  async function runConversion(
    nextInstant: string,
    nextZone: string,
    nextSource = '',
    nextOccurrence: Occurrence = 'earlier',
    mode: 'manual' | 'live' = 'manual',
  ) {
    if (mode === 'manual') {
      live.handled([nextInstant, nextZone, nextSource, nextOccurrence]);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setCopyMessage('');
    }
    const id = ++runId.current;
    setLinkNotice(null);
    const options = conversionOptions(nextZone, nextSource, nextOccurrence);
    const res = await executeTool(orc03Tool, { instant: nextInstant }, options);
    if (id !== runId.current) return;
    if (mode === 'live' && !res.ok) {
      setFieldErrors(res.diagnostics);
      return;
    }
    setFieldErrors([]);
    setRun({ key: conversionKey(nextInstant, options), result: res });
    if (res.ok) {
      setResultStatus(`Converted to ${res.output.localIso ?? res.output.localTime} (${res.output.timezone}).`);
    } else {
      setResultStatus('');
    }
  }

  /** Fills the form from a #state= link and returns true, or returns false when there is none. Never runs. */
  function restoreLink(hash: string): boolean {
    const decoded = decodeToolHash(orc03Tool, hash);
    if (!decoded.ok || decoded.input || decoded.options) {
      // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
      live.pause();
      runId.current++;
      setFieldErrors([]);
    }
    if (!decoded.ok) {
      setLinkNotice({ kind: 'error', text: `${decoded.message} Nothing was run. Enter an instant or click Try a sample.` });
      return true;
    }
    if (decoded.input || decoded.options) {
      if (decoded.options) {
        setTimezone(decoded.options.timezone);
        setSourceTimezone(decoded.options.sourceTimezone ?? '');
        setOccurrence(decoded.options.occurrence ?? 'earlier');
      }
      if (decoded.input) {
        setInstant(decoded.input.instant);
        consent.reset();
      }
      setLinkNotice({ kind: 'info', text: 'Loaded from a shared link. Select Convert to run it.' });
      return true;
    }
    return false;
  }

  useEffect(() => {
    // A shared #state= link fills the form but never runs on its own (D-012, #146), and a link
    // that can't be read says so instead of quietly showing the sample. So does a value pasted on
    // the home page (#7), which is read once and deleted; the link wins over it.
    const handoff = takeHandoff(sessionStore(), orc03Tool);
    if (restoreLink(window.location.hash)) {
      // The link's state is in the form.
    } else if (!handoff.ok) {
      setLinkNotice({ kind: 'info', text: `${handoff.message} Nothing was run. Enter an instant or click Try a sample. (${handoff.code})` });
    } else if (handoff.handoff) {
      // Fill the form without a live run: a hand-off waits for one explicit run, as a link does (#6).
      live.pause();
      const { input, options, what } = handoff.handoff;
      setInstant(input.instant);
      setTimezone(options.timezone);
      setSourceTimezone(options.sourceTimezone ?? '');
      setOccurrence(options.occurrence ?? 'earlier');
      setLinkNotice({ kind: 'info', text: `Filled in with ${what ?? 'a value from another tool'}. Select Convert to run it.` });
    } else {
      void runConversion(orc03Tool.sample.input.instant, orc03Tool.sample.options.timezone);
    }
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      setRun(null);
      setResultStatus('');
      setCopyMessage('');
      restoreLink(hash);
    });
    // Run once on mount: restore the link's state, or show the sample's output.
  }, []);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    cue.arm(runConversion(instant, timezone, sourceTimezone, occurrence));
  }

  function handleTrySample() {
    const sampleInstant = orc03Tool.sample.input.instant;
    const sampleZone = orc03Tool.sample.options.timezone;
    replaceFieldText(instantId, sampleInstant);
    setInstant(sampleInstant);
    consent.reset();
    setTimezone(sampleZone);
    setSourceTimezone('');
    setOccurrence('earlier');
    cue.arm(runConversion(sampleInstant, sampleZone));
  }

  function handleClear() {
    replaceFieldText(instantId, '');
    live.handled(['', timezone, sourceTimezone, occurrence]);
    runId.current++;
    setFieldErrors([]);
    setInstant('');
    consent.reset();
    setRun(null);
    setResultStatus('');
    setCopyMessage('');
    setLinkNotice(null);
  }

  async function handleCopyJson() {
    // Only a result for the inputs on screen is copied, never one kept while they change (#5).
    if (!result || !result.ok || !current) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(result.output, null, 2));
      setCopyMessage('Copied JSON result to clipboard.');
    } catch {
      setCopyMessage('Clipboard unavailable. Select and copy the JSON output manually.');
    }
  }

  async function handleCopyLink() {
    const encoded = encodeToolHash(
      orc03Tool,
      {
        options: conversionOptions(timezone, sourceTimezone, occurrence),
        input: consent.included ? { instant } : undefined,
      },
      { includeInput: consent.included },
    );
    if (!encoded.ok) {
      setCopyMessage(encoded.message);
      return;
    }
    const shareUrl = `${window.location.origin}${window.location.pathname}${encoded.hash}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopyMessage(
        encoded.includesInput
          ? 'Copied link (includes your timestamp in #hash — never sent to a server).'
          : 'Copied link (timezone options only — your timestamp is excluded).',
      );
    } catch {
      setCopyMessage('Clipboard unavailable. Share URL: ' + shareUrl);
    }
  }

  return (
    <div className="tool-workbench" data-tool-id="ORC-03">
      <form className="tool-panel" onSubmit={handleSubmit} noValidate>
        <div className="field-group">
          <LabelRow sample={instant === orc03Tool.sample.input.instant}>
            <label className="field-label" htmlFor={instantId}>
              Date and time: an ISO 8601 instant, or a wall time
            </label>
          </LabelRow>
          <input
            id={instantId}
            ref={consent.field}
            name="instant"
            type="text"
            className="text-input mono"
            value={instant}
            onChange={(e) => {
              setInstant(e.target.value);
              setCopyMessage('');
            }}
            aria-invalid={errorsFor('instant').length > 0 || undefined}
            aria-describedby={errorsFor('instant').length > 0 ? instantErrorId : undefined}
            placeholder="2026-12-02T18:30:00Z"
            spellCheck={false}
            autoComplete="off"
          />
          <p className="field-hint">
            An instant has seconds and Z or ±HH:mm (2026-12-02T10:30:00-08:00). A wall time has no
            offset (2026-11-01 01:30) and needs the source timezone below.
          </p>
          <FieldError id={instantErrorId} problems={errorsFor('instant')} />
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor={sourceZoneId}>
            Source IANA timezone (for a wall time)
          </label>
          <input
            id={sourceZoneId}
            name="sourceTimezone"
            type="text"
            list={zoneListId}
            className="text-input mono"
            value={sourceTimezone}
            onChange={(e) => {
              setSourceTimezone(e.target.value);
              setCopyMessage('');
            }}
            aria-invalid={errorsFor('sourceTimezone').length > 0 || undefined}
            aria-describedby={errorsFor('sourceTimezone').length > 0 ? sourceErrorId : undefined}
            placeholder="America/New_York"
            spellCheck={false}
            autoComplete="off"
          />
          <p className="field-hint">
            Where the wall time was recorded. Ignored for an instant with an offset. A time skipped by a
            DST change is refused; a time that happens twice lists both instants.
          </p>
          <FieldError id={sourceErrorId} problems={errorsFor('sourceTimezone')} />
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor={occurrenceId}>
            If the time happens twice
          </label>
          <select
            id={occurrenceId}
            name="occurrence"
            className="text-input"
            value={occurrence}
            onChange={(e) => {
              setOccurrence(e.target.value === 'later' ? 'later' : 'earlier');
              setCopyMessage('');
            }}
          >
            <option value="earlier">Use the earlier instant (before the clocks go back)</option>
            <option value="later">Use the later instant (after the clocks go back)</option>
          </select>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor={zoneId}>
            Destination IANA timezone
          </label>
          <input
            id={zoneId}
            name="timezone"
            type="text"
            list={zoneListId}
            className="text-input mono"
            value={timezone}
            onChange={(e) => {
              setTimezone(e.target.value);
              setCopyMessage('');
            }}
            aria-invalid={errorsFor('timezone').length > 0 || undefined}
            aria-describedby={errorsFor('timezone').length > 0 ? zoneErrorId : undefined}
            placeholder="America/New_York"
            spellCheck={false}
            autoComplete="off"
          />
          <datalist id={zoneListId}>
            {COMMON_ZONES.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
          <p className="field-hint">
            Examples: America/New_York, Europe/London, Asia/Kolkata, Asia/Kathmandu, Australia/Lord_Howe.
          </p>
          <FieldError id={zoneErrorId} problems={errorsFor('timezone')} />
        </div>

        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Convert
          </button>
          <button type="button" className="btn" onClick={handleTrySample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={handleClear}>
            Clear
          </button>
        </div>

        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={handleCopyLink}>
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={shareInputId}>
              <input
                id={shareInputId}
                type="checkbox"
                checked={consent.included}
                onChange={(e) => consent.set(e.target.checked)}
              />
              <span>Include my input in link</span>
            </label>
          </div>
          {consent.included ? (
            <p className="share-warning">
              Warning: anyone with the link will see your timestamp. Links can also appear in browser
              history and chat logs.
            </p>
          ) : (
            <p className="field-hint">
              Shared links store only the timezone options in the URL #hash and exclude your
              timestamp by default.
            </p>
          )}
        </div>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Timezone conversion result"
        data-live={live.pending ? 'updating' : kept ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={kept && !live.pending} />
          <button
            type="button"
            className="btn btn-subtle"
            onClick={handleCopyJson}
            disabled={!result?.ok || !current}
          >
            Copy JSON
          </button>
        </div>

        {!result && linkNotice?.kind === 'error' && (
          <div className="diagnostic-list" role="alert">
            <div className="diagnostic diagnostic-error">
              <DiagnosticText code="INVALID_HASH" message={linkNotice.text} />
            </div>
          </div>
        )}

        {!result && linkNotice?.kind !== 'error' && (
          <p className="muted-copy" role="status" aria-live="polite">
            {linkNotice?.text ??
              (stale
                ? 'The inputs changed. Select Convert to see the new result.'
                : 'Enter an ISO 8601 instant, or a wall time with its source timezone, or click Try a sample.')}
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

        <StaleNotice stale={invalidKept} />
        {result && result.ok && (
          <div className="result-content">
            {result.diagnostics.length > 0 && (
              <div className="diagnostic-list">
                {result.diagnostics.map((d, idx) => (
                  <div key={`${d.code}-${idx}`} className={`diagnostic diagnostic-${d.level}`}>
                    <DiagnosticText code={d.code} message={d.message} level={d.level} />
                  </div>
                ))}
              </div>
            )}

            <dl className="kv-grid">
              {result.output.source && (
                <div className="kv-item kv-wide">
                  <dt>Read as</dt>
                  <dd className="mono" data-field="source">
                    {result.output.source.wallTime} in {result.output.source.timezone} ({result.output.source.offset})
                    {result.output.source.occurrences.length > 1 &&
                      `, the ${result.output.source.chosen} of ${result.output.source.occurrences.join(' and ')}`}
                  </dd>
                </div>
              )}
              <div className="kv-item kv-wide">
                <dt>Destination local time (ISO)</dt>
                <dd className="mono" data-field="localIso">
                  {result.output.localIso ?? 'Unavailable (historical second-resolution offset)'}
                </dd>
              </div>
              <div className="kv-item kv-wide">
                <dt>Destination local time (formatted)</dt>
                <dd className="mono" data-field="localTime">{result.output.localTime}</dd>
              </div>
              <div className="kv-item kv-wide">
                <dt>UTC instant</dt>
                <dd className="mono" data-field="utc">{result.output.utc}</dd>
              </div>
              <div className="kv-item">
                <dt>IANA timezone</dt>
                <dd className="mono" data-field="timezone">{result.output.timezone}</dd>
              </div>
              <div className="kv-item">
                <dt>Offset on this date</dt>
                <dd className="mono" data-field="offset">{result.output.offset}</dd>
              </div>
              <div className="kv-item">
                <dt>Unix seconds</dt>
                <dd className="mono" data-field="unixSeconds">{String(result.output.unixSeconds)}</dd>
              </div>
              <div className="kv-item">
                <dt>Unix milliseconds</dt>
                <dd className="mono" data-field="unixMilliseconds">
                  {String(result.output.unixMilliseconds)}
                </dd>
              </div>
            </dl>

            <p className="result-note">{result.output.note}</p>

            <details className="raw-json">
              <summary>Raw JSON output</summary>
              <CodeBlock className="mono" label="Raw JSON output" copyLabel="Copy raw JSON" disabled={!current} text={JSON.stringify(result.output, null, 2)} />
            </details>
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

export default Orc03ToolUi;
