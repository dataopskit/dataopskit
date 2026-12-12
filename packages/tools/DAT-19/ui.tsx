import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { isSampleHash, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import {
  DEFAULT_OPTIONS,
  DELIMITER_NAMES,
  MAX_INPUT_BYTES,
  MAX_LISTED,
  type Dat19Input,
  type Dat19Options,
  type Dat19Output,
  type Delimiter,
  type RaggedRecord,
} from './logic.ts';
import { SAMPLE_FILE } from './tool.ts';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the
// Trusted Types policy (#115), so the literal new Worker(new URL(…)) pattern can't be used.
import workerUrl from './worker.ts?worker&url';

const MiB = 1024 * 1024;
/** A run that takes longer than this is stopped. 128 MiB takes about 2 seconds on a laptop. */
const TIMEOUT_MS = 60_000;

const n = (v: number) => v.toLocaleString('en-US');
function size(bytes: number): string {
  if (bytes < 1024) return `${n(bytes)} bytes`;
  if (bytes < MiB) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

const ENCODINGS: ReadonlyArray<[Dat19Options['encoding'], string]> = [
  ['auto', 'Detect'],
  ['utf-8', 'UTF-8'],
  ['utf-16le', 'UTF-16 LE'],
  ['utf-16be', 'UTF-16 BE'],
  ['windows-1252', 'Windows-1252 (Latin-1)'],
];
const DELIMITER_OPTIONS: ReadonlyArray<[Delimiter, string]> = [
  [',', 'Comma (,)'],
  [';', 'Semicolon (;)'],
  ['\t', 'Tab'],
  ['|', 'Pipe (|)'],
];
const QUOTES: ReadonlyArray<[Dat19Options['quote'], string]> = [
  ['auto', 'Detect'],
  ['"', 'Double quote (")'],
  ["'", "Single quote (')"],
  ['none', 'None'],
];
const ESCAPES: ReadonlyArray<[Dat19Options['escape'], string]> = [
  ['auto', 'Detect'],
  ['double', 'Doubled quote ("")'],
  ['backslash', 'Backslash (\\")'],
];
const SHORT: ReadonlyArray<[Dat19Options['shortRecords'], string]> = [
  ['none', 'Choose…'],
  ['pad', 'Pad with empty fields'],
  ['drop', 'Drop them'],
];
const LONG: ReadonlyArray<[Dat19Options['longRecords'], string]> = [
  ['none', 'Choose…'],
  ['truncate', 'Cut the extra fields'],
  ['drop', 'Drop them'],
];
const ACTION: Record<RaggedRecord['action'], string> = { listed: 'Listed', padded: 'Padded', truncated: 'Cut', dropped: 'Dropped' };
const QUOTE_NAME: Record<Dat19Output['dialect']['quote'], string> = { '"': 'Double quote (")', "'": "Single quote (')", none: 'None' };

function Select<T extends string>({
  label,
  value,
  options,
  onChange,
  hint,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<[T, string]>;
  onChange: (value: T) => void;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="field-group">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select id={id} className="text-input" value={value} onChange={(e) => onChange(e.target.value as T)} aria-describedby={hint ? `${id}-hint` : undefined}>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
      {hint && (
        <p className="field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

function Notes({ items }: { items: readonly Diagnostic[] }) {
  if (items.length === 0) return null;
  return (
    <div className="dat19-notes" data-field="diagnostics">
      {items.map((d, i) => (
        <p key={`${d.code}-${i}`} className={`result-note diagnostic-${d.level}`} data-code={d.code}>
          <strong className="mono">{d.code}</strong>: {d.message}
        </p>
      ))}
    </div>
  );
}

function Table({ label, head, children }: { label: string; head: ReactNode; children: ReactNode }) {
  return (
    <div className="studio-table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="studio-table">
        <caption className="visually-hidden">{label}</caption>
        <thead>{head}</thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** Shows a value with its invisible characters named, so a stray tab or line break is visible. */
function Shown({ value }: { value: string }) {
  return <span className="mono dat19-value">{value.replace(/\r\n/g, '↵').replace(/[\r\n]/g, '↵').replace(/\t/g, '⇥')}</span>;
}

function saveBytes(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function Report({ out, onSave }: { out: Dat19Output; onSave: () => void }) {
  const d = out.dialect;
  const endings = (['lf', 'crlf', 'cr'] as const).filter((k) => d.lineEndings[k] > 0);
  const columns = out.header.length;
  const ragged = out.ragged.short + out.ragged.long;
  return (
    <>
      <dl className="kpi-grid">
        <div className="kpi-card">
          <dt className="kpi-label">Encoding</dt>
          <dd className="kpi-value" data-field="encoding">
            {out.encoding.label}
          </dd>
          <dd className="kpi-sub">{out.encoding.source === 'bom' ? 'From its byte order mark' : out.encoding.source === 'chosen' ? 'As chosen' : 'Detected'}</dd>
        </div>
        <div className="kpi-card">
          <dt className="kpi-label">Delimiter</dt>
          <dd className="kpi-value" data-field="delimiter">
            {DELIMITER_NAMES[d.delimiter]}
          </dd>
          <dd className="kpi-sub">{d.source === 'chosen' ? 'As chosen' : 'Detected'}</dd>
        </div>
        <div className="kpi-card">
          <dt className="kpi-label">Records</dt>
          <dd className="kpi-value" data-field="records">
            {n(out.records)}
          </dd>
          <dd className="kpi-sub">Not counting the header</dd>
        </div>
        <div className="kpi-card">
          <dt className="kpi-label">Columns</dt>
          <dd className="kpi-value" data-field="columns">
            {n(columns)}
          </dd>
          <dd className="kpi-sub">{ragged === 0 ? 'Every record matches' : `${n(ragged)} ragged ${ragged === 1 ? 'record' : 'records'}`}</dd>
        </div>
      </dl>
      <p className="result-note" data-field="encoding-reason">
        {out.encoding.reason}
      </p>

      <h3 className="dat19-subheading">How the file is written</h3>
      <dl className="kv-grid">
        <div className="kv-item">
          <dt>Quote</dt>
          <dd data-field="quote">{QUOTE_NAME[d.quote]}</dd>
        </div>
        <div className="kv-item">
          <dt>Escape inside quotes</dt>
          <dd data-field="escape">{d.quote === 'none' ? 'None' : d.escape === 'double' ? 'Doubled quote ("")' : 'Backslash (\\")'}</dd>
        </div>
        <div className="kv-item">
          <dt>Line endings</dt>
          <dd data-field="line-endings">{endings.length === 0 ? 'None (one line)' : endings.map((k) => `${k.toUpperCase()} × ${n(d.lineEndings[k])}`).join(', ')}</dd>
        </div>
        <div className="kv-item">
          <dt>Byte order mark</dt>
          <dd>{out.encoding.bom ? 'Yes' : 'No'}</dd>
        </div>
        <div className="kv-item">
          <dt>Values with a line break</dt>
          <dd data-field="embedded">{n(d.embeddedBreaks)}</dd>
        </div>
        <div className="kv-item">
          <dt>Blank lines</dt>
          <dd>{n(d.blankLines)}</dd>
        </div>
        <div className="kv-item">
          <dt>Size</dt>
          <dd>{size(out.bytes)}</dd>
        </div>
      </dl>

      {out.ragged.listed.length > 0 && (
        <>
          <h3 className="dat19-subheading">Ragged records</h3>
          <p className="field-hint">
            The header has {n(columns)} {columns === 1 ? 'field' : 'fields'}: {n(out.ragged.short)} {out.ragged.short === 1 ? 'record has' : 'records have'} fewer and{' '}
            {n(out.ragged.long)} more.
            {ragged > out.ragged.listed.length ? ` The first ${n(MAX_LISTED)} are listed.` : ''} Line numbers count from the header, line 1.
          </p>
          <Table
            label="Ragged records"
            head={
              <tr>
                <th scope="col">Record</th>
                <th scope="col">Line</th>
                <th scope="col">Fields</th>
                <th scope="col">Cleaned file</th>
                <th scope="col">Start of the record</th>
              </tr>
            }
          >
            {out.ragged.listed.map((r) => (
              <tr key={r.record} data-action={r.action}>
                <td className="mono">{n(r.record)}</td>
                <td className="mono">{n(r.line)}</td>
                <td className="mono">{n(r.fields)}</td>
                <td>{ACTION[r.action]}</td>
                <td>
                  <Shown value={r.snippet} />
                </td>
              </tr>
            ))}
          </Table>
        </>
      )}

      {out.mojibake.listed.length > 0 && (
        <>
          <h3 className="dat19-subheading">Mojibake</h3>
          <p className="field-hint">
            Values that look like UTF-8 read as Windows-1252, with what they would read as.
            {out.mojibake.values > out.mojibake.listed.length ? ` The first ${n(MAX_LISTED)} of ${n(out.mojibake.values)} are listed.` : ''}
          </p>
          <Table
            label="Mojibake values"
            head={
              <tr>
                <th scope="col">Record</th>
                <th scope="col">Column</th>
                <th scope="col">As read</th>
                <th scope="col">Repaired</th>
              </tr>
            }
          >
            {out.mojibake.listed.map((m, i) => (
              <tr key={`${m.record}-${m.column}-${i}`}>
                <td className="mono">{m.record === 0 ? 'Header' : n(m.record)}</td>
                <td>{m.column}</td>
                <td>
                  <Shown value={m.before} />
                </td>
                <td>
                  <Shown value={m.after} />
                </td>
              </tr>
            ))}
          </Table>
        </>
      )}

      <h3 className="dat19-subheading">Cleaned file</h3>
      {out.cleaned ? (
        <>
          <div className="button-row">
            <button type="button" className="btn btn-primary" onClick={onSave}>
              Download {out.cleaned.name}
            </button>
          </div>
          <p className="field-hint" data-field="cleaned">
            UTF-8, {n(out.cleaned.records)} {out.cleaned.records === 1 ? 'record' : 'records'}, {size(out.cleaned.bytes.length)}. Built in this tab.
          </p>
        </>
      ) : (
        <p className="result-note diagnostic-warning" data-field="blocked">
          {out.blocked}
        </p>
      )}
      <h4 className="dat19-minor">Repairs</h4>
      {out.repairs.length > 0 ? (
        <ul className="dat19-repairs" data-field="repairs">
          {out.repairs.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      ) : (
        <p className="field-hint" data-field="repairs">
          None: the cleaned file has the same bytes as the original{out.cleaned ? '' : ' so far'}.
        </p>
      )}
      {out.preview.length > 0 && (
        <>
          <h4 className="dat19-minor">Preview</h4>
          <Table
            label="Cleaned preview"
            head={
              <tr>
                {out.preview[0]!.map((h, i) => (
                  <th key={i} scope="col">
                    <Shown value={h} />
                  </th>
                ))}
              </tr>
            }
          >
            {out.preview.slice(1).map((row, r) => (
              <tr key={r}>
                {row.map((v, c) => (
                  <td key={c}>
                    <Shown value={v} />
                  </td>
                ))}
              </tr>
            ))}
          </Table>
        </>
      )}
    </>
  );
}

/** `initialFile` opens on mount: the home page hands over a CSV no other tool can read (#43). */
export function Dat19ToolUi({ initialFile }: { initialFile?: File }) {
  const fileId = useId();
  const [file, setFile] = useState<Dat19Input | null>(null);
  const [options, setOptions] = useState<Dat19Options>(DEFAULT_OPTIONS);
  const [result, setResult] = useState<ToolResult<Dat19Output> | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [dragging, setDragging] = useState(false);
  const worker = useRef<Worker | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped by every stop(): a file read that finishes after Clear, the sample, Cancel or another file is discarded.
  const generation = useRef(0);
  // The options a slow file read runs with are the ones on screen when it finishes, not when it started.
  const latestOptions = useRef(options);
  latestOptions.current = options;

  function stop() {
    generation.current += 1;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    worker.current?.terminate();
    worker.current = null;
    setBusy(false);
  }

  function run(input: Dat19Input, opts: Dat19Options) {
    stop();
    setResult(null);
    setStatus('');
    setBusy(true);
    const active = trustedWorker(workerUrl, { type: 'module' });
    worker.current = active;
    active.onmessage = (event: MessageEvent<ToolResult<Dat19Output>>) => {
      if (worker.current !== active) return;
      stop();
      setResult(event.data);
    };
    active.onerror = () => {
      if (worker.current !== active) return;
      stop();
      setStatus('The local worker could not start. Reload this page to retry.');
    };
    timer.current = setTimeout(() => {
      stop();
      setResult({ ok: false, diagnostics: [{ level: 'error', code: 'TIME_LIMIT', message: `Reading stopped after ${TIMEOUT_MS / 1000} seconds. Try a smaller file.` }] });
    }, TIMEOUT_MS);
    active.postMessage({ input, options: opts });
  }

  async function open(picked: File | undefined) {
    if (!picked) return;
    stop();
    setFile(null);
    if (picked.size > MAX_INPUT_BYTES) {
      setResult({
        ok: false,
        diagnostics: [{ level: 'error', code: 'FILE_TOO_LARGE', message: `${picked.name} is ${size(picked.size)}; this tool reads up to ${MAX_INPUT_BYTES / MiB} MiB.` }],
      });
      return;
    }
    const reading = generation.current;
    setResult(null);
    setStatus('');
    setBusy(true);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await picked.arrayBuffer());
    } catch {
      if (reading !== generation.current) return;
      stop();
      setResult({ ok: false, diagnostics: [{ level: 'error', code: 'FILE_ERROR', message: `${picked.name} could not be read.` }] });
      return;
    }
    if (reading !== generation.current) return;
    const input = { name: picked.name, bytes };
    setFile(input);
    run(input, latestOptions.current);
  }

  function change(next: Partial<Dat19Options>) {
    const merged = { ...options, ...next };
    setOptions(merged);
    if (file) run(file, merged);
  }

  function trySample() {
    const input = SAMPLE_FILE();
    setFile(input);
    setOptions(DEFAULT_OPTIONS);
    run(input, DEFAULT_OPTIONS);
  }

  function clear() {
    stop();
    setFile(null);
    setOptions(DEFAULT_OPTIONS);
    setResult(null);
    setStatus('');
  }

  function save(out: Dat19Output) {
    if (!out.cleaned) return;
    saveBytes(out.cleaned.bytes, out.cleaned.name);
    setStatus(`Saved ${out.cleaned.name}: ${n(out.cleaned.records)} ${out.cleaned.records === 1 ? 'record' : 'records'}. Built in this tab; nothing was uploaded.`);
  }

  // Prevent a file dropped outside the drop area from replacing the page; stop a run on leaving.
  useEffect(() => {
    const prevent = (e: DragEvent) => e.preventDefault();
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
      generation.current += 1;
      if (timer.current) clearTimeout(timer.current);
      worker.current?.terminate();
    };
  }, []);

  useEffect(() => {
    if (initialFile) void open(initialFile);
    else if (generation.current === 0 && isSampleHash(location.hash)) trySample();
    // Runs once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const output = result?.ok ? result.output : null;

  return (
    <div className="dat19" data-tool-id="DAT-19">
      <section
        className={`tool-panel dat19-drop${dragging ? ' dat19-drop-active' : ''}`}
        aria-label="File and options"
        onDragEnter={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void open(e.dataTransfer.files[0]);
        }}
      >
        <h2 className="panel-title">File</h2>
        <p>
          <strong>Drop a CSV or other delimited text file here</strong>, or choose it below. It is read in this tab and never uploaded.
        </p>
        <div className="field-group">
          <label className="field-label" htmlFor={fileId}>
            CSV or text file
          </label>
          <input
            id={fileId}
            className="dat19-file"
            type="file"
            accept=".csv,.tsv,.txt,.psv,.dat,.tab,text/csv,text/plain,text/tab-separated-values"
            aria-describedby={`${fileId}-hint`}
            onChange={(e) => {
              void open(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <p className="field-hint" id={`${fileId}-hint`} data-field="file">
            {file ? `${file.name}, ${size(file.bytes.length)}` : `Up to ${MAX_INPUT_BYTES / MiB} MiB.`}
          </p>
        </div>

        <fieldset className="dat19-fieldset">
          <legend className="field-label">Reading</legend>
          <div className="dat19-grid">
            <Select label="Encoding" value={options.encoding} options={ENCODINGS} onChange={(encoding) => change({ encoding })} />
            <Select
              label="Delimiter"
              value={options.delimiter}
              options={[['auto', 'Detect'], ...DELIMITER_OPTIONS] as ReadonlyArray<[Dat19Options['delimiter'], string]>}
              onChange={(delimiter) => change({ delimiter })}
            />
            <Select label="Quote" value={options.quote} options={QUOTES} onChange={(quote) => change({ quote })} />
            <Select label="Escape" value={options.escape} options={ESCAPES} onChange={(escape) => change({ escape })} />
          </div>
        </fieldset>

        <fieldset className="dat19-fieldset">
          <legend className="field-label">Cleaned file</legend>
          <div className="dat19-grid">
            <Select label="Short records" value={options.shortRecords} options={SHORT} onChange={(shortRecords) => change({ shortRecords })} />
            <Select label="Long records" value={options.longRecords} options={LONG} onChange={(longRecords) => change({ longRecords })} />
            <Select label="Output delimiter" value={options.outputDelimiter} options={DELIMITER_OPTIONS} onChange={(outputDelimiter) => change({ outputDelimiter })} />
            <Select
              label="Line ending"
              value={options.lineEnding}
              options={[
                ['lf', 'LF (Linux, macOS)'],
                ['crlf', 'CRLF (Windows)'],
              ]}
              onChange={(lineEnding) => change({ lineEnding })}
            />
          </div>
          <label className="checkbox-row">
            <input type="checkbox" checked={options.fixMojibake} onChange={(e) => change({ fixMojibake: e.target.checked })} />
            Repair mojibake (“CafÃ©” to “Café”)
          </label>
          <label className="checkbox-row">
            <input type="checkbox" checked={options.bom} onChange={(e) => change({ bom: e.target.checked })} />
            Start with a UTF-8 byte order mark (for Excel)
          </label>
        </fieldset>

        <div className="button-row">
          <button type="button" className="btn" onClick={trySample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={clear}>
            Clear
          </button>
          {busy && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                stop();
                setStatus('Stopped. Change an option or choose the file again to rerun.');
              }}
            >
              Cancel
            </button>
          )}
        </div>
      </section>

      <section className="tool-panel result-panel dat19-result" aria-label="File diagnosis" aria-busy={busy}>
        <h2 className="panel-title">Local result</h2>
        {busy && <p className="muted-copy">Reading {file?.name ?? 'the file'} in this tab…</p>}
        {!busy && !result && <p className="muted-copy">Choose a file or try the sample. Nothing is uploaded or stored.</p>}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d, i) => (
              <p key={`${d.code}-${i}`} className={`diagnostic diagnostic-${d.level}`}>
                <strong className="mono">{d.code}</strong>: {d.message}
              </p>
            ))}
          </div>
        )}
        {result?.ok && output && (
          <>
            <Notes items={result.diagnostics} />
            <Report out={output} onSave={() => save(output)} />
          </>
        )}
      </section>
      <p className="toast-status" role="status" aria-live="polite" data-field="status">
        {status}
      </p>
    </div>
  );
}

export default Dat19ToolUi;
