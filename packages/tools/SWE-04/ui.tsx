import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { decodeToolHash, encodeToolHash, executeTool, watchSharedLinks, type ToolResult } from '@dataopskit/core';
import { CodeBlock, DiagnosticText, FilePicker, LabelRow, ResultCue, RunShortcut, useResultCue } from '@dataopskit/ui';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import {
  hashBytes,
  MAX_COUNT,
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  type Comparison,
  type GenerateOutput,
  type HashOutput,
  type IdKind,
  type InspectOutput,
  type LetterCase,
  type Mode,
  type WorkbenchOptions,
  type WorkbenchOutput,
  withExpected,
} from './logic.ts';
import { browserDeps, DEFAULT_OPTIONS, MODE_SAMPLES, swe04Tool } from './tool.ts';

const MiB = 1024 * 1024;

const MODES: ReadonlyArray<[Mode, string]> = [
  ['hash', 'Hash'],
  ['generate', 'Generate IDs'],
  ['inspect', 'Inspect an ID'],
];

const RUN_LABEL: Readonly<Record<Mode, string>> = {
  hash: 'Hash',
  generate: 'Generate IDs',
  inspect: 'Inspect ID',
};

const KIND_NAMES: Readonly<Record<IdKind, string>> = {
  'uuid-v7': 'UUID v7 (time-ordered)',
  'uuid-v4': 'UUID v4 (random)',
  ulid: 'ULID',
};

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < MiB) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

function comparisonValue(c: Comparison): string {
  switch (c.status) {
    case 'none':
      return 'Not checked';
    case 'match':
      return `Matches ${c.algorithm}`;
    case 'mismatch':
      return 'No match';
    default:
      return 'Can’t compare';
  }
}

/** What the screen-reader status says after an edit to Expected hash re-reads a finished hash. */
function comparisonAnnouncement(c: Comparison): string {
  switch (c.status) {
    case 'none':
      return 'Expected hash is empty: not checked.';
    case 'match':
      return `Expected hash matches ${c.algorithm}.`;
    case 'mismatch':
      return `Expected hash doesn’t match ${c.algorithm}.`;
    default:
      return `Can’t compare the expected hash. ${c.message}`;
  }
}

/** Waits this long after the last edit to Expected hash before announcing, so typing isn't read out key by key. */
const ANNOUNCE_DELAY_MS = 300;

function comparisonDetail(c: Comparison): string | null {
  switch (c.status) {
    case 'match':
      return [`The expected hash equals the ${c.algorithm} digest (${c.format === 'hex' ? 'hex' : 'Base64'}).`, c.note].filter(Boolean).join(' ');
    case 'mismatch':
      return [
        `Compared with the ${c.algorithm} digest (${c.format === 'hex' ? 'hex' : 'Base64'}), chosen by length: the first difference is at character ${c.firstDifference}.`,
        c.note,
      ]
        .filter(Boolean)
        .join(' ');
    case 'unknown-length':
    case 'unreadable':
      return c.message;
    default:
      return null;
  }
}

function HashResult({ out, fileName }: { out: HashOutput; fileName: string }) {
  const c = out.comparison;
  const detail = comparisonDetail(c);
  return (
    <>
      <dl className="kpi-grid">
        <div className="kpi-card">
          <dt className="kpi-label">Bytes hashed</dt>
          <dd className="kpi-value" data-field="bytes">
            {out.bytes.toLocaleString('en-US')}
          </dd>
          <dd className="kpi-sub">{out.source === 'text' ? 'Text as UTF-8' : fileName}</dd>
        </div>
        <div className="kpi-card">
          <dt className="kpi-label">Expected hash</dt>
          <dd className="kpi-value swe04-verdict" data-state={c.status} data-field="comparison">
            {comparisonValue(c)}
          </dd>
        </div>
      </dl>
      {detail && (
        <p className="result-note" data-field="comparisonDetail">
          {detail}
        </p>
      )}
      {out.source === 'text' && out.endsWithNewline && (
        <p className="result-note">
          The text ends with a line break, and it’s hashed too. <code>echo</code> adds one; <code>printf '%s'</code> doesn’t.
        </p>
      )}
      {out.digests.map((d) => {
        const key = d.algorithm.toLowerCase().replace('-', '');
        const matched = (c.status === 'match' || c.status === 'mismatch') && c.algorithm === d.algorithm;
        return (
          <div className="swe04-digest" key={d.algorithm}>
            <h3 className="swe04-digest-title">
              {d.algorithm}
              {matched && (
                <span className="swe04-tag" data-state={c.status}>
                  {c.status === 'match' ? 'matches expected' : 'doesn’t match expected'}
                </span>
              )}
            </h3>
            <CodeBlock className="swe04-wrap" label={`${d.algorithm} hex`} text={d.hex} data-field={`${key}-hex`} />
            <CodeBlock className="swe04-wrap" label={`${d.algorithm} Base64`} text={d.base64} data-field={`${key}-base64`} />
            {d.algorithm === 'SHA-1' && (
              <p className="result-note">
                Checksums only. SHA-1 is broken for security: two different PDFs with the same SHA-1 were published in 2017.
              </p>
            )}
          </div>
        );
      })}
    </>
  );
}

