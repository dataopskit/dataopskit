import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useFrameWidth } from '@dataopskit/charts';
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import { formatBytes, MAX_FILES, MAX_TOTAL_BYTES, MIB, type CommitRow, type Dbx07Options, type Dbx07Output, type LogFile, type SizeBin } from './logic.ts';
import { dbx07Tool, DBX07_DEFAULT_OPTIONS } from './tool.ts';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the Trusted
// Types policy (#115), as in ORC-01 and ORC-02.
import workerUrl from './worker.ts?worker&url';
import { startExploreJob, type ExploreJob } from './worker-protocol.ts';

const PAGE = 50;
const count = (n: number) => n.toLocaleString('en-US');
const percent = (share: number) => `${Math.round(share * 100)}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
/** "2026-11-02 08:37:00 UTC" from an ISO time. */
const utc = (iso: string | null) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC` : 'Unknown');

function Diagnostics({ items, alert }: { items: Diagnostic[]; alert?: boolean }) {
  if (!items.length) return null;
  return (
    <div className="diagnostic-list" role={alert ? 'alert' : undefined} data-field="diagnostics">
      {items.map((d, i) => (
        <p key={`${d.code}-${i}`} className={`diagnostic diagnostic-${d.level}`} data-code={d.code}>
          <strong className="mono">{d.code}</strong>: {d.message}
        </p>
      ))}
    </div>
  );
}

function TableWrap({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="dbx07-table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="dbx07-table">
        <caption className="visually-hidden">{label}</caption>
        {children}
      </table>
    </div>
  );
}

function Summary({ out, options }: { out: Dbx07Output; options: Dbx07Options }) {
  const f = out.files;
  const small = f.under[0]!;
  const protocol = out.table?.protocol;
  return (
    <dl className="kpi-grid dbx07-kpis">
      <div className="kpi-card kpi-card-primary">
        <dt className="kpi-label">Versions</dt>
        <dd className="kpi-value" data-field="versions">
          {out.firstVersion === out.lastVersion ? out.firstVersion : `${out.firstVersion}–${out.lastVersion}`}
        </dd>
        <dd className="kpi-sub">{plural(out.commitCount, 'commit')}{out.complete ? ', complete from version 0' : ', partial history'}</dd>
      </div>
      <div className="kpi-card">
        <dt className="kpi-label">Active files</dt>
        <dd className="kpi-value" data-field="activeFiles">{count(f.activeFiles)}</dd>
        <dd className="kpi-sub" data-field="activeSize">{formatBytes(f.totalBytes)}</dd>
        {f.totalRecords !== null && (
          <dd className="kpi-sub" data-field="activeRecords">
            {plural(f.totalRecords, 'physical record')}{f.liveRecords === null ? '' : `, ${plural(f.liveRecords, 'live row')}`}
          </dd>
        )}
      </div>
      <div className="kpi-card">
        <dt className="kpi-label">Small files</dt>
        <dd className="kpi-value" data-field="smallShare">{f.activeFiles ? percent(small.share) : '–'}</dd>
        <dd className="kpi-sub">{plural(small.count, 'file')} under {count(options.smallMiB)} MiB</dd>
      </div>
      <div className="kpi-card">
        <dt className="kpi-label">Schema changes</dt>
        <dd className="kpi-value" data-field="schemaChanges">{count(out.schemaChanges.length)}</dd>
        <dd className="kpi-sub">{out.table ? plural(out.table.columns.length, 'column') + ' now' : 'No metaData read'}</dd>
      </div>
      <div className="kpi-card">
        <dt className="kpi-label">Protocol</dt>
        <dd className="kpi-value" data-field="protocol">
          {protocol ? `${protocol.minReaderVersion ?? '?'} / ${protocol.minWriterVersion ?? '?'}` : '–'}
        </dd>
        <dd className="kpi-sub">{protocol ? 'Reader / writer version' : 'No protocol action read'}</dd>
      </div>
    </dl>
  );
}

