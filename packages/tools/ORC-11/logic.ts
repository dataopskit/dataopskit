/**
 * ORC-11 dbt artifact analyzer (issue #112). Reads a dbt manifest.json and an optional
 * run_results.json as JSON text and reports failures, timing, test and documentation coverage, and
 * lineage. Pure TypeScript with no DOM. It never executes the SQL or Jinja the artifacts contain: it
 * only reads their declared fields.
 *
 * Artifact schemas: https://docs.getdbt.com/reference/artifacts/dbt-artifacts (see spec.md).
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
export const MAX_RUN_RESULTS_BYTES = 32 * 1024 * 1024;
/** Resources in the manifest: nodes, sources, exposures, metrics, semantic models, saved queries and unit tests. */
export const MAX_NODES = 50_000;
export const MAX_RESULTS = 100_000;
export const MAX_LINEAGE_DEPTH = 10;
export const DEFAULT_LINEAGE_DEPTH = 3;
/** Rows in one lineage tree. Past this the tree is cut and says so. */
export const MAX_LINEAGE_ENTRIES = 500;
export const MAX_MESSAGE_CHARS = 2_000;
export const SLOWEST_COUNT = 25;
export const SLOWEST_TESTS_COUNT = 10;

/** The schema versions dbt 1.8 to 2.0 write (docs: manifest-json, run-results-json). */
export const CURRENT_VERSION = { manifest: 12, 'run-results': 6 } as const;
/** The oldest versions read, with a warning: manifest v7 is dbt 1.3, run_results v4 is dbt 1.3. */
export const OLDEST_VERSION = { manifest: 7, 'run-results': 4 } as const;
/** Manifest version → the dbt versions that write it (docs: manifest-json). */
export const MANIFEST_DBT_VERSIONS: Readonly<Record<number, string>> = {
  7: '1.3',
  8: '1.4',
  9: '1.5',
  10: '1.6',
  11: '1.7',
  12: '1.8 to 2.0',
};

export type ArtifactKind = 'manifest' | 'run-results';

const ARTIFACT_NAMES: Readonly<Record<string, string>> = {
  manifest: 'manifest.json',
  'run-results': 'run_results.json',
  catalog: 'catalog.json',
  sources: 'sources.json',
  freshness: 'freshness.json',
  'semantic-manifest': 'semantic_manifest.json',
};

export interface Orc11Input {
  manifest: string;
  runResults: string;
}

export type LineageDirection = 'both' | 'up' | 'down';

export interface Orc11Options {
  /** unique_id of the resource whose lineage to report, or '' for none. */
  focus: string;
  direction: LineageDirection;
  depth: number;
}

export interface ColumnInfo {
  name: string;
  description: string;
  /** The declared data_type, or '' when the project declared none. */
  dataType: string;
  tags: string[];
}

/** A resource in the lineage graph: anything but tests and unit tests. */
export interface GraphNode {
  id: string;
  name: string;
  type: string;
  package: string;
  path: string;
  /** Indexes into Orc11Output.nodes. */
  parents: number[];
  children: number[];
}

export type StatusCategory = 'error' | 'fail' | 'warn' | 'skipped' | 'ok' | 'other';

export interface RunEntry {
  id: string;
  name: string;
  type: string;
  status: string;
  category: StatusCategory;
  seconds: number;
  compileSeconds: number | null;
  executeSeconds: number | null;
  message: string;
  failures: number | null;
  thread: string;
  /** For a test: the resource it tests, and its column. */
  attachedTo: string | null;
  column: string | null;
  /** For a skipped resource: the nearest upstream resource that errored or failed in this run. */
  cause: string | null;
  inManifest: boolean;
}

export interface TypeTiming {
  type: string;
  count: number;
  seconds: number;
}

export interface TimingSummary {
  /** Wall-clock time of the invocation (run_results elapsed_time). */
  elapsed: number | null;
  /** Sum of every result's execution_time. Threads run in parallel, so it can exceed elapsed. */
  total: number;
  threads: number;
  byType: TypeTiming[];
  models: { count: number; median: number; p90: number; max: number } | null;
  slowest: RunEntry[];
  slowestTests: RunEntry[];
  /** The dependency chain with the most execution time, models, seeds and snapshots only. Steps without a result (ephemeral models) have null seconds. */
  criticalPath: { steps: { id: string; seconds: number | null }[]; seconds: number } | null;
}

export interface RunSummary {
  command: string;
  generatedAt: string;
  invocationId: string;
  version: number;
  statusCounts: Record<string, number>;
  /** Errors, failures, warnings and skips, worst first. */
  problems: RunEntry[];
  /** Each resource's own result, tests left out, by unique_id: for the lineage graph's status borders (#141). */
  results: Record<string, { status: string; category: StatusCategory; seconds: number }>;
  timing: TimingSummary;
}

export interface ColumnCoverage {
  name: string;
  described: boolean;
  tests: number;
  description: string;
  /** The declared data_type, or ''. dbt fills it only when the project declares it (spec.md). */
  dataType: string;
  tags: string[];
  /** Generic test names (not_null, unique, …) or singular test names, sorted, without repeats. */
  testNames: string[];
  /** False for a column that only a test names, with no YAML entry. */
  declared: boolean;
}

export interface ModelCoverage {
  id: string;
  name: string;
  package: string;
  path: string;
  described: boolean;
  tests: number;
  unitTests: number;
  columns: ColumnCoverage[];
}

export interface Coverage {
  /** The root project whose models are counted, or '' when the manifest names none (every package is counted). */
  project: string;
  otherPackageModels: number;
  models: number;
  tested: number;
  described: number;
  columns: number;
  describedColumns: number;
  testedColumns: number;
  tests: number;
  unitTests: number;
  sources: { count: number; described: number; tested: number };
  rows: ModelCoverage[];
}

export interface ProjectInfo {
  name: string;
  dbtVersion: string;
  adapter: string;
  generatedAt: string;
  manifestVersion: number | null;
  runResultsVersion: number | null;
  /** Resource counts by resource_type. */
  counts: Record<string, number>;
}