function GenerateResult({ out }: { out: GenerateOutput }) {
  return (
    <>
      <dl className="kpi-grid">
        <div className="kpi-card">
          <dt className="kpi-label">IDs generated</dt>
          <dd className="kpi-value" data-field="count">
            {out.ids.length.toLocaleString('en-US')}
          </dd>
        </div>
        <div className="kpi-card">
          <dt className="kpi-label">Type</dt>
          <dd className="kpi-value" data-field="kind">
            {KIND_NAMES[out.kind]}
          </dd>
        </div>
      </dl>
      <CodeBlock className="swe04-ids" label="Generated IDs" copyLabel="Copy all IDs" text={out.text} data-field="ids" />
      <p className="result-note">
        {out.kind === 'uuid-v4'
          ? 'Each is 122 random bits from the browser’s secure random source.'
          : 'In time order. An ID made in the same millisecond as the one before it is that one plus one, so the list sorts as it was made.'}
      </p>
    </>
  );
}

function InspectResult({ out }: { out: InspectOutput }) {
  return (
    <>
      <dl className="kpi-grid">
        <div className="kpi-card">
          <dt className="kpi-label">Format</dt>
          <dd className="kpi-value" data-field="title">
            {out.title}
          </dd>
        </div>
        <div className="kpi-card">
          <dt className="kpi-label">Embedded time (UTC)</dt>
          <dd className="kpi-value mono swe04-time" data-field="timestamp">
            {out.timestamp ?? 'None'}
          </dd>
        </div>
      </dl>
      <dl className="kv-list">
        {/* The time is the headline above; the list holds the rest. */}
        {out.fields
          .filter((f) => f.key !== 'timestamp')
          .map((f) => (
            <div key={f.key}>
              <dt>{f.label}</dt>
              <dd className="mono" data-field={f.key}>
                {f.value}
              </dd>
            </div>
          ))}
      </dl>
      {out.notes.map((n) => (
        <p className="result-note" key={n}>
          {n}
        </p>
      ))}
    </>
  );
}

export interface Swe04ToolUiProps {
  initialPaste?: { id?: string; expected?: string; mode?: WorkbenchOptions['mode'] };
}

