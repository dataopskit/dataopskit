import { DiagnosticText, type FileDropOptions, FilePicker, LabelRow, RunShortcut, useFileDrop } from '@dataopskit/ui';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { MAX_HANDOFF_BYTES, sendHandoff, sessionStore, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import { CodeBlock, copyText, COPY_MESSAGES, FieldError, LiveStatus, ResultCue, StaleNotice, useResultCue } from '@dataopskit/ui';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { liveSized, MAX_BYTES, pageRange, TIMEOUT_MS, tooLarge, type Inspection, type InspectOptions, type NextPage, type PageReport, type Paging } from './logic.ts';
import { AUTO, GRAPHQL_SAMPLE, swe08Tool } from './tool.ts';
import type { WorkerReply } from './worker.ts';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the Trusted
// Types policy (#115), as in DAT-02.
import workerUrl from './worker.ts?worker&url';

const FLATTENER = { id: 'DAT-05', slug: 'json-flattener' };
const DDL_PAGE = '/tools/schema-to-ddl/';
const OTHER = '\u0000other';
const PREVIEW_RECORDS = 5;
const PREVIEW_CHARS = 20_000;
/** How long the worker may take to load before the page says so. The work has its own limit, TIMEOUT_MS. */
const START_LIMIT_MS = 60_000;

const count = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
const short = (text: string, max = 300) => (text.length > max ? `${text.slice(0, max)}…` : text);

const PAGING: Record<Paging['kind'], [name: string, hint: string]> = {
  'link-header': ['Link header', 'The response header gives the next page’s URL.'],
  graphql: ['GraphQL connection', 'Send endCursor as after while hasNextPage is true.'],
  'next-url': ['Next-page URL', 'The response gives the next page’s URL.'],
  cursor: ['Cursor', 'Send this value back to get the next page. The API’s docs name the parameter.'],
  page: ['Page number', 'The response gives the next page number.'],
  offset: ['Offset', 'The response gives the next offset.'],
  scroll: ['Scroll ID', 'It can stay the same on every page, so it is not checked for loops.'],
  flag: ['More-pages flag', 'It gives no value for the next page. Such APIs often continue from the last record’s ID.'],
};

function pagingHint(paging: Paging): string {
  if (!paging.computed) return PAGING[paging.kind][1];
  return paging.kind === 'page' ? 'The next value is worked out here: the page number plus 1.' : 'The next value is worked out here: the offset plus the page size.';
}

function nextText(next: NextPage): string {
  if (next.state === 'next') return short(next.value);
  return { end: 'None: the end', more: 'More pages, no value', unknown: '–' }[next.state];
}

function pageNotes(page: PageReport): string[] {
  const notes: string[] = [];
  if (page.repeats !== null) notes.push(`Same records as page ${page.repeats}`);
  if (page.loopsTo !== null) notes.push(`Loop: same next page as page ${page.loopsTo}`);
  if (!page.found) notes.push('Nothing at the records path');
  if (page.errors) notes.push('Has an errors list');
  return notes;
}

function found(out: Inspection): { repeats: number; loops: number; summary: string } {
  const repeats = out.pages.filter((page) => page.repeats !== null).length;
  const loops = out.pages.filter((page) => page.loopsTo !== null).length;
  const problems = [
    repeats && plural(repeats, 'repeated page'),
    loops && plural(loops, 'cursor loop'),
    out.duplicateCount && plural(out.duplicateCount, out.key ? 'duplicate key' : 'duplicate record'),
    out.changeCount && plural(out.changeCount, 'changed field'),
  ].filter((problem) => typeof problem === 'string');
  const size = `${plural(out.pages.length, 'page')}, ${plural(out.records, 'record')}.`;
  const summary = problems.length
    ? `${size} Found ${problems.join(', ')}.`
    : out.pages.length === 1
      ? `${size} Add the next page to compare them.`
      : `${size} No repeated pages, loops, duplicates or changed fields.`;
  return { repeats, loops, summary };
}

function preview(ndjson: string): string {
  const lines = ndjson.split('\n', PREVIEW_RECORDS);
  while (lines.length && lines.join('\n').length > PREVIEW_CHARS) lines.pop();
  return lines.join('\n');
}

function download(text: string) {
  const url = URL.createObjectURL(new Blob([text, '\n'], { type: 'application/x-ndjson' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'combined-records.ndjson';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function Swe08ToolUi() {
  const id = useId();
  const [text, setText] = useState(swe08Tool.sample.input.text);
  const [options, setOptions] = useState<InspectOptions>(AUTO);
  const [result, setResult] = useState<ToolResult<Inspection> | null>(null);
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const [busy, setBusy] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [readingFile, setReadingFile] = useState(false);
  // Dismiss any earlier cue while replacement files are read or cancelled; only announce a current result.
  const [requested, setRequested] = useState(false);
  const [message, setMessage] = useState('');
  const picker: FileDropOptions = {
    mode: 'multiple',
    onFiles: (list) => void open(list),
    onReject: (message) => fail('FILE_INPUT', message),
  };
  const { dragging, dropProps } = useFileDrop(picker);
  /** The path being typed after choosing "Another path", or null while the list is used. */
  const [typedPath, setTypedPath] = useState<string | null>(null);
  const worker = useRef<Worker | null>(null);
  /** True from sending the worker a run until its answer. */
  const working = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The latest run or file read: a reply to any other is dropped. */
  const latest = useRef({ id: 0, live: false });

  const values = (nextText: string, next: InspectOptions) => [nextText, next.recordsPath, next.key];
  // Live results (#6): once typing pauses, below 64 KiB.
  const live = useLiveRun(
    () => {
      if (text.trim()) run(text, options, true);
      else {
        // The edit already stopped any run in flight.
        setFieldErrors([]);
        setResult(null);
      }
    },
    values(text, options),
    { enabled: liveSized(text) },
  );

  function settle() {
    clearTimeout(timer.current);
    setBusy(false);
    setUpdating(false);
  }

  function endWorker() {
    worker.current?.terminate();
    worker.current = null;
    working.current = false;
  }

  /** Drops the run in flight, and the worker busy with it. An idle worker stays for the next run. */
  function stop() {
    latest.current = { id: latest.current.id + 1, live: false };
    setRequested(false);
    setReadingFile(false);
    if (working.current) endWorker();
    settle();
  }

  function fail(code: string, reason: string) {
    stop();
    setFieldErrors([]);
    setResult({ ok: false, diagnostics: [{ level: 'error', code, message: reason }] });
  }

  function failWorker(reason: string) {
    endWorker();
    fail('WORKER_FAILED', reason);
  }

  function connect(): Worker {
    if (worker.current) return worker.current;
    const started = trustedWorker(workerUrl, { type: 'module' });
    worker.current = started;
    const stopped = () => {
      if (worker.current === started) failWorker('The local worker stopped. Reload the page, or try fewer pages.');
    };
    started.onerror = stopped;
    // An answer that can't be read. Chrome has no onmessageerror property on a Worker, only the event.
    started.addEventListener('messageerror', stopped);
    started.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (worker.current !== started || data.id !== latest.current.id) return;
      if (!data.result) {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => fail('TIME_LIMIT', 'Stopped after 8 seconds. Use fewer pages.'), TIMEOUT_MS);
        return;
      }
      working.current = false;
      settle();
      if (latest.current.live && !data.result.ok) {
        setFieldErrors(data.result.diagnostics);
        setResult((shown) => (shown?.ok ? shown : null));
        return;
      }
      setFieldErrors([]);
      setResult(data.result);
      setTypedPath(null);
    };
    return started;
  }

  /**
   * A manual run clears the result and offers Cancel. A live run keeps the result, marked as
   * updating, and shows errors under the field. Both end a run they replace, and stop after 8
   * seconds of work.
   */
  function run(nextText: string, next: InspectOptions, isLive = false) {
    if (!isLive) live.handled(values(nextText, next));
    setMessage('');
    setReadingFile(false);
    if (tooLarge(nextText)) return fail('INPUT_LIMIT', 'The responses are larger than 8 MiB together. Use fewer pages.');
    if (working.current) endWorker();
    latest.current = { id: latest.current.id + 1, live: isLive };
    if (isLive) setUpdating(true);
    else {
      setResult(null);
      setFieldErrors([]);
      setBusy(true);
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => failWorker('The local worker did not start. Check your connection, then try again.'), START_LIMIT_MS);
    try {
      connect().postMessage({ id: latest.current.id, input: { text: nextText }, options: next });
      working.current = true;
    } catch {
      failWorker('The local worker could not start. Reload the page to try again.');
    }
  }

  useEffect(() => {
    // Nothing fills this form from outside, so a page that just opened shows the sample's result.
    run(text, options);
    return () => {
      clearTimeout(timer.current);
      endWorker();
    };
  }, []);

  const [selection, setSelection] = useState<Pick<File, 'name' | 'size'>[]>([]);
  const [fromFile, setFromFile] = useState(false);

  function replace(nextText: string, loaded: File[] = []) {
    setSelection(loaded.map(({ name, size }) => ({ name, size })));
    setFromFile(loaded.length > 0);
    setText(nextText);
    setOptions(AUTO);
    setTypedPath(null);
    run(nextText, AUTO);
  }

  async function open(list: File[]) {
    const files = [...list].sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    if (!files.length) return;
    stop();
    live.handled(values(text, options));
    const read = latest.current.id;
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) return fail('INPUT_LIMIT', 'The files are larger than 8 MiB together. Use fewer pages.');
    setReadingFile(true);
    let name = '';
    try {
      const parts: string[] = [];
      for (const file of files) {
        name = file.name;
        parts.push(`--- ${file.name.replace(/\s+/g, ' ')}\n${new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).trimEnd()}`);
      }
      if (read === latest.current.id) {
        setReadingFile(false);
        requestResult();
        replace(parts.join('\n'), files);
      }
    } catch {
      if (read === latest.current.id) fail('FILE_UNREADABLE', `${name} could not be read as UTF-8 text.`);
    }
  }

  function edit(nextText: string) {
    stop();
    setSelection([]);
    setText(nextText);
    setMessage('');
    // Above 64 KiB nothing runs until Inspect, so the old result goes.
    if (!liveSized(nextText)) {
      setResult(null);
      setFieldErrors([]);
    }
  }

  /** Corrects the records path or key. The text was read already, so this runs at any size. */
  function choose(change: Partial<InspectOptions>) {
    setRequested(false);
    const next = { ...options, ...change };
    setOptions(next);
    live.handled(values(text, next));
    run(text, next, true);
  }

  async function copy(value: string) {
    const outcome = await copyText(value);
    setMessage(outcome === 'copied' ? 'All records copied as NDJSON.' : COPY_MESSAGES[outcome]);
  }

  function sendToFlattener(out: Inspection) {
    const sent = sendHandoff(sessionStore(), swe08Tool.id, FLATTENER, {
      input: { text: out.ndjson },
      options: { arrays: 'keep' },
      what: `${plural(out.records, 'combined record')} from ${swe08Tool.name}`,
    });
    if (sent.ok) location.assign(sent.href);
    else if (sent.code === 'HANDOFF_TOO_LARGE') setMessage('These records are over 16 KiB, the most one tool can send to another. Download the NDJSON and open it in JSON Flattener.');
    else setMessage(sent.message);
  }

  const pendingRun = live.pending || updating;
  const stale = fieldErrors.length > 0 && !!result?.ok;
  const locked = pendingRun || stale;
  const out = result?.ok ? result.output : null;
  const cue = useResultCue({ ready: requested && !!out && !locked, busy: busy || readingFile });

  function requestResult() {
    setRequested(true);
    cue.arm();
  }

  return (
    <div className="tool-workbench swe08" data-tool-id="SWE-08">
      <form
        className={`tool-panel swe08-drop${dragging ? ' swe08-drop-active' : ''}`}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (!busy) {
            requestResult();
            run(text, options);
          }
        }}
        {...dropProps}
      >
        <FilePicker {...picker} label="Open response files"
          accept=".json,.txt,.ndjson,.jsonl,application/json,text/plain"
          hint="Files replace the text below in file name order. Up to 8 MiB together."
          selection={selection}
          actions={
            <>
              <button type="button" className="btn" onClick={() => { replaceFieldText(`${id}text`, swe08Tool.sample.input.text); requestResult(); replace(swe08Tool.sample.input.text); }}>Try a REST sample</button>
              <button type="button" className="btn" onClick={() => { replaceFieldText(`${id}text`, GRAPHQL_SAMPLE); requestResult(); replace(GRAPHQL_SAMPLE); }}>Try a GraphQL sample</button>
            </>
          }
        />
        <div className="field-group">
          <LabelRow sample={!selection.length && (text === swe08Tool.sample.input.text || text === GRAPHQL_SAMPLE)}>
            <label className="field-label" htmlFor={`${id}text`}>API responses</label>
          </LabelRow>
          <textarea
            id={`${id}text`}
            className="text-input mono"
            rows={18}
            spellCheck={false}
            autoComplete="off"
            placeholder='{"data": [{"id": 1}], "next_cursor": "abc"}'
            value={text}
            readOnly={busy}
            onChange={(event) => edit(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={`${id}hint${fieldErrors.length > 0 ? ` ${id}error` : ''}`}
          />
          <p className="field-hint" id={`${id}hint`}>
            Paste pages of one endpoint, one after another, in the order you fetched them. A line
            starting with <span className="mono">---</span> can name a page. To read{' '}
            <span className="mono">Link</span> headers, paste what <span className="mono">curl -i</span> prints.
            This tool never calls the API.
          </p>
          <FieldError id={`${id}error`} problems={fieldErrors} />
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary" aria-disabled={busy || undefined}>Inspect responses</button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(`${id}text`, '');
              stop();
              live.handled(values('', AUTO));
              setSelection([]);
              setFromFile(false);
              setText('');
              setOptions(AUTO);
              setTypedPath(null);
              setResult(null);
              setFieldErrors([]);
              setMessage('');
            }}
          >
            Clear
          </button>
          {busy && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                stop();
                setMessage('Cancelled.');
              }}
            >
              Cancel
            </button>
          )}
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
        <p className="field-hint">
          {liveSized(text) ? 'It runs as you type. Inspect responses runs at once.' : 'Over 64 KiB, it runs only when you select Inspect responses.'}
        </p>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="API response report"
        aria-busy={busy}
        data-live={pendingRun ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={pendingRun} stale={stale} />
        </div>
        {!result && <p className="muted-copy">{busy ? 'Reading the responses…' : 'Paste one or more API responses to see where their records are and how they page.'}</p>}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p className="diagnostic diagnostic-error" key={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        {out && result && (
          <Report
            out={out}
            notes={result.diagnostics}
            id={id}
            stale={stale}
            locked={locked}
            typedPath={typedPath}
            onTypePath={setTypedPath}
            onChoose={choose}
            onCopy={() => void copy(out.ndjson)}
            onSend={fromFile ? undefined : () => sendToFlattener(out)}
          />
        )}
        <p className="toast-status" role="status" aria-live="polite">{message}</p>
      </section>
    </div>
  );
}

