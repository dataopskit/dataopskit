/**
 * ORC-11 manifest comparison (issue #70): what the dbt project declares in a current manifest.json
 * against an earlier one. Pure TypeScript with no DOM. It reports facts only: a removed and an added
 * column are two facts, never a guessed rename, and nothing in either file is run.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import {
  buildGraph,
  columnKey,
  distances,
  MAX_MANIFEST_BYTES,
  NOT_IN_LINEAGE,
  parseArtifact,
  readResources,
  typeRank,
  type ColumnInfo,
  type GraphNode,
  type Resource,
} from './logic.ts';

/** Both manifests together. Each is parsed into a compact summary before the next one is read. */
export const MAX_COMPARE_BYTES = MAX_MANIFEST_BYTES;
/** Downstream models listed by name for one resource. The count is always exact. */
export const MAX_DOWNSTREAM_LISTED = 100;
/** Resources visited while counting what is downstream, over every changed resource. Past this, counts are left out. */
export const MAX_DOWNSTREAM_VISITS = 50_000_000;
/** A lost description is quoted up to this many characters. */
export const MAX_QUOTE_CHARS = 300;

export type CompareSlot = 'baseline' | 'current';
export type CompareInput = Record<CompareSlot, string>;

/** A model, source, seed or other resource that isn't a test. */
export interface ResourceRef {
  id: string;
  /** The unique_id after its type and package, so versions of a model stay apart (dim_customers.v2). */
  name: string;
  type: string;
  package: string;
  path: string;
}

export interface ResourceChange extends ResourceRef {
  /** The other manifest lists it as disabled, so it was turned off or on, not deleted or created. */
  disabled: boolean;
}

export interface ColumnChange {
  resource: ResourceRef;
  column: string;
  dataType: string;
}

export interface TypeChange {
  resource: ResourceRef;
  column: string;
  before: string;
  after: string;
}

export interface TestChange {
  id: string;
  /** The generic test's name (not_null, unique, …), or the name of a singular or unit test. */
  test: string;
  kind: 'data' | 'unit';
  /** What it tests, or null when the manifest doesn't say. */
  resource: ResourceRef | null;
  column: string | null;
  /** The tested resource was itself removed (or added), so the test went (or came) with it. */
  withResource: boolean;
  /** The same test on the same column is on the other side with other arguments, so dbt gave it another ID. */
  otherArguments: boolean;
  disabled: boolean;
}

export interface LostDescription {
  resource: ResourceRef;
  /** null for the resource's own description. */
  column: string | null;
  before: string;
}

export interface DependencyChange {
  resource: ResourceRef;
  added: string[];
  removed: string[];
}

/** A resource that lost or changed something other resources may rely on. */
export interface AffectedResource {
  resource: ResourceRef;
  removed: boolean;
  removedColumns: number;
  changedTypes: number;
  removedTests: number;
  lostDescriptions: number;
  dependenciesChanged: boolean;
  /** Models in the current manifest downstream of it, nearest first. null when there were too many to count. */
  downstream: { models: number; exposures: number; names: string[] } | null;
}

export interface ManifestInfo {
  project: string;
  dbtVersion: string;
  generatedAt: string;
  version: number;
  resources: number;
  tests: number;
}

