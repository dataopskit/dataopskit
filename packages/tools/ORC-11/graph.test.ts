import { describe, expect, it } from 'vitest';
import { analyzeArtifacts, criticalSet, lineageGraph, MAX_GRAPH_NODES, statusTone, typeBadge, type GraphNode } from './logic.ts';
import { ORC11_SAMPLE_INPUT } from './tool.ts';

// #141: the capped lineage graph and its node decorations.
function graph(edges: [string, string][], extra: string[] = []): GraphNode[] {
  const ids = [...new Set([...edges.flat(), ...extra])];
  const nodes: GraphNode[] = ids.map((id) => ({ id, name: id, type: 'model', package: 'p', path: '', parents: [], children: [] }));
  const at = new Map(ids.map((id, i) => [id, i]));
  for (const [from, to] of edges) {
    nodes[at.get(to)!]!.parents.push(at.get(from)!);
    nodes[at.get(from)!]!.children.push(at.get(to)!);
  }
  return nodes;
}
const at = (nodes: GraphNode[], id: string) => nodes.findIndex((n) => n.id === id);
const ids = (g: ReturnType<typeof lineageGraph>) => g.nodes.map((n) => n.id);

describe('lineageGraph', () => {
  it('draws a diamond with every edge between drawn resources', () => {
    const nodes = graph([['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd'], ['d', 'e']]);
    const g = lineageGraph(nodes, at(nodes, 'd'), 'both', 3);
    expect(ids(g)).toEqual(['d', 'b', 'c', 'e', 'a']);
    expect(g.nodes.map((n) => [n.id, n.side, n.distance])).toContainEqual(['a', 'up', 2]);
    expect(g.edges).toHaveLength(5);
    expect(g.omitted).toBe(0);
  });

  it('respects direction and depth', () => {
    const nodes = graph([['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'e']]);
    expect(ids(lineageGraph(nodes, at(nodes, 'c'), 'up', 1))).toEqual(['c', 'b']);
    expect(ids(lineageGraph(nodes, at(nodes, 'c'), 'down', 2))).toEqual(['c', 'd', 'e']);
    expect(lineageGraph(nodes, at(nodes, 'c'), 'both', 1).edges).toEqual([{ from: 'b', to: 'c' }, { from: 'c', to: 'd' }]);
  });

  it('keeps a cycle: each resource once, on its nearer side, and the edge that closes it', () => {
    const nodes = graph([['a', 'b'], ['b', 'c'], ['c', 'a']]);
    const g = lineageGraph(nodes, at(nodes, 'a'), 'both', 5);
    expect(g.nodes).toEqual([
      { id: 'a', distance: 0, side: 'focus' },
      { id: 'b', distance: 1, side: 'down' },
      { id: 'c', distance: 1, side: 'up' },
    ]);
    // b is a's child (and, through c, its ancestor); c is its parent. Every edge of the loop is kept.
    expect(g.edges).toEqual(expect.arrayContaining([{ from: 'c', to: 'a' }, { from: 'a', to: 'b' }, { from: 'b', to: 'c' }]));
  });

  it(`caps the graph at ${MAX_GRAPH_NODES} resources, nearest first`, () => {
    const fan: [string, string][] = Array.from({ length: 80 }, (_, i) => ['hub', `leaf${String(i).padStart(2, '0')}`]);
    const nodes = graph([['root', 'hub'], ...fan]);
    const g = lineageGraph(nodes, at(nodes, 'hub'), 'both', 3);
    expect(g.nodes).toHaveLength(MAX_GRAPH_NODES);
    // root, hub and 80 leaves.
    expect(g.omitted).toBe(82 - MAX_GRAPH_NODES);
    expect(ids(g).slice(0, 2)).toEqual(['hub', 'root']);
    expect(g.edges.every((e) => ids(g).includes(e.from) && ids(g).includes(e.to))).toBe(true);
  });

  it('includes ephemeral models, which have no run result', () => {
    const { manifest, runResults } = ORC11_SAMPLE_INPUT;
    const r = analyzeArtifacts({ manifest, runResults }, { focus: '', direction: 'both', depth: 3 });
    if (!r.ok) throw new Error('sample');
    const { nodes, run } = r.output;
    const fct = nodes.findIndex((n) => n.name === 'fct_orders');
    const g = lineageGraph(nodes, fct, 'up', 1);
    const eph = g.nodes.find((n) => n.id.endsWith('int_order_totals'));
    expect(eph).toBeDefined();
    expect(run!.results[eph!.id]).toBeUndefined();
    expect(run!.results[nodes[fct]!.id]).toMatchObject({ category: 'ok', seconds: 248.66 });
    expect(Object.keys(run!.results).some((id) => id.startsWith('test.'))).toBe(false);
    const crit = criticalSet(run);
    expect(crit.ids.has(eph!.id)).toBe(true);
    expect(crit.edges.has(`${eph!.id}>${nodes[fct]!.id}`)).toBe(true);
  });
});

it('turns types into pills and statuses into tones', () => {
  expect(['source', 'model', 'seed', 'snapshot', 'exposure', 'semantic_model', 'custom_thing'].map(typeBadge)).toEqual(['src', 'mdl', 'seed', 'snap', 'exp', 'sem', 'cust']);
  expect((['error', 'fail', 'warn', 'skipped', 'ok', 'other', undefined] as const).map(statusTone)).toEqual(['err', 'err', 'warn', 'muted', 'ok', undefined, undefined]);
  expect(criticalSet(null)).toEqual({ ids: new Set(), edges: new Set() });
});