interface ReportProps {
  out: Inspection;
  notes: readonly Diagnostic[];
  id: string;
  stale: boolean;
  locked: boolean;
  typedPath: string | null;
  onTypePath: (path: string | null) => void;
  onChoose: (change: Partial<InspectOptions>) => void;
  onCopy: () => void;
  onSend: (() => void) | undefined;
}

function Report({ out, notes, id, stale, locked, typedPath, onTypePath, onChoose, onCopy, onSend }: ReportProps) {
  const { repeats, loops, summary } = found(out);
  const lines = preview(out.ndjson);
  const shown = lines ? lines.split('\n').length : 0;
  const cards: [field: string, label: string, value: number, sub?: string][] = [
    ['pages', 'Pages', out.pages.length],
    ['records', 'Records', out.records, `${count(out.distinct)} distinct${out.key ? ' keys' : ''}`],
    ['repeated', 'Repeated pages', repeats],
    ['loops', 'Cursor loops', loops],
    ['duplicates', out.key ? 'Duplicate keys' : 'Duplicate records', out.duplicateCount],
    ['changes', 'Changed fields', out.changeCount],
  ];
  return (
    <>
      {stale ? <StaleNotice stale /> : <p role="status" data-field="summary">{summary}</p>}
      <dl className="kpi-grid">
        {cards.map(([field, label, value, sub]) => (
          <div className="kpi-card" key={field}>
            <dt className="kpi-label">{label}</dt>
            <dd className="kpi-value" data-field={field}>{count(value)}</dd>
            {sub && <dd className="kpi-sub">{sub}</dd>}
          </div>
        ))}
      </dl>
      {notes.map((d) => (
        <p className="result-note" key={d.code} data-code={d.code}>
          <DiagnosticText code={d.code} message={d.message} level={d.level} />
        </p>
      ))}

      <h3 className="swe08-heading">What it found</h3>
      <dl className="kv-list">
        <div>
          <dt>Pagination</dt>
          <dd data-field="paging">
            {out.paging ? (
              <>
                {PAGING[out.paging.kind][0]}
                {out.paging.kind !== 'link-header' && <> in <span className="mono">{short(out.paging.where, 120)}</span></>}
              </>
            ) : 'None found'}
            <span className="swe08-sub">
              {out.paging ? pagingHint(out.paging) : 'The API may return everything at once, or page with a Link header. Paste the headers too to check.'}
            </span>
          </dd>
        </div>
      </dl>
      <div className="swe08-choices">
        <div className="field-group">
          <label className="field-label" htmlFor={`${id}path`}>Records path</label>
          <select
            id={`${id}path`}
            className="text-input mono"
            value={typedPath === null ? out.recordsPath : OTHER}
            disabled={stale}
            onChange={(event) => {
              if (event.target.value === OTHER) return onTypePath(out.recordsPath === '$' ? '' : out.recordsPath);
              onTypePath(null);
              onChoose({ recordsPath: event.target.value, key: null });
            }}
          >
            {out.recordsPathChoices.map(({ path, records }) => (
              <option key={path} value={path}>
                {short(path, 80)} ({path === '$' ? 'whole response' : plural(records, 'record')}{path === out.recordsPathDetected ? ', detected' : ''})
              </option>
            ))}
            <option value={OTHER}>Another path…</option>
          </select>
          {typedPath !== null && (
            <form
              className="swe08-path"
              onSubmit={(event) => {
                event.preventDefault();
                if (typedPath.trim()) onChoose({ recordsPath: typedPath.trim(), key: null });
              }}
            >
              <label className="field-label" htmlFor={`${id}typed`}>Path to the records</label>
              <input
                id={`${id}typed`}
                className="text-input mono"
                value={typedPath}
                spellCheck={false}
                autoComplete="off"
                aria-describedby={`${id}typedhint`}
                onChange={(event) => onTypePath(event.target.value)}
              />
              <p className="field-hint" id={`${id}typedhint`}>
                Dots between names, and <span className="mono">[]</span> to go into a list: <span className="mono">groups[].items</span>.
                Quote a name with a dot: <span className="mono">["a.b"]</span>.
              </p>
              <button type="submit" className="btn" disabled={stale || !typedPath.trim()}>Use this path</button>
            </form>
          )}
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={`${id}key`}>Key for duplicates</label>
          <select id={`${id}key`} className="text-input mono" value={out.key} disabled={stale} onChange={(event) =>
            // The path on screen, which is not the one asked for when that was not found.
            onChoose({ recordsPath: out.recordsPath === out.recordsPathDetected ? null : out.recordsPath, key: event.target.value })
          }>
            <option value="">Whole record{out.keyDetected === '' ? ' (no key detected)' : ''}</option>
            {out.keyChoices.map((path) => (
              <option key={path} value={path}>{short(path, 80)}{path === out.keyDetected ? ' (detected)' : ''}</option>
            ))}
          </select>
        </div>
      </div>

      <h3 className="swe08-heading">Pages</h3>
      <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Pages table">
        <table className="studio-table">
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Records</th>
              <th scope="col">Next page{out.paging?.computed ? ' (worked out)' : ''}</th>
              <th scope="col">Notes</th>
            </tr>
          </thead>
          <tbody>
            {out.pages.map((page) => {
              const remarks = pageNotes(page);
              return (
                <tr key={page.number} data-page={page.number}>
                  <th scope="row">
                    {page.number}
                    {page.label && page.label !== `page ${page.number}` && <span className="swe08-sub">{page.label}</span>}
                    {page.status !== null && <span className="swe08-sub">HTTP {page.status}</span>}
                  </th>
                  <td>{count(page.records)}</td>
                  <td className={page.next.state === 'next' ? 'mono swe08-next' : undefined}>{nextText(page.next)}</td>
                  <td className={remarks.length ? 'swe08-remark' : undefined}>{remarks.join('. ') || '–'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {out.duplicateCount > 0 && (
        <>
          <h3 className="swe08-heading">{out.key ? 'Duplicate keys' : 'Duplicate records'}</h3>
          <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Duplicates table">
            <table className="studio-table">
              <thead>
                <tr>
                  <th scope="col" className={out.key ? 'mono' : undefined}>{out.key ? short(out.key, 80) : 'Record'}</th>
                  <th scope="col">Times</th>
                  <th scope="col">Where</th>
                  {out.key && <th scope="col">Copies</th>}
                </tr>
              </thead>
              <tbody>
                {out.duplicates.map((d) => (
                  <tr key={d.key}>
                    <td className="mono swe08-next">{short(d.key)}</td>
                    <td>{count(d.count)}</td>
                    <td>{pageRange(d.pages)}</td>
                    {out.key && <td>{d.identical ? 'Identical' : 'Differ'}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {out.duplicateCount > out.duplicates.length && <p className="result-note">Showing the first {count(out.duplicates.length)} of {count(out.duplicateCount)}.</p>}
          {out.duplicates.some((d) => !d.identical) && <p className="result-note">Copies that differ usually mean the record changed while the pages were being read.</p>}
        </>
      )}
      {repeats > 0 && <p className="result-note">A repeated page is counted once here: its records are not listed as duplicates.</p>}
      {out.withoutKey > 0 && <p className="result-note">{plural(out.withoutKey, 'record has', 'records have')} no value in {short(out.key, 80)} and {out.withoutKey === 1 ? 'was' : 'were'} not checked for duplicates.</p>}

      {out.changeCount > 0 && (
        <>
          <h3 className="swe08-heading">Changed fields</h3>
          <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Changed fields table">
            <table className="studio-table">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col">What changes</th>
                  <th scope="col">Where</th>
                </tr>
              </thead>
              <tbody>
                {out.changes.map((change) => (
                  <tr key={change.path}>
                    <td className="mono swe08-next">{short(change.path, 120)}</td>
                    <td>{{ type: 'Type', missing: 'Presence', null: 'Only null' }[change.kind]}</td>
                    <td>
                      <ul className="swe08-groups">
                        {change.groups.map((group) => <li key={group.holds}>{group.holds} on {pageRange(group.pages)}</li>)}
                      </ul>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {out.changeCount > out.changes.length && <p className="result-note">Showing the first {count(out.changes.length)} of {count(out.changeCount)}.</p>}
        </>
      )}

      {out.records > 0 && (
        <>
          <h3 className="swe08-heading">Combined records</h3>
          <p className="muted-copy">
            All {count(out.records)} as NDJSON, one record per line, in page order. Duplicates and repeated pages are left in.
          </p>
          {shown > 0 ? (
            <CodeBlock
              text={lines}
              label={shown === out.records ? 'Combined records' : `First ${shown} records`}
              className="swe08-ndjson"
              disabled={locked}
              data-field="ndjson"
            />
          ) : <p className="muted-copy">The first record is too long to preview.</p>}
          <div className="button-row">
            <button type="button" className="btn" disabled={locked} onClick={() => download(out.ndjson)}>Download NDJSON</button>
            <button type="button" className="btn" disabled={locked} onClick={onCopy}>Copy NDJSON</button>
            <button type="button" className="btn" disabled={locked || !onSend} onClick={onSend}>Send to JSON Flattener</button>
          </div>
          <p className="field-hint">
            {!onSend && 'File records stay out of session storage. Download the NDJSON and open it in JSON Flattener. To send new text, select Clear and paste it. '}
            {onSend && out.ndjsonBytes > MAX_HANDOFF_BYTES && 'These records are over 16 KiB, too large to send: download the NDJSON and open it in JSON Flattener. '}
            For a CREATE TABLE statement, download the NDJSON and open it in <a href={DDL_PAGE}>Schema to DDL</a>, which reads files only.
          </p>
        </>
      )}
    </>
  );
}