export interface CompareOutput {
  baseline: ManifestInfo;
  current: ManifestInfo;
  /** Resources compared: in both manifests. */
  inBoth: number;
  resources: { removed: ResourceChange[]; added: ResourceChange[] };
  columns: { removed: ColumnChange[]; added: ColumnChange[] };
  types: TypeChange[];
  tests: { removed: TestChange[]; added: TestChange[] };
  descriptions: LostDescription[];
  dependencies: DependencyChange[];
  affected: AffectedResource[];
  /** Distinct models in the current manifest downstream of any affected resource. */
  downstreamModels: number;
  /** True when nothing this comparison reads differs. */
  same: boolean;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const SLOT_LABEL: Record<CompareSlot, string> = { baseline: 'Baseline', current: 'Current' };

interface Summary {
  info: ManifestInfo;
  resources: Map<string, Resource>;
  disabled: Set<string>;
  graph: GraphNode[];
  /** unique_id to its place in `graph`. */
  index: Map<string, number>;
}

/** Keeps only what the comparison needs, so the parsed JSON can be freed before the other file is read. */
function summarize(text: string, slot: CompareSlot, diagnostics: Diagnostic[]): Summary | null {
  const own: Diagnostic[] = [];
  const parsed = parseArtifact(text, 'manifest');
  own.push(...parsed.diagnostics);
  const manifest = parsed.value;
  const resources = manifest ? readResources(manifest, own) : null;
  for (const d of own) {
    // Here only manifests are read, so the advice to choose the file as something else doesn't apply.
    const message = d.code === 'WRONG_ARTIFACT' ? d.message.replace(/(, not manifest\.json\.).*$/, '$1 Both files must be manifests.') : d.message;
    diagnostics.push({ ...d, message: `${SLOT_LABEL[slot]}: ${message}`, path: slot });
  }
  if (!manifest || !resources) return null;
  const meta = isObject(manifest.metadata) ? manifest.metadata : {};
  const graph = buildGraph(resources, []);
  return {
    info: {
      project: str(meta.project_name),
      dbtVersion: str(meta.dbt_version),
      generatedAt: str(meta.generated_at),
      version: parsed.version!,
      resources: graph.length,
      tests: resources.size - graph.length,
    },
    resources,
    disabled: new Set(isObject(manifest.disabled) ? Object.keys(manifest.disabled) : []),
    graph,
    index: new Map(graph.map((n, i) => [n.id, i])),
  };
}

const isTest = (r: Resource) => NOT_IN_LINEAGE.has(r.type);
const refOf = (r: Resource): ResourceRef => ({ id: r.id, name: r.id.split('.').slice(2).join('.') || r.name, type: r.type, package: r.package, path: r.path });
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const typeKey = (t: string) => t.toLowerCase().replace(/\s+/g, '');
const quote = (text: string) => (text.length > MAX_QUOTE_CHARS ? `${text.slice(0, MAX_QUOTE_CHARS)}…` : text);

/**
 * Matches the two column lists: by exact name first, then ignoring case and quotes among the rest, so
 * a project that declares both `ID` and `id` still sees one of them go.
 */
function matchColumns(before: readonly ColumnInfo[], after: readonly ColumnInfo[]) {
  const rest = new Map(after.map((c) => [c.name, c]));
  const both: [ColumnInfo, ColumnInfo][] = [];
  const unmatched: ColumnInfo[] = [];
  for (const c of before) {
    const same = rest.get(c.name);
    if (same) {
      both.push([c, same]);
      rest.delete(c.name);
    } else unmatched.push(c);
  }
  const byKey = new Map<string, ColumnInfo[]>();
  for (const c of rest.values()) byKey.set(columnKey(c.name), [...(byKey.get(columnKey(c.name)) ?? []), c]);
  const removed: ColumnInfo[] = [];
  for (const c of unmatched) {
    const match = byKey.get(columnKey(c.name))?.shift();
    if (match) {
      both.push([c, match]);
      rest.delete(match.name);
    } else removed.push(c);
  }
  return { both, removed, added: [...rest.values()] };
}

/** The resource a test is about: what it is attached to, else the first resource it reads. */
function testTarget(test: Resource, resources: ReadonlyMap<string, Resource>): Resource | null {
  const id = test.attachedTo && resources.has(test.attachedTo) ? test.attachedTo : test.parents.find((p) => resources.has(p));
  return id === undefined ? null : resources.get(id)!;
}

/** Tests in `from` that `to` doesn't have, by unique_id. */
function testsOnlyIn(from: Summary, to: Summary): TestChange[] {
  const changes: TestChange[] = [];
  for (const r of from.resources.values()) {
    if (!isTest(r) || to.resources.has(r.id)) continue;
    const target = testTarget(r, from.resources);
    changes.push({
      id: r.id,
      test: r.testName || r.name,
      kind: r.type === 'unit_test' ? 'unit' : 'data',
      resource: target ? refOf(target) : null,
      column: r.column,
      withResource: target !== null && !to.resources.has(target.id),
      otherArguments: false,
      disabled: to.disabled.has(r.id),
    });
  }
  return changes.sort((a, b) => order(a.resource?.name ?? '', b.resource?.name ?? '') || order(a.column ?? '', b.column ?? '') || order(a.test, b.test) || order(a.id, b.id));
}

/** Pairs a removed and an added test that differ only in their arguments: one each way, never more. */
function markOtherArguments(removed: TestChange[], added: TestChange[]) {
  const key = (t: TestChange) => JSON.stringify([t.kind, t.resource?.id, t.column === null ? null : columnKey(t.column), t.test]);
  const waiting = new Map<string, TestChange[]>();
  for (const t of added) if (t.resource) waiting.set(key(t), [...(waiting.get(key(t)) ?? []), t]);
  for (const t of removed) {
    const match = t.resource ? waiting.get(key(t))?.shift() : undefined;
    if (match) t.otherArguments = match.otherArguments = true;
  }
}

/** What can break something downstream comes before what can't: removals, then shape, then tests, then descriptions. */
const severity = (a: AffectedResource) => (a.removed ? 0 : a.removedColumns || a.changedTypes || a.dependenciesChanged ? 1 : a.removedTests ? 2 : 3);

const error = (code: string, message: string): Diagnostic => ({ level: 'error', code, message });
const warning = (code: string, message: string): Diagnostic => ({ level: 'warning', code, message });

/** Compares two manifests. `maxVisits` is for tests. */
export function compareManifests(input: CompareInput, maxVisits = MAX_DOWNSTREAM_VISITS): ToolResult<CompareOutput> {
  const missing = (['baseline', 'current'] as const).filter((slot) => !input[slot].trim());
  if (missing.length) {
    return { ok: false, diagnostics: missing.map((slot) => error('NO_INPUT', `Choose the ${slot} manifest.json.`)) };
  }
  if (input.baseline.length + input.current.length > MAX_COMPARE_BYTES) {
    return { ok: false, diagnostics: [error('COMBINED_TOO_LARGE', `The two manifests are larger than ${MAX_COMPARE_BYTES / 1024 / 1024} MiB together.`)] };
  }
  const diagnostics: Diagnostic[] = [];
  const baseline = summarize(input.baseline, 'baseline', diagnostics);
  const current = summarize(input.current, 'current', diagnostics);
  if (!baseline || !current) return { ok: false, diagnostics };

  if (baseline.info.project && current.info.project && baseline.info.project !== current.info.project) {
    diagnostics.push(
      warning('DIFFERENT_PROJECTS', `The manifests are from different projects (${baseline.info.project} and ${current.info.project}). dbt puts the project name in every ID, so almost everything shows as removed and added.`),
    );
  }
  const before = Date.parse(baseline.info.generatedAt);
  const after = Date.parse(current.info.generatedAt);
  if (before > after) {
    diagnostics.push(warning('BASELINE_IS_NEWER', 'The baseline was generated after the current manifest. If that is not what you meant, swap them.'));
  }

  const affected = new Map<string, AffectedResource>();
  const affect = (resource: ResourceRef): AffectedResource => {
    let a = affected.get(resource.id);
    if (!a) {
      a = { resource, removed: false, removedColumns: 0, changedTypes: 0, removedTests: 0, lostDescriptions: 0, dependenciesChanged: false, downstream: null };
      affected.set(resource.id, a);
    }
    return a;
  };

  const out: CompareOutput = {
    baseline: baseline.info,
    current: current.info,
    inBoth: 0,
    resources: { removed: [], added: [] },
    columns: { removed: [], added: [] },
    types: [],
    tests: { removed: testsOnlyIn(baseline, current), added: testsOnlyIn(current, baseline) },
    descriptions: [],
    dependencies: [],
    affected: [],
    downstreamModels: 0,
    same: false,
  };

  // Graph order: sources first, then seeds, snapshots and models, each by name.
  for (const node of baseline.graph) {
    const was = baseline.resources.get(node.id)!;
    const now = current.resources.get(node.id);
    if (!now) {
      out.resources.removed.push({ ...refOf(was), disabled: current.disabled.has(was.id) });
      affect(refOf(was)).removed = true;
      continue;
    }
    out.inBoth += 1;
    const ref = refOf(now);
    if (was.description && !now.description) {
      out.descriptions.push({ resource: ref, column: null, before: quote(was.description) });
      affect(ref).lostDescriptions += 1;
    }
    const columns = matchColumns(was.columns, now.columns);
    for (const c of columns.removed) {
      out.columns.removed.push({ resource: ref, column: c.name, dataType: c.dataType });
      affect(ref).removedColumns += 1;
    }
    for (const c of columns.added) out.columns.added.push({ resource: ref, column: c.name, dataType: c.dataType });
    for (const [b, a] of columns.both) {
      if (b.dataType && a.dataType && typeKey(b.dataType) !== typeKey(a.dataType)) {
        out.types.push({ resource: ref, column: a.name, before: b.dataType, after: a.dataType });
        affect(ref).changedTypes += 1;
      }
      if (b.description && !a.description) {
        out.descriptions.push({ resource: ref, column: a.name, before: quote(b.description) });
        affect(ref).lostDescriptions += 1;
      }
    }
    const removed = was.parents.filter((p) => !now.parents.includes(p)).sort(order);
    const added = now.parents.filter((p) => !was.parents.includes(p)).sort(order);
    if (removed.length || added.length) {
      out.dependencies.push({ resource: ref, added, removed });
      affect(ref).dependenciesChanged = true;
    }
  }
  for (const node of current.graph) {
    if (!baseline.resources.has(node.id)) {
      const r = current.resources.get(node.id)!;
      out.resources.added.push({ ...refOf(r), disabled: baseline.disabled.has(r.id) });
    }
  }
  markOtherArguments(out.tests.removed, out.tests.added);
  for (const t of out.tests.removed) {
    if (t.resource && !t.withResource && !t.otherArguments) affect(t.resource).removedTests += 1;
  }

  // Downstream: the current graph, or for a removed resource what read from it in the baseline and is still there.
  const downstreamModels = new Set<string>();
  let visits = 0;
  let uncounted = 0;
  const byImpact = [...affected.values()].sort((a, b) => severity(a) - severity(b) || typeRank(a.resource.type) - typeRank(b.resource.type) || order(a.resource.name, b.resource.name));
  for (const a of byImpact) {
    if (visits >= maxVisits) {
      uncounted += 1;
      continue;
    }
    const side = a.removed ? baseline : current;
    const start = side.index.get(a.resource.id);
    if (start === undefined) continue;
    const reached = distances(side.graph, start, 'down');
    visits += reached.size;
    const names: string[] = [];
    let models = 0;
    let exposures = 0;
    for (const [i, d] of reached) {
      const n = side.graph[i]!;
      if (d === 0 || !current.resources.has(n.id)) continue;
      if (n.type === 'exposure') exposures += 1;
      if (n.type !== 'model') continue;
      models += 1;
      downstreamModels.add(n.id);
      if (names.length < MAX_DOWNSTREAM_LISTED) names.push(refOf(side.resources.get(n.id)!).name);
    }
    a.downstream = { models, exposures, names };
  }
  if (uncounted) {
    diagnostics.push(
      warning('DOWNSTREAM_NOT_COUNTED', `So much changed that downstream models were counted for ${(byImpact.length - uncounted).toLocaleString('en-US')} of ${byImpact.length.toLocaleString('en-US')} changed resources. The total is at least the number shown.`),
    );
  }
  out.affected = byImpact.sort((a, b) => severity(a) - severity(b) || (b.downstream?.models ?? -1) - (a.downstream?.models ?? -1));
  out.downstreamModels = downstreamModels.size;
  out.same = ![out.resources, out.columns, out.tests].some((c) => c.removed.length || c.added.length) && !out.types.length && !out.descriptions.length && !out.dependencies.length;
  return { ok: true, diagnostics, output: out };
}
