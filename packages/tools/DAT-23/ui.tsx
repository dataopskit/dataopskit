import { useId, useEffect, useState, useRef } from 'react';
import { isSampleHash } from '@dataopskit/core';
import { sample, defaults } from './tool.ts';
import { check, MAX, type Entry } from './logic.ts';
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
  return (
    <form
      className="dat23"
      onSubmit={(e) => {
        e.preventDefault();
        run();
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={async (e) => {
        e.preventDefault();
        reset();
        const token = seq.current;
        setBusy(true);
        setInput('');
        try {
          const roots = Array.from(e.dataTransfer.items, (item) => item.webkitGetAsEntry());
          if (roots.some((root) => root?.isFile))
            throw Error('Drop a folder or paste the contents of your manifest into the listing field.');
          const files: Entry[] = [];
          for (const root of roots) {
            if (!root) throw Error('Use Choose folder instead.');
            await walk(root, files);
          }
          if (token === seq.current) setInput(files);
        } catch (err) {
          if (token === seq.current) setError(String(err));
        } finally {
          if (token === seq.current) setBusy(false);
        }
      }}
    >
      <section className="tool-panel">
        <div className="field-group">
          <label className="field-label" htmlFor={id}>
            Listing or manifest CSV
          </label>
          <textarea
            className="text-input mono"
            id={id}
            rows={5}
            spellCheck={false}
            autoComplete="off"
            value={typeof input === 'string' ? input : ''}
            onChange={(e) => {
              reset();
              setInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                run();
              }
            }}
          />
          <p className="field-hint">
            Paste aws s3 ls --recursive, gsutil ls -l or CSV (path,size,modified). Or drop a folder here, including its
            root name in the pattern.
          </p>
        </div>
        <label className="field-label">
          Choose folder{' '}
          <input
            type="file"
            {...{ webkitdirectory: '' }}
            multiple
            onChange={(e) => {
              const list = e.target.files;
              if (!list?.length) return;
              reset();
              if (list.length > MAX) {
                setInput('');
                setError('Too many files');
              } else setInput(Array.from(list, (f) => metadata(f)));
              e.target.value = '';
            }}
          />
        </label>
        {busy && <span role="status">Reading names…</span>}
        {Array.isArray(input) && (
          <p>
            {input.length} files · First path: {input[0]?.path}
          </p>
        )}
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
          <button className="btn btn-primary" disabled={busy} type="submit">
            Check files
          </button>
          <button className="btn" type="button" onClick={demo}>
            Try a sample
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              reset();
              setInput('');
              setOpts(defaults);
            }}
          >
            Clear
          </button>
        </div>
      </section>
      <section className="tool-panel result-panel" aria-label="Manifest report">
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
              {report.covered} of {report.total} partitions present · {report.files} files · {report.findings.length}{' '}
              findings
            </p>
            {report.undated > 0 && <p>Arrival checks skipped for {report.undated} undated files.</p>}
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
