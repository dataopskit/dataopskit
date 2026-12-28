import {
  type FileDropOptions,
  FilePicker,
  LabelRow,
  ResultCue,
  RunShortcut,
  useFileDrop,
  useResultCue,
} from '@dataopskit/ui';
import { useId, useEffect, useState, useRef } from 'react';
import { isSampleHash } from '@dataopskit/core';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { sample, defaults } from './tool.ts';
import { check, MAX, type Entry } from './logic.ts';
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function download(rows: unknown[][]) {
  const csv = rows
    .map((row) =>
      row
        .map((value) => {
          const text = String(value ?? '');
          return '"' + (/^\s*[=+@-]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"';
        })
        .join(','),
    )
    .join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'findings.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function metadata(f: File, path = f.webkitRelativePath || f.name) {
  return { path, size: f.size, modified: f.lastModified };
}
async function walk(entry: FileSystemEntry, files: Entry[]) {
  if (entry.isFile) {
    if (files.length >= MAX) throw Error('Too many files');
    const f = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
    files.push(metadata(f, entry.fullPath.slice(1)));
  } else {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      for (const child of batch) await walk(child, files);
    }
  }
}
export function Dat23ToolUi() {
  const id = useId();
  const [input, setInput] = useState<string | Entry[]>('');
  const [opts, setOpts] = useState(defaults);
  const [error, setError] = useState('');
  const [report, setReport] = useState<ReturnType<typeof check>>();
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const cue = useResultCue({ ready: !!report });
  function reset() {
    seq.current++;
    setBusy(false);
    setError('');
    setPage(0);
    setReport(undefined);
  }
  function run(data = input, o = opts) {
    reset();
    try {
      setReport(check(data, o));
    } catch (e) {
      setError(String(e));
    }
  }
  function demo() {
    setInput(sample);
    setOpts(defaults);
    run(sample, defaults);
  }
  useEffect(() => {
    if (isSampleHash(location.hash)) demo();
  }, []);
  const picker: FileDropOptions = {
    mode: 'folder',
    onFiles(list) {
      reset();
      if (list.length > MAX) setError('Too many files');
      else setInput(list.map((f) => metadata(f)));
    },
    onReject(message) {
      reset();
      setError(message);
    },
    async onFolders(roots) {
      reset();
      const token = seq.current;
      setBusy(true);
      try {
        const files: Entry[] = [];
        for (const root of roots) await walk(root, files);
        if (token === seq.current) setInput(files);
      } catch (err) {
        if (token === seq.current) setError(String(err));
      } finally {
        if (token === seq.current) setBusy(false);
      }
    },
  };
  const { dropProps } = useFileDrop(picker);
  return (
    <form
      className="dat23"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        cue.arm();
        run();
      }}
      {...dropProps}
    >
      <section className="tool-panel">
        <FilePicker {...picker} label="Local folder" hint="Only paths, sizes and modification dates are read."
          selection={Array.isArray(input) ? input.map((f) => ({ name: f.path, size: f.size })) : []}
          actions={
            <button
              className="btn"
              type="button"
              onClick={() => {
                replaceFieldText(id, sample);
                cue.arm();
                demo();
              }}
            >
              Try a sample
            </button>
          }
        />
        {busy && <span role="status">Reading names…</span>}
        {Array.isArray(input) && (
          <p>
            {plural(input.length, 'file')} · First path: {input[0]?.path}
          </p>
        )}
        <div className="field-group">
          <LabelRow sample={input === sample}>
            <label className="field-label" htmlFor={id}>
              Listing or manifest CSV
            </label>
          </LabelRow>
          <textarea
            className="text-input mono"
            id={id}
            rows={5}
            spellCheck={false}
            autoComplete="off"
            placeholder="orders/dt=2026-01-01/part-000.parquet,1048576,2026-01-01T00:05:00Z"
            value={typeof input === 'string' ? input : ''}
            onChange={(e) => {
              reset();
              setInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (busy) return;
                cue.arm();
                run();
              }
            }}
          />
          <p className="field-hint">
            Paste aws s3 ls --recursive, gsutil ls -l, or CSV (path,size,modified). For a local folder, include its root
            name in the pattern.
          </p>
        </div>
        <div className="fields">
          {(Object.keys(defaults) as (keyof typeof defaults)[]).map((k) => {
            const numeric = typeof defaults[k] === 'number';
            return (
              <div className="field-group" key={k}>
                <label htmlFor={id + k} className="field-label">
                  {
                    {
                      pattern: 'Path pattern',
                      start: 'First partition',
                      end: 'Last partition',
                      minimum: 'Minimum bytes',
                      grace: 'Grace hours after close',
                      offset: 'Listing UTC offset',
                    }[k]
                  }
                </label>
                <input
                  className="text-input mono"
                  id={id + k}
                  autoComplete="off"
                  spellCheck={false}
                  type={numeric ? 'number' : 'text'}
                  value={opts[k]}
                  onChange={(e) => {
                    reset();
                    setOpts({ ...opts, [k]: numeric ? +e.target.value : e.target.value });
                  }}
                />
              </div>
            );
          })}
        </div>
        <p className="field-hint">
          Use YYYY-MM-DD or add HH for hourly paths and use bounds like 2026-01-01T03. Both bounds included. With zero
          grace, arrivals after the UTC partition closes count as late. Increase grace for overnight deliveries.
        </p>
        <div className="button-row">
          <button className="btn btn-primary" aria-disabled={busy || undefined} type="submit">
            Check files
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              replaceFieldText(id, '');
              reset();
              setInput('');
              setOpts(defaults);
            }}
          >
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
      </section>
      <section ref={cue.resultRef} className="tool-panel result-panel" aria-label="Manifest report">
        <h2 className="panel-title">Delivery checks</h2>
        {error ? (
          <div role="alert" className="diagnostic-list">
            <p className="diagnostic diagnostic-error">
              <code>MANIFEST_CHECK</code> {error}
            </p>
          </div>
        ) : report ? (
          <div className="dat23-results">
            <p role="status">
              {report.covered} of {plural(report.total, 'partition')} present · {plural(report.files, 'file')} ·{' '}
              {plural(report.findings.length, 'finding')}
            </p>
            {report.undated > 0 && <p>Arrival checks skipped for {plural(report.undated, 'undated file')}.</p>}
            <button
              type="button"
              className="btn"
              onClick={() =>
                download([
                  ['Issue', 'Partition', 'Path', 'Bytes', 'Modified UTC'],
                  ...report.findings.map((f) => [f.issue, f.partition, f.path, f.bytes, f.modified]),
                ])
              }
            >
              Download findings CSV
            </button>
            {report.findings.length > 100 && (
              <div className="button-row">
                <button className="btn" type="button" disabled={!page} onClick={() => setPage(page - 1)}>
                  Previous findings
                </button>
                <span role="status">
                  Page {page + 1} of {Math.ceil(report.findings.length / 100)}
                </span>
                <button
                  className="btn"
                  type="button"
                  disabled={(page + 1) * 100 >= report.findings.length}
                  onClick={() => setPage(page + 1)}
                >
                  Next findings
                </button>
              </div>
            )}
            <div key={page} role="region" aria-label="File findings" className="scroll" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    <th>Issue</th>
                    <th>Partition</th>
                    <th>Path</th>
                    <th>Bytes</th>
                    <th>Modified UTC</th>
                  </tr>
                </thead>
                <tbody>
                  {report.findings.slice(page * 100, (page + 1) * 100).map((f, i) => (
                    <tr key={i}>
                      {[f.issue, f.partition, f.path, f.bytes, f.modified].map((v, j) => (
                        <td key={j}>{v ?? '—'}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <p className="muted-copy">Check a listing or try the daily orders sample.</p>
        )}
      </section>
    </form>
  );
}
