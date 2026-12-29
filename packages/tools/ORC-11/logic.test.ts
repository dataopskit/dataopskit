import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectFile, executeTool, SNIFF_BYTES } from '@dataopskit/core';
import {
  analyzeArtifacts,
  artifactKindOf,
  artifactNameOf,
  formatSeconds,
  identifyArtifact,
  lineageSuggestions,
  lineageTree,
  lineageView,
  MAX_SUGGESTIONS,
  nearestFailedAncestor,
  MAX_LINEAGE_ENTRIES,
  MAX_MESSAGE_CHARS,
  MAX_NODES,
  parseArtifact,
  percent,
  type GraphNode,
  type LineageTree,
  type Orc11Options,
  type Orc11Output,
  type PickedFile,
  typeBadge,
  DICTIONARY_COLUMNS,
  dictionaryCsv,
  dictionaryMarkdown,
  dictionaryRows,
  resultOf,
  routeArtifacts,
} from './logic.ts';
import { ORC11_DETECTS, ORC11_SAMPLE_INPUT, orc11Tool } from './tool.ts';

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');
const MANIFEST = ORC11_SAMPLE_INPUT.manifest;
const RUN = ORC11_SAMPLE_INPUT.runResults;
const P = 'lakeside_analytics';
const NO_FOCUS: Orc11Options = { focus: '', direction: 'both', depth: 3 };

function analyze(manifest: string, runResults = '', options: Orc11Options = NO_FOCUS): { output: Orc11Output; codes: string[] } {
  const r = analyzeArtifacts({ manifest, runResults }, options);
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return { output: r.output, codes: r.diagnostics.map((d) => d.code) };
}
function failure(manifest: string, runResults = ''): string[] {
  const r = analyzeArtifacts({ manifest, runResults }, NO_FOCUS);
  expect(r.ok).toBe(false);
  return r.diagnostics.map((d) => d.code);
}

const sample = analyze(MANIFEST, RUN);
const names = (out: Orc11Output, tree: LineageTree | null) =>
  tree!.entries.map((e) => `${'  '.repeat(e.depth - 1)}${out.nodes[e.node]!.name}${e.repeat ? ' (repeat)' : ''}${e.cycle ? ' (cycle)' : ''}${e.more ? ` (+${e.more})` : ''}`);

/** A manifest built in the test, for shapes the fixtures don't cover. */
function manifestOf(nodes: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json', project_name: 'p' }, nodes, ...extra });
}
const model = (name: string, deps: string[] = [], extra: Record<string, unknown> = {}) => ({
  name,
  resource_type: 'model',
  package_name: 'p',
  depends_on: { nodes: deps },
  ...extra,
});

describe('fixtures', () => {
  it('are what make-fixtures.mjs writes', () => {
    const before = ['sample/manifest.json', 'sample/run_results.json', 'edge/cycle.json', 'edge/malformed.json'].map(fixture);
    execFileSync(process.execPath, [new URL('./fixtures/make-fixtures.mjs', import.meta.url).pathname]);
    const after = ['sample/manifest.json', 'sample/run_results.json', 'edge/cycle.json', 'edge/malformed.json'].map(fixture);
    expect(after).toEqual(before);
  });
});