export function Swe04ToolUi({ initialPaste }: Swe04ToolUiProps) {
  const ids = useId();
  const id = (s: string) => `${ids}-${s}`;
  const [options, setOptions] = useState<WorkbenchOptions>({
    ...DEFAULT_OPTIONS,
    ...(initialPaste?.mode ? { mode: initialPaste.mode } : {}),
  });
  const [countText, setCountText] = useState(String(DEFAULT_OPTIONS.count));
  const [source, setSource] = useState<'text' | 'file'>('text');
  const [text, setText] = useState('');
  const [expected, setExpected] = useState(initialPaste?.expected ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [idText, setIdText] = useState(initialPaste?.id ?? '');
  const [result, setResult] = useState<ToolResult<WorkbenchOutput> | null>(null);
  const [resultFile, setResultFile] = useState('');
  const [busy, setBusy] = useState(false);
  // Editing Expected hash keeps the stored digest live but dismisses any earlier result cue.
  const [requested, setRequested] = useState(false);
  const [message, setMessage] = useState(
    initialPaste?.id
      ? 'Loaded the pasted UUID. Select Inspect ID to run.'
      : initialPaste?.expected
        ? 'Loaded the pasted hash as Expected hash. Enter text or select “A local file” to choose or drop a file.'
        : '',
  );
  // The polite status for a comparison re-read after an edit to Expected hash (#154).
  const [announcement, setAnnouncement] = useState('');
  const announceTimer = useRef<number | undefined>(undefined);
  // Each run takes a number; a result from an older run (or one cleared since) is dropped.
  const runSeq = useRef(0);
  const textSampleRef = useRef<HTMLButtonElement>(null);
  const fileSampleRef = useRef<HTMLButtonElement>(null);
  const restoreSampleFocus = useRef(false);

  useEffect(() => {
    if (!restoreSampleFocus.current || options.mode !== 'hash' || source !== 'text') return;
    restoreSampleFocus.current = false;
    textSampleRef.current?.focus({ preventScroll: true });
  }, [options.mode, source]);

  /** Fills the form from a #state= link. Never runs the tool (D-012). */
  function restoreLink(hash: string) {
    const d = decodeToolHash(swe04Tool, hash);
    if (d.ok) {
      // shareInput "never": only settings come back, even from a link that carries input.
      if (d.options) {
        setOptions(d.options);
        setCountText(String(d.options.count));
      }
    } else setMessage(d.message);
  }

  useEffect(() => {
    restoreLink(location.hash);
    // A link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      reset();
      setMessage('Loaded the settings from the new link. Nothing ran: run it when you are ready.');
      restoreLink(hash);
    });
  }, []);

  useEffect(() => () => window.clearTimeout(announceTimer.current), []);

  function quiet() {
    window.clearTimeout(announceTimer.current);
    setAnnouncement('');
  }

  function reset() {
    runSeq.current += 1;
    setRequested(false);
    setResult(null);
    setBusy(false);
    setMessage('');
    quiet();
  }

  /**
   * Expected hash only changes how a finished hash is read, so the result stays (#154): the
   * comparison is worked out again from the stored digests at every render, and a run still going
   * compares with whatever the field holds when it finishes.
   */
  function changeExpected(next: string) {
    setRequested(false);
    setExpected(next);
    setMessage('');
    quiet();
    const hashed = result?.ok && result.output.mode === 'hash' ? result.output.hash : null;
    if (!hashed) return;
    // Any later edit, run or reset clears this timer, so it never announces an old value.
    announceTimer.current = window.setTimeout(() => setAnnouncement(comparisonAnnouncement(withExpected(hashed, next).comparison)), ANNOUNCE_DELAY_MS);
  }

  function change(next: Partial<WorkbenchOptions>) {
    setOptions((o) => ({ ...o, ...next }));
    reset();
  }

  function currentOptions(): WorkbenchOptions {
    return { ...options, count: /^\d+$/.test(countText.trim()) ? Number(countText.trim()) : 0 };
  }

  async function runNow(opts = currentOptions(), input = { text, expected, id: idText }, src = source, f = file) {
    const seq = ++runSeq.current;
    setMessage('');
    quiet();
    if (opts.mode === 'hash' && src === 'file') {
      if (!f) {
        setResult({ ok: false, diagnostics: [{ level: 'error', code: 'NO_FILE', message: 'Choose a file to hash.' }] });
        return;
      }
      if (f.size > MAX_FILE_BYTES) {
        setResult({
          ok: false,
          diagnostics: [{ level: 'error', code: 'FILE_TOO_LARGE', message: `${f.name} is ${size(f.size)}; this tool hashes files up to ${MAX_FILE_BYTES / MiB} MiB.` }],
        });
        return;
      }
      setBusy(true);
      setResult(null);
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const r = await hashBytes(bytes, input.expected, browserDeps().digest, 'file');
        if (seq !== runSeq.current) return;
        setResultFile(`${f.name}, ${size(f.size)}`);
        setResult(r.ok ? { ok: true, output: { mode: 'hash', hash: r.output }, diagnostics: r.diagnostics } : r);
      } catch {
        if (seq !== runSeq.current) return;
        setResult({ ok: false, diagnostics: [{ level: 'error', code: 'FILE_UNREADABLE', message: `The browser couldn’t read ${f.name}. Choose it again.` }] });
      } finally {
        if (seq === runSeq.current) setBusy(false);
      }
      return;
    }
    const r = await executeTool(swe04Tool, input, opts);
    if (seq === runSeq.current) setResult(r);
  }

  function requestResult(work: Promise<unknown>) {
    setRequested(true);
    cue.arm(work);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!busy) requestResult(runNow());
  }

  /** Only the fields of the current mode are on the page, so undo covers those. */
  function replaceFields(nextText: string, nextExpected: string, nextId: string) {
    replaceFieldText(id('text'), nextText);
    replaceFieldText(id('expected'), nextExpected);
    replaceFieldText(id('id'), nextId);
  }

  function trySample() {
    const s = MODE_SAMPLES[options.mode];
    const keepSampleFocus =
      options.mode === 'hash' && source === 'file' && document.activeElement === fileSampleRef.current;
    replaceFields(s.input.text, s.input.expected, s.input.id);
    setOptions(s.options);
    setCountText(String(s.options.count));
    if (options.mode === 'hash') {
      if (keepSampleFocus) restoreSampleFocus.current = true;
      setFile(null);
      setSource('text');
      setText(s.input.text);
      setExpected(s.input.expected);
    }
    if (options.mode === 'inspect') setIdText(s.input.id);
    requestResult(runNow(s.options, { text: s.input.text, expected: s.input.expected, id: s.input.id }, 'text', null));
  }

  function clear() {
    replaceFields('', '', '');
    setText('');
    setExpected('');
    setIdText('');
    setFile(null);
    reset();
  }

  async function share() {
    const s = encodeToolHash(swe04Tool, { options: currentOptions() });
    if (!s.ok) {
      setMessage(s.message);
      return;
    }
    try {
      // The tool's own address: on the home page, this tool is open at /.
      await navigator.clipboard.writeText(`${location.origin}/tools/${swe04Tool.slug}/${s.hash}`);
      setMessage('Link copied with the settings only, never your text, file or IDs.');
    } catch {
      setMessage('Clipboard unavailable. Select and copy the address bar manually.');
    }
  }

  const ctrlEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!busy) requestResult(runNow());
    }
  };

  const out = result?.ok ? result.output : null;
  const mode = options.mode;
  const cue = useResultCue({ ready: requested && !!out, busy });

  return (
    <div className="tool-workbench swe04" data-tool-id="SWE-04">
      <form className="tool-panel" onSubmit={submit} noValidate>
        <fieldset className="swe04-choices">
          <legend className="field-label">Task</legend>
          {MODES.map(([m, label]) => (
            <label key={m} className="swe04-choice">
              <input type="radio" name={id('mode')} value={m} checked={mode === m} onChange={() => change({ mode: m })} /> {label}
            </label>
          ))}
        </fieldset>

        {mode === 'hash' && (
          <>
            <fieldset className="swe04-choices">
              <legend className="field-label">Hash</legend>
              <label className="swe04-choice">
                <input
                  type="radio"
                  name={id('source')}
                  checked={source === 'text'}
                  onChange={() => {
                    setSource('text');
                    reset();
                  }}
                />{' '}
                Text
              </label>
              <label className="swe04-choice">
                <input
                  type="radio"
                  name={id('source')}
                  checked={source === 'file'}
                  onChange={() => {
                    setSource('file');
                    reset();
                  }}
                />{' '}
                A local file
              </label>
            </fieldset>
            {source === 'text' ? (
              <div className="field-group">
                <div className="button-row">
                  <button ref={textSampleRef} type="button" className="btn" onClick={trySample}>
                    Try a sample
                  </button>
                </div>
                <LabelRow sample={text === MODE_SAMPLES.hash.input.text}>
                  <label className="field-label" htmlFor={id('text')}>
                    Text to hash
                  </label>
                </LabelRow>
                <textarea
                  id={id('text')}
                  className="text-input mono"
                  rows={6}
                  placeholder="Paste or type text to hash…"
                  value={text}
                  spellCheck={false}
                  autoComplete="off"
                  onKeyDown={ctrlEnter}
                  onChange={(e) => {
                    setText(e.target.value);
                    reset();
                  }}
                />
                <p className="field-hint">
                  Hashed as UTF-8 bytes, exactly as typed, including spaces and any final line break. Up to {MAX_TEXT_BYTES / MiB} MiB.
                </p>
              </div>
            ) : (
              <FilePicker label="File to hash" selection={file ? [file] : []}
                hint={`Up to ${MAX_FILE_BYTES / MiB} MiB.`}
                actions={
                  <button ref={fileSampleRef} type="button" className="btn" onClick={trySample}>
                    Try a sample
                  </button>
                }
                onFiles={files => { reset(); setFile(files[0]!); }}
                onReject={message => {
                  reset();
                  setResult({ ok: false, diagnostics: [{ level: 'error', code: 'FILE_INPUT', message }] });
                }} />
            )}
            <div className="field-group">
              <label className="field-label" htmlFor={id('expected')}>
                Expected hash (optional)
              </label>
              <input
                id={id('expected')}
                className="text-input mono"
                placeholder="e.g. sha256:2cf24dba… or a sha256sum line"
                value={expected}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => changeExpected(e.target.value)}
              />
              <p className="field-hint">
                Hex in any case, with or without spaces; Base64; sha256:…; or a sha256sum line. Checked as you type, without hashing again.
              </p>
            </div>
          </>
        )}

        {mode === 'generate' && (
          <div className="swe04-grid">
            <div className="field-group">
              <label className="field-label" htmlFor={id('kind')}>
                ID type
              </label>
              <select id={id('kind')} className="text-input" value={options.kind} onChange={(e) => change({ kind: e.target.value as IdKind })}>
                {(Object.keys(KIND_NAMES) as IdKind[]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_NAMES[k]}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-group">
              <label className="field-label" htmlFor={id('count')}>
                How many
              </label>
              <input
                id={id('count')}
                className="text-input mono"
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_COUNT}
                step={1}
                value={countText}
                onChange={(e) => {
                  setCountText(e.target.value);
                  reset();
                }}
              />
              <p className="field-hint">1 to {MAX_COUNT.toLocaleString('en-US')}.</p>
            </div>
            <div className="field-group">
              <label className="field-label" htmlFor={id('case')}>
                Letter case
              </label>
              <select id={id('case')} className="text-input" value={options.letterCase} onChange={(e) => change({ letterCase: e.target.value as LetterCase })}>
                <option value="standard">Standard (UUID lower, ULID upper)</option>
                <option value="lower">lowercase</option>
                <option value="upper">UPPERCASE</option>
              </select>
            </div>
            <label className="checkbox-row swe04-hyphens" htmlFor={id('hyphens')}>
              <input
                id={id('hyphens')}
                type="checkbox"
                checked={options.hyphens}
                disabled={options.kind === 'ulid'}
                onChange={(e) => change({ hyphens: e.target.checked })}
              />
              Hyphens in UUIDs
            </label>
          </div>
        )}

        {mode === 'inspect' && (
          <div className="field-group">
            <LabelRow sample={idText === MODE_SAMPLES.inspect.input.id}>
              <label className="field-label" htmlFor={id('id')}>
                UUID or ULID
              </label>
            </LabelRow>
            <input
              id={id('id')}
              className="text-input mono"
              placeholder="e.g. 550e8400-e29b-41d4-a716-446655440000"
              value={idText}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => {
                setIdText(e.target.value);
                reset();
              }}
            />
            <p className="field-hint">A UUID, with or without hyphens, braces or urn:uuid:, or a 26-character ULID.</p>
          </div>
        )}

        <div className="button-row">
          <button type="submit" className="btn btn-primary" aria-disabled={busy || undefined}>
            {RUN_LABEL[mode]}
          </button>
          {mode !== 'hash' && (
            <button type="button" className="btn" onClick={trySample}>
              Try a sample
            </button>
          )}
          <button type="button" className="btn" onClick={clear}>
            Clear
          </button>
          {mode === 'hash' && source === 'text' && <RunShortcut />}
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button className="btn btn-subtle" type="button" onClick={() => void share()}>
              Copy share link
            </button>
          </div>
          <p className="field-hint">Links carry the task and generator settings only, never your text, file or IDs. Opening a link never runs it.</p>
        </div>
      </form>

      <section ref={cue.resultRef} className="tool-panel result-panel" aria-label="Hash and ID result" aria-busy={busy}>
        <h2 className="panel-title">Result</h2>
        {!result && !busy && (
          <p className="muted-copy">
            {mode === 'hash'
              ? 'Paste text or choose a file, then hash it. Add an expected hash to check a download.'
              : mode === 'generate'
                ? 'Choose a type and how many, then generate.'
                : 'Paste a UUID or ULID to see its version, variant and embedded time.'}
          </p>
        )}
        {busy && <p className="muted-copy">Reading and hashing the file…</p>}
        {result && !result.ok && (
          <div className="diagnostic-list" role="alert">
            {result.diagnostics.map((d) => (
              <p className="diagnostic diagnostic-error" key={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        {out?.mode === 'hash' && <HashResult out={withExpected(out.hash, expected)} fileName={resultFile} />}
        {out?.mode === 'generate' && <GenerateResult out={out.generate} />}
        {out?.mode === 'inspect' && <InspectResult out={out.inspect} />}
        <p className="visually-hidden" role="status" data-field="comparisonStatus">
          {announcement}
        </p>
        <p className="toast-status" role="status" aria-live="polite">
          {message}
        </p>
      </section>
    </div>
  );
}