function TableDetails({ out }: { out: Dbx07Output }) {
  const t = out.table;
  if (!t) return null;
  const features = t.protocol ? [...new Set([...t.protocol.readerFeatures, ...t.protocol.writerFeatures])] : [];
  return (
    <section className="dbx07-section" aria-labelledby="dbx07-table-heading">
      <h2 id="dbx07-table-heading" className="dbx07-heading">Table</h2>
      <dl className="kv-grid">
        <div className="kv-item">
          <dt>Table id</dt>
          <dd className="mono" data-field="tableId">{t.id ?? 'Not recorded'}</dd>
        </div>
        <div className="kv-item">
          <dt>Name and format</dt>
          <dd>{t.name ?? 'No name'}, {t.provider ?? 'unknown format'}</dd>
        </div>
        <div className="kv-item">
          <dt>Partition columns</dt>
          <dd className="mono" data-field="partitionColumns">{t.partitionColumns.length ? t.partitionColumns.join(', ') : 'None'}</dd>
        </div>
        <div className="kv-item">
          <dt>Created</dt>
          <dd>{utc(t.createdTime)}</dd>
        </div>
        <div className="kv-item kv-wide">
          <dt>Table features</dt>
          <dd className="mono" data-field="features">{features.length ? features.join(', ') : 'None (legacy protocol versions)'}</dd>
        </div>
      </dl>
      <h3 className="dbx07-subheading">Columns</h3>
      <TableWrap label="Current columns">
        <thead>
          <tr>
            <th scope="col">Column</th>
            <th scope="col">Type</th>
            <th scope="col">Nullable</th>
          </tr>
        </thead>
        <tbody>
          {t.columns.map((c) => (
            <tr key={c.path}>
              <td className="mono">{c.path}</td>
              <td className="mono">{c.type}</td>
              <td>{c.nullable ? 'Yes' : 'No'}</td>
            </tr>
          ))}
        </tbody>
      </TableWrap>
      {t.configuration.length > 0 && (
        <>
          <h3 className="dbx07-subheading">Table properties</h3>
          <TableWrap label="Table properties">
            <thead>
              <tr>
                <th scope="col">Property</th>
                <th scope="col">Value</th>
              </tr>
            </thead>
            <tbody>
              {t.configuration.map(([key, value]) => (
                <tr key={key}>
                  <td className="mono">{key}</td>
                  <td className="mono">{value}</td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        </>
      )}
    </section>
  );
}

function notes(c: CommitRow): string {
  const out: string[] = [];
  if (c.rearrangeOnly) out.push('Files rearranged, data unchanged');
  if (c.schemaChanged) out.push('Schema changed');
  if (c.protocolChanged) out.push('Protocol set');
  return out.join('; ');
}

function History({ out }: { out: Dbx07Output }) {
  const [shown, setShown] = useState(PAGE);
  const newestFirst = [...out.commits].reverse();
  return (
    <section className="dbx07-section" aria-labelledby="dbx07-history-heading">
      <h2 id="dbx07-history-heading" className="dbx07-heading">Commit history</h2>
      <p className="muted-copy">
        Newest first. {out.operations.map((o) => `${o.operation} ${count(o.count)}`).join(' · ')}
      </p>
      <TableWrap label="Commit history table">
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">Time</th>
            <th scope="col">Operation</th>
            <th scope="col">Files added / removed</th>
            <th scope="col">Bytes added / removed</th>
            <th scope="col">Records added</th>
            <th scope="col">Active files after</th>
            <th scope="col">Notes</th>
          </tr>
        </thead>
        <tbody>
          {newestFirst.slice(0, shown).map((c) => (
            <tr key={c.version} data-version={c.version}>
              <td className="mono">{c.version}</td>
              <td className="mono">{utc(c.time)}</td>
              <td>
                {c.operation}
                {c.engine && <span className="dbx07-engine">{c.engine}</span>}
              </td>
              <td className="mono">+{count(c.addedFiles)} / −{count(c.removedFiles)}</td>
              <td className="mono">
                +{formatBytes(c.addedBytes)} / −{c.removedBytes === null ? 'size not recorded' : formatBytes(c.removedBytes)}
              </td>
              <td className="mono">{c.addedRecords === null ? 'No stats' : count(c.addedRecords)}</td>
              <td className="mono">
                {count(c.activeFiles)} ({formatBytes(c.activeBytes)})
              </td>
              <td>{notes(c)}</td>
            </tr>
          ))}
        </tbody>
      </TableWrap>
      {newestFirst.length > shown && (
        <div className="button-row">
          <button type="button" className="btn btn-subtle" onClick={() => setShown(shown + PAGE)}>
            Show {count(Math.min(PAGE, newestFirst.length - shown))} older commits
          </button>
        </div>
      )}
    </section>
  );
}

function SchemaHistory({ out }: { out: Dbx07Output }) {
  if (!out.schemaChanges.length) return null;
  return (
    <section className="dbx07-section" aria-labelledby="dbx07-schema-heading">
      <h2 id="dbx07-schema-heading" className="dbx07-heading">Schema changes</h2>
      {out.schemaChanges.map((s) => (
        <div key={s.version} className="dbx07-change" data-version={s.version}>
          <h3 className="dbx07-subheading">Version {s.version}</h3>
          <ul className="dbx07-change-list">
            {s.added.map((c) => (
              <li key={`a-${c.path}`}>
                Added <span className="mono">{c.path}</span> <span className="mono">{c.type}</span>
              </li>
            ))}
            {s.removed.map((c) => (
              <li key={`r-${c.path}`}>
                Removed <span className="mono">{c.path}</span>
              </li>
            ))}
            {s.typeChanged.map((c) => (
              <li key={`t-${c.path}`}>
                <span className="mono">{c.path}</span> changed from <span className="mono">{c.from}</span> to <span className="mono">{c.to}</span>
              </li>
            ))}
            {s.nullabilityChanged.map((c) => (
              <li key={`n-${c.path}`}>
                <span className="mono">{c.path}</span> is now {c.nullable ? 'nullable' : 'not nullable'}
              </li>
            ))}
            {s.partitionColumns && (
              <li>
                Partition columns changed from <span className="mono">{s.partitionColumns.from.join(', ') || 'none'}</span> to{' '}
                <span className="mono">{s.partitionColumns.to.join(', ') || 'none'}</span>
              </li>
            )}
          </ul>
        </div>
      ))}
    </section>
  );
}

const SHORT_BIN: Record<string, string> = {
  'under 1 MiB': '<1M',
  '1–4 MiB': '1–4M',
  '4–16 MiB': '4–16M',
  '16–64 MiB': '16–64M',
  '64–128 MiB': '64–128M',
  '128–256 MiB': '128–256M',
  '256 MiB–1 GiB': '256M–1G',
  '1 GiB and over': '≥1G',
};

/** Bars drawn with SVG attributes only (no style attribute), so the CSP holds. */
function Histogram({ bins, smallMiB }: { bins: SizeBin[]; smallMiB: number }) {
  // Draw at the frame's own width, so a phone does not shrink a 640-wide drawing and its labels
  // to a few pixels (#180). Narrow slots stagger the bin labels over two rows so they don't collide.
  const [frameRef, width] = useFrameWidth(640, 280);
  const slot = width / bins.length;
  const stagger = slot < 64;
  const height = stagger ? 214 : 200;
  const top = 18;
  const bottom = stagger ? 42 : 28;
  const max = Math.max(1, ...bins.map((b) => b.count));
  const label = `Active files by size: ${bins.map((b) => `${b.label} ${b.count}`).join(', ')}.`;
  return (
    <div ref={frameRef} className="dbx07-histogram-frame">
      <svg className="dbx07-histogram" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
        <line className="dbx07-axis" x1={0} x2={width} y1={height - bottom} y2={height - bottom} />
        {bins.map((b, i) => {
          const h = ((height - top - bottom) * b.count) / max;
          const x = i * slot + slot * 0.15;
          const y = height - bottom - h;
          const small = b.to !== null && b.to <= smallMiB * MIB;
          return (
            <g key={b.label}>
              <rect className={small ? 'dbx07-bar dbx07-bar-small' : 'dbx07-bar'} x={x} y={y} width={slot * 0.7} height={h} rx={3} />
              {b.count > 0 && (
                <text className="dbx07-bar-count" x={x + slot * 0.35} y={y - 5} textAnchor="middle">
                  {b.count}
                </text>
              )}
              <text className="dbx07-bar-label" x={x + slot * 0.35} y={height - 9 - (stagger && i % 2 === 0 ? 14 : 0)} textAnchor="middle">
                {SHORT_BIN[b.label] ?? b.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function FileSizes({ out, options }: { out: Dbx07Output; options: Dbx07Options }) {
  const f = out.files;
  return (
    <section className="dbx07-section" aria-labelledby="dbx07-files-heading">
      <h2 id="dbx07-files-heading" className="dbx07-heading">Active file sizes</h2>
      {f.activeFiles === 0 ? (
        <p className="muted-copy">No active files after the last commit read.</p>
      ) : (
        <>
          <dl className="kv-grid">
            <div className="kv-item">
              <dt>Smallest / median</dt>
              <dd className="mono" data-field="sizeMedian">
                {formatBytes(f.minBytes!)} / {formatBytes(f.medianBytes!)}
              </dd>
            </div>
            <div className="kv-item">
              <dt>90th percentile / largest</dt>
              <dd className="mono">
                {formatBytes(f.p90Bytes!)} / {formatBytes(f.maxBytes!)}
              </dd>
            </div>
            {f.under.map((u) => (
              <div className="kv-item" key={u.mib}>
                <dt>Under {count(u.mib)} MiB</dt>
                <dd className="mono" data-field={`under${u.mib}`}>
                  {plural(u.count, 'file')} ({percent(u.share)})
                </dd>
              </div>
            ))}
          </dl>
          <Histogram bins={f.bins} smallMiB={options.smallMiB} />
          <TableWrap label="Active files by size">
            <thead>
              <tr>
                <th scope="col">Size</th>
                <th scope="col">Files</th>
              </tr>
            </thead>
            <tbody>
              {f.bins.map((b) => (
                <tr key={b.label}>
                  <td>{b.label}</td>
                  <td className="mono">{count(b.count)}</td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
          {!out.complete && (
            <p className="result-note">These are the files the opened commits added and did not remove. Files from earlier versions are not counted.</p>
          )}
        </>
      )}
    </section>
  );
}

/** What the page last finished reading: Cancel goes back to it, so files and report always match. */
interface Committed {
  files: LogFile[];
  result: ToolResult<Dbx07Output> | null;
  options: Dbx07Options;
}

const spawnWorker = () => trustedWorker(workerUrl, { type: 'module' });
const WORKER_FAILED = 'Could not start the local worker. Reload and try again.';

export function Dbx07ToolUi() {
  const ids = useId();
  const [files, setFiles] = useState<LogFile[]>([]);
  const [smallText, setSmallText] = useState(String(DBX07_DEFAULT_OPTIONS.smallMiB));
  const [mediumText, setMediumText] = useState(String(DBX07_DEFAULT_OPTIONS.mediumMiB));
  const [shownOptions, setShownOptions] = useState<Dbx07Options>(DBX07_DEFAULT_OPTIONS);
  const [result, setResult] = useState<ToolResult<Dbx07Output> | null>(null);
  const [readErrors, setReadErrors] = useState<Diagnostic[]>([]);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const folderInput = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  const job = useRef<ExploreJob | null>(null);
  const committed = useRef<Committed>({ files: [], result: null, options: DBX07_DEFAULT_OPTIONS });

  // React has no prop for it: lets the second picker choose a whole _delta_log folder.
  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '');
  }, []);

  // A file dropped outside the drop area must not replace the page.
  useEffect(() => {
    const prevent = (e: DragEvent) => e.preventDefault();
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  useEffect(() => () => job.current?.cancel(), []);

  const readOptions = (): Dbx07Options => ({ smallMiB: Number(smallText), mediumMiB: Number(mediumText) });

  /** Stops any read or parse in flight: a later reply or read for it is dropped. */
  function stop() {
    latest.current += 1;
    job.current?.cancel();
    job.current = null;
    setBusy(false);
  }

  /** Back to what the page last finished reading. */
  function restore() {
    setFiles(committed.current.files);
    setResult(committed.current.result);
    setShownOptions(committed.current.options);
    setReadErrors([]);
  }

  // 64 MiB of commit files take seconds to parse, so exploreDeltaLog runs in a worker (#3). A newer
  // file, the sample, Clear, Cancel or leaving the page stops the one in flight.
  function explore(next: LogFile[], options: Dbx07Options) {
    stop();
    const token = latest.current;
    if (!next.length) {
      setResult(null);
      setStatus('Choose commit files first, or try the sample.');
      return;
    }
    setFiles(next);
    setResult(null);
    setBusy(true);
    setStatus('Parsing locally…');
    job.current = startExploreJob(
      spawnWorker,
      { id: token, input: { files: next }, options },
      ({ result: res }) => {
        if (token !== latest.current) return;
        job.current = null;
        setBusy(false);
        setResult(res);
        setFiles(next);
        if (res.ok) {
          committed.current = { files: next, result: res, options };
          setShownOptions(options);
          setStatus(`Read ${plural(res.output.commitCount, 'commit')}, versions ${res.output.firstVersion} to ${res.output.lastVersion}.`);
        } else {
          committed.current = { files: next, result: res, options: committed.current.options };
          setStatus('');
        }
      },
      () => {
        if (token !== latest.current) return;
        job.current = null;
        setBusy(false);
        restore();
        setStatus(WORKER_FAILED);
      },
    );
  }

  async function open(list: File[]) {
    if (!list.length) return;
    const errors: Diagnostic[] = [];
    // Only JSON is read; a folder also holds checkpoints and .crc files, which are named in the report.
    const wanted = list.filter((f) => f.name.endsWith('.json'));
    const skipped = list.length - wanted.length;
    const totalSize = wanted.reduce((sum, f) => sum + f.size, 0);
    // Too much to read: say so, and leave whatever is shown or still parsing alone.
    if (wanted.length > MAX_FILES || totalSize > MAX_TOTAL_BYTES) {
      setReadErrors([{ level: 'error', code: 'INPUT_TOO_LARGE', message: `Choose at most ${count(MAX_FILES)} commit files and ${MAX_TOTAL_BYTES / MIB} MiB; these are ${plural(wanted.length, 'file')}, ${formatBytes(totalSize)}.` }]);
      return;
    }
    stop();
    const token = latest.current;
    setBusy(true);
    setStatus('Reading…');
    const next: LogFile[] = [];
    for (const file of wanted) {
      try {
        next.push({ name: file.webkitRelativePath || file.name, text: await file.text() });
      } catch {
        errors.push({ level: 'error', code: 'FILE_ERROR', message: `${file.name} could not be read.` });
      }
      if (token !== latest.current) return;
    }
    if (skipped) errors.push({ level: 'info', code: 'NOT_JSON', message: `Left out ${plural(skipped, 'file')} that ${skipped === 1 ? 'is' : 'are'} not .json, such as Parquet checkpoints.` });
    setReadErrors(errors);
    explore(next, readOptions());
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    explore(files, readOptions());
  }

  function trySample() {
    setSmallText(String(DBX07_DEFAULT_OPTIONS.smallMiB));
    setMediumText(String(DBX07_DEFAULT_OPTIONS.mediumMiB));
    setReadErrors([]);
    explore(dbx07Tool.sample.input.files, DBX07_DEFAULT_OPTIONS);
  }

  function cancel() {
    stop();
    restore();
    setStatus(committed.current.files.length ? 'Cancelled. The files read before are shown again.' : 'Cancelled. Nothing was read.');
  }

  function clear() {
    stop();
    committed.current = { files: [], result: null, options: DBX07_DEFAULT_OPTIONS };
    setFiles([]);
    setResult(null);
    setReadErrors([]);
    setStatus('');
  }

  const out = result?.ok ? result.output : null;

  return (
    <div className="dbx07" data-tool-id="DBX-07">
      <form
        className={`tool-panel dbx07-drop${dragging ? ' dbx07-drop-active' : ''}`}
        aria-label="Delta log files"
        onSubmit={submit}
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
          void open(Array.from(e.dataTransfer.files));
        }}
      >
        <h2 className="panel-title">Delta log files</h2>
        <p>
          <strong>Drop the .json commit files from a table&apos;s <span className="mono">_delta_log</span> folder here</strong>, or choose them below. They are
          named by version, such as <span className="mono">00000000000000000000.json</span>.
        </p>
        <div className="dbx07-pickers">
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-files`}>
              Commit files
            </label>
            <input
              id={`${ids}-files`}
              className="dbx07-file"
              type="file"
              multiple
              accept=".json,application/json"
              onChange={(e) => {
                void open(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-folder`}>
              Or a whole _delta_log folder
            </label>
            <input
              id={`${ids}-folder`}
              ref={folderInput}
              className="dbx07-file"
              type="file"
              multiple
              onChange={(e) => {
                void open(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
          </div>
        </div>
        <p className="field-hint" data-field="loaded">
          {files.length ? `${plural(files.length, 'file')} open.` : `Up to ${count(MAX_FILES)} files and ${MAX_TOTAL_BYTES / MIB} MiB. Checkpoints are left out.`}
        </p>
        <div className="dbx07-options">
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-small`}>
              Small-file size (MiB)
            </label>
            <input
              id={`${ids}-small`}
              className="text-input mono dbx07-number"
              type="number"
              inputMode="numeric"
              min={1}
              max={4096}
              value={smallText}
              onChange={(e) => setSmallText(e.target.value)}
            />
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor={`${ids}-medium`}>
              Second size line (MiB)
            </label>
            <input
              id={`${ids}-medium`}
              className="text-input mono dbx07-number"
              type="number"
              inputMode="numeric"
              min={2}
              max={8192}
              value={mediumText}
              onChange={(e) => setMediumText(e.target.value)}
            />
          </div>
        </div>
        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Explore log
          </button>
          <button type="button" className="btn" onClick={trySample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={clear}>
            Clear
          </button>
          {busy && (
            <button type="button" className="btn" onClick={cancel}>
              Cancel
            </button>
          )}
        </div>
        <Diagnostics items={readErrors} alert />
      </form>

      <section className="tool-panel result-panel dbx07-results" aria-label="Delta log report">
        <h2 className="panel-title">Local result</h2>
        {!result && !busy && <p className="muted-copy">Open commit files or try the sample. Files are read in this tab: nothing is uploaded or stored.</p>}
        {result && <Diagnostics items={result.diagnostics} alert={!result.ok} />}
        {out && (
          <>
            <Summary out={out} options={shownOptions} />
            <TableDetails out={out} />
            <History out={out} key={`h-${out.firstVersion}-${out.lastVersion}-${out.commitCount}`} />
            <SchemaHistory out={out} />
            <FileSizes out={out} options={shownOptions} />
          </>
        )}
      </section>

      <p className="toast-status" role="status" aria-live="polite" aria-busy={busy} data-field="status">
        {status}
      </p>
    </div>
  );
}

export default Dbx07ToolUi;
