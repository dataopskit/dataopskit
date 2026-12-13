import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import { MAX_COMPARE_BYTES, MAX_DOWNSTREAM_LISTED, type AffectedResource, type CompareOutput, type CompareSlot, type ManifestInfo, type ResourceRef, type TestChange } from './compare.ts';
import { compareSample } from './compare-sample.ts';
import { Diagnostics, Kpi, n, Paged, size, type Loaded } from './parts.tsx';
import workerUrl from './worker.ts?worker&url';
import { startCompareJob, type AnalyzeJob } from './worker-protocol.ts';

type Slots = Record<CompareSlot, Loaded | null>;
const EMPTY: Slots = { baseline: null, current: null };
const SLOTS = ['baseline', 'current'] as const;
const LABEL: Record<CompareSlot, string> = { baseline: 'Baseline manifest', current: 'Current manifest' };
const HINT: Record<CompareSlot, string> = {
  baseline: 'The earlier one, such as the manifest.json from your main branch.',
  current: 'The later one, such as the manifest.json from your pull request.',
};
const other = (slot: CompareSlot): CompareSlot => (slot === 'baseline' ? 'current' : 'baseline');
const plural = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;
const NO_ERRORS: Record<CompareSlot, Diagnostic[]> = { baseline: [], current: [] };
const WORKER_FAILED = 'Could not start the local worker. Reload and try again.';
const spawnWorker = () => trustedWorker(workerUrl, { type: 'module' });

function Resource({ resource, project }: { resource: ResourceRef; project: string }) {
  return (
    <>
      <span className="mono">{resource.name}</span>
      <span className="orc11-sub">
        {resource.type}
        {resource.package && resource.package !== project && ` in package ${resource.package}`}
      </span>
    </>
  );
}

const head = (...names: string[]) => (
  <tr>
    {names.map((name) => (
      <th key={name} scope="col">
        {name}
      </th>
    ))}
  </tr>
);

/** "Removed" or "Added", in words as well as color. */
const Side = ({ side }: { side: 'removed' | 'added' }) => <span className={`orc11-status orc11-status-${side === 'removed' ? 'fail' : 'ok'}`}>{side === 'removed' ? 'Removed' : 'Added'}</span>;

function Part({ title, hint, none, empty, children }: { title: string; hint?: ReactNode; none: string; empty: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="orc11-section">
      <h3 id={id} className="orc11-subheading">
        {title}
      </h3>
      {hint && <p className="field-hint">{hint}</p>}
      {empty ? <p className="muted-copy">{none}</p> : children}
    </section>
  );
}