describe('artifact checks', () => {
  it('identifies dbt artifacts by their schema URL', () => {
    expect(identifyArtifact(JSON.parse(MANIFEST))).toEqual({ kind: 'manifest', version: 12, url: 'https://schemas.getdbt.com/dbt/manifest/v12.json' });
    expect(identifyArtifact(JSON.parse(RUN))).toMatchObject({ kind: 'run-results', version: 6 });
    expect(identifyArtifact({ metadata: { dbt_schema_version: 'v12' } })).toBeNull();
    expect(identifyArtifact([])).toBeNull();
    expect(artifactKindOf(MANIFEST)).toBe('manifest');
    expect(artifactKindOf(RUN)).toBe('run-results');
    expect(artifactKindOf(fixture('edge/catalog.json'))).toBeNull();
  });

  it('finds the schema anywhere in a reformatted artifact, but not in a page or text that quotes one', () => {
    const sorted = JSON.stringify({ child_map: { x: 'y'.repeat(20_000) }, metadata: JSON.parse(RUN).metadata, results: [] });
    expect(artifactNameOf(sorted)).toBe('run-results');
    expect(artifactKindOf(sorted)).toBe('run-results');
    expect(artifactNameOf(fixture('edge/catalog.json'))).toBe('catalog');
    expect(artifactNameOf(`<html>${' '.repeat(5_000)}<script>const m = ${MANIFEST}</script>`)).toBeNull();
    expect(artifactNameOf(JSON.stringify({ note: `${' '.repeat(5_000)}${MANIFEST}` }))).toBeNull();
    expect(artifactNameOf('')).toBeNull();
  });

  it('reads the current versions without a diagnostic', () => {
    expect(parseArtifact(MANIFEST, 'manifest')).toMatchObject({ version: 12, diagnostics: [] });
    expect(parseArtifact(RUN, 'run-results')).toMatchObject({ version: 6, diagnostics: [] });
    expect(sample.codes).toEqual([]);
  });

  it('refuses malformed JSON, with the parser position', () => {
    const r = analyzeArtifacts({ manifest: fixture('edge/malformed.json'), runResults: '' }, NO_FOCUS);
    expect(r.ok).toBe(false);
    expect(r.diagnostics).toMatchObject([{ level: 'error', code: 'MALFORMED_JSON', path: 'manifest' }]);
    expect(r.diagnostics[0]!.message).toMatch(/^The manifest.json file is not valid JSON \(.+\)/);
  });

  it('names the wrong artifact, and says where a swapped one goes', () => {
    const r = analyzeArtifacts({ manifest: fixture('edge/catalog.json'), runResults: '' }, NO_FOCUS);
    expect(r.diagnostics[0]).toMatchObject({ code: 'WRONG_ARTIFACT', message: expect.stringContaining('dbt catalog.json (v1), not manifest.json') });
    const swapped = analyzeArtifacts({ manifest: RUN, runResults: MANIFEST }, NO_FOCUS);
    expect(swapped.ok).toBe(false);
    expect(swapped.diagnostics.map((d) => d.message)).toEqual([
      'This is a dbt run_results.json (v6), not manifest.json. Choose it as run_results.json instead.',
      'This is a dbt manifest.json (v12), not run_results.json. Choose it as manifest.json instead.',
    ]);
    expect(failure(JSON.stringify({ nodes: {} }))).toEqual(['NOT_DBT_ARTIFACT']);
    expect(failure('[1, 2]')).toEqual(['NOT_DBT_ARTIFACT']);
    expect(failure('', '"text"')).toEqual(['NOT_DBT_ARTIFACT']);
  });

  it('refuses a schema older than v7, and warns for older or newer supported ones', () => {
    const r = analyzeArtifacts({ manifest: fixture('edge/manifest-v5.json'), runResults: '' }, NO_FOCUS);
    expect(r.diagnostics).toMatchObject([{ code: 'UNSUPPORTED_SCHEMA', message: expect.stringContaining('manifest.json v5 (written by dbt older than 1.3) is not supported') }]);
    const v11 = MANIFEST.replace('/manifest/v12.json', '/manifest/v11.json');
    expect(analyze(v11).codes).toEqual(['OLDER_SCHEMA']);
    expect(analyzeArtifacts({ manifest: v11, runResults: '' }, NO_FOCUS).diagnostics[0]!.message).toContain('v11 (dbt 1.7)');
    expect(analyze(MANIFEST.replace('/manifest/v12.json', '/manifest/v13.json')).codes).toEqual(['NEWER_SCHEMA']);
    expect(failure('', RUN.replace('/run-results/v6.json', '/run-results/v3.json'))).toEqual(['UNSUPPORTED_SCHEMA']);
    expect(analyze('', RUN.replace('/run-results/v6.json', '/run-results/v5.json')).codes).toEqual(['OLDER_SCHEMA', 'NO_MANIFEST']);
  });

  it('needs nodes in a manifest and results in run results', () => {
    expect(failure(JSON.stringify({ metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json' } }))).toEqual(['MISSING_NODES']);
    expect(failure('', JSON.stringify({ metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/run-results/v6.json' }, results: {} }))).toEqual(['MISSING_RESULTS']);
  });

  it('needs at least one file', () => {
    expect(failure('  ', '')).toEqual(['NO_INPUT']);
  });

  it('reports an empty project, with empty sections', () => {
    const { output, codes } = analyze(fixture('edge/empty-nodes.json'));
    expect(codes).toEqual(['NO_NODES']);
    expect(output.nodes).toEqual([]);
    expect(output.coverage).toMatchObject({ project: 'edge_case', models: 0, tested: 0, rows: [] });
    expect(output.run).toBeNull();
  });

  it('caps the number of resources', () => {
    const nodes: Record<string, unknown> = {};
    for (let i = 0; i <= MAX_NODES; i += 1) nodes[`model.p.m${i}`] = 0;
    expect(failure(manifestOf(nodes))).toEqual(['TOO_MANY_NODES']);
  });

  it('skips entries that are not objects, and reads hostile keys as plain data', () => {
    const { output, codes } = analyze(
      // JSON.parse makes "__proto__" an own key, as it does for a real artifact.
      manifestOf({ 'model.p.a': 'oops', ...JSON.parse(`{"__proto__": ${JSON.stringify(model('proto'))}}`), 'model.p.constructor': model('constructor', ['__proto__', 'model.p.toString']) }),
    );
    expect(codes).toEqual(['SKIPPED_ENTRIES', 'UNKNOWN_PARENTS']);
    expect(output.nodes.map((n) => n.name)).toEqual(['constructor', 'proto']);
    expect(output.nodes[0]!.parents).toEqual([1]);
  });

  it('runs through the tool contract, which validates options', async () => {
    const r = await executeTool(orc11Tool, ORC11_SAMPLE_INPUT, orc11Tool.sample.options);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.output.lineage?.up?.shown).toBe(9);
    const bad = await executeTool(orc11Tool, ORC11_SAMPLE_INPUT, { ...NO_FOCUS, depth: 11 });
    expect(bad).toMatchObject({ ok: false, diagnostics: [{ code: 'INVALID_OPTIONS' }] });
    expect(orc11Tool.shareInput).toBe('never');
  });
});

describe('keys from the file never reach Object.prototype (#179)', () => {
  it('badges prototype member names as plain text', () => {
    expect(typeBadge('model')).toBe('mdl');
    for (const type of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      const badge = typeBadge(type);
      expect(typeof badge).toBe('string');
      expect(badge).toBe(type.slice(0, 4));
    }
  });

  it('names an artifact kind such as constructor without printing a function', () => {
    const text = JSON.stringify({ metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/constructor/v1.json' } });
    const parsed = parseArtifact(text, 'manifest');
    const message = parsed.diagnostics.map((d) => d.message).join(' ');
    expect(message).toContain('constructor artifact');
    expect(message).not.toMatch(/function|native code/);
  });
});

describe('routing files chosen together', () => {
  const file = (name: string, artifact: string | null = null, extra: Partial<PickedFile> = {}): PickedFile => ({ name, artifact, empty: false, ...extra });
  const manifest = file('manifest.json', 'manifest');
  const results = file('run_results.json', 'run-results');
  const empty = file('empty.json', null, { empty: true });
  const route = (files: PickedFile[], slot: 'manifest' | 'run-results' | null = null) => {
    const r = routeArtifacts(files, slot);
    return { ...r, left: r.left.map((d) => `${d.level} ${d.code}: ${d.message}`) };
  };

  it('fills each slot by content, in either order', () => {
    expect(route([manifest, results])).toEqual({ slots: { manifest: 0, 'run-results': 1 }, compare: false, left: [] });
    expect(route([results, manifest], 'manifest')).toEqual({ slots: { manifest: 1, 'run-results': 0 }, compare: false, left: [] });
    expect(route([results], 'manifest')).toEqual({ slots: { 'run-results': 0 }, compare: false, left: [] });
  });

  it('compares two manifests chosen on their own', () => {
    expect(route([manifest, file('b.json', 'manifest')])).toEqual({ slots: {}, compare: true, left: [] });
  });

  it('uses the first of two run results and names both', () => {
    expect(route([file('mon.json', 'run-results'), file('tue.json', 'run-results')])).toEqual({
      slots: { 'run-results': 0 },
      compare: false,
      left: ['warning SECOND_FILE: tue.json was not used: only one run_results.json is read at a time, and mon.json came first.'],
    });
  });

  it('never gives an empty file a slot, in either order or alone', () => {
    const left = (level: string) => [`${level} EMPTY_FILE: empty.json was not used: it is empty. Run dbt again, then choose the new file.`];
    expect(route([manifest, empty])).toEqual({ slots: { manifest: 0 }, compare: false, left: left('warning') });
    expect(route([empty, manifest])).toEqual({ slots: { manifest: 1 }, compare: false, left: left('warning') });
    expect(route([empty], 'run-results')).toEqual({ slots: {}, compare: false, left: left('error') });
  });

  it('picks the two it reads out of a whole target folder, and says why the rest were left', () => {
    const r = route([file('catalog.json', 'catalog'), file('graph_summary.json'), manifest, file('old.json', 'manifest'), results, file('constructor.json', 'constructor')]);
    expect(r.slots).toEqual({ manifest: 2, 'run-results': 4 });
    expect(r.left).toEqual([
      'warning NOT_USED: catalog.json was not used: it is a dbt catalog.json, which this tool does not read.',
      'warning NOT_USED: graph_summary.json was not used: it is not a dbt manifest.json or run_results.json.',
      'warning SECOND_FILE: old.json was not used: only one manifest.json is read at a time, and manifest.json came first. To compare two manifests, choose only those two.',
      'warning NOT_USED: constructor.json was not used: it is a dbt constructor artifact, which this tool does not read.',
    ]);
  });

  it('sends one unknown file to the slot it was chosen for, where the analysis says what is wrong', () => {
    expect(route([file('notes.json')])).toEqual({ slots: { manifest: 0 }, compare: false, left: [] });
    expect(route([file('notes.json')], 'run-results')).toEqual({ slots: { 'run-results': 0 }, compare: false, left: [] });
  });

  it('keeps a file that could not be read out of the slots, with its own message', () => {
    const problem = { level: 'error', code: 'FILE_TOO_LARGE', message: 'big.json is too large.' } as const;
    const big = file('big.json', 'manifest', { problem });
    expect(route([big, manifest])).toEqual({ slots: { manifest: 1 }, compare: false, left: ['error FILE_TOO_LARGE: big.json is too large.'] });
    expect(route([big, file('notes.json')])).toMatchObject({ slots: {}, compare: false });
  });
});

describe('failures and warnings', () => {
  const run = sample.output.run!;

  it('counts every status', () => {
    expect(run.statusCounts).toEqual({ success: 9, pass: 11, fail: 1, warn: 1, error: 1, skipped: 3 });
    expect(run).toMatchObject({ command: 'build', version: 6, generatedAt: '2026-11-30T06:12:41.508312Z' });
  });

  it('lists errors, then failures, warnings and skips, with messages and causes', () => {
    expect(run.problems.map((p) => [p.status, p.name])).toEqual([
      ['error', 'int_customer_lifetime'],
      ['fail', 'accepted_values_stg_shop__orders_status'],
      ['warn', 'unique_stg_payments__charges_charge_id'],
      ['skipped', 'dim_customers'],
      ['skipped', 'not_null_dim_customers_customer_id'],
      ['skipped', 'unique_dim_customers_customer_id'],
    ]);
    const [err, fail, warn, skipped, skippedTest] = run.problems;
    expect(err!.message).toContain('division by zero');
    expect(fail).toMatchObject({ failures: 3, attachedTo: `model.${P}.stg_shop__orders`, column: 'status', message: 'Got 3 results, configured to fail if != 0' });
    expect(warn).toMatchObject({ category: 'warn', failures: 2, column: 'charge_id' });
    expect(skipped!.cause).toBe(`model.${P}.int_customer_lifetime`);
    expect(skippedTest!.cause).toBe(`model.${P}.int_customer_lifetime`);
  });

  it('works from run results alone, by ID', () => {
    const { output, codes } = analyze('', RUN);
    expect(codes).toEqual(['NO_MANIFEST']);
    expect(output.coverage).toBeNull();
    expect(output.nodes).toEqual([]);
    expect(output.run!.problems[0]).toMatchObject({ name: 'int_customer_lifetime', type: 'model', inManifest: false, cause: null });
    expect(output.run!.timing.criticalPath).toBeNull();
    expect(output.project.dbtVersion).toBe('1.10.4');
  });

  it('flags results missing from the manifest, other invocations and unknown statuses', () => {
    const run = JSON.parse(RUN);
    run.metadata.invocation_id = 'another';
    run.results.push({ unique_id: 'model.other.ghost', status: 'exploded', execution_time: 1 }, { status: 'pass' }, 7);
    const { output, codes } = analyze(MANIFEST, JSON.stringify(run));
    expect(codes).toEqual(['DIFFERENT_INVOCATIONS', 'SKIPPED_RESULTS', 'RESULTS_NOT_IN_MANIFEST', 'UNKNOWN_STATUS']);
    expect(output.run!.problems.find((p) => p.id === 'model.other.ghost')).toMatchObject({ category: 'other', name: 'ghost', inManifest: false });
  });

  it('counts statuses named after object members as they are, in the page and after the worker sends them', () => {
    const run = JSON.parse(RUN);
    const odd = ['toString', '__proto__', '__proto__', 'constructor'];
    run.results = odd.map((status, i) => ({ unique_id: `model.p.m${i}`, status, execution_time: 1 }));
    const { statusCounts } = analyze('', JSON.stringify(run)).output.run!;
    for (const counts of [statusCounts, structuredClone(statusCounts)]) {
      expect(Object.entries(counts)).toEqual([['toString', 1], ['__proto__', 2], ['constructor', 1]]);
    }
  });

  it('finds no result for a resource named after an object member', () => {
    const run = structuredClone(analyze('', RUN).output.run!);
    for (const id of ['constructor', 'toString', '__proto__']) expect(resultOf(run, id), id).toBeUndefined();
    expect(resultOf(run, `model.${P}.int_customer_lifetime`)).toMatchObject({ status: 'error' });
    expect(resultOf(null, 'constructor')).toBeUndefined();
  });

  it('caps long messages and treats bad numbers as missing', () => {
    const run = JSON.parse(RUN);
    run.results[15].message = 'x'.repeat(MAX_MESSAGE_CHARS + 10);
    run.results[15].execution_time = 'slow';
    run.results[15].timing = [{ name: 'execute', started_at: 'later', completed_at: 'sooner' }];
    const err = analyze(MANIFEST, JSON.stringify(run)).output.run!.problems[0]!;
    expect(err.message).toHaveLength(MAX_MESSAGE_CHARS + 1);
    expect(err.message.endsWith('…')).toBe(true);
    expect(err).toMatchObject({ seconds: 0, executeSeconds: null, compileSeconds: null });
  });
});

describe('timing', () => {
  const timing = sample.output.run!.timing;

  it('summarizes the run', () => {
    expect(timing.elapsed).toBe(334.15);
    expect(timing.threads).toBe(4);
    expect(timing.total).toBeCloseTo(333.11, 2);
    expect(timing.byType.map((t) => [t.type, t.count])).toEqual([
      ['model', 8],
      ['test', 12],
      ['snapshot', 1],
      ['seed', 1],
      ['unit_test', 1],
    ]);
    // int_order_totals is ephemeral: dbt has no result for it.
    expect(timing.models).toMatchObject({ count: 8, max: 248.66 });
    expect(timing.models!.median).toBeCloseTo(2.515, 3);
    expect(timing.models!.p90).toBeCloseTo(100.673, 3);
  });

  it('lists the slowest models first, with compile and execute time', () => {
    expect(timing.slowest.slice(0, 4).map((e) => [e.name, e.seconds])).toEqual([
      ['fct_orders', 248.66],
      ['fct_daily_revenue', 37.25],
      ['rpt_weekly_sales', 12.4],
      ['customers_snapshot', 6.84],
    ]);
    expect(timing.slowest[0]).toMatchObject({ compileSeconds: 0.4, executeSeconds: 248.26 });
    expect(timing.slowest.every((e) => e.type !== 'test' && e.category !== 'skipped')).toBe(true);
    expect(timing.slowestTests[0]).toMatchObject({ name: 'unique_fct_orders_order_id', seconds: 3.91 });
  });

  it('finds the critical path through ephemeral models', () => {
    expect(timing.criticalPath!.steps.map((s) => [s.id.split('.').pop(), s.seconds])).toEqual([
      ['stg_shop__orders', 0.91],
      ['int_order_totals', null],
      ['fct_orders', 248.66],
      ['fct_daily_revenue', 37.25],
      ['rpt_weekly_sales', 12.4],
    ]);
    expect(timing.criticalPath!.seconds).toBeCloseTo(299.22, 2);
  });

  it('has a sample run no shorter than its critical path or its own step times', () => {
    expect(timing.elapsed!).toBeGreaterThanOrEqual(timing.criticalPath!.seconds);
    const steps = (JSON.parse(RUN) as { results: Array<{ timing: Array<{ started_at: string; completed_at: string }> }> }).results.flatMap((r) => r.timing);
    const span = Math.max(...steps.map((s) => Date.parse(s.completed_at))) - Math.min(...steps.map((s) => Date.parse(s.started_at)));
    expect(timing.elapsed!).toBeGreaterThanOrEqual(span / 1000);
  });

  it('formats durations', () => {
    expect(formatSeconds(0.4)).toBe('0.40 s');
    expect(formatSeconds(248.66)).toBe('4 min 09 s');
    expect(formatSeconds(3725)).toBe('1 h 02 min');
    expect(formatSeconds(-1)).toBe('–');
    expect(percent(7, 10)).toBe('70%');
    expect(percent(1, 0)).toBe('–');
  });
});

describe('coverage', () => {
  const cov = sample.output.coverage!;

  it('summarizes models, columns and sources of the root project', () => {
    expect(cov).toMatchObject({
      project: P,
      otherPackageModels: 0,
      models: 10,
      tested: 6,
      described: 7,
      columns: 16,
      describedColumns: 12,
      testedColumns: 7,
      tests: 13,
      unitTests: 1,
      sources: { count: 4, described: 3, tested: 0 },
    });
  });

  it('lists untested and undocumented models', () => {
    expect(cov.rows.filter((m) => !m.tests).map((m) => m.name)).toEqual(['int_customer_lifetime', 'int_order_totals', 'rpt_weekly_sales', 'stg_shop__order_lines']);
    expect(cov.rows.filter((m) => !m.described).map((m) => m.name)).toEqual(['int_order_totals', 'rpt_weekly_sales', 'stg_shop__order_lines']);
    expect(cov.rows.find((m) => m.name === 'fct_orders')).toMatchObject({ tests: 2, unitTests: 1 });
  });

  it('counts tests per column, including columns only a test names', () => {
    const orders = cov.rows.find((m) => m.name === 'stg_shop__orders')!;
    expect(orders.columns.map((c) => [c.name, c.described, c.tests])).toEqual([
      ['order_id', true, 2],
      ['customer_id', true, 2],
      ['status', true, 1],
      ['ordered_at', false, 0],
    ]);
    const m = analyze(
      manifestOf({
        'model.p.a': model('a', [], { columns: { ID: { name: 'ID', description: 'key' } } }),
        'test.p.t1': { name: 't1', resource_type: 'test', package_name: 'p', depends_on: { nodes: ['model.p.a'] }, column_name: 'id', attached_node: 'model.p.a' },
        'test.p.t2': { name: 't2', resource_type: 'test', package_name: 'p', depends_on: { nodes: ['model.p.a'] }, test_metadata: { name: 'x', kwargs: { column_name: 'email' } } },
        'model.dep.b': model('b', [], { package_name: 'dep' }),
      }),
    ).output.coverage!;
    expect(m.rows[0]!.columns).toEqual([
      { name: 'ID', described: true, tests: 1, description: 'key', dataType: '', tags: [], testNames: ['t1'], declared: true },
      { name: 'email', described: false, tests: 1, description: '', dataType: '', tags: [], testNames: ['x'], declared: false },
    ]);
    expect(m).toMatchObject({ models: 1, otherPackageModels: 1, tests: 2 });
  });
});

describe('lineage', () => {
  const { nodes } = sample.output;
  const id = (name: string) => nodes.find((n) => n.name === name)!.id;

  it('lists upstream resources as a tree', () => {
    const view = lineageView(nodes, id('fct_orders'), 'up', 3)!;
    expect(view.down).toBeNull();
    expect(names(sample.output, view.up)).toEqual([
      'int_order_totals',
      '  stg_payments__charges',
      '    payments.charges',
      '  stg_shop__order_lines',
      '    shop_db.order_lines',
      '  stg_shop__orders',
      '    shop_db.orders',
      'stg_shop__customers',
      '  shop_db.customers',
    ]);
    expect(view.up).toMatchObject({ shown: 9, reachable: 9, truncated: false, depth: 3 });
  });

  it('follows a source to an exposure six hops away, expanding each resource once at its shortest distance', () => {
    const tree = lineageTree(nodes, nodes.findIndex((n) => n.name === 'shop_db.orders'), 'down', 10);
    expect(names(sample.output, tree)).toEqual([
      'stg_shop__orders',
      '  int_order_totals',
      '    fct_orders',
      '      fct_daily_revenue',
      '        rpt_weekly_sales',
      '          weekly_sales_dashboard (repeat)',
      '    int_customer_lifetime',
      '      dim_customers',
      '        weekly_sales_dashboard',
    ]);
    expect(tree).toMatchObject({ shown: 8, reachable: 8 });
  });

  it('stops at the depth limit and counts what lies beyond', () => {
    const tree = lineageTree(nodes, nodes.findIndex((n) => n.name === 'shop_db.orders'), 'down', 2);
    expect(names(sample.output, tree)).toEqual(['stg_shop__orders', '  int_order_totals (+2)']);
    expect(tree).toMatchObject({ shown: 2, reachable: 8 });
    expect(lineageTree(nodes, 0, 'down', 99).depth).toBe(10);
    expect(lineageTree(nodes, 0, 'down', 0).depth).toBe(1);
  });

  it('leaves tests out, and finds no lineage for an unknown ID', () => {
    expect(nodes.some((n) => n.type === 'test' || n.type === 'unit_test')).toBe(false);
    expect(nodes.map((n) => n.type)).toEqual([...Array(4).fill('source'), 'seed', 'snapshot', ...Array(10).fill('model'), 'exposure']);
    const r = analyzeArtifacts({ manifest: MANIFEST, runResults: '' }, { focus: `test.${P}.nope`, direction: 'both', depth: 2 });
    expect(r.ok && r.output.lineage).toBeNull();
    expect(r.diagnostics.map((d) => d.code)).toEqual(['FOCUS_NOT_FOUND']);
  });

  it('marks a cycle, reports it, and still terminates', () => {
    const { output, codes } = analyze(fixture('edge/cycle.json'));
    expect(codes).toEqual(['CYCLE']);
    expect(output.cycle).toEqual(['model.edge_case.a', 'model.edge_case.b', 'model.edge_case.c']);
    const view = lineageView(output.nodes, 'model.edge_case.a', 'both', 10)!;
    expect(names(output, view.down)).toEqual(['b', '  c', '    a (cycle)', '    d']);
    expect(names(output, view.up)).toEqual(['c', '  b', '    a (cycle)']);
    const self = analyze(manifestOf({ 'model.p.x': model('x', ['model.p.x']) }));
    expect(self.output.cycle).toEqual(['model.p.x']);
    expect(names(self.output, lineageView(self.output.nodes, 'model.p.x', 'up', 3)!.up)).toEqual(['x (cycle)']);
  });

  it('cuts a very wide tree at the row limit', () => {
    const many: Record<string, unknown> = { 'model.p.root': model('root') };
    for (let i = 0; i < MAX_LINEAGE_ENTRIES + 20; i += 1) many[`model.p.c${i}`] = model(`c${i}`, ['model.p.root']);
    const { output } = analyze(manifestOf(many));
    const tree = lineageView(output.nodes, 'model.p.root', 'down', 3)!.down!;
    expect(tree.entries).toHaveLength(MAX_LINEAGE_ENTRIES);
    expect(tree).toMatchObject({ truncated: true, shown: MAX_LINEAGE_ENTRIES + 20 });
  });

  it('keeps diamond dependencies bounded', () => {
    // 12 layers of 2 nodes, each depending on both nodes above: 2^12 paths, 24 resources.
    const layered: Record<string, unknown> = {};
    for (let l = 0; l < 12; l += 1)
      for (const s of ['a', 'b']) layered[`model.p.${s}${l}`] = model(`${s}${l}`, l ? [`model.p.a${l - 1}`, `model.p.b${l - 1}`] : []);
    const { output } = analyze(manifestOf(layered));
    const graph: GraphNode[] = output.nodes;
    const tree = lineageView(graph, 'model.p.a11', 'up', 10)!.up!;
    expect(tree.entries.length).toBeLessThan(40);
    expect(tree).toMatchObject({ shown: 20, reachable: 22, truncated: false });
  });
});

describe('home drop zone', () => {
  const detect = (name: string, text: string, size = text.length) => {
    const head = new TextEncoder().encode(text).slice(0, SNIFF_BYTES);
    return detectFile({ name, type: '', size, head }, [{ id: 'ORC-11', detects: ORC11_DETECTS }]);
  };

  it('offers ORC-11 for a manifest or run results, whatever their size', () => {
    expect(detect('manifest.json', MANIFEST)).toMatchObject({ kind: 'match', label: 'dbt manifest.json' });
    expect(detect('run_results.json', RUN)).toMatchObject({ kind: 'match', label: 'dbt run_results.json' });
    // A minified manifest much larger than the sample: one line, cut mid-way.
    const big = `${MANIFEST.slice(0, -1)},"padding":"${'x'.repeat(SNIFF_BYTES * 2)}"}`;
    expect(detect('manifest.json', big, 40 * 1024 * 1024)).toMatchObject({ kind: 'match', label: 'dbt manifest.json', matches: [{ tooLarge: false }] });
    expect(detect('manifest.json', big, 65 * 1024 * 1024)).toMatchObject({ kind: 'match', matches: [{ tooLarge: true }] });
    // catalog.json also opens with metadata and nodes. It is offered, and the tool names it (WRONG_ARTIFACT).
    expect(detect('catalog.json', fixture('edge/catalog.json'))).toMatchObject({ kind: 'match', label: 'dbt manifest.json' });
    expect(detect('other.json', '{"metadata": {}, "results": []}')).toMatchObject({ kind: 'match', label: 'dbt run_results.json' });
    expect(detect('data.json', '{"nodes": {}}')).toMatchObject({ kind: 'unknown' });
  });
});

describe('data dictionary (#14)', () => {
  it('lists every column of the sample with its declared type, description, tests and tags', () => {
    const rows = dictionaryRows(sample.output.coverage!);
    const orders = rows.filter((r) => r[0] === 'stg_shop__orders');
    expect(orders.map((r) => [r[1], r[4]])).toEqual([
      ['order_id', 'not_null, unique'],
      ['customer_id', 'not_null, relationships'],
      ['status', 'accepted_values'],
      ['ordered_at', ''],
    ]);
    for (const r of rows) expect(r).toHaveLength(DICTIONARY_COLUMNS.length);
    expect(rows.filter((r) => r[1] !== '')).toHaveLength(sample.output.coverage!.columns);
  });

  it('keeps a model with no columns as a row to fill in, and a column only a test names', () => {
    const cov = analyze(
      manifestOf({
        'model.p.bare': model('bare'),
        'model.p.a': model('a', [], {
          columns: { id: { name: 'id', description: 'Key | primary', data_type: 'bigint', tags: ['pii', 'core'] } },
        }),
        'test.p.t1': { name: 'not_null_a_id', resource_type: 'test', package_name: 'p', depends_on: { nodes: ['model.p.a'] }, column_name: 'id', attached_node: 'model.p.a', test_metadata: { name: 'not_null', kwargs: {} } },
        'test.p.t2': { name: 'assert_email', resource_type: 'test', package_name: 'p', depends_on: { nodes: ['model.p.a'] }, column_name: 'email', attached_node: 'model.p.a' },
      }),
    ).output.coverage!;
    expect(dictionaryRows(cov)).toEqual([
      ['a', 'id', 'bigint', 'Key | primary', 'not_null', 'pii, core'],
      ['a', 'email', '', '', 'assert_email', ''],
      ['bare', '', '', '', '', ''],
    ]);
  });

  it('writes CSV with quoting and Markdown with escaping', () => {
    const rows = [
      ['m', 'id', 'bigint', 'Line one\nline "two", with | pipe', 'not_null, unique', ''],
      ['m', 'x_y', '', '<b>`code`</b>', '', 'a*b'],
    ];
    expect(dictionaryCsv(rows)).toBe(
      'model,column,type,description,tests,tags\nm,id,bigint,"Line one\nline ""two"", with | pipe","not_null, unique",\nm,x_y,,<b>`code`</b>,,a*b\n',
    );
    // Text that a spreadsheet would run is saved as it is. The page says to import the file as text.
    expect(dictionaryCsv([['m', '=x', '', '=1+1', '', '@t']])).toContain('\nm,=x,,=1+1,,@t\n');
    expect(dictionaryMarkdown(rows).split('\n')).toEqual([
      '| model | column | type | description | tests | tags |',
      '| --- | --- | --- | --- | --- | --- |',
      '| m | id | bigint | Line one<br>line "two", with \\| pipe | not\\_null, unique |   |',
      '| m | x\\_y |   | &lt;b&gt;\\`code\\`&lt;/b&gt; |   | a\\*b |',
      '',
    ]);
  });
});

describe('skipped causes in linear time (#5)', () => {
  const graph = (edges: Record<string, string[]>) => new Map(Object.entries(edges).map(([id, parents]) => [id, { parents }]));

  it('names the nearest failed ancestor, the first in depends_on order on a tie', () => {
    // d reads b and c; b reads a (failed two levels up), c failed one level up.
    const g = graph({ a: [], b: ['a'], c: [], d: ['b', 'c'], e: ['d'], f: ['x', 'y'], x: [], y: [] });
    const causeOf = nearestFailedAncestor(g, new Set(['a', 'c', 'x', 'y']));
    expect(causeOf('d')).toBe('c');
    expect(causeOf('e')).toBe('c');
    expect(causeOf('b')).toBe('a');
    expect(causeOf('f')).toBe('x');
    expect(causeOf('a')).toBeNull();
    expect(causeOf('unknown')).toBeNull();
  });

  it('matches the per-resource search on the sample', () => {
    const run = sample.output.run!;
    expect(run.problems.filter((p) => p.category === 'skipped').map((p) => p.cause)).toEqual([
      `model.${P}.int_customer_lifetime`,
      `model.${P}.int_customer_lifetime`,
      `model.${P}.int_customer_lifetime`,
    ]);
  });

  it('follows a failure outside the manifest and survives a cycle', () => {
    const g = graph({ a: ['b', 'gone'], b: ['a'] });
    expect(nearestFailedAncestor(g, new Set(['gone']))('a')).toBe('gone');
    expect(nearestFailedAncestor(g, new Set(['gone']))('b')).toBe('gone');
    expect(nearestFailedAncestor(graph({ a: ['b'], b: ['a'] }), new Set(['z']))('a')).toBeNull();
  });

  it('handles a 50,000-model chain where everything below the first model is skipped, without deep recursion', () => {
    const count = 50_000;
    const nodes: Record<string, unknown> = {};
    const results: unknown[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = `model.p.m${i}`;
      nodes[id] = model(`m${i}`, i ? [`model.p.m${i - 1}`] : []);
      results.push({ unique_id: id, status: i ? 'skipped' : 'error', execution_time: 0, timing: [] });
    }
    const runResults = JSON.stringify({ metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/run-results/v6.json' }, results });
    const started = performance.now();
    const { output } = analyze(manifestOf(nodes), runResults);
    expect(performance.now() - started).toBeLessThan(15_000);
    const skipped = output.run!.problems.filter((p) => p.category === 'skipped');
    expect(skipped).toHaveLength(count - 1);
    expect(skipped.every((p) => p.cause === 'model.p.m0')).toBe(true);
  });
});

describe('lineage suggestions (#5)', () => {
  const nodes = sample.output.nodes;

  it('lists resources whose ID or name contains the text, ignoring case', () => {
    const { matches, more } = lineageSuggestions(nodes, '  FCT_ORD ');
    expect(more).toBe(false);
    expect(matches.map((n) => n.name)).toEqual(['fct_orders']);
    expect(lineageSuggestions(nodes, 'source.').matches.every((n) => n.type === 'source')).toBe(true);
    expect(lineageSuggestions(nodes, 'no such thing').matches).toEqual([]);
  });

  it('caps the list, so 50,000 resources never become 50,000 options', () => {
    const many: GraphNode[] = Array.from({ length: 50_000 }, (_, i) => ({ id: `model.p.m${i}`, name: `m${i}`, type: 'model', package: 'p', path: '', parents: [], children: [] }));
    const all = lineageSuggestions(many, '');
    expect(all.matches).toHaveLength(MAX_SUGGESTIONS);
    expect(all.more).toBe(true);
    expect(lineageSuggestions(many, 'm4999').matches.map((n) => n.name)).toEqual(['m4999', 'm49990', 'm49991', 'm49992', 'm49993', 'm49994', 'm49995', 'm49996', 'm49997', 'm49998', 'm49999']);
    expect(lineageSuggestions(many, 'm1', 3)).toMatchObject({ more: true, matches: [{ name: 'm1' }, { name: 'm10' }, { name: 'm11' }] });
  });
});
