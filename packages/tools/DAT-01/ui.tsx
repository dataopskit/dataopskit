/** DAT-01 · the Profile panel of Data Studio: one row of statistics per column, over every record. */
import { displayType, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { engineDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { useEffect, useRef, useState } from 'react';
import { DiagnosticList, DownloadBar, NoFile, saveBytes, useOncePerImport, ValueText, type StudioPanel, type StudioPanelProps } from '@dataopskit/tool-dat-03/studio';
import { downloadName, PAGE_FORMATS, pageExport, type ValueTypes } from '@dataopskit/tool-dat-03/export';
import {
  COLUMN_BATCH,
  columnHistograms,
  dictionaryCsv,
  dictionaryMarkdown,
  dictionaryRows,
  dictionaryTypes,
  EXACT_ROW_LIMIT,
  PROFILE_COLUMNS,
  profileRows,
  profileTable,
  profileTypes,
  type ColumnProfile,
} from './logic.ts';
import { ColumnShapes } from './shapes.tsx';


const count = (n: number | null) => (n === null ? <span className="muted-copy">not computed</span> : n.toLocaleString('en-US'));
const stat = (s: string | null) => (s === null ? <span className="muted-copy">—</span> : <span className="mono">{s}</span>);

function TopValues({ top, type }: { top: ColumnProfile['top']; type: TypeNode }) {
  if (top === null) return <span className="muted-copy">not computed</span>;
  if (top.length === 0) return <span className="muted-copy">—</span>;
  return (
    <ol className="profile-top">
      {top.map(([value, n], i) => (
        <li key={i}>
          <ValueText value={value} type={type} /> <span className="muted-copy">×{n.toLocaleString('en-US')}</span>
        </li>
      ))}
    </ol>
  );
}

/** The data dictionary (#13): every column, its type, NULL share, distinct count, samples and an empty description. */
function DictionaryBar({ fileName, rows, types }: { fileName: string; rows: readonly (readonly unknown[])[]; types: ValueTypes }) {
  const [message, setMessage] = useState('');
  const columns = `${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'column' : 'columns'}`;

  function save(kind: 'csv' | 'md') {
    const name = downloadName(fileName, '-dictionary', 'csv').replace(/\.csv$/, `.${kind}`);
    const text = kind === 'csv' ? dictionaryCsv(rows, types) : dictionaryMarkdown(rows, types);
    saveBytes(new TextEncoder().encode(text), kind === 'csv' ? 'text/csv' : 'text/markdown', name);
    setMessage(`Saved ${name}: ${columns}.`);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(dictionaryMarkdown(rows, types));
      setMessage(`Copied the data dictionary as Markdown: ${columns}.`);
    } catch {
      setMessage('Clipboard unavailable.');
    }
  }

  return (
    <div className="studio-download">
      <div className="button-row" role="group" aria-label="Data dictionary">
        <span className="muted-copy">Data dictionary</span>
        <button type="button" className="btn btn-subtle" aria-label="Download the data dictionary as CSV" onClick={() => save('csv')}>
          CSV
        </button>
        <button type="button" className="btn btn-subtle" aria-label="Download the data dictionary as Markdown" onClick={() => save('md')}>
          Markdown
        </button>
        <button type="button" className="btn btn-subtle" onClick={() => void copy()}>
          Copy dictionary as Markdown
        </button>
      </div>
      <p className="field-hint">Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.</p>
      <p className="muted-copy studio-download-status" role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}

/** How often the progress bar moves, at most. */
const PROGRESS_MS = 100;

/**
 * The profile and its histograms (#142), once per file and again on request. Cancel takes effect
 * at once here; the running query finishes behind it, so the engine keeps the file for other panels.
 */
function useProfile(props: StudioPanelProps, beforeReady: () => void) {
  const [attempt, setAttempt] = useState(0);
  const [cancelled, setCancelled] = useState(-1);
  const [done, setDone] = useState(0);
  const stop = useRef<AbortController | null>(null);
  // One number per run: another file, or "Profile again" on the same one.
  const run = props.importId * 1000 + attempt;
  const runProps = { ...props, importId: run };
  const profile = useOncePerImport(runProps, (engine, t) => {
    const controller = new AbortController();
    stop.current = controller;
    setDone(0);
    let shown = 0;
    return profileTable(engine, t, undefined, {
      stop: controller.signal,
      onProgress: (n) => {
        const now = performance.now();
        if (now - shown < PROGRESS_MS || stop.current !== controller) return;
        shown = now;
        setDone(n);
      },
    }).then((value) => {
      if (stop.current === controller) beforeReady();
      return value;
    });
  });
  const histograms = useOncePerImport(runProps, (engine, t) => columnHistograms(engine, t, undefined, { stop: stop.current?.signal }));
  return {
    profile,
    histograms,
    done,
    cancelled: cancelled === run,
    cancel: () => {
      stop.current?.abort();
      setCancelled(run);
    },
    again: () => setAttempt((n) => n + 1),
  };
}

export function ProfilePanel(props: StudioPanelProps) {
  const { table } = props;
  const button = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  const { profile, histograms, done, cancelled, cancel, again } = useProfile(props, () => {
    hadFocus.current = button.current !== null && document.activeElement === button.current;
  });
  // Cancel goes when the profile is ready. If it had focus, the profile takes it.
  useEffect(() => {
    if (profile.value && hadFocus.current) region.current?.focus({ preventScroll: true });
    hadFocus.current = false;
  }, [profile.value]);
  if (!table) return <NoFile phase={props.phase} purpose="count missing, empty and distinct values in every column" />;
  if (!profile.value || cancelled) {
    const stopped = cancelled || profile.error !== null;
    const total = table.columns.length;
    const wide = total > COLUMN_BATCH;
    return (
      <div className="studio-profile-wait">
        {profile.error && !cancelled ? <DiagnosticList diagnostics={[engineDiagnostic(profile.error, 'Profiling the file')]} /> : null}
        <p className="muted-copy" role="status">
          {cancelled ? 'Profile cancelled. Your file is still open.' : stopped ? '' : `Profiling all ${table.rowCount.toLocaleString('en-US')} ${table.rowCount === 1 ? 'record' : 'records'}…`}
        </p>
        {wide && !stopped ? (
          <div className="engine-download">
            <progress className="engine-download-bar" max={total} value={done} aria-label="Columns profiled" />
            <span className="engine-download-percent mono" aria-hidden="true">
              {done.toLocaleString('en-US')} of {total.toLocaleString('en-US')} columns
            </span>
          </div>
        ) : null}
        {wide || stopped ? (
          // One button for both, so focus stays on it.
          <div className="button-row">
            <button ref={button} type="button" className="btn btn-subtle" onClick={stopped ? again : cancel}>
              {stopped ? 'Profile again' : 'Cancel'}
            </button>
          </div>
        ) : null}
      </div>
    );
  }
  const { output, diagnostics } = profile.value;
  // Import diagnostics are already shown by the studio; show only the profile's own.
  const own = diagnostics.filter((d) => !table.diagnostics.includes(d));
  const schema = table.columns.map((c) => ({ name: c.name, type: displayType(c.type) }));
  const rows = profileRows(output, schema);
  const types = profileTypes(output, table.columns);
  return (
    <div className="studio-profile">
      {own.length > 0 ? <DiagnosticList diagnostics={own} /> : null}
      <DownloadBar
        key={props.importId}
        columns={PROFILE_COLUMNS}
        rows={rows}
        valueTypes={types}
        // The dictionary's note, right below, covers both downloads.
        csvNote={false}
        source={{
          scope: 'Save the profile as',
          formats: PAGE_FORMATS,
          fileName: (format) => downloadName(table.file.name, '-profile', format),
          build: async (format) =>
            format === 'parquet' ? { ok: false, diagnostics: [] } : pageExport(format, PROFILE_COLUMNS, rows, types),
        }}
      />
      <DictionaryBar key={`dictionary-${props.importId}`} fileName={table.file.name} rows={dictionaryRows(output, schema)}
        types={dictionaryTypes(output, table.columns)}
      />
      <ColumnShapes table={table} output={output} histograms={histograms.value} />
      {histograms.error ? <p className="muted-copy">The histograms could not be drawn: {engineDiagnostic(histograms.error, 'Binning the values').message}</p> : null}
      <div ref={region} className="studio-table-wrap" tabIndex={0} role="region" aria-label="Column profile">
        <table className="studio-table studio-profile-table">
          <caption>
            {output.approximate
              ? `Profile of all ${output.rows.toLocaleString('en-US')} records. Above ${EXACT_ROW_LIMIT.toLocaleString('en-US')}, distinct counts are estimates.`
              : `Profile of all ${output.rows.toLocaleString('en-US')} ${output.rows === 1 ? 'record' : 'records'}`}
          </caption>
          <thead>
            <tr>
              <th scope="col">Column</th>
              <th scope="col">Type</th>
              <th scope="col">Missing (NULL)</th>
              <th scope="col">Empty text</th>
              <th scope="col">{output.approximate ? 'Distinct (approx.)' : 'Distinct'}</th>
              <th scope="col">Top values</th>
              <th scope="col">Min</th>
              <th scope="col">Max</th>
              <th scope="col">Mean</th>
              <th scope="col">Median</th>
              <th scope="col">Std dev</th>
            </tr>
          </thead>
          <tbody>
            {table.columns.map((c, i) => {
              const p = Object.prototype.hasOwnProperty.call(output.columns, c.name) ? output.columns[c.name]! : null;
              if (!p) return null;
              return (
                <tr key={i}>
                  <th scope="row" className="dv-text">
                    {c.name}
                  </th>
                  <td className="mono">{displayType(c.type)}</td>
                  <td>{count(p.missing)}</td>
                  <td>{count(p.empty)}</td>
                  <td>{count(p.distinct)}</td>
                  <td>
                    <TopValues top={p.top} type={c.type} />
                  </td>
                  <td>{p.min === null ? stat(null) : <ValueText value={p.min} />}</td>
                  <td>{p.max === null ? stat(null) : <ValueText value={p.max} />}</td>
                  <td>{stat(p.mean)}</td>
                  <td>{stat(p.median)}</td>
                  <td>{stat(p.stddev)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export const profilePanel: StudioPanel = { id: 'DAT-01', label: 'Profile', Component: ProfilePanel };
