import { DiagnosticText, FilePicker, LabelRow, ResultCue, RunShortcut, useResultCue } from '@dataopskit/ui';
import { useEffect, useId, useRef, useState } from 'react';
import { decodeToolHash, encodeToolHash, sessionStore, takeHandoff, watchSharedLinks, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { MAX_BYTES, TIMEOUT_MS, type Cell, type Options, type Table } from './logic.ts';
import { dat05Tool } from './tool.ts';
import workerUrl from './worker.ts?worker&url';

const defaults: Options = { ...dat05Tool.sample.options, arrays: 'keep' };

function dimensions(table: Table) {
  const label = (n: number, unit: string) => n.toLocaleString('en-US') + ' ' + unit + (n === 1 ? '' : 's');
  return label(table.count, 'row') + ' × ' + label(table.headers.length, 'column');
}

function display(cell: Cell | null) {
  if (!cell) return '—';
  const label = cell.kind === 'string' ? JSON.stringify(cell.text) : cell.text;
  return label.length > 256 ? label.slice(0, 256) + '…' : label;
}

function download(csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'flattened.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * `initialFile` opens on mount, filled in and not run: the home page hands over a dropped JSON or
 * NDJSON file, or a paste wrapped in a File that never leaves the page (#153). There the page's
 * hash is the home page's, so it is not read as a shared link.
 */
export function Dat05ToolUi({ initialFile }: { initialFile?: File }) {
  const id = useId();
  const [text, setText] = useState('');
  const [options, setOptions] = useState(defaults);
  const [output, setOutput] = useState<Table | null>(null);
  const [warnings, setWarnings] = useState<Diagnostic[]>([]);
  const [picked, setPicked] = useState<{ name: string; size: number }>();
  // Editing a loaded document can still leave file content in the editor.
  const [fromFile, setFromFile] = useState(false);
  function replaceText(value: string) {
    setPicked(undefined);
    setFromFile(false);
    setText(value);
  }
  const [include, setInclude] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const cue = useResultCue({ ready: !!output, busy });
  const stop = useRef(() => {});

  function reset() {
    revision.current++;
    stop.current();
    stop.current = () => {};
    setBusy(false);
    setOutput(null);
    setWarnings([]);
    setError('');
    setMessage('');
    setInclude(false);
    return revision.current;
  }

  useEffect(() => {
    function restore(hash: string) {
      const decoded = decodeToolHash(dat05Tool, hash);
      reset();
      if (!decoded.ok) return setError(`${decoded.message} (INVALID_HASH)`);
      if (decoded.input) replaceText(decoded.input.text);
      if (decoded.options) setOptions(decoded.options);
      if (decoded.input || decoded.options) setMessage('Loaded from link. Select Flatten to start.');
    }
    let unsubscribe = () => {};
    if (initialFile) void open(initialFile);
    else {
      // Records sent from another tool (SWE-08) are read once and deleted; a #state= link wins over
      // them. They fill the form and wait for Flatten, as a link does.
      const sent = takeHandoff(sessionStore(), dat05Tool);
      const link = decodeToolHash(dat05Tool, location.hash);
      restore(location.hash);
      if (link.ok && !link.input && !link.options) {
        if (!sent.ok) setError(`${sent.message} (${sent.code})`);
        else if (sent.handoff) {
          setText(sent.handoff.input.text);
          setOptions(sent.handoff.options);
          setMessage(`Filled in with ${sent.handoff.what ?? 'records from another tool'}. Select Flatten to start.`);
        }
      }
      unsubscribe = watchSharedLinks(restore);
    }
    return () => {
      unsubscribe();
      revision.current++;
      stop.current();
    };
  }, []);

  async function open(file: File) {
    const current = reset();
    if (file.size > MAX_BYTES) return setError('Input exceeds 2 MiB.');
    setBusy(true);
    try {
      const bytes = await file.arrayBuffer();
      if (current === revision.current) {
        setText(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        setPicked({ name: file.name, size: file.size });
        setFromFile(true);
        setMessage('Loaded ' + file.name + '. Select Flatten to start.');
      }
    } catch {
      if (current === revision.current) setError('Could not read this file as UTF-8.');
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }

  function run(sample = false) {
    const current = reset();
    const input = sample ? dat05Tool.sample.input.text : text;
    const settings = sample ? dat05Tool.sample.options : options;
    if (sample) {
      replaceText(input);
      setOptions(settings);
    }
    if (input.length > MAX_BYTES) return setError('Input exceeds 2 MiB.');
    setBusy(true);
    setMessage('Flattening…');
    let worker: Worker;
    try {
      worker = trustedWorker(workerUrl, { type: 'module' });
    } catch {
      return fail('Could not start the local worker. Reload and try again.');
    }
    const timer = setTimeout(() => fail('Stopped after 8 seconds. Try fewer records.'), TIMEOUT_MS);
    stop.current = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    function fail(reason: string) {
      if (revision.current !== current) return;
      reset();
      setError(reason);
    }
    worker.onerror = () => fail('Local worker failed. Try fewer records or reload.');
    worker.onmessage = ({ data }: MessageEvent<ToolResult<Table>>) => {
      if (current !== revision.current) return;
      if (!data.ok) return fail(data.diagnostics[0]!.message);
      stop.current();
      stop.current = () => {};
      setBusy(false);
      setOutput(data.output);
      setWarnings(data.diagnostics);
      setMessage(dimensions(data.output) + '. CSV ready.');
    };
    worker.postMessage({ text: input, options: settings });
  }

  async function copy(value: string, success: string) {
    const current = revision.current;
    try {
      await navigator.clipboard.writeText(value);
      if (current === revision.current) setMessage(success);
    } catch {
      if (current === revision.current) setMessage('Clipboard unavailable.');
    }
  }

  function share() {
    const link = encodeToolHash(dat05Tool, { input: { text }, options }, { includeInput: include && !fromFile && !busy });
    if (!link.ok) return setMessage(link.message);
    // The tool's own address: on the home page, this tool is open at /.
    void copy(`${location.origin}/tools/${dat05Tool.slug}/${link.hash}`, link.includesInput ? 'Link copied with input.' : 'Settings link copied.');
  }

  function select<K extends keyof Options>(key: K, label: string, choices: [Options[K], string][]) {
    return <div className="field-group">
      <label className="field-label" htmlFor={id + key}>{label}</label>
      <select className="text-input" id={id + key} value={options[key]} onChange={(e) => {
        reset();
        setOptions({ ...options, [key]: choices[e.currentTarget.selectedIndex]![0] });
      }}>
        {choices.map(([value, caption]) => <option key={value} value={value}>{caption}</option>)}
      </select>
    </div>;
  }

  return <div className="tool-workbench dat05" data-tool-id="DAT-05">
    <form className="tool-panel" onSubmit={(e) => { e.preventDefault(); if (!busy) { cue.arm(); run(); } }}>
      <FilePicker label="Open JSON or NDJSON" accept=".json,.jsonl,.ndjson" hint="UTF-8, up to 2 MiB."
        selection={picked ? [picked] : []} onFiles={files => void open(files[0]!)}
        onReject={message => { reset(); setError(message); }}
        actions={<button className="btn" type="button" onClick={() => { replaceFieldText(id + 'text', dat05Tool.sample.input.text); cue.arm(); run(true); }}>Try a sample</button>} />
      <div className="field-group">
        <LabelRow sample={!picked && text === dat05Tool.sample.input.text}>
          <label className="field-label" htmlFor={id + 'text'}>JSON or NDJSON</label>
        </LabelRow>
        <textarea className="text-input mono" id={id + 'text'} rows={7} spellCheck={false} autoComplete="off"
          placeholder='[{"order": 101, "buyer": {"name": "Ana"}}]'
          value={text} onChange={(e) => { reset(); setPicked(undefined); setText(e.target.value); }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }} />
      </div>
      <div className="dat05-options">
        {select('arrays', 'Nested arrays', [['keep', 'Keep as JSON'], ['explode', 'Explode into rows'], ['index', 'Index into columns']])}
        {select('separator', 'Path separator', [['.', 'Dot (.)'], ['_', 'Underscore (_)'], ['/', 'Slash (/)']])}
        {select('collisions', 'Column name collisions', [['suffix', 'Add a suffix'], ['first', 'Keep first path'], ['error', 'Report an error']])}
        {select('depth', 'Maximum depth', Array.from({ length: 32 }, (_, i) => [i + 1, String(i + 1)]))}
      </div>
      {/* While busy, aria-disabled rather than disabled, which would drop focus from the button just used (#220). */}
      <div className="button-row">
        <button className="btn btn-primary" type="submit" aria-disabled={busy || undefined}>Flatten</button>
        <button className="btn" type="button" onClick={() => { replaceFieldText(id + 'text', ''); reset(); replaceText(''); }}>Clear</button>
        {busy && <button className="btn" type="button" onClick={() => reset()}>Cancel</button>}
        <RunShortcut />
      </div>
      <ResultCue cue={cue} />
      <div className="share-box">
        <div className="share-row">
          <button className="btn btn-subtle" type="button" onClick={share}>Copy share link</button>
          <label className="checkbox-row checkbox-small" htmlFor={id + 'share'}>
            <input type="checkbox" id={id + 'share'} disabled={fromFile || busy} checked={include} onChange={(e) => setInclude(e.target.checked)} />
            Include input in link
          </label>
        </div>
        <p className="field-hint">{fromFile ? 'This input stays out of links. Clear to start with new text.' : include ? 'Anyone with this link can read the input. Never include secrets.' : 'Only settings are shared.'}</p>
      </div>
    </form>
    <section ref={cue.resultRef} aria-busy={busy} className="tool-panel result-panel" aria-label="Flattened JSON result">
      <h2 className="panel-title">Result</h2>
      {!busy && !output && !error && <p className="muted-copy">Paste or open JSON, then select Flatten. Or choose Try a sample to see a result immediately. Tables over the limits stop before they are built.</p>}
      {error && <div className="diagnostic-list" role="alert"><p className="diagnostic diagnostic-error">{error}</p></div>}
      {output && <>
        <p><strong>{dimensions(output)}</strong></p>
        {warnings.length > 0 && <div className="diagnostic-list">
          {warnings.map((d) => <div key={d.code} className={`diagnostic diagnostic-${d.level}`}><DiagnosticText code={d.code} message={d.message} level={d.level} /></div>)}
        </div>}
        {output.collisions > 0 && <p className="result-note">Conflicting paths {options.collisions === 'first' ? 'dropped' : 'renamed'}: {output.collisions}</p>}
        <div className="button-row">
          <button className="btn" onClick={() => void copy(output.csv, 'CSV copied.')}>Copy CSV</button>
          <button className="btn" onClick={() => download(output.csv)}>Download CSV</button>
        </div>
        <p className="result-note">Preview of {output.preview.length} rows. Quotes mark strings, — means missing. Long cells end in …</p>
        <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Flattened rows">
          <table className="studio-table">
            <thead><tr>{output.headers.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
            <tbody>{output.preview.map((row, i) => <tr key={i}>
              {row.map((v, j) => <td key={j}>{display(v)}</td>)}
            </tr>)}</tbody>
          </table>
        </div>
        <p className="result-note">Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.</p>
      </>}
      <p className="toast-status" role="status" aria-live="polite">{message}</p>
    </section>
  </div>;
}
