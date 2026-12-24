/** ORC-11 visuals (#141): the lineage graph, the slowest-resources chart and the coverage strips. */
import { useId, useMemo, useState } from 'react';
import { BarChart, DagGraph, ProportionStrip, svgFileName, useFrameWidth, type BarDatum, type DagNode } from '@dataopskit/charts';
import { criticalSet, formatSeconds, lineageGraph, MAX_GRAPH_NODES, resultOf, statusTone, typeBadge, type GraphNode, type LineageDirection, type RunEntry, type RunSummary } from './logic.ts';

const n = (v: number) => v.toLocaleString('en-US');

/** The lineage as a DAG: the focus, its upstream to the left and its downstream to the right. */
export function LineageGraphView({
  nodes,
  focus,
  direction,
  depth,
  run,
  onFocus,
}: {
  nodes: GraphNode[];
  /** Index into nodes. */
  focus: number;
  direction: LineageDirection;
  depth: number;
  run: RunSummary | null;
  onFocus: (id: string) => void;
}) {
  const critId = useId();
  const crit = useMemo(() => criticalSet(run), [run]);
  const [showCritical, setShowCritical] = useState(false);
  const g = useMemo(() => lineageGraph(nodes, focus, direction, depth), [nodes, focus, direction, depth]);
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const focusId = nodes[focus]!.id;
  const critical = showCritical && crit.ids.size > 0;
  const dagNodes: DagNode[] = g.nodes.map(({ id }) => {
    const node = byId.get(id)!;
    const result = resultOf(run, id);
    return {
      id,
      label: node.name,
      badge: typeBadge(node.type),
      status: statusTone(result?.category),
      highlight: id === focusId || (critical && crit.ids.has(id)),
    };
  });
  const edges = g.edges.map((e) => ({ ...e, highlight: critical && crit.edges.has(`${e.from}>${e.to}`) }));
  const readout = (id: string) => {
    const node = byId.get(id)!;
    const result = resultOf(run, id);
    const parts = [id === focusId ? `${node.name} (focus)` : node.name, node.type];
    if (result) parts.push(result.status, formatSeconds(result.seconds));
    else if (run) parts.push('no result in this run');
    if (crit.ids.has(id)) parts.push('on the critical path');
    return `${parts.join(' · ')}. ${node.id}${id === focusId ? '' : '. Press Enter to focus it.'}`;
  };
  return (
    <div className="orc11-graph">
      {crit.ids.size > 0 && (
        <label className="checkbox-row checkbox-small" htmlFor={critId}>
          <input id={critId} type="checkbox" checked={showCritical} onChange={(e) => setShowCritical(e.target.checked)} />
          Highlight the critical path
        </label>
      )}
      {g.omitted > 0 && (
        <p className="field-hint" data-field="graphCap">
          The graph shows the nearest {n(MAX_GRAPH_NODES)} of {n(g.nodes.length + g.omitted)} resources. Switch to Tree to see them all.
        </p>
      )}
      <DagGraph
        title={`Lineage of ${nodes[focus]!.name}: ${n(g.nodes.length)} ${g.nodes.length === 1 ? 'resource' : 'resources'}`}
        desc="Upstream resources are to the left, downstream to the right. Select one to focus it."
        grid
        download={svgFileName(`${nodes[focus]!.name}-lineage`)}
        nodes={dagNodes}
        edges={edges}
        options={{ labelMax: 15 }}
        readout={readout}
        onActivate={(id) => id !== focusId && onFocus(id)}
      />
    </div>
  );
}

/** At most this many resources in the timing chart. */
export const TIMING_BARS = 15;

/** The slowest models, seeds and snapshots, split into compile and execute time. */
export function SlowestChart({ slowest, run, hasLineage, onFocus }: { slowest: RunEntry[]; run: RunSummary; hasLineage: (id: string) => boolean; onFocus: (id: string) => void }) {
  const crit = criticalSet(run);
  // Follow the frame, so a phone draws at its own width and the labels stay legible (#180).
  const [frameRef, width] = useFrameWidth(600, 240);
  const top = slowest.slice(0, TIMING_BARS);
  const byId = new Map(top.map((e) => [e.id, e]));
  const split = top.some((e) => e.compileSeconds !== null || e.executeSeconds !== null);
  const data: BarDatum[] = top.map((e) => {
    const label = `${crit.ids.has(e.id) ? '◆ ' : ''}${e.name}`;
    return split && (e.compileSeconds !== null || e.executeSeconds !== null)
      ? { key: e.id, label, parts: [{ key: 'compile', value: e.compileSeconds ?? 0 }, { key: 'execute', value: e.executeSeconds ?? 0 }] }
      : { key: e.id, label, value: e.seconds };
  });
  const readout = ({ key }: { key: string }) => {
    const e = byId.get(key)!;
    const steps = e.compileSeconds !== null || e.executeSeconds !== null
      ? ` (compile ${e.compileSeconds === null ? '–' : formatSeconds(e.compileSeconds)}, execute ${e.executeSeconds === null ? '–' : formatSeconds(e.executeSeconds)})`
      : '';
    return `${e.name}: ${formatSeconds(e.seconds)}${steps}${crit.ids.has(e.id) ? ', on the critical path' : ''}${hasLineage(e.id) ? '. Press Enter to see its lineage.' : ''}`;
  };
  return (
    <div className="orc11-timing-chart">
      <BarChart
        title={`The ${n(top.length)} slowest models, seeds and snapshots, in seconds`}
        grid
        orientation="horizontal"
        data={data}
        partLabels={split ? ['Compile', 'Execute'] : undefined}
        frameRef={frameRef}
        width={width}
        height={top.length * 22 + 40}
        readout={readout}
        onActivate={(id) => hasLineage(id) && onFocus(id)}
      />
      {top.some((e) => crit.ids.has(e.id)) && <p className="field-hint">◆ marks a resource on the critical path.</p>}
    </div>
  );
}

/** A thin strip under a coverage figure: covered against not covered. */
export function CoverageStrip({ label, covered, total, what }: { label: string; covered: number; total: number; what: string }) {
  if (total === 0) return null;
  return (
    <ProportionStrip
      title={`${label}: ${n(covered)} of ${n(total)} ${what}`}
      className="orc11-coverage-strip"
      segments={[
        { key: 'yes', label: 'Covered', value: covered },
        { key: 'no', label: 'Not covered', value: total - covered },
      ]}
      width={200}
      height={8}
      format={(v) => `${n(v)} ${what}`}
    />
  );
}