function reasons(a: AffectedResource): string {
  if (a.removed) return 'Removed';
  const text = [
    a.removedColumns && `${plural(a.removedColumns, 'column')} removed`,
    a.changedTypes && `${plural(a.changedTypes, 'declared type')} changed`,
    a.removedTests && `${plural(a.removedTests, 'test')} removed`,
    a.lostDescriptions && `${plural(a.lostDescriptions, 'description')} lost`,
    a.dependenciesChanged && 'dependencies changed',
  ]
    .filter(Boolean)
    .join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function Downstream({ affected: { downstream } }: { affected: AffectedResource }) {
  if (!downstream) return <>Not counted</>;
  const exposures = downstream.exposures ? plural(downstream.exposures, 'exposure') : '';
  if (!downstream.models) return <>{exposures || 'None'}</>;
  return (
    <details className="orc11-downstream">
      <summary>{[plural(downstream.models, 'model'), exposures].filter(Boolean).join(', ')}</summary>
      <ul className="orc11-list">
        {downstream.names.map((name, i) => (
          <li key={`${name}-${i}`} className="mono">
            {name}
          </li>
        ))}
      </ul>
      {downstream.models > downstream.names.length && <p className="field-hint">{`The nearest ${n(MAX_DOWNSTREAM_LISTED)} are listed.`}</p>}
    </details>
  );
}

function testNote(t: TestChange, side: 'removed' | 'added'): string {
  if (t.withResource) return side === 'removed' ? 'Went with the resource it tested.' : 'Came with the resource it tests.';
  if (t.otherArguments) return side === 'removed' ? 'The same test is still there with other arguments.' : 'Replaces the same test with other arguments.';
  if (t.disabled) return side === 'removed' ? 'Disabled in the current manifest.' : 'Was disabled in the baseline.';
  return '';
}

const Info = ({ label, info, name }: { label: string; info: ManifestInfo; name: string }) => (
  <p className="field-hint" data-field={`compare-${label.toLowerCase()}-info`}>
    <strong>{label}:</strong> {[name, info.project, info.dbtVersion && `dbt ${info.dbtVersion}`, `manifest v${info.version}`, info.generatedAt && `generated ${info.generatedAt}`].filter(Boolean).join(' · ')}
  </p>
);

function Report({ out, files }: { out: CompareOutput; files: Slots }) {
  const project = out.current.project;
  const changes = <T,>(c: { removed: T[]; added: T[] }) => [...c.removed.map((item) => ({ side: 'removed' as const, item })), ...c.added.map((item) => ({ side: 'added' as const, item }))];
  const counts = (c: { removed: unknown[]; added: unknown[] }) => `${n(c.added.length)} added`;
  const lost = out.tests.removed.filter((t) => !t.withResource && !t.otherArguments).length;
  const resources = changes(out.resources);
  const columns = changes(out.columns);
  const tests = changes(out.tests);
  return (
    <>
      <h2 className="orc11-heading">What changed</h2>
      <div>
        <Info label="Baseline" info={out.baseline} name={files.baseline?.name ?? ''} />
        <Info label="Current" info={out.current} name={files.current?.name ?? ''} />
      </div>
      {out.same ? (
        <p data-field="compare-same">
          <strong>No differences found.</strong> {`Both manifests declare the same ${plural(out.inBoth, 'resource')}, columns, types, tests, descriptions and dependencies. SQL and configuration are not compared.`}
        </p>
      ) : (
        <>
          <div className="kpi-grid">
            <Kpi label="Resources removed" value={n(out.resources.removed.length)} field="compare-resources" sub={counts(out.resources)} />
            <Kpi label="Columns removed" value={n(out.columns.removed.length)} field="compare-columns" sub={counts(out.columns)} />
            <Kpi label="Tests lost" value={n(lost)} field="compare-tests" sub="on resources still there" />
            <Kpi label="Descriptions lost" value={n(out.descriptions.length)} field="compare-descriptions" />
            <Kpi label="Models downstream" value={n(out.downstreamModels)} field="compare-downstream" sub={`of ${plural(out.affected.length, 'changed resource')}`} />
          </div>
          <Part
            title="Changed resources and what depends on them"
            hint="Resources that were removed, or lost or changed something, with the models in the current manifest that read from them directly or through others. For a removed resource, those that read from it in the baseline and are still there."
            none="Nothing was removed or changed: the current manifest only adds to the baseline."
            empty={out.affected.length === 0}
          >
            <Paged
              label="Changed resources table"
              rows={out.affected}
              head={head('Resource', 'What changed', 'Downstream')}
              render={(a) => (
                <tr key={a.resource.id}>
                  <th scope="row">
                    <Resource resource={a.resource} project={project} />
                  </th>
                  <td>{reasons(a)}</td>
                  <td>
                    <Downstream affected={a} />
                  </td>
                </tr>
              )}
            />
          </Part>
          <Part title="Models, sources and other resources" none="No resources were removed or added." empty={resources.length === 0}>
            <Paged
              label="Removed and added resources table"
              rows={resources}
              head={head('Change', 'Resource', 'File')}
              render={({ side, item }) => (
                <tr key={item.id}>
                  <td>
                    <Side side={side} />
                  </td>
                  <th scope="row">
                    <Resource resource={item} project={project} />
                    {item.disabled && <span className="orc11-sub">{side === 'removed' ? 'Disabled in the current manifest, not deleted.' : 'Was disabled in the baseline.'}</span>}
                  </th>
                  <td className="mono">{item.path}</td>
                </tr>
              )}
            />
          </Part>
          <Part
            title="Columns"
            hint="Columns the project declares in YAML, on resources in both manifests. A column can leave the YAML and still be in the table. A rename shows as one removed and one added."
            none="No declared columns were removed or added."
            empty={columns.length === 0}
          >
            <Paged
              label="Removed and added columns table"
              rows={columns}
              head={head('Change', 'Column', 'Resource', 'Declared type')}
              render={({ side, item }) => (
                <tr key={`${side}-${item.resource.id}-${item.column}`}>
                  <td>
                    <Side side={side} />
                  </td>
                  <th scope="row" className="mono">
                    {item.column}
                  </th>
                  <td>
                    <Resource resource={item.resource} project={project} />
                  </td>
                  <td className="mono">{item.dataType || '–'}</td>
                </tr>
              )}
            />
          </Part>
          <Part
            title="Declared types"
            hint="Only where both manifests declare a data_type. Warehouse types are in catalog.json, which is not read."
            none="No column declares a different type."
            empty={out.types.length === 0}
          >
            <Paged
              label="Declared type changes table"
              rows={out.types}
              head={head('Column', 'Resource', 'Baseline', 'Current')}
              render={(t) => (
                <tr key={`${t.resource.id}-${t.column}`}>
                  <th scope="row" className="mono">
                    {t.column}
                  </th>
                  <td>
                    <Resource resource={t.resource} project={project} />
                  </td>
                  <td className="mono">{t.before}</td>
                  <td className="mono">{t.after}</td>
                </tr>
              )}
            />
          </Part>
          <Part title="Tests" none="No tests were removed or added." empty={tests.length === 0}>
            <Paged
              label="Removed and added tests table"
              rows={tests}
              head={head('Change', 'Test', 'On', 'Note')}
              render={({ side, item }) => (
                <tr key={item.id}>
                  <td>
                    <Side side={side} />
                  </td>
                  <th scope="row">
                    <span className="mono">{item.test}</span>
                    {item.kind === 'unit' && <span className="orc11-sub">unit test</span>}
                  </th>
                  <td className="mono">{item.resource ? `${item.resource.name}${item.column ? `.${item.column}` : ''}` : '–'}</td>
                  <td>{testNote(item, side)}</td>
                </tr>
              )}
            />
          </Part>
          <Part title="Lost descriptions" hint="Described in the baseline, empty now." none="No description was lost." empty={out.descriptions.length === 0}>
            <Paged
              label="Lost descriptions table"
              rows={out.descriptions}
              head={head('Resource', 'Column', 'Baseline description')}
              render={(d) => (
                <tr key={`${d.resource.id}-${d.column ?? ''}-${d.column === null}`}>
                  <th scope="row">
                    <Resource resource={d.resource} project={project} />
                  </th>
                  <td className="mono">{d.column ?? '–'}</td>
                  <td>{d.before}</td>
                </tr>
              )}
            />
          </Part>
          <Part title="Dependencies" hint="What each resource reads from directly (depends_on)." none="No dependencies changed." empty={out.dependencies.length === 0}>
            <Paged
              label="Changed dependencies table"
              rows={out.dependencies}
              head={head('Resource', 'No longer reads from', 'Now reads from')}
              render={(d) => (
                <tr key={d.resource.id}>
                  <th scope="row">
                    <Resource resource={d.resource} project={project} />
                  </th>
                  <td className="mono">{d.removed.join(', ') || '–'}</td>
                  <td className="mono">{d.added.join(', ') || '–'}</td>
                </tr>
              )}
            />
          </Part>
        </>
      )}
    </>
  );
}

/** What the page last finished: Cancel goes back to it, so files and result always match. */
interface Committed {
  files: Slots;
  result: ToolResult<CompareOutput> | null;
}

/**
 * Compare with an earlier manifest (#70). A pair from Analyze replaces both slots. `analyzed` is the manifest the analyzer has open: it starts as the current one.
 */
export function CompareUi({ analyzed, pair, onLoaded }: {
  analyzed: Loaded | null;
  pair: Record<CompareSlot, Loaded> | null;
  onLoaded: () => void;
}) {
  const ids: Record<CompareSlot, string> = { baseline: useId(), current: useId() };
  const start: Slots = { baseline: null, current: analyzed };
  const [files, setFiles] = useState<Slots>(start);
  const [result, setResult] = useState<ToolResult<CompareOutput> | null>(null);
  const [errors, setErrors] = useState(NO_ERRORS);
  const [status, setStatus] = useState(analyzed ? `${analyzed.name} is the current manifest. Choose a baseline to compare it with.` : '');
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState<CompareSlot | null>(null);
  // The slots as they are now, for a read that finishes after the other slot changed.
  const slots = useRef<Slots>(start);
  const committed = useRef<Committed>({ files: start, result: null });
  const reads = useRef<Record<CompareSlot, number>>({ baseline: 0, current: 0 });
  const reading = useRef(new Set<CompareSlot>());
  const job = useRef<AnalyzeJob | null>(null);
  const runs = useRef(0);

  useEffect(
    () => () => {
      reads.current.baseline += 1;
      reads.current.current += 1;
      job.current?.cancel();
    },
    [],
  );

  function stopJob() {
    runs.current += 1;
    job.current?.cancel();
    job.current = null;
  }

  /** Drops any read in flight for a slot. */
  function stopRead(slot: CompareSlot) {
    reads.current[slot] += 1;
    reading.current.delete(slot);
  }

  function show(next: Slots) {
    slots.current = next;
    setFiles(next);
  }

  function commit(next: Slots, r: ToolResult<CompareOutput> | null) {
    committed.current = { files: next, result: r };
    show(next);
    setResult(r);
  }

  /** After the slots change: compares when both are filled, else says what is missing. */
  function settle(next: Slots) {
    stopJob();
    show(next);
    setResult(null);
    if (!next.baseline || !next.current) {
      commit(next, null);
      const waiting = reading.current.size > 0;
      setBusy(waiting);
      setStatus(waiting ? 'Reading…' : next.baseline ? 'Baseline ready. Choose the current manifest.' : next.current ? 'Current ready. Choose the baseline manifest.' : '');
      return;
    }
    const id = runs.current;
    setBusy(true);
    setStatus('Comparing locally…');
    job.current = startCompareJob(
      spawnWorker,
      { kind: 'compare', id, input: { baseline: next.baseline.text, current: next.current.text } },
      ({ result: r }) => {
        if (id !== runs.current) return;
        job.current = null;
        commit(next, r);
        setBusy(reading.current.size > 0);
        setStatus(r.ok ? 'Comparison ready.' : 'The manifests could not be compared.');
      },
      () => {
        if (id !== runs.current) return;
        job.current = null;
        commit(committed.current.files, committed.current.result);
        setBusy(reading.current.size > 0);
        setStatus(WORKER_FAILED);
      },
    );
  }

  async function open(slot: CompareSlot, list: File[]) {
    if (!list.length) return;
    const refuse = (code: string, message: string) => setErrors((e) => ({ ...e, [slot]: [{ level: 'error', code, message }] }));
    if (list.length > 1) return refuse('ONE_FILE_PER_SLOT', `Choose one file for the ${slot} manifest. Nothing was replaced.`);
    const file = list[0]!;
    const tooLarge = () => {
      const pair = slots.current[other(slot)];
      const total = file.size + (pair?.size ?? 0);
      if (total <= MAX_COMPARE_BYTES) return false;
      if (!pair || file.size > MAX_COMPARE_BYTES) refuse('FILE_TOO_LARGE', `${file.name} is ${size(file.size)}; this comparison reads up to ${size(MAX_COMPARE_BYTES)} for both manifests together.`);
      else refuse('COMBINED_TOO_LARGE', `${file.name} (${size(file.size)}) and the ${other(slot)} manifest (${size(pair.size)}) come to ${size(total)}; this comparison reads up to ${size(MAX_COMPARE_BYTES)} for both together. Nothing was replaced.`);
      return true;
    };
    if (tooLarge()) return;
    stopRead(slot);
    const token = reads.current[slot];
    reading.current.add(slot);
    setErrors((e) => ({ ...e, [slot]: [] }));
    setBusy(true);
    setStatus('Reading…');
    let text: string | null = null;
    try {
      text = await file.text();
    } catch {
      // Reported below, unless something newer replaced this read.
    }
    if (token !== reads.current[slot]) return;
    reading.current.delete(slot);
    // Checked again: the other slot may have been filled while this file was being read.
    if (text === null || tooLarge()) {
      if (text === null) refuse('FILE_ERROR', `${file.name} could not be read.`);
      setBusy(reading.current.size > 0 || job.current !== null);
      setStatus(job.current ? 'Comparing locally…' : reading.current.size ? 'Reading…' : '');
      return;
    }
    settle({ ...slots.current, [slot]: { name: file.name, size: file.size, text } });
  }

  function reset() {
    for (const slot of SLOTS) stopRead(slot);
    setErrors(NO_ERRORS);
  }

  // A pair from Analyze replaces both slots, including any reads still in flight.
  // Release the parent's copy so Clear and later edits don't retain the input.
  useEffect(() => {
    if (!pair) return;
    reset();
    settle(pair);
    onLoaded();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair]);

  function trySample() {
    reset();
    const sample = compareSample();
    const loaded = (slot: CompareSlot): Loaded => ({ name: `${slot} manifest.json (sample)`, size: sample[slot].length, text: sample[slot] });
    settle({ baseline: loaded('baseline'), current: loaded('current') });
  }

  function remove(slot: CompareSlot) {
    stopRead(slot);
    setErrors((e) => ({ ...e, [slot]: [] }));
    settle({ ...slots.current, [slot]: null });
  }

  function swap() {
    reset();
    settle({ baseline: slots.current.current, current: slots.current.baseline });
  }

  function cancel() {
    reset();
    stopJob();
    commit(committed.current.files, committed.current.result);
    setBusy(false);
    setStatus(committed.current.result ? 'Cancelled. The comparison from before is shown again.' : 'Cancelled. Nothing was compared.');
  }

  function clear() {
    reset();
    settle(EMPTY);
  }

  return (
    <>
      <section className="tool-panel" aria-label="Manifests to compare">
        <h2 className="panel-title">Compare with an earlier manifest</h2>
        <p>
          See what a change does to your dbt project: models, columns, tests and descriptions that went or came, changed dependencies, and the models downstream. Check that Baseline is the earlier file. Use Swap if the order is reversed. Both files stay in this tab.
        </p>
        <div className="orc11-files">
          {SLOTS.map((slot) => {
            const f = files[slot];
            return (
              <div
                key={slot}
                className={`field-group orc11-slot${over === slot ? ' orc11-drop-active' : ''}`}
                data-slot={slot}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (over !== slot) setOver(slot);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(null);
                  void open(slot, Array.from(e.dataTransfer.files));
                }}
              >
                <label className="field-label" htmlFor={ids[slot]}>
                  {LABEL[slot]}
                </label>
                <input
                  id={ids[slot]}
                  className="orc11-file"
                  type="file"
                  accept=".json,application/json"
                  aria-describedby={`${ids[slot]}-hint`}
                  onChange={(e) => {
                    void open(slot, Array.from(e.target.files ?? []));
                    e.target.value = '';
                  }}
                />
                <p className="field-hint" id={`${ids[slot]}-hint`} data-field={`compare-${slot}-file`}>
                  {f ? `${f.name}, ${size(f.size)}` : `${HINT[slot]} Choose it or drop it here.`}
                  {f && (
                    <>
                      {' '}
                      <button type="button" className="btn btn-subtle orc11-remove" onClick={() => remove(slot)}>
                        Remove {slot}
                      </button>
                    </>
                  )}
                </p>
                <Diagnostics items={errors[slot]} alert />
              </div>
            );
          })}
        </div>
        <div className="button-row">
          <button type="button" className="btn" onClick={trySample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={clear}>
            Clear
          </button>
          {(files.baseline || files.current) && (
            <button type="button" className="btn" onClick={swap}>
              Swap
            </button>
          )}
          {busy && (
            <button type="button" className="btn" onClick={cancel}>
              Cancel
            </button>
          )}
        </div>
        <p className="toast-status" role="status" aria-live="polite" aria-busy={busy} data-field="compare-status">
          {status}
        </p>
      </section>

      {result && !result.ok && (
        <section className="tool-panel" aria-label="Comparison errors">
          <Diagnostics items={result.diagnostics} alert />
        </section>
      )}

      {result?.ok && (
        <section className="tool-panel result-panel orc11-results orc11-compare" aria-label="Manifest comparison">
          <Diagnostics items={result.diagnostics} />
          <Report out={result.output} files={files} />
        </section>
      )}
    </>
  );
}
