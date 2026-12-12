import { describe, expect, it } from 'vitest';
import { compareManifests, MAX_COMPARE_BYTES, MAX_DOWNSTREAM_LISTED, MAX_QUOTE_CHARS, type CompareOutput } from './compare.ts';
import { compareSample } from './compare-sample.ts';
import { ORC11_SAMPLE_INPUT } from './tool.ts';
import { answer, answerCompare, startCompareJob, type WorkerLike } from './worker-protocol.ts';

type Entry = Record<string, unknown>;
const P = 'shop';
const id = (type: string, name: string) => `${type}.${P}.${name}`;
const node = (type: string, name: string, parents: string[] = [], extra: Entry = {}): Entry => ({
  name: name.split('.').pop(),
  resource_type: type,
  package_name: P,
  unique_id: id(type, name),
  original_file_path: `models/${name}.sql`,
  description: '',
  columns: {},
  depends_on: { macros: [], nodes: parents },
  ...extra,
});
const model = (name: string, parents: string[] = [], extra: Entry = {}) => node('model', name, parents, extra);
const columns = (...list: [name: string, description?: string, type?: string | null][]) => ({
  columns: Object.fromEntries(list.map(([name, description = '', type = null]) => [name, { name, description, data_type: type }])),
});
const test = (name: string, on: string, column: string | null, hash: string): Entry => ({
  ...node('test', `${name}_${on}_${column}.${hash}`, [id('model', on)]),
  attached_node: id('model', on),
  column_name: column,
  test_metadata: { name, kwargs: {}, namespace: null },
});
function manifest(nodes: Entry[], { meta = {}, ...sections }: Entry & { meta?: Entry } = {}): string {
  return JSON.stringify({
    metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json', dbt_version: '1.10.4', project_name: P, generated_at: '2026-11-30T00:00:00Z', ...meta },
    nodes: Object.fromEntries(nodes.map((n) => [n.unique_id as string, n])),
    sources: {},
    ...sections,
  });
}
function compare(baseline: string, current: string, maxVisits?: number): { out: CompareOutput; codes: string[] } {
  const r = compareManifests({ baseline, current }, maxVisits);
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return { out: r.output, codes: r.diagnostics.map((d) => d.code) };
}
const failure = (baseline: string, current: string) => {
  const r = compareManifests({ baseline, current });
  expect(r.ok).toBe(false);
  return r.diagnostics;
};
const impact = (out: CompareOutput, name: string) => out.affected.find((a) => a.resource.name === name);

describe('ORC-11 comparison (#70): the sample', () => {
  const { baseline, current } = compareSample();
  const { out, codes } = compare(baseline, current);

  it('finds one change of each kind', () => {
    expect(codes).toEqual([]);
    expect(out.resources.removed.map((r) => r.name)).toEqual(['dim_stores']);
    expect(out.resources.added.map((r) => r.name)).toEqual(['fct_order_refunds']);
    expect(out.columns.removed.map((c) => `${c.resource.name}.${c.column}`)).toEqual(['fct_orders.discount_total']);
    expect(out.columns.added.map((c) => `${c.resource.name}.${c.column}`)).toEqual(['stg_payments__charges.amount_cents']);
    expect(out.types).toMatchObject([{ column: 'order_total', before: 'integer', after: 'numeric(12,2)' }]);
    expect(out.tests.removed).toMatchObject([{ test: 'relationships', column: 'customer_id', resource: { name: 'fct_orders' }, withResource: false }]);
    expect(out.tests.added).toMatchObject([{ test: 'accepted_values', column: 'status', resource: { name: 'stg_shop__orders' } }]);
    expect(out.descriptions.map((d) => [d.resource.name, d.column])).toEqual([
      ['int_order_totals', null],
      ['stg_shop__customers', 'email'],
    ]);
    expect(out.dependencies).toMatchObject([
      { resource: { name: 'rpt_weekly_sales' }, removed: ['model.lakeside_analytics.dim_stores'], added: ['seed.lakeside_analytics.store_regions'] },
    ]);
  });

  it('counts the models downstream in the current manifest', () => {
    expect(impact(out, 'fct_orders')).toMatchObject({ removedColumns: 1, changedTypes: 1, removedTests: 1, downstream: { models: 3, exposures: 1 } });
    expect(impact(out, 'fct_orders')!.downstream!.names).toEqual(['fct_daily_revenue', 'fct_order_refunds', 'rpt_weekly_sales']);
    // Removed: what read from it in the baseline and is still there.
    expect(impact(out, 'dim_stores')).toMatchObject({ removed: true, downstream: { models: 1, names: ['rpt_weekly_sales'] } });
  });

  it('lists removals first, then changed shape, then lost descriptions, each by models downstream', () => {
    expect(out.affected.map((a) => a.resource.name)).toEqual(['dim_stores', 'fct_orders', 'rpt_weekly_sales', 'int_order_totals', 'stg_shop__customers']);
  });

  it('finds nothing between a manifest and itself, even regenerated later', () => {
    const later = JSON.parse(ORC11_SAMPLE_INPUT.manifest);
    later.metadata.generated_at = '2026-12-05T00:00:00Z';
    const r = compare(ORC11_SAMPLE_INPUT.manifest, JSON.stringify(later));
    expect(r.out).toMatchObject({ same: true, affected: [], downstreamModels: 0 });
    expect(r.codes).toEqual([]);
  });
});

