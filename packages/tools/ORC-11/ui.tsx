import { FilePicker, ResultCue, useFileDrop, useResultCue, type FileDropOptions } from '@dataopskit/ui';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { isSampleHash, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import {
  artifactNameOf,
  DEFAULT_LINEAGE_DEPTH,
  dictionaryCsv,
  dictionaryMarkdown,
  dictionaryRows,
  formatSeconds,
  isArtifactKind,
  lineageSuggestions,
  lineageView,
  MAX_LINEAGE_DEPTH,
  MAX_MANIFEST_BYTES,
  MAX_RUN_RESULTS_BYTES,
  MAX_SUGGESTIONS,
  percent,
  routeArtifacts,
  type ArtifactKind,
  type Coverage,
  type GraphNode,
  type LineageDirection,
  type LineageEntry,
  type LineageTree,
  type Orc11Output,
  type PickedFile,
  type RunEntry,
  type RunSummary,
} from './logic.ts';
import { MAX_COMPARE_BYTES } from './compare.ts';
import { CompareUi } from './compare-ui.tsx';
import { Diagnostics, Kpi, n, Paged, size, type Loaded } from './parts.tsx';
import { ORC11_SAMPLE_INPUT, orc11Tool } from './tool.ts';
import { CoverageStrip, LineageGraphView, SlowestChart } from './visuals.tsx';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the Trusted
// Types policy (#115), as in ORC-01 and ORC-02.
import workerUrl from './worker.ts?worker&url';
import { startAnalyzeJob, type AnalyzeJob, type AnalyzeRequest } from './worker-protocol.ts';

const MIB = 1024 * 1024;
const LIMIT: Record<ArtifactKind, number> = { manifest: MAX_MANIFEST_BYTES, 'run-results': MAX_RUN_RESULTS_BYTES };
const FILE_LABEL: Record<ArtifactKind, string> = { manifest: 'manifest.json', 'run-results': 'run_results.json' };

/** Files checked in one go: more than dbt writes to target/. */
const MAX_CHOSEN = 20;
const HEAD_BYTES = 16_384;

type Files = Record<ArtifactKind, Loaded | null>;

const EMPTY: Files = { manifest: null, 'run-results': null };
const SAMPLE_FOCUS = orc11Tool.sample.options.focus;

const lastPart = (id: string) => id.split('.').slice(2).join('.') || id;

function StatusTag({ entry }: { entry: Pick<RunEntry, 'status' | 'category'> }) {
  return <span className={`orc11-status orc11-status-${entry.category}`}>{entry.status}</span>;
}

/** A resource name that opens its lineage, when it has one. */
function NodeName({ id, name, lineage, onFocus }: { id: string; name: string; lineage: boolean; onFocus: (id: string) => void }) {
  if (!lineage) return <span className="mono">{name}</span>;
  return (
    <button type="button" className="orc11-link mono" onClick={() => onFocus(id)} title={`Show the lineage of ${id}`}>
      {name}
    </button>
  );
}

function Summary({ out }: { out: Orc11Output }) {
  const { project, run } = out;
  const counts = project.counts;
  const versions = [
    project.manifestVersion !== null ? `manifest v${project.manifestVersion}` : '',
    project.runResultsVersion !== null ? `run_results v${project.runResultsVersion}` : '',
  ].filter(Boolean);
  const problems = run ? run.problems.filter((p) => p.category === 'error' || p.category === 'fail').length : 0;
  return (
    <section aria-labelledby="orc11-summary" className="orc11-section">
      <h2 id="orc11-summary" className="orc11-heading">
        {project.name ? `Project ${project.name}` : 'Run results'}
      </h2>
      <p className="field-hint" data-field="versions">
        {[project.dbtVersion && `dbt ${project.dbtVersion}`, project.adapter, ...versions, project.generatedAt && `generated ${project.generatedAt}`].filter(Boolean).join(' · ')}
      </p>
      <div className="kpi-grid">
        {out.coverage && <Kpi label="Models" value={n(counts.model ?? 0)} field="models" sub={`${n(counts.source ?? 0)} sources, ${n(counts.seed ?? 0)} seeds`} />}
        {out.coverage && <Kpi label="Tests" value={n((counts.test ?? 0) + (counts.unit_test ?? 0))} field="tests" sub={`${n(counts.unit_test ?? 0)} unit tests`} />}
        {out.coverage && <Kpi label="Exposures" value={n(counts.exposure ?? 0)} />}
        {run && <Kpi label="Errors and failures" value={n(problems)} field="problemCount" sub={run.command ? `dbt ${run.command}` : undefined} />}
        {run && <Kpi label="Run time" value={run.timing.elapsed === null ? '–' : formatSeconds(run.timing.elapsed)} field="elapsed" sub="wall clock" />}
      </div>
    </section>
  );
}

function Problems({ run, hasLineage, onFocus }: { run: RunSummary; hasLineage: (id: string) => boolean; onFocus: (id: string) => void }) {
  const statusText = Object.entries(run.statusCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([s, c]) => `${n(c)} ${s}`)
    .join(', ');
  return (
    <section aria-labelledby="orc11-problems" className="orc11-section">
      <h2 id="orc11-problems" className="orc11-heading">
        Failures and warnings
      </h2>
      <p data-field="statusCounts">{statusText || 'No results.'}</p>
      {run.problems.length === 0 ? (
        <p className="muted-copy" data-field="noProblems">
          No errors, failures, warnings or skips in this run.
        </p>
      ) : (
        <Paged
          label="Failures and warnings table"
          rows={run.problems}
          head={
            <tr>
              <th scope="col">Status</th>
              <th scope="col">Resource</th>
              <th scope="col">Message</th>
            </tr>
          }
          render={(p, i) => (
            <tr key={`${p.id}-${i}`} data-status={p.category}>
              <td>
                <StatusTag entry={p} />
              </td>
              <th scope="row">
                <NodeName id={p.id} name={p.name} lineage={hasLineage(p.id)} onFocus={onFocus} />
                <span className="orc11-sub">
                  {p.type}
                  {p.attachedTo && (
                    <>
                      {' on '}
                      <span className="mono">
                        {lastPart(p.attachedTo)}
                        {p.column ? `.${p.column}` : ''}
                      </span>
                    </>
                  )}
                </span>
              </th>
              <td>
                {p.failures !== null && p.failures > 0 && <p className="orc11-failures">{n(p.failures)} failing rows</p>}
                {p.cause && (
                  <p className="orc11-cause">
                    Skipped after <span className="mono">{lastPart(p.cause)}</span> failed.
                  </p>
                )}
                {p.message && <pre className="orc11-message">{p.message}</pre>}
              </td>
            </tr>
          )}
        />
      )}
    </section>
  );
}

function Timing({ run, nodes, hasLineage, onFocus }: { run: RunSummary; nodes: GraphNode[]; hasLineage: (id: string) => boolean; onFocus: (id: string) => void }) {
  const t = run.timing;
  const nameOf = useMemo(() => new Map(nodes.map((node) => [node.id, node.name])), [nodes]);
  return (
    <section aria-labelledby="orc11-timing" className="orc11-section">
      <h2 id="orc11-timing" className="orc11-heading">
        Timing
      </h2>
      <div className="kpi-grid">
        <Kpi label="Summed execution" value={formatSeconds(t.total)} field="total" sub={`on ${n(t.threads)} ${t.threads === 1 ? 'thread' : 'threads'}`} />
        {t.models && <Kpi label="Model median" value={formatSeconds(t.models.median)} field="median" sub={`90th percentile ${formatSeconds(t.models.p90)}`} />}
        {t.models && <Kpi label="Slowest model" value={formatSeconds(t.models.max)} sub={`of ${n(t.models.count)} models run`} />}
      </div>
      <p data-field="byType">
        {t.byType.map((b) => `${b.type}: ${n(b.count)} in ${formatSeconds(b.seconds)}`).join(' · ')}
      </p>
      {t.slowest.length > 0 && (
        <>
          <h3 className="orc11-subheading">Slowest models, seeds and snapshots (seconds)</h3>
          <SlowestChart slowest={t.slowest} run={run} hasLineage={hasLineage} onFocus={onFocus} />
          <Paged
            label="Slowest resources table"
            rows={t.slowest}
            head={
              <tr>
                <th scope="col">Resource</th>
                <th scope="col">Time</th>
                <th scope="col">Compile</th>
                <th scope="col">Execute</th>
                <th scope="col">Status</th>
              </tr>
            }
            render={(e, i) => (
              <tr key={`${e.id}-${i}`}>
                <th scope="row">
                  <NodeName id={e.id} name={e.name} lineage={hasLineage(e.id)} onFocus={onFocus} />
                  <span className="orc11-sub">{e.type}</span>
                </th>
                <td className="orc11-num">{formatSeconds(e.seconds)}</td>
                <td className="orc11-num">{e.compileSeconds === null ? '–' : formatSeconds(e.compileSeconds)}</td>
                <td className="orc11-num">{e.executeSeconds === null ? '–' : formatSeconds(e.executeSeconds)}</td>
                <td>
                  <StatusTag entry={e} />
                </td>
              </tr>
            )}
          />
        </>
      )}
      {t.slowestTests.length > 0 && (
        <p className="field-hint" data-field="slowestTests">
          Slowest tests: {t.slowestTests.slice(0, 5).map((e) => `${e.name} (${formatSeconds(e.seconds)})`).join(', ')}.
        </p>
      )}
      {t.criticalPath && (
        <>
          <h3 className="orc11-subheading">Critical path: {formatSeconds(t.criticalPath.seconds)}</h3>
          <p className="field-hint">The dependency chain with the most execution time. Threads overlap other work, so the run can't finish faster than this.</p>
          <ol className="orc11-path" data-field="criticalPath">
            {t.criticalPath.steps.map(({ id, seconds }) => (
              <li key={id}>
                <NodeName id={id} name={nameOf.get(id) ?? lastPart(id)} lineage={hasLineage(id)} onFocus={onFocus} />{' '}
                <span className="orc11-sub-inline">{seconds === null ? 'no result (ephemeral or not run)' : formatSeconds(seconds)}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

type ColumnFilter = 'gaps' | 'undescribed' | 'untested' | 'all';

/** Saves text built in this tab through a Blob URL. Nothing is uploaded. */
function saveText(text: string, mime: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked later, not at once: some browsers read the URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The data dictionary (#14): every model column with its declared type, description, tests and tags. */
function DictionaryBar({ cov }: { cov: Coverage }) {
  // The status belongs to the coverage it was saved from, so it goes when another manifest is read.
  const [saved, setSaved] = useState<{ cov: Coverage; text: string } | null>(null);
  const message = saved?.cov === cov ? saved.text : '';
  const rows = useMemo(() => dictionaryRows(cov), [cov]);
  const base = `${(cov.project || 'dbt').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 100)}-data-dictionary`;
  const count = `${n(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`;

  function save(kind: 'csv' | 'md') {
    const name = `${base}.${kind}`;
    saveText(kind === 'csv' ? dictionaryCsv(rows) : dictionaryMarkdown(rows), kind === 'csv' ? 'text/csv' : 'text/markdown', name);
    setSaved({ cov, text: `Saved ${name}: ${count}.` });
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(dictionaryMarkdown(rows));
      setSaved({ cov, text: `Copied the data dictionary as Markdown: ${count}.` });
    } catch {
      setSaved({ cov, text: 'Clipboard unavailable.' });
    }
  }

  return (
    <>
      <h3 className="orc11-subheading">Data dictionary</h3>
      <p className="field-hint">
        One row per model column: model, column, declared type, description, tests and tags. A model with no columns gets one row to fill in. Types are blank unless the project declares them.
      </p>
      <div className="button-row" role="group" aria-label="Data dictionary">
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
      <p className="muted-copy" role="status" aria-live="polite">
        {message}
      </p>
    </>
  );
}

function CoverageView({ cov, onFocus }: { cov: Coverage; onFocus: (id: string) => void }) {
  const filterId = useId();
  const [filter, setFilter] = useState<ColumnFilter>('gaps');
  const untested = cov.rows.filter((m) => m.tests === 0 && m.unitTests === 0);
  const undescribed = cov.rows.filter((m) => !m.described);
  const columns = cov.rows.flatMap((m) => m.columns.map((c) => ({ model: m, column: c })));
  const shownColumns = columns.filter(({ column: c }) =>
    filter === 'all' ? true : filter === 'undescribed' ? !c.described : filter === 'untested' ? c.tests === 0 : !c.described || c.tests === 0,
  );
  return (
    <section aria-labelledby="orc11-coverage" className="orc11-section">
      <h2 id="orc11-coverage" className="orc11-heading">
        Test and documentation coverage
      </h2>
      <p className="field-hint">
        {cov.project ? `Models in ${cov.project}` : 'All models'}
        {cov.otherPackageModels > 0 && `; ${n(cov.otherPackageModels)} models from installed packages are left out`}.
      </p>
      <div className="kpi-grid">
        <Kpi label="Models tested" value={percent(cov.tested, cov.models)} field="testedModels" sub={`${n(cov.tested)} of ${n(cov.models)}`}>
          <CoverageStrip label="Models tested" covered={cov.tested} total={cov.models} what="models" />
        </Kpi>
        <Kpi label="Models described" value={percent(cov.described, cov.models)} field="describedModels" sub={`${n(cov.described)} of ${n(cov.models)}`}>
          <CoverageStrip label="Models described" covered={cov.described} total={cov.models} what="models" />
        </Kpi>
        <Kpi label="Columns described" value={percent(cov.describedColumns, cov.columns)} sub={`${n(cov.describedColumns)} of ${n(cov.columns)}`}>
          <CoverageStrip label="Columns described" covered={cov.describedColumns} total={cov.columns} what="columns" />
        </Kpi>
        <Kpi label="Columns tested" value={percent(cov.testedColumns, cov.columns)} sub={`${n(cov.testedColumns)} of ${n(cov.columns)}`}>
          <CoverageStrip label="Columns tested" covered={cov.testedColumns} total={cov.columns} what="columns" />
        </Kpi>
        <Kpi label="Sources" value={n(cov.sources.count)} sub={`${n(cov.sources.described)} described, ${n(cov.sources.tested)} tested`} />
      </div>
      <h3 className="orc11-subheading">Models without tests ({n(untested.length)})</h3>
      {untested.length === 0 ? (
        <p className="muted-copy">Every model has at least one test.</p>
      ) : (
        <ul className="orc11-list" data-field="untested">
          {untested.map((m) => (
            <li key={m.id}>
              <NodeName id={m.id} name={m.name} lineage onFocus={onFocus} /> <span className="orc11-sub-inline mono">{m.path}</span>
            </li>
          ))}
        </ul>
      )}
      <h3 className="orc11-subheading">Models without a description ({n(undescribed.length)})</h3>
      {undescribed.length === 0 ? (
        <p className="muted-copy">Every model has a description.</p>
      ) : (
        <ul className="orc11-list" data-field="undescribed">
          {undescribed.map((m) => (
            <li key={m.id}>
              <NodeName id={m.id} name={m.name} lineage onFocus={onFocus} />
            </li>
          ))}
        </ul>
      )}
      <h3 className="orc11-subheading">Columns</h3>
      <div className="field-group">
        <label className="field-label" htmlFor={filterId}>
          Show columns
        </label>
        <select id={filterId} className="text-input orc11-short" value={filter} onChange={(e) => setFilter(e.target.value as ColumnFilter)}>
          <option value="gaps">Missing a description or a test</option>
          <option value="undescribed">Missing a description</option>
          <option value="untested">Without tests</option>
          <option value="all">All columns</option>
        </select>
      </div>
      {shownColumns.length === 0 ? (
        <p className="muted-copy">No columns match.</p>
      ) : (
        <Paged
          key={filter}
          label="Column coverage table"
          rows={shownColumns}
          head={
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Column</th>
              <th scope="col">Described</th>
              <th scope="col">Tests</th>
            </tr>
          }
          render={({ model, column }) => (
            <tr key={`${model.id}.${column.name}`}>
              <td className="mono">{model.name}</td>
              <th scope="row" className="mono">
                {column.name}
                {!column.declared && <span className="orc11-sub">only in a test</span>}
              </th>
              <td>{column.described ? 'Yes' : 'No'}</td>
              <td className="orc11-num">{n(column.tests)}</td>
            </tr>
          )}
        />
      )}
      {cov.models > 0 && <DictionaryBar cov={cov} />}
    </section>
  );
}

interface TreeItem {
  entry: LineageEntry;
  children: TreeItem[];
}

function nest(entries: LineageEntry[]): TreeItem[] {
  const root: TreeItem[] = [];
  const stack: TreeItem[][] = [root];
  for (const entry of entries) {
    const item = { entry, children: [] };
    stack.length = entry.depth;
    (stack[entry.depth - 1] ?? root).push(item);
    stack[entry.depth] = item.children;
  }
  return root;
}

function TreeList({ items, nodes, onFocus }: { items: TreeItem[]; nodes: GraphNode[]; onFocus: (id: string) => void }) {
  return (
    <ul className="orc11-tree">
      {items.map((item, i) => {
        const { entry } = item;
        const node = nodes[entry.node]!;
        return (
          <li key={`${entry.node}-${i}`} data-node={node.id}>
            <NodeName id={node.id} name={node.name} lineage onFocus={onFocus} /> <span className="orc11-type">{node.type}</span>
            {entry.repeat && <span className="orc11-mark"> also listed by a shorter path</span>}
            {entry.cycle && <span className="orc11-mark orc11-mark-cycle"> cycle: leads back to a resource above</span>}
            {entry.more !== undefined && <span className="orc11-mark"> {n(entry.more)} more beyond the depth limit</span>}
            {item.children.length > 0 && <TreeList items={item.children} nodes={nodes} onFocus={onFocus} />}
          </li>
        );
      })}
    </ul>
  );
}

function Tree({ tree, nodes, onFocus, title }: { tree: LineageTree; nodes: GraphNode[]; onFocus: (id: string) => void; title: string }) {
  const items = useMemo(() => nest(tree.entries), [tree]);
  return (
    <div className="orc11-tree-box" role="region" aria-label={title}>
      <h3 className="orc11-subheading">{title}</h3>
      <p className="field-hint" data-field={`${tree.direction}Count`}>
        {tree.shown === 0
          ? tree.direction === 'up'
            ? 'No upstream resources.'
            : 'No downstream resources.'
          : `${n(tree.shown)} within ${tree.depth} ${tree.depth === 1 ? 'level' : 'levels'}${tree.reachable > tree.shown ? `, ${n(tree.reachable)} at any depth` : ''}.`}
        {tree.truncated && ' The list is cut at its row limit.'}
      </p>
      {items.length > 0 && <TreeList items={items} nodes={nodes} onFocus={onFocus} />}
    </div>
  );
}

function Lineage({
  nodes,
  run,
  focus,
  setFocus,
  typeFocus,
  direction,
  setDirection,
  depth,
  setDepth,
}: {
  nodes: GraphNode[];
  run: RunSummary | null;
  focus: string;
  /** Follows a name the user selected, and moves keyboard focus to this section. */
  setFocus: (id: string) => void;
  /** Follows a resource typed in the box, leaving keyboard focus there. */
  typeFocus: (id: string) => void;
  direction: LineageDirection;
  setDirection: (d: LineageDirection) => void;
  depth: number;
  setDepth: (d: number) => void;
}) {
  const resourceId = useId();
  const listId = useId();
  const directionId = useId();
  const depthId = useId();
  const [text, setText] = useState(focus);
  useEffect(() => setText(focus), [focus]);
  // #141: Graph on wide screens, Tree on narrow ones; the server render (no window) starts on Tree.
  const [shape, setShape] = useState<'graph' | 'tree'>('tree');
  useEffect(() => {
    if (window.matchMedia('(min-width: 640px)').matches) setShape('graph');
  }, []);
  const view = useMemo(() => (focus ? lineageView(nodes, focus, direction, depth) : null), [nodes, focus, direction, depth]);
  // The browser filters a datalist by the typed text too; this keeps it to a short list (#5).
  const suggestions = useMemo(() => lineageSuggestions(nodes, text), [nodes, text]);
  const choose = (value: string) => {
    setText(value);
    const v = value.trim();
    const match = nodes.find((node) => node.id === v) ?? nodes.find((node) => node.name === v);
    if (match) typeFocus(match.id);
  };
  const focused = view ? nodes[view.focus]! : null;
  return (
    <section aria-labelledby="orc11-lineage" className="orc11-section" id="orc11-lineage-section" tabIndex={-1}>
      <h2 id="orc11-lineage" className="orc11-heading">
        Lineage
      </h2>
      <div className="orc11-controls">
        <div className="field-group orc11-grow">
          <label className="field-label" htmlFor={resourceId}>
            Resource
          </label>
          <input
            id={resourceId}
            className="text-input mono"
            list={listId}
            value={text}
            onChange={(e) => choose(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            placeholder="model.my_project.my_model"
            aria-describedby={`${resourceId}-hint`}
          />
          <datalist id={listId}>
            {suggestions.matches.map((node) => (
              <option key={node.id} value={node.id}>
                {node.name}
              </option>
            ))}
          </datalist>
          <p className="field-hint" id={`${resourceId}-hint`}>
            A unique_id or name of a model, source, seed, snapshot or exposure. Select any name below to follow it.
            {suggestions.more && ` Suggestions show the first ${MAX_SUGGESTIONS} matches: type more of the name to narrow them.`}
          </p>
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={directionId}>
            Direction
          </label>
          <select id={directionId} className="text-input" value={direction} onChange={(e) => setDirection(e.target.value as LineageDirection)}>
            <option value="both">Upstream and downstream</option>
            <option value="up">Upstream only</option>
            <option value="down">Downstream only</option>
          </select>
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor={depthId}>
            Depth
          </label>
          <select id={depthId} className="text-input" value={depth} onChange={(e) => setDepth(Number(e.target.value))}>
            {Array.from({ length: MAX_LINEAGE_DEPTH }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {d} {d === 1 ? 'level' : 'levels'}
              </option>
            ))}
          </select>
        </div>
      </div>
      {!view && focus && <p className="muted-copy">No resource with that ID or name.</p>}
      {!focus && <p className="muted-copy">Choose a resource to see what it reads from and what reads from it.</p>}
      {view && focused && (
        <>
          <p data-field="focus">
            <span className="mono">{focused.name}</span> <span className="orc11-type">{focused.type}</span>
            {focused.path && <span className="orc11-sub-inline mono"> {focused.path}</span>}
          </p>
          <div className="button-row orc11-shape" role="group" aria-label="Lineage view">
            {(['graph', 'tree'] as const).map((v) => (
              <button key={v} type="button" className="chip" aria-pressed={shape === v} onClick={() => setShape(v)}>
                {v === 'graph' ? 'Graph' : 'Tree'}
              </button>
            ))}
          </div>
          {shape === 'graph' ? (
            // The graph keeps keyboard focus: Enter on a node refocuses the lineage around it.
            <LineageGraphView nodes={nodes} focus={view.focus} direction={direction} depth={depth} run={run} onFocus={typeFocus} />
          ) : (
            <div className="orc11-trees">
              {view.up && <Tree tree={view.up} nodes={nodes} onFocus={setFocus} title="Upstream lineage" />}
              {view.down && <Tree tree={view.down} nodes={nodes} onFocus={setFocus} title="Downstream lineage" />}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Finds out what a chosen file holds, from its first bytes when dbt wrote it. The text isn't kept,
 * so a folder's worth of files is never in memory at once. `input` is the slot for a file chosen on
 * its own that names no artifact.
 */
async function inspectFile(file: File, name: string, input: ArtifactKind | null): Promise<PickedFile> {
  const unusable = (code: string, message: string): PickedFile => ({ name, artifact: null, empty: false, problem: { level: 'error', code, message } });
  const most = Math.max(LIMIT.manifest, LIMIT['run-results']);
  if (file.size > most) return unusable('FILE_TOO_LARGE', `${name} is ${size(file.size)}; this tool reads up to ${size(most)}.`);
  let artifact: string | null;
  let empty = false;
  try {
    const head = await file.slice(0, HEAD_BYTES).text();
    artifact = artifactNameOf(head);
    if (!artifact) {
      const text = file.size > HEAD_BYTES ? await file.text() : head;
      artifact = artifactNameOf(text);
      empty = !text.trim();
    }
  } catch {
    return unusable('FILE_ERROR', `${name} could not be read.`);
  }
  const kind = isArtifactKind(artifact) ? artifact : input;
  if (kind && file.size > LIMIT[kind]) return unusable('FILE_TOO_LARGE', `${name} is ${size(file.size)}; ${FILE_LABEL[kind]} is read up to ${size(LIMIT[kind])}.`);
  return { name, artifact, empty };
}

/** What the page last finished analyzing: Cancel goes back to it, so files and result always match. */
interface Committed {
  files: Files;
  result: ToolResult<Orc11Output> | null;
}

const spawnWorker = () => trustedWorker(workerUrl, { type: 'module' });
const WORKER_FAILED = 'Could not start the local worker. Reload and try again.';

/** `initialFile` opens on mount: the home page's drop zone hands over a manifest or run results (issue #62). */
export function Orc11ToolUi({ initialFile }: { initialFile?: File }) {
  const [files, setFiles] = useState<Files>(EMPTY);
  const [result, setResult] = useState<ToolResult<Orc11Output> | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  // Cancel and failed reads can restore a previous success. Only announce a new result.
  const [requested, setRequested] = useState(false);
  const cue = useResultCue({ ready: requested && !!result?.ok, busy });

  function requestResult() {
    setRequested(true);
    cue.arm();
  }

  const [readErrors, setReadErrors] = useState<Diagnostic[]>([]);
  const picker: FileDropOptions = {
    mode: 'multiple',
    onFiles: (list) => {
      requestResult();
      void open(list);
    },
    onReject: (message) => {
      setRequested(false);
      setReadErrors([{ level: 'error', code: 'FILE_INPUT', message }]);
    },
  };
  const { dragging, dropProps } = useFileDrop(picker);
  const [focus, setFocusState] = useState('');
  const [direction, setDirection] = useState<LineageDirection>('both');
  const [depth, setDepth] = useState(DEFAULT_LINEAGE_DEPTH);
  // #70: the comparison is mounted when first opened, then kept (hidden) so switching back loses nothing.
  const [mode, setMode] = useState<'analyze' | 'compare'>('analyze');
  const [pair, setPair] = useState<{ baseline: Loaded; current: Loaded } | null>(null);
  const [compareOpened, setCompareOpened] = useState(false);
  const version = useRef(0);
  const job = useRef<AnalyzeJob | null>(null);
  const committed = useRef<Committed>({ files: EMPTY, result: null });

  /** Stops any read or parse in flight: a later reply or read for it is dropped. */
  function stop() {
    version.current += 1;
    job.current?.cancel();
    job.current = null;
    setBusy(false);
  }

  useEffect(() => () => job.current?.cancel(), []);

  function commit(next: Files, r: ToolResult<Orc11Output> | null) {
    committed.current = { files: next, result: r };
    setFiles(next);
    setResult(r);
  }

  /** Back to what the page last finished analyzing. */
  function restore() {
    setRequested(false);
    setFiles(committed.current.files);
    setResult(committed.current.result);
    setReadErrors([]);
  }

  // A 64 MiB manifest takes seconds to parse, so analyzeArtifacts runs in a worker (#3). A newer
  // file, the sample, Clear, Cancel or leaving the page stops the one in flight.
  function analyze(next: Files, preferredFocus: string) {
    stop();
    const token = version.current;
    if (!next.manifest && !next['run-results']) {
      commit(next, null);
      setStatus('');
      return;
    }
    setFiles(next);
    setResult(null);
    setBusy(true);
    setStatus('Parsing locally…');
    const request: AnalyzeRequest = {
      id: token,
      input: { manifest: next.manifest?.text ?? '', runResults: next['run-results']?.text ?? '' },
      options: { focus: '', direction: 'both', depth: DEFAULT_LINEAGE_DEPTH },
    };
    job.current = startAnalyzeJob(
      spawnWorker,
      request,
      ({ result: r }) => {
        if (token !== version.current) return;
        job.current = null;
        setBusy(false);
        commit(next, r);
        setStatus(r.ok ? 'Analysis ready.' : 'The files could not be analyzed.');
        if (r.ok) {
          const nodes = r.output.nodes;
          const pick =
            nodes.find((node) => node.id === preferredFocus) ??
            nodes.find((node) => node.id === r.output.run?.timing.slowest[0]?.id) ??
            nodes.find((node) => node.type === 'model');
          setFocusState(pick?.id ?? '');
        }
      },
      () => {
        if (token !== version.current) return;
        job.current = null;
        setBusy(false);
        restore();
        setStatus(WORKER_FAILED);
      },
    );
  }

  async function open(list: File[], slot?: ArtifactKind) {
    if (!list.length) return;
    // Built on the files shown, which include any still being parsed: that parse stops and this one covers both.
    const next: Files = { ...files };
    stop();
    const token = version.current;
    setBusy(true);
    setStatus('Reading…');
    // Every file is checked before any gets a slot, so none can push out another unnoticed.
    const chosen = list.slice(0, MAX_CHOSEN);
    const picked: PickedFile[] = [];
    for (const file of chosen) {
      // dbt always uses the same names, so two files can share one. Then the size tells them apart.
      const name = chosen.some((other) => other !== file && other.name === file.name) ? `${file.name} (${size(file.size)})` : file.name;
      picked.push(await inspectFile(file, name, list.length === 1 ? (slot ?? 'manifest') : null));
      if (token !== version.current) return;
    }
    const { slots, compare, left: errors } = routeArtifacts(picked, slot ?? null);
    if (list.length > MAX_CHOSEN) errors.push({ level: 'warning', code: 'TOO_MANY_FILES', message: `Only the first ${MAX_CHOSEN} files were checked.` });

    const read = async (i: number): Promise<Loaded | null> => {
      try {
        return { name: chosen[i]!.name, size: chosen[i]!.size, text: await chosen[i]!.text() };
      } catch {
        errors.push({ level: 'error', code: 'FILE_ERROR', message: `${picked[i]!.name} could not be read.` });
        return null;
      }
    };
    let added = false;
    if (compare) {
      const total = chosen[0]!.size + chosen[1]!.size;
      if (total > MAX_COMPARE_BYTES) {
        errors.push({ level: 'error', code: 'COMBINED_TOO_LARGE', message: `The two manifests are ${size(total)} together. A comparison reads up to ${size(MAX_COMPARE_BYTES)}.` });
      } else {
        const baseline = await read(0);
        const current = await read(1);
        if (token !== version.current) return;
        if (baseline && current) {
          restore();
          setBusy(false);
          setStatus('');
          setPair({ baseline, current });
          setCompareOpened(true);
          setMode('compare');
          return;
        }
      }
    }
    for (const kind of ['manifest', 'run-results'] as const) {
      const i = slots[kind];
      const file = i === undefined ? null : await read(i);
      if (token !== version.current) return;
      if (!file) continue;
      next[kind] = file;
      added = true;
    }
    setReadErrors(errors);
    // Nothing new to read and nothing was in flight: the analysis shown still stands.
    if (!added) setRequested(false);
    if (!added && files === committed.current.files) {
      setBusy(false);
      setStatus('');
      return;
    }
    analyze(next, focus);
  }

  function trySample() {
    const next: Files = {
      manifest: { name: 'manifest.json (sample)', size: ORC11_SAMPLE_INPUT.manifest.length, text: ORC11_SAMPLE_INPUT.manifest },
      'run-results': { name: 'run_results.json (sample)', size: ORC11_SAMPLE_INPUT.runResults.length, text: ORC11_SAMPLE_INPUT.runResults },
    };
    setReadErrors([]);
    analyze(next, SAMPLE_FOCUS);
  }

  function remove(kind: ArtifactKind) {
    setRequested(false);
    setReadErrors([]);
    analyze({ ...files, [kind]: null }, focus);
  }

  function cancel() {
    stop();
    restore();
    const before = committed.current.files;
    setStatus(before.manifest || before['run-results'] ? 'Cancelled. The files analyzed before are shown again.' : 'Cancelled. Nothing was analyzed.');
  }

  function clear() {
    setRequested(false);
    stop();
    commit(EMPTY, null);
    setReadErrors([]);
    setStatus('');
    setFocusState('');
  }

  function setFocus(id: string) {
    setFocusState(id);
    document.getElementById('orc11-lineage-section')?.focus();
  }

  useEffect(() => {
    if (initialFile) void open([initialFile]);
    else if (version.current === 0 && isSampleHash(location.hash)) trySample();
    // Runs once, on mount.
  }, []);

  const output = result?.ok ? result.output : null;
  const lineageIds = useMemo(() => new Set(output?.nodes.map((node) => node.id) ?? []), [output]);
  const hasLineage = (id: string) => lineageIds.has(id);

  const fileRow = (kind: ArtifactKind, label: string, hint: string) => {
    const f = files[kind];
    return (
      <div className="field-group" data-field={`${kind}-file`}>
        <FilePicker {...picker} label={label} hint={hint} accept=".json,application/json" primary={kind === 'manifest' && !f}
          onFiles={(list) => {
            requestResult();
            void open(list, kind);
          }}
          selection={f ? [f] : []}
          sample={!!f && f.text === (kind === 'manifest' ? ORC11_SAMPLE_INPUT.manifest : ORC11_SAMPLE_INPUT.runResults)}
          actions={
            kind === 'manifest' ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  requestResult();
                  trySample();
                }}
              >
                Try a sample
              </button>
            ) : undefined
          }
        />
        {f && (
          <button type="button" className="btn btn-subtle orc11-remove" onClick={() => remove(kind)}>
            Remove {FILE_LABEL[kind]}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="orc11" data-tool-id="ORC-11">
      <div className="button-row orc11-mode" role="group" aria-label="What to do">
        <button type="button" className="chip" aria-pressed={mode === 'analyze'} onClick={() => setMode('analyze')}>
          Analyze a build
        </button>
        <button
          type="button"
          className="chip"
          aria-pressed={mode === 'compare'}
          onClick={() => {
            setRequested(false);
            setMode('compare');
            setCompareOpened(true);
          }}
        >
          Compare two manifests
        </button>
      </div>
      {compareOpened && (
        <div className="orc11-pane" hidden={mode !== 'compare'}>
          <CompareUi analyzed={files.manifest} pair={pair} onLoaded={() => setPair(null)} />
        </div>
      )}
      <div className="orc11-pane" hidden={mode !== 'analyze'}>
        <section
          className={`tool-panel orc11-drop${dragging ? ' orc11-drop-active' : ''}`}
          aria-label="dbt artifacts"
          {...dropProps}
        >
          <h2 className="panel-title">dbt artifacts</h2>
          <p>
            <strong>Drop manifest.json and run_results.json here</strong>, or choose them below. dbt writes both to <span className="mono">target/</span>{' '}
            after <span className="mono">dbt build</span>, <span className="mono">run</span> or <span className="mono">test</span>.
          </p>
          <p>Choose or drop two manifests together to compare them. Check which is the baseline and use Swap if needed.</p>
          <div className="orc11-files">
            {fileRow('manifest', 'manifest.json', `Coverage and lineage. Up to ${MAX_MANIFEST_BYTES / MIB} MiB.`)}
            {fileRow('run-results', 'run_results.json (optional)', `Failures and timing. Up to ${MAX_RUN_RESULTS_BYTES / MIB} MiB.`)}
          </div>
          <div className="button-row">
            <button type="button" className="btn" onClick={clear}>
              Clear
            </button>
            {busy && (
              <button type="button" className="btn" onClick={cancel}>
                Cancel
              </button>
            )}
          </div>
          <ResultCue cue={cue} />
          <p className="toast-status" role="status" aria-live="polite" aria-busy={busy} data-field="status">
            {status}
          </p>
          <Diagnostics items={readErrors} alert />
        </section>

        {!result && !busy && <p className="muted-copy orc11-empty">Nothing is analyzed yet. Files are not stored.</p>}

        {result && !result.ok && (
          <section className="tool-panel" aria-label="Analysis errors">
            <Diagnostics items={result.diagnostics} alert />
          </section>
        )}

        {result?.ok && output && (
          <section ref={cue.resultRef} className="tool-panel result-panel orc11-results" aria-label="dbt analysis">
            <Diagnostics items={result.diagnostics} />
            <Summary out={output} />
            {output.run && <Problems run={output.run} hasLineage={hasLineage} onFocus={setFocus} />}
            {output.run && <Timing run={output.run} nodes={output.nodes} hasLineage={hasLineage} onFocus={setFocus} />}
            {output.coverage && <CoverageView cov={output.coverage} onFocus={setFocus} />}
            {output.nodes.length > 0 && (
              <Lineage nodes={output.nodes} run={output.run} focus={focus} setFocus={setFocus} typeFocus={setFocusState} direction={direction} setDirection={setDirection} depth={depth} setDepth={setDepth} />
            )}
          </section>
        )}
      </div>
    </div>
  );
}

export default Orc11ToolUi;