export interface LineageEntry {
  /** Index into Orc11Output.nodes. */
  node: number;
  /** 1 for a direct parent or child. */
  depth: number;
  /** Already listed with its own lineage elsewhere in this tree. */
  repeat?: boolean;
  /** Leads back to a resource on its own path: a dependency cycle. */
  cycle?: boolean;
  /** At the depth limit: how many further parents or children are not shown. */
  more?: number;
}

export interface LineageTree {
  direction: 'up' | 'down';
  depth: number;
  /** Preorder: each entry's own lineage follows it, one level deeper. */
  entries: LineageEntry[];
  /** Distinct resources within the depth limit. */
  shown: number;
  /** Distinct resources reachable at any depth. */
  reachable: number;
  /** True when the tree reached MAX_LINEAGE_ENTRIES rows. */
  truncated: boolean;
}

export interface LineageView {
  focus: number;
  up: LineageTree | null;
  down: LineageTree | null;
}

export interface Orc11Output {
  project: ProjectInfo;
  /** Lineage resources (no tests), sorted by type then name. Empty without a manifest. */
  nodes: GraphNode[];
  run: RunSummary | null;
  coverage: Coverage | null;
  /** IDs of resources on or between dependency cycles. dbt refuses cycles, so this means an edited artifact. */
  cycle: string[];
  lineage: LineageView | null;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

const error = (code: string, message: string, path?: string): Diagnostic => ({ level: 'error', code, message, ...(path ? { path } : {}) });
const warning = (code: string, message: string, path?: string): Diagnostic => ({ level: 'warning', code, message, ...(path ? { path } : {}) });
const info = (code: string, message: string, path?: string): Diagnostic => ({ level: 'info', code, message, ...(path ? { path } : {}) });

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function listSome(items: readonly string[], max = 5): string {
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

/** Which dbt artifact a schema URL names, e.g. https://schemas.getdbt.com/dbt/manifest/v12.json. */
export function identifyArtifact(value: unknown): { kind: string; version: number; url: string } | null {
  if (!isObject(value) || !isObject(value.metadata)) return null;
  const url = str(value.metadata.dbt_schema_version);
  const m = /\/dbt\/([a-z][a-z_-]*)\/v(\d{1,4})\.json$/.exec(url);
  return m ? { kind: m[1]!, version: Number(m[2]), url } : null;
}

/**
 * Reads a lookup table by a key that came from a file. A plain BADGES[key] returns
 * Object.prototype members for keys such as "constructor" or "__proto__", which then render as a
 * function or crash (#179).
 */
function ownValue(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * Counts values that came from a file. No prototype, for the same reason as ownValue: with one,
 * "toString" would start from a function and "__proto__" would be lost.
 */
function tally(values: Iterable<string>): Record<string, number> {
  const counts = Object.create(null) as Record<string, number>;
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

const LABEL: Record<ArtifactKind, string> = { manifest: 'manifest.json', 'run-results': 'run_results.json' };
const PATH: Record<ArtifactKind, string> = { manifest: 'manifest', 'run-results': 'runResults' };

/** Parses one artifact and checks it is the expected kind at a version this tool reads. */
export function parseArtifact(text: string, expected: ArtifactKind): { value: Json | null; version: number | null; diagnostics: Diagnostic[] } {
  const label = LABEL[expected];
  const path = PATH[expected];
  const fail = (d: Diagnostic) => ({ value: null, version: null, diagnostics: [d] });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const detail = e instanceof Error ? e.message : 'unexpected content';
    return fail(error('MALFORMED_JSON', `The ${label} file is not valid JSON (${detail}). Choose the file dbt wrote in target/, unedited.`, path));
  }
  if (!isObject(parsed)) return fail(error('NOT_DBT_ARTIFACT', `The ${label} file is JSON but not a dbt artifact: it must be an object with a metadata section.`, path));
  const id = identifyArtifact(parsed);
  if (!id) {
    return fail(error('NOT_DBT_ARTIFACT', `The ${label} file has no metadata.dbt_schema_version, so it is not a dbt artifact.`, path));
  }
  if (id.kind !== expected) {
    const actual = ownValue(ARTIFACT_NAMES, id.kind) ?? `${id.kind} artifact`;
    const hint = id.kind === 'manifest' || id.kind === 'run-results' ? ` Choose it as ${ARTIFACT_NAMES[id.kind]} instead.` : ` This tool reads manifest.json and run_results.json.`;
    return fail(error('WRONG_ARTIFACT', `This is a dbt ${actual} (v${id.version}), not ${label}.${hint}`, path));
  }
  const current = CURRENT_VERSION[expected];
  const oldest = OLDEST_VERSION[expected];
  const diagnostics: Diagnostic[] = [];
  if (id.version < oldest) {
    const dbt = expected === 'manifest' ? ` (written by dbt older than ${MANIFEST_DBT_VERSIONS[oldest]})` : '';
    return fail(error('UNSUPPORTED_SCHEMA', `${label} v${id.version}${dbt} is not supported. This tool reads v${oldest} to v${current}; regenerate the artifacts with a current dbt version.`, path));
  }
  if (id.version < current) {
    const dbt = expected === 'manifest' && MANIFEST_DBT_VERSIONS[id.version] ? ` (dbt ${MANIFEST_DBT_VERSIONS[id.version]})` : '';
    diagnostics.push(warning('OLDER_SCHEMA', `${label} v${id.version}${dbt} is older than v${current}, which current dbt writes. It is read with the v${current} field names; anything renamed since is missing.`, path));
  } else if (id.version > current) {
    diagnostics.push(warning('NEWER_SCHEMA', `${label} v${id.version} is newer than v${current}, the latest this tool knows. Fields that changed may be missing from the report.`, path));
  }
  if (expected === 'manifest' && !isObject(parsed.nodes)) {
    return fail(error('MISSING_NODES', 'The manifest has no nodes object, so there is nothing to analyze.', path));
  }
  if (expected === 'run-results' && !Array.isArray(parsed.results)) {
    return fail(error('MISSING_RESULTS', 'The run results have no results list, so there is nothing to analyze.', path));
  }
  return { value: parsed, version: id.version, diagnostics };
}

export interface Resource {
  id: string;
  name: string;
  type: string;
  package: string;
  path: string;
  description: string;
  columns: ColumnInfo[];
  parents: string[];
  /** For a test. */
  attachedTo: string | null;
  column: string | null;
  /** For a test: the generic test's name (test_metadata.name), else the test's own name. */
  testName: string;
}

const MANIFEST_SECTIONS = ['nodes', 'sources', 'exposures', 'metrics', 'semantic_models', 'saved_queries', 'unit_tests'] as const;
export const NOT_IN_LINEAGE = new Set(['test', 'unit_test']);
const TIMED_IN_PATH = new Set(['model', 'seed', 'snapshot']);

function displayName(entry: Json, id: string): string {
  const name = str(entry.name) || id.split('.').pop() || id;
  if (str(entry.resource_type) === 'source' && str(entry.source_name)) return `${str(entry.source_name)}.${name}`;
  return name;
}

function readColumns(v: unknown): ColumnInfo[] {
  if (!isObject(v)) return [];
  return Object.entries(v).map(([key, c]) => ({
    name: isObject(c) ? str(c.name) || key : key,
    description: isObject(c) ? str(c.description).trim() : '',
    dataType: isObject(c) ? str(c.data_type).trim() : '',
    tags: isObject(c) ? strings(c.tags) : [],
  }));
}

/** Every resource the manifest lists, by unique_id, or null (with a diagnostic) when there are too many. */
export function readResources(manifest: Json, diagnostics: Diagnostic[]): Map<string, Resource> | null {
  let total = 0;
  for (const section of MANIFEST_SECTIONS) {
    const s = manifest[section];
    if (isObject(s)) total += Object.keys(s).length;
  }
  if (total > MAX_NODES) {
    diagnostics.push(error('TOO_MANY_NODES', `The manifest has ${plural(total, 'resource')}; this tool reads up to ${MAX_NODES.toLocaleString('en-US')}.`, 'manifest'));
    return null;
  }
  const resources = new Map<string, Resource>();
  let skipped = 0;
  for (const section of MANIFEST_SECTIONS) {
    const s = manifest[section];
    if (!isObject(s)) continue;
    for (const [id, entry] of Object.entries(s)) {
      if (!isObject(entry)) {
        skipped += 1;
        continue;
      }
      const type = str(entry.resource_type) || (section === 'nodes' ? 'node' : section.replace(/s$/, ''));
      const dependsOn = isObject(entry.depends_on) ? strings(entry.depends_on.nodes) : [];
      const testKwargs = isObject(entry.test_metadata) && isObject(entry.test_metadata.kwargs) ? entry.test_metadata.kwargs : {};
      resources.set(id, {
        id,
        name: displayName(entry, id),
        type,
        package: str(entry.package_name),
        path: str(entry.original_file_path) || str(entry.path),
        description: str(entry.description).trim(),
        columns: readColumns(entry.columns),
        parents: [...new Set(dependsOn)],
        attachedTo: type === 'test' ? str(entry.attached_node) || null : null,
        column: type === 'test' ? str(entry.column_name) || str(testKwargs.column_name) || null : null,
        testName: type === 'test' ? (isObject(entry.test_metadata) && str(entry.test_metadata.name)) || str(entry.name) : '',
      });
    }
  }
  if (skipped) diagnostics.push(warning('SKIPPED_ENTRIES', `${plural(skipped, 'manifest entry', 'manifest entries')} were not objects and were skipped.`, 'manifest'));
  return resources;
}

const TYPE_ORDER = ['source', 'seed', 'snapshot', 'model', 'analysis', 'exposure', 'semantic_model', 'metric', 'saved_query'];
export const typeRank = (t: string) => {
  const i = TYPE_ORDER.indexOf(t);
  return i === -1 ? TYPE_ORDER.length : i;
};
const byName = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function buildGraph(resources: Map<string, Resource>, diagnostics: Diagnostic[]): GraphNode[] {
  const list = [...resources.values()]
    .filter((r) => !NOT_IN_LINEAGE.has(r.type))
    .sort((a, b) => typeRank(a.type) - typeRank(b.type) || byName(a, b));
  const index = new Map(list.map((r, i) => [r.id, i]));
  const nodes: GraphNode[] = list.map((r) => ({ id: r.id, name: r.name, type: r.type, package: r.package, path: r.path, parents: [], children: [] }));
  const unknown = new Set<string>();
  list.forEach((r, i) => {
    for (const p of r.parents) {
      const j = index.get(p);
      if (j === undefined) {
        if (!resources.has(p)) unknown.add(p);
        continue;
      }
      nodes[i]!.parents.push(j);
      nodes[j]!.children.push(i);
    }
  });
  const byNodeName = (a: number, b: number) => byName(nodes[a]!, nodes[b]!);
  for (const n of nodes) {
    n.parents.sort(byNodeName);
    n.children.sort(byNodeName);
  }
  if (unknown.size) {
    diagnostics.push(
      info('UNKNOWN_PARENTS', `${plural(unknown.size, 'dependency', 'dependencies')} are not in the manifest (disabled or from another project), so lineage stops there: ${listSome([...unknown])}.`, 'manifest'),
    );
  }
  return nodes;
}

/** Topological order by Kahn's algorithm; the rest are on or downstream of a cycle. */
function topoOrder(nodes: GraphNode[]): { order: number[]; cyclic: number[] } {
  const indegree = nodes.map((n) => n.parents.length);
  const queue: number[] = [];
  indegree.forEach((d, i) => d === 0 && queue.push(i));
  const order: number[] = [];
  for (let q = 0; q < queue.length; q += 1) {
    const i = queue[q]!;
    order.push(i);
    for (const c of nodes[i]!.children) if (--indegree[c]! === 0) queue.push(c);
  }
  if (order.length === nodes.length) return { order, cyclic: [] };
  // Peel the nodes that only hang below a cycle: keep those that reach back into the remainder.
  const rest = new Set(nodes.map((_, i) => i).filter((i) => indegree[i]! > 0));
  const outdegree = new Map([...rest].map((i) => [i, nodes[i]!.children.filter((c) => rest.has(c)).length]));
  const leaves = [...rest].filter((i) => outdegree.get(i) === 0);
  while (leaves.length) {
    const i = leaves.pop()!;
    rest.delete(i);
    for (const p of nodes[i]!.parents) {
      if (!rest.has(p)) continue;
      const d = outdegree.get(p)! - 1;
      outdegree.set(p, d);
      if (d === 0) leaves.push(p);
    }
  }
  return { order, cyclic: [...rest].sort((a, b) => a - b) };
}

/** Shortest distance from `start` along parents (up) or children (down), any depth. */
export function distances(nodes: GraphNode[], start: number, direction: 'up' | 'down'): Map<number, number> {
  const dist = new Map<number, number>([[start, 0]]);
  const queue = [start];
  for (let q = 0; q < queue.length; q += 1) {
    const i = queue[q]!;
    const next = direction === 'up' ? nodes[i]!.parents : nodes[i]!.children;
    for (const n of next) {
      if (dist.has(n)) continue;
      dist.set(n, dist.get(i)! + 1);
      queue.push(n);
    }
  }
  return dist;
}

/**
 * The upstream or downstream tree of one resource, bounded by depth. Each resource's own lineage is
 * listed once, at its shortest distance; later mentions are marked `repeat`, and a link back to a
 * resource on the current path is marked `cycle` and not followed.
 */
export function lineageTree(nodes: GraphNode[], focus: number, direction: 'up' | 'down', depth: number): LineageTree {
  const maxDepth = Math.min(Math.max(1, Math.trunc(depth) || 1), MAX_LINEAGE_DEPTH);
  const dist = distances(nodes, focus, direction);
  const next = (i: number) => (direction === 'up' ? nodes[i]!.parents : nodes[i]!.children);
  const entries: LineageEntry[] = [];
  const expanded = new Set<number>([focus]);
  const path = new Set<number>([focus]);
  let truncated = false;
  const visit = (i: number, d: number) => {
    for (const n of next(i)) {
      if (entries.length >= MAX_LINEAGE_ENTRIES) {
        truncated = true;
        return;
      }
      if (path.has(n)) {
        entries.push({ node: n, depth: d, cycle: true });
        continue;
      }
      if (expanded.has(n) || dist.get(n) !== d) {
        entries.push({ node: n, depth: d, repeat: true });
        continue;
      }
      expanded.add(n);
      if (d >= maxDepth) {
        const more = next(n).length;
        entries.push(more ? { node: n, depth: d, more } : { node: n, depth: d });
        continue;
      }
      entries.push({ node: n, depth: d });
      path.add(n);
      visit(n, d + 1);
      path.delete(n);
      if (truncated) return;
    }
  };
  visit(focus, 1);
  let shown = 0;
  for (const d of dist.values()) if (d > 0 && d <= maxDepth) shown += 1;
  return { direction, depth: maxDepth, entries, shown, reachable: dist.size - 1, truncated };
}

/** At most this many names go in the lineage box's suggestion list. */
export const MAX_SUGGESTIONS = 100;

/**
 * Names for the lineage box's suggestion list (#5): resources whose unique_id or name contains
 * the typed text, ignoring case, in graph order, capped at `limit`. A manifest can hold 50,000
 * resources, and a datalist with every one of them is slow to build and to search.
 */
export function lineageSuggestions(nodes: readonly GraphNode[], text: string, limit = MAX_SUGGESTIONS): { matches: GraphNode[]; more: boolean } {
  const q = text.trim().toLowerCase();
  const matches: GraphNode[] = [];
  for (const node of nodes) {
    if (q && !node.id.toLowerCase().includes(q) && !node.name.toLowerCase().includes(q)) continue;
    if (matches.length === limit) return { matches, more: true };
    matches.push(node);
  }
  return { matches, more: false };
}

export function lineageView(nodes: GraphNode[], focusId: string, direction: LineageDirection, depth: number): LineageView | null {
  const focus = nodes.findIndex((n) => n.id === focusId);
  if (focus === -1) return null;
  return {
    focus,
    up: direction === 'down' ? null : lineageTree(nodes, focus, 'up', depth),
    down: direction === 'up' ? null : lineageTree(nodes, focus, 'down', depth),
  };
}

function categorize(status: string): StatusCategory {
  switch (status.toLowerCase()) {
    case 'error':
    case 'runtime error':
      return 'error';
    case 'fail':
      return 'fail';
    case 'warn':
    case 'partial success':
      return 'warn';
    case 'skipped':
      return 'skipped';
    case 'success':
    case 'pass':
    case 'no-op':
      return 'ok';
    default:
      return 'other';
  }
}

const CATEGORY_RANK: Record<StatusCategory, number> = { error: 0, fail: 1, warn: 2, skipped: 3, other: 4, ok: 5 };

function stepSeconds(timing: unknown, name: string): number | null {
  if (!Array.isArray(timing)) return null;
  const step = timing.find((t) => isObject(t) && t.name === name);
  if (!isObject(step)) return null;
  const start = Date.parse(str(step.started_at));
  const end = Date.parse(str(step.completed_at));
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : null;
}

function capMessage(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * For each resource, the nearest upstream resource in `failed` (#5): one breadth-first pass down
 * from every failure gives each resource its distance to the nearest one, then a resource's cause
 * is that of its first parent (in depends_on order) one step closer. Linear in resources and
 * edges, where a search per skipped resource was O(skipped × ancestors). The search starts at
 * the resource's parents, so it does not name the resource itself.
 */
export function nearestFailedAncestor(resources: ReadonlyMap<string, { readonly parents: readonly string[] }>, failed: ReadonlySet<string>): (id: string) => string | null {
  const children = new Map<string, string[]>();
  for (const [id, r] of resources) {
    for (const p of r.parents) {
      const list = children.get(p);
      if (list) list.push(id);
      else children.set(p, [id]);
    }
  }
  const distance = new Map<string, number>();
  const queue: string[] = [];
  for (const id of failed) {
    distance.set(id, 0);
    queue.push(id);
  }
  for (let q = 0; q < queue.length; q += 1) {
    const id = queue[q]!;
    const d = distance.get(id)! + 1;
    for (const c of children.get(id) ?? []) {
      if (distance.has(c)) continue;
      distance.set(c, d);
      queue.push(c);
    }
  }
  const memo = new Map<string, string>();
  /** The first parent with the smallest distance, or null when no parent leads to a failure. */
  const step = (id: string): string | null => {
    let best: string | null = null;
    let bestDistance = Infinity;
    for (const p of resources.get(id)?.parents ?? []) {
      const d = distance.get(p);
      if (d !== undefined && d < bestDistance) {
        best = p;
        bestDistance = d;
      }
    }
    return best;
  };
  return (id) => {
    // Walk down the distances (each step is one closer, so it ends) without recursion: chains can be long.
    const path: string[] = [];
    let at = step(id);
    while (at !== null && !failed.has(at) && !memo.has(at)) {
      path.push(at);
      at = step(at);
    }
    if (at === null) return null;
    const cause = failed.has(at) ? at : memo.get(at)!;
    for (const p of path) memo.set(p, cause);
    return cause;
  };
}

function readRun(
  runResults: Json,
  version: number,
  resources: Map<string, Resource> | null,
  graph: GraphNode[],
  order: number[],
  diagnostics: Diagnostic[],
): RunSummary | null {
  const raw = runResults.results as unknown[];
  if (raw.length > MAX_RESULTS) {
    diagnostics.push(error('TOO_MANY_RESULTS', `The run results have ${plural(raw.length, 'result')}; this tool reads up to ${MAX_RESULTS.toLocaleString('en-US')}.`, 'runResults'));
    return null;
  }
  const entries: RunEntry[] = [];
  const missing: string[] = [];
  const unknownStatuses = new Set<string>();
  let malformed = 0;
  for (const r of raw) {
    if (!isObject(r) || !str(r.unique_id)) {
      malformed += 1;
      continue;
    }
    const id = str(r.unique_id);
    const resource = resources?.get(id) ?? null;
    if (resources && !resource) missing.push(id);
    const status = str(r.status) || 'unknown';
    const category = categorize(status);
    if (category === 'other') unknownStatuses.add(status);
    entries.push({
      id,
      name: resource?.name ?? (id.split('.').slice(2).join('.') || id),
      type: resource?.type ?? (id.split('.')[0] || 'unknown'),
      status,
      category,
      seconds: num(r.execution_time) ?? 0,
      compileSeconds: stepSeconds(r.timing, 'compile'),
      executeSeconds: stepSeconds(r.timing, 'execute'),
      message: capMessage(str(r.message)),
      failures: num(r.failures),
      thread: str(r.thread_id),
      attachedTo: resource?.attachedTo ?? (resource?.type === 'test' ? resource.parents[0] ?? null : null),
      column: resource?.column ?? null,
      cause: null,
      inManifest: Boolean(resource),
    });
  }
  if (malformed) diagnostics.push(warning('SKIPPED_RESULTS', `${plural(malformed, 'result')} had no unique_id and were skipped.`, 'runResults'));
  if (missing.length) {
    diagnostics.push(
      warning('RESULTS_NOT_IN_MANIFEST', `${plural(missing.length, 'result')} name resources that are not in the manifest, so they are shown by ID: ${listSome(missing)}. Use the manifest from the same dbt invocation.`, 'runResults'),
    );
  }
  if (unknownStatuses.size) diagnostics.push(info('UNKNOWN_STATUS', `Statuses this tool does not classify are listed as they are: ${listSome([...unknownStatuses])}.`, 'runResults'));

  // A skipped resource's cause: the nearest upstream resource that errored or failed in this run.
  const failed = new Set(entries.filter((e) => e.category === 'error' || e.category === 'fail').map((e) => e.id));
  if (resources && failed.size && entries.some((e) => e.category === 'skipped')) {
    const causeOf = nearestFailedAncestor(resources, failed);
    for (const e of entries) if (e.category === 'skipped') e.cause = causeOf(e.id);
  }

  const statusCounts = tally(entries.map((e) => e.status));
  const problems = entries
    .filter((e) => e.category !== 'ok')
    .sort((a, b) => CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] || byName(a, b));

  // Timing
  const timed = entries.filter((e) => e.category !== 'skipped');
  const byTypeMap = new Map<string, TypeTiming>();
  for (const e of timed) {
    const t = byTypeMap.get(e.type) ?? { type: e.type, count: 0, seconds: 0 };
    t.count += 1;
    t.seconds += e.seconds;
    byTypeMap.set(e.type, t);
  }
  const modelSeconds = timed.filter((e) => e.type === 'model').map((e) => e.seconds).sort((a, b) => a - b);
  const slowestFirst = (a: RunEntry, b: RunEntry) => b.seconds - a.seconds || byName(a, b);
  const isTest = (e: RunEntry) => e.type === 'test' || e.type === 'unit_test';

  // Critical path: the longest chain by execution time through models, seeds and snapshots.
  let criticalPath: TimingSummary['criticalPath'] = null;
  if (graph.length && order.length) {
    const secondsById = new Map<string, number>();
    for (const e of timed) if (TIMED_IN_PATH.has(e.type)) secondsById.set(e.id, Math.max(secondsById.get(e.id) ?? 0, e.seconds));
    const best = new Array<number>(graph.length).fill(0);
    const via = new Array<number>(graph.length).fill(-1);
    let end = -1;
    for (const i of order) {
      const own = secondsById.get(graph[i]!.id) ?? 0;
      let from = -1;
      let upstream = 0;
      for (const p of graph[i]!.parents) {
        if (best[p]! > upstream) {
          upstream = best[p]!;
          from = p;
        }
      }
      best[i] = upstream + own;
      via[i] = from;
      if (own > 0 && (end === -1 || best[i]! > best[end]!)) end = i;
    }
    if (end !== -1) {
      const steps: { id: string; seconds: number | null }[] = [];
      for (let i = end; i !== -1; i = via[i]!) steps.unshift({ id: graph[i]!.id, seconds: secondsById.get(graph[i]!.id) ?? null });
      criticalPath = { steps, seconds: best[end]! };
    }
  }

  const meta = isObject(runResults.metadata) ? runResults.metadata : {};
  const args = isObject(runResults.args) ? runResults.args : {};
  return {
    command: str(args.which),
    generatedAt: str(meta.generated_at),
    invocationId: str(meta.invocation_id),
    version,
    statusCounts,
    problems,
    results: Object.fromEntries(entries.filter((e) => !isTest(e)).map((e) => [e.id, { status: e.status, category: e.category, seconds: e.seconds }])),
    timing: {
      elapsed: num(runResults.elapsed_time),
      total: timed.reduce((s, e) => s + e.seconds, 0),
      threads: new Set(timed.map((e) => e.thread).filter(Boolean)).size,
      byType: [...byTypeMap.values()].sort((a, b) => b.seconds - a.seconds || (a.type < b.type ? -1 : 1)),
      models: modelSeconds.length
        ? { count: modelSeconds.length, median: quantile(modelSeconds, 0.5), p90: quantile(modelSeconds, 0.9), max: modelSeconds[modelSeconds.length - 1]! }
        : null,
      slowest: timed.filter((e) => !isTest(e)).sort(slowestFirst).slice(0, SLOWEST_COUNT),
      slowestTests: timed.filter(isTest).sort(slowestFirst).slice(0, SLOWEST_TESTS_COUNT),
      criticalPath,
    },
  };
}

/** A column name without quotes or case, as coverage and the comparison match it. */
export const columnKey = (name: string) => name.trim().replace(/^["`[]|["`\]]$/g, '').toLowerCase();

function readCoverage(resources: Map<string, Resource>, project: string): Coverage {
  const inScope = (r: Resource) => !project || r.package === project;
  const models = new Map<string, ModelCoverage>();
  const columnMaps = new Map<string, Map<string, ColumnCoverage>>();
  let otherPackageModels = 0;
  for (const r of resources.values()) {
    if (r.type !== 'model') continue;
    if (!inScope(r)) {
      otherPackageModels += 1;
      continue;
    }
    const columns = new Map<string, ColumnCoverage>();
    for (const c of r.columns) {
      columns.set(columnKey(c.name), {
        name: c.name,
        described: Boolean(c.description),
        tests: 0,
        description: c.description,
        dataType: c.dataType,
        tags: c.tags,
        testNames: [],
        declared: true,
      });
    }
    columnMaps.set(r.id, columns);
    models.set(r.id, { id: r.id, name: r.name, package: r.package, path: r.path, described: Boolean(r.description), tests: 0, unitTests: 0, columns: [] });
  }
  const sourceTests = new Map<string, number>();
  let tests = 0;
  let unitTests = 0;
  for (const r of resources.values()) {
    if (r.type === 'test') {
      const target = r.attachedTo && resources.has(r.attachedTo) ? r.attachedTo : r.parents.find((p) => resources.has(p)) ?? null;
      if (!target) continue;
      const model = models.get(target);
      if (model) {
        tests += 1;
        model.tests += 1;
        if (r.column) {
          const columns = columnMaps.get(target)!;
          const key = columnKey(r.column);
          const c = columns.get(key) ?? { name: r.column, described: false, tests: 0, description: '', dataType: '', tags: [], testNames: [], declared: false };
          c.tests += 1;
          if (r.testName && !c.testNames.includes(r.testName)) c.testNames.push(r.testName);
          columns.set(key, c);
        }
      } else if (resources.get(target)?.type === 'source') {
        sourceTests.set(target, (sourceTests.get(target) ?? 0) + 1);
      }
    } else if (r.type === 'unit_test') {
      for (const p of r.parents) {
        const model = models.get(p);
        if (model) {
          model.unitTests += 1;
          unitTests += 1;
        }
      }
    }
  }
  const rows = [...models.values()].sort(byName);
  let columns = 0;
  let describedColumns = 0;
  let testedColumns = 0;
  for (const m of rows) {
    m.columns = [...columnMaps.get(m.id)!.values()];
    for (const c of m.columns) {
      c.testNames.sort();
      columns += 1;
      if (c.described) describedColumns += 1;
      if (c.tests) testedColumns += 1;
    }
  }
  const sources = [...resources.values()].filter((r) => r.type === 'source' && inScope(r));
  return {
    project,
    otherPackageModels,
    models: rows.length,
    tested: rows.filter((m) => m.tests > 0).length,
    described: rows.filter((m) => m.described).length,
    columns,
    describedColumns,
    testedColumns,
    tests,
    unitTests,
    sources: { count: sources.length, described: sources.filter((s) => s.description).length, tested: sources.filter((s) => sourceTests.has(s.id)).length },
    rows,
  };
}

/** Analyzes the artifacts. Either may be empty, but not both. */
export function analyzeArtifacts(input: Orc11Input, options: Orc11Options): ToolResult<Orc11Output> {
  const diagnostics: Diagnostic[] = [];
  const manifestText = input.manifest.trim();
  const runText = input.runResults.trim();
  if (!manifestText && !runText) {
    return { ok: false, diagnostics: [error('NO_INPUT', 'Choose a manifest.json, a run_results.json, or both.')] };
  }

  let manifest: Json | null = null;
  let manifestVersion: number | null = null;
  if (manifestText) {
    const parsed = parseArtifact(manifestText, 'manifest');
    diagnostics.push(...parsed.diagnostics);
    manifest = parsed.value;
    manifestVersion = parsed.version;
  }
  let runResults: Json | null = null;
  let runVersion: number | null = null;
  if (runText) {
    const parsed = parseArtifact(runText, 'run-results');
    diagnostics.push(...parsed.diagnostics);
    runResults = parsed.value;
    runVersion = parsed.version;
  }
  if (diagnostics.some((d) => d.level === 'error')) return { ok: false, diagnostics };

  const resources = manifest ? readResources(manifest, diagnostics) : null;
  if (manifest && !resources) return { ok: false, diagnostics };

  const meta = isObject(manifest?.metadata) ? manifest.metadata : isObject(runResults?.metadata) ? runResults.metadata : {};
  const projectName = str(meta.project_name);
  const counts = tally([...(resources?.values() ?? [])].map((r) => r.type));
  if (resources && resources.size === 0) {
    diagnostics.push(warning('NO_NODES', 'The manifest has no models, tests, sources or other resources. Run dbt parse in a project with models, then choose target/manifest.json.', 'manifest'));
  }

  const nodes = resources ? buildGraph(resources, diagnostics) : [];
  const { order, cyclic } = topoOrder(nodes);
  const cycle = cyclic.map((i) => nodes[i]!.id);
  if (cycle.length) {
    diagnostics.push(
      warning('CYCLE', `${plural(cycle.length, 'resource is', 'resources are')} on a dependency cycle: ${listSome(cyclic.map((i) => nodes[i]!.name))}. dbt refuses cycles, so this manifest was probably edited. Lineage marks the loop; the critical path leaves these out.`, 'manifest'),
    );
  }

  if (manifest && runResults) {
    const a = str(isObject(manifest.metadata) ? manifest.metadata.invocation_id : '');
    const b = str(isObject(runResults.metadata) ? runResults.metadata.invocation_id : '');
    if (a && b && a !== b) {
      diagnostics.push(info('DIFFERENT_INVOCATIONS', 'The two files come from different dbt invocations. Results are matched by unique_id; check that the project did not change in between.'));
    }
  }
  const run = runResults ? readRun(runResults, runVersion!, resources, nodes, order, diagnostics) : null;
  if (runResults && !run) return { ok: false, diagnostics };
  if (!manifest) diagnostics.push(info('NO_MANIFEST', 'Without manifest.json, results are listed by ID, and coverage and lineage are not available.'));

  let lineage: LineageView | null = null;
  if (options.focus) {
    lineage = lineageView(nodes, options.focus, options.direction, options.depth);
    if (!lineage) diagnostics.push(warning('FOCUS_NOT_FOUND', `No source, model, exposure or other resource has the ID ${options.focus}. Tests have no lineage of their own.`));
  }

  return {
    ok: true,
    diagnostics,
    output: {
      project: {
        name: projectName,
        dbtVersion: str(meta.dbt_version),
        adapter: str(meta.adapter_type),
        generatedAt: str(meta.generated_at),
        manifestVersion,
        runResultsVersion: runVersion,
        counts,
      },
      nodes,
      run,
      coverage: resources ? readCoverage(resources, projectName) : null,
      cycle,
      lineage,
    },
  };
}

/** The dbt artifact a file's text names in its schema URL ("manifest", "catalog"), or null. */
export function artifactNameOf(text: string): string | null {
  const named = (part: string) => /"dbt_schema_version"\s*:\s*"[^"]*\/dbt\/([a-z][a-z_-]*)\/v\d+\.json"/.exec(part)?.[1] ?? null;
  // dbt writes metadata first, so the head is enough for its own files. One reformatted with sorted
  // keys has it further on. Only in JSON: a static docs page holds a whole manifest too.
  return named(text.slice(0, 4096)) ?? (/^\s*\{/.test(text) ? named(text) : null);
}

/** Whether a name from artifactNameOf is one this tool reads. */
export const isArtifactKind = (name: string | null): name is ArtifactKind => name === 'manifest' || name === 'run-results';

/** Which artifact this tool reads a file holds, from its text, for routing it to the right input. */
export function artifactKindOf(text: string): ArtifactKind | null {
  const name = artifactNameOf(text);
  return isArtifactKind(name) ? name : null;
}

/** A file the user chose, before it gets a slot. */
export interface PickedFile {
  /** As shown to the user, so different for each file. */
  name: string;
  /** From artifactNameOf. */
  artifact: string | null;
  /** Nothing in it but white space. */
  empty: boolean;
  /** Why it can't be used: too large, or unreadable. */
  problem?: Diagnostic;
}

export interface ArtifactRoute {
  /** For each slot to fill, the index of its file. */
  slots: Partial<Record<ArtifactKind, number>>;
  /** The files are two manifests and nothing else: the first is the baseline. */
  compare: boolean;
  /** One entry for each file that was not used, saying why. */
  left: Diagnostic[];
}

/**
 * Gives files chosen together their slots (`slot` is the input they came from, if any). The first
 * of a kind is used. A file never replaces another one without saying so, and an empty or unknown
 * one never takes a slot from a file that can be read.
 */
export function routeArtifacts(files: readonly PickedFile[], slot: ArtifactKind | null): ArtifactRoute {
  const usable = (f: PickedFile) => !f.problem && !f.empty;
  if (files.length === 2 && files.every((f) => usable(f) && f.artifact === 'manifest')) return { slots: {}, compare: true, left: [] };
  const slots: ArtifactRoute['slots'] = {};
  const left: { file: PickedFile; code: string; why: string }[] = [];
  files.forEach((file, i) => {
    const leave = (code: string, why: string) => void left.push({ file, code, why });
    if (!usable(file)) {
      leave('EMPTY_FILE', 'it is empty. Run dbt again, then choose the new file.');
    } else if (isArtifactKind(file.artifact)) {
      const first = slots[file.artifact];
      if (first === undefined) slots[file.artifact] = i;
      else {
        const hint = file.artifact === 'manifest' ? ' To compare two manifests, choose only those two.' : '';
        leave('SECOND_FILE', `only one ${LABEL[file.artifact]} is read at a time, and ${files[first]!.name} came first.${hint}`);
      }
    } else if (files.length === 1) {
      // The analysis says exactly what is wrong with it.
      slots[slot ?? 'manifest'] = i;
    } else if (file.artifact) {
      leave('NOT_USED', `it is a dbt ${ownValue(ARTIFACT_NAMES, file.artifact) ?? `${file.artifact} artifact`}, which this tool does not read.`);
    } else {
      leave('NOT_USED', 'it is not a dbt manifest.json or run_results.json.');
    }
  });
  const report = Object.keys(slots).length ? warning : error;
  return { slots, compare: false, left: left.map(({ file, code, why }) => file.problem ?? report(code, `${file.name} was not used: ${why}`)) };
}

/** Seconds for people: "0.42 s", "4 min 08 s", "1 h 02 min". */
export function formatSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '–';
  if (seconds < 60) return `${seconds.toFixed(2)} s`;
  const s = Math.round(seconds);
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
}

export function percent(part: number, whole: number): string {
  if (!whole) return '–';
  return `${Math.round((part / whole) * 100)}%`;
}

/** A resource's own result in the run. An ID such as "constructor" is not one unless the run has it. */
export function resultOf(run: RunSummary | null, id: string): RunSummary['results'][string] | undefined {
  return run && Object.hasOwn(run.results, id) ? run.results[id] : undefined;
}

// ---------------------------------------------------------------------------
// Lineage graph (#141): the focused resource with its upstream and downstream, for the DAG view.

/** The graph draws at most this many resources; the Tree view lists them all. */
export const MAX_GRAPH_NODES = 60;

export interface LineageGraph {
  /** The focus first, then the others by distance, then in output order (type, then name). */
  nodes: { id: string; distance: number; side: 'focus' | 'up' | 'down' }[];
  /** Parent → child edges between drawn resources. A cycle shows as edges that loop back. */
  edges: { from: string; to: string }[];
  /** Resources within the depth that the cap left out. */
  omitted: number;
}

/**
 * The focus and every resource within `depth` levels up and/or down, capped at MAX_GRAPH_NODES by
 * distance. Edges join any two drawn resources, so diamonds and cross-links show as they are.
 */
export function lineageGraph(nodes: GraphNode[], focus: number, direction: LineageDirection, depth: number, cap = MAX_GRAPH_NODES): LineageGraph {
  const maxDepth = Math.min(Math.max(1, Math.trunc(depth) || 1), MAX_LINEAGE_DEPTH);
  const seen = new Map<number, { distance: number; side: 'focus' | 'up' | 'down' }>([[focus, { distance: 0, side: 'focus' }]]);
  for (const side of ['up', 'down'] as const) {
    if (direction !== 'both' && direction !== side) continue;
    for (const [i, d] of distances(nodes, focus, side)) {
      if (d === 0 || d > maxDepth) continue;
      const had = seen.get(i);
      // On a cycle a resource is both upstream and downstream: keep the nearer side.
      if (!had || d < had.distance) seen.set(i, { distance: d, side });
    }
  }
  const ranked = [...seen].sort((a, b) => a[1].distance - b[1].distance || a[0] - b[0]);
  const kept = ranked.slice(0, Math.max(1, cap));
  const drawn = new Set(kept.map(([i]) => i));
  const edges: LineageGraph['edges'] = [];
  for (const [i] of kept) for (const p of nodes[i]!.parents) if (drawn.has(p)) edges.push({ from: nodes[p]!.id, to: nodes[i]!.id });
  return { nodes: kept.map(([i, v]) => ({ id: nodes[i]!.id, ...v })), edges, omitted: ranked.length - kept.length };
}

const BADGES: Readonly<Record<string, string>> = { source: 'src', model: 'mdl', seed: 'seed', snapshot: 'snap', exposure: 'exp', analysis: 'anl', metric: 'met', semantic_model: 'sem', saved_query: 'sq' };

/** A resource type as a pill of 4 characters at most. */
export function typeBadge(type: string): string {
  return ownValue(BADGES, type) ?? type.slice(0, 4);
}

/** A run status as a node border: errors and failures red, warnings amber, skips grey, success green. */
export function statusTone(category: StatusCategory | undefined): 'ok' | 'warn' | 'err' | 'muted' | undefined {
  switch (category) {
    case 'error':
    case 'fail':
      return 'err';
    case 'warn':
      return 'warn';
    case 'skipped':
      return 'muted';
    case 'ok':
      return 'ok';
    default:
      return undefined;
  }
}

/** The ids on the critical path, and the edges between consecutive steps. */
export function criticalSet(run: RunSummary | null): { ids: Set<string>; edges: Set<string> } {
  const steps = run?.timing.criticalPath?.steps ?? [];
  const edges = new Set<string>();
  for (let k = 1; k < steps.length; k += 1) edges.add(`${steps[k - 1]!.id}>${steps[k]!.id}`);
  return { ids: new Set(steps.map((s) => s.id)), edges };
}

// ---------------------------------------------------------------------------
// Data dictionary (#14): one row per documented or tested column, from the coverage rows.

export const DICTIONARY_COLUMNS = ['model', 'column', 'type', 'description', 'tests', 'tags'] as const;

/**
 * Rows of the data dictionary, in the coverage table's order (models by name, columns as declared).
 * Tests and tags are comma-separated. A model with no columns gets one row with only its name, so it
 * still shows up as something to document. Every cell is a string; an undeclared type is ''.
 */
export function dictionaryRows(cov: Coverage): string[][] {
  return cov.rows.flatMap((m) =>
    m.columns.length === 0
      ? [[m.name, '', '', '', '', '']]
      : m.columns.map((c) => [m.name, c.name, c.dataType, c.description, c.testNames.join(', '), c.tags.join(', ')]),
  );
}

/** RFC 4180 CSV: a field is quoted when it holds a comma, a quote or a line break. Values are never changed (no formula escaping), as in the other exports. */
export function dictionaryCsv(rows: readonly (readonly string[])[]): string {
  const field = (v: string) => (v === '' ? '' : /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  return [DICTIONARY_COLUMNS.join(','), ...rows.map((r) => r.map(field).join(','))].join('\n') + '\n';
}

/**
 * A GitHub-flavored Markdown table of every row. HTML is written as entities, pipes, backslashes and
 * emphasis characters are escaped, and line breaks become <br>, so a description can't break the
 * table or inject markup.
 */
export function dictionaryMarkdown(rows: readonly (readonly string[])[]): string {
  const cell = (v: string) =>
    v
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replace(/[\\|*_`]/g, (c) => `\\${c}`)
      .replace(/\r\n|\r|\n/g, '<br>');
  const line = (cells: readonly string[]) => `| ${cells.map((c) => cell(c) || ' ').join(' | ')} |`;
  return [line(DICTIONARY_COLUMNS), line(DICTIONARY_COLUMNS.map(() => '---')), ...rows.map(line)].join('\n') + '\n';
}