describe('ORC-11 comparison: each kind of change', () => {
  it('reports a renamed column as one removed and one added, never as a rename', () => {
    const { out } = compare(manifest([model('a', [], columns(['cust_id', 'Key.']))]), manifest([model('a', [], columns(['customer_id', 'Key.']))]));
    expect(out.columns.removed.map((c) => c.column)).toEqual(['cust_id']);
    expect(out.columns.added.map((c) => c.column)).toEqual(['customer_id']);
    expect(out.descriptions).toEqual([]);
  });

  it('matches columns ignoring case and quotes, but keeps two that differ only by case apart', () => {
    expect(compare(manifest([model('a', [], columns(['ID'], ['"Name"']))]), manifest([model('a', [], columns(['id'], ['name']))])).out.same).toBe(true);
    const { out } = compare(manifest([model('a', [], columns(['ID'], ['id']))]), manifest([model('a', [], columns(['id']))]));
    expect(out.columns.removed.map((c) => c.column)).toEqual(['ID']);
    expect(out.columns.added).toEqual([]);
  });

  it('compares declared types only where both sides declare one, ignoring case and spaces', () => {
    const before = manifest([model('a', [], columns(['same', '', 'NUMERIC(12, 2)'], ['dropped', '', 'text'], ['declared', '', null], ['changed', '', 'int']))]);
    const after = manifest([model('a', [], columns(['same', '', 'numeric(12,2)'], ['dropped', '', null], ['declared', '', 'text'], ['changed', '', 'bigint']))]);
    const { out } = compare(before, after);
    expect(out.types).toMatchObject([{ column: 'changed', before: 'int', after: 'bigint' }]);
    expect(out.columns).toEqual({ removed: [], added: [] });
  });

  it('counts a lost description, not a changed or a new one, and caps the quote', () => {
    const long = 'x'.repeat(MAX_QUOTE_CHARS + 50);
    const before = manifest([model('lost', [], { description: long }), model('changed', [], { description: 'Old.' }), model('gained')]);
    const after = manifest([model('lost', [], { description: '  ' }), model('changed', [], { description: 'New.' }), model('gained', [], { description: 'New.' })]);
    const { out } = compare(before, after);
    expect(out.descriptions.map((d) => d.resource.name)).toEqual(['lost']);
    expect(out.descriptions[0]!.before).toHaveLength(MAX_QUOTE_CHARS + 1);
  });

  it('separates a lost test from one that went with its model and one with new arguments', () => {
    const before = manifest([model('kept'), model('gone'), test('unique', 'kept', 'id', 'aa'), test('not_null', 'gone', 'id', 'bb'), test('accepted_values', 'kept', 'status', 'cc')]);
    const after = manifest([model('kept'), test('accepted_values', 'kept', 'status', 'dd')]);
    const { out } = compare(before, after);
    expect(out.tests.removed.map((t) => [t.test, t.withResource, t.otherArguments])).toEqual([
      ['not_null', true, false],
      ['unique', false, false],
      ['accepted_values', false, true],
    ]);
    expect(out.tests.added).toMatchObject([{ test: 'accepted_values', otherArguments: true }]);
    expect(impact(out, 'kept')).toMatchObject({ removedTests: 1 });
  });

  it('pairs tests with other arguments one to one: two that become one is still a loss', () => {
    const before = manifest([model('a'), test('accepted_values', 'a', 's', 'aa'), test('accepted_values', 'a', 's', 'bb')]);
    const { out } = compare(before, manifest([model('a'), test('accepted_values', 'a', 's', 'cc')]));
    expect(out.tests.removed.filter((t) => !t.otherArguments)).toHaveLength(1);
    expect(impact(out, 'a')).toMatchObject({ removedTests: 1 });
  });

  it('includes unit tests and singular tests by name', () => {
    const singular = node('test', 'assert_positive', [id('model', 'a')]);
    const unit: Entry = { ...node('unit_test', 'a.adds_tax', [id('model', 'a')]), name: 'adds_tax' };
    const { out } = compare(manifest([model('a'), singular], { unit_tests: { [unit.unique_id as string]: unit } }), manifest([model('a')]));
    expect(out.tests.removed.map((t) => [t.kind, t.test, t.resource?.name])).toEqual([
      ['unit', 'adds_tax', 'a'],
      ['data', 'assert_positive', 'a'],
    ]);
  });

  it('says a resource or test was disabled, not deleted', () => {
    const { out } = compare(manifest([model('a'), model('b')]), manifest([model('b')], { disabled: { [id('model', 'a')]: [{}] } }));
    expect(out.resources.removed).toMatchObject([{ name: 'a', disabled: true }]);
  });

  it('keeps versions of a model apart', () => {
    const { out } = compare(manifest([model('dim.v1')]), manifest([model('dim.v1'), model('dim.v2')]));
    expect(out.resources.added.map((r) => r.name)).toEqual(['dim.v2']);
  });

  it('survives IDs named like object members and a dependency cycle', () => {
    const odd = (extra: Entry = {}) => manifest([{ ...model('x', [id('model', 'y')], extra), unique_id: '__proto__' }, model('constructor'), model('y', [id('model', 'z')], extra), model('z', [id('model', 'y')])]);
    const { out } = compare(odd({ description: 'Was here.' }), odd());
    expect(impact(out, 'y')).toMatchObject({ lostDescriptions: 1, downstream: { models: 2, names: ['x', 'z'] } });
  });
});

describe('ORC-11 comparison: downstream limits', () => {
  it('lists the nearest models and counts them all', () => {
    const leaves = Array.from({ length: MAX_DOWNSTREAM_LISTED + 20 }, (_, i) => model(`leaf_${i}`, [id('model', 'hub')]));
    const { out } = compare(manifest([model('hub', [], { description: 'Hub.' }), ...leaves]), manifest([model('hub'), ...leaves]));
    expect(out.affected[0]!.downstream).toMatchObject({ models: MAX_DOWNSTREAM_LISTED + 20 });
    expect(out.affected[0]!.downstream!.names).toHaveLength(MAX_DOWNSTREAM_LISTED);
    expect(out.downstreamModels).toBe(MAX_DOWNSTREAM_LISTED + 20);
  });

  it('stops counting past the visit limit and says so', () => {
    const chain = (description: string) => manifest(['a', 'b', 'c'].map((name, i, all) => model(name, i ? [id('model', all[i - 1]!)] : [], { description })));
    const { out, codes } = compare(chain('Was here.'), chain(''), 1);
    expect(codes).toEqual(['DOWNSTREAM_NOT_COUNTED']);
    expect(out.affected.filter((a) => a.downstream === null)).toHaveLength(2);
  });
});

describe('ORC-11 comparison: files', () => {
  const ok = manifest([model('a')]);

  it('names the slot of a missing or unreadable file', () => {
    expect(failure('', ok)).toMatchObject([{ code: 'NO_INPUT', message: 'Choose the baseline manifest.json.' }]);
    expect(failure(ok, '{oops')).toMatchObject([{ code: 'MALFORMED_JSON', message: expect.stringMatching(/^Current: /) }]);
    expect(failure(ORC11_SAMPLE_INPUT.runResults, ok)).toMatchObject([
      { code: 'WRONG_ARTIFACT', message: 'Baseline: This is a dbt run_results.json (v6), not manifest.json. Both files must be manifests.' },
    ]);
    expect(failure('[]', '{}').map((d) => d.code)).toEqual(['NOT_DBT_ARTIFACT', 'NOT_DBT_ARTIFACT']);
  });

  it('refuses two manifests over the combined limit', () => {
    const half = ' '.repeat(MAX_COMPARE_BYTES / 2);
    expect(failure(`${half}${ok}`, `${half}${ok}`)).toMatchObject([{ code: 'COMBINED_TOO_LARGE' }]);
  });

  it('warns about another project, a newer baseline and an older schema', () => {
    const other = manifest([], { meta: { project_name: 'other', generated_at: '2026-12-01T00:00:00Z', dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v11.json' } });
    expect(compare(other, ok).codes).toEqual(['OLDER_SCHEMA', 'DIFFERENT_PROJECTS', 'BASELINE_IS_NEWER']);
  });
});

describe('ORC-11 comparison: worker messages', () => {
  const request = { kind: 'compare' as const, id: 4, input: compareSample() };

  it('answers a comparison and still answers an analysis', async () => {
    expect(await answer(request)).toMatchObject({ id: 4, result: { ok: true, output: { inBoth: expect.any(Number) } } });
    const analysis = await answer({ id: 5, input: ORC11_SAMPLE_INPUT, options: { focus: '', direction: 'both', depth: 3 } });
    expect(analysis).toMatchObject({ id: 5, result: { ok: true, output: { project: { name: 'lakeside_analytics' } } } });
  });

  it.each([null, {}, { kind: 'compare', id: 1 }, { kind: 'compare', id: 1, input: { baseline: 'x' } }, { kind: 'compare', id: 'x', input: { baseline: '', current: '' } }])('never throws on a malformed message (%j)', (data) => {
    expect(answerCompare(data)).toMatchObject({ id: -1, result: { ok: false } });
  });

  it('drops a reply that arrives after Cancel', () => {
    const worker: WorkerLike = { onmessage: null, onerror: null, onmessageerror: null, postMessage() {}, terminate() {} };
    let replies = 0;
    const job = startCompareJob(() => worker, request, () => (replies += 1), () => undefined);
    job.cancel();
    worker.onmessage?.call(worker as Worker, { data: answerCompare(request) } as MessageEvent);
    expect(replies).toBe(0);
  });
});
