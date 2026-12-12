// Writes the ORC-11 fixtures: a small synthetic dbt project (manifest v12 and run_results v6) and the
// edge cases. Every name is invented. Run from the repository root:
//   node packages/tools/ORC-11/fixtures/make-fixtures.mjs
// The output is deterministic; logic.test.ts checks the committed files are current.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PROJECT = 'lakeside_analytics';
const MANIFEST_V12 = 'https://schemas.getdbt.com/dbt/manifest/v12.json';
const RUN_RESULTS_V6 = 'https://schemas.getdbt.com/dbt/run-results/v6.json';
const INVOCATION = '5f0c2a9e-31d4-4b7a-9c1e-8a2b6d4e7f10';
const GENERATED = '2026-11-30T06:12:41.508312Z';

/** A stable 10-hex-digit suffix, like the hash dbt appends to generic test IDs. */
function suffix(text) {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return (h.toString(16) + 'a5c3e1f0b2').slice(0, 10);
}

const metadata = (version) => ({
  dbt_schema_version: version,
  dbt_version: '1.10.4',
  generated_at: GENERATED,
  invocation_id: INVOCATION,
  invocation_started_at: '2026-11-30T06:06:58.112907Z',
  env: {},
});

const manifestMetadata = () => ({
  ...metadata(MANIFEST_V12),
  project_name: PROJECT,
  project_id: 'f3e1d6c2b9a8475e8d0c1b2a39485766',
  user_id: null,
  send_anonymous_statistics: false,
  adapter_type: 'postgres',
  quoting: { database: true, schema: true, identifier: true, column: null },
});

const column = (name, description = '', dataType = null) => ({
  name,
  description,
  meta: {},
  data_type: dataType,
  constraints: [],
  quote: null,
  tags: [],
  granularity: null,
  doc_blocks: [],
});

const columnsOf = (cols) => Object.fromEntries(cols.map((c) => [c.name, c]));

const sources = {};
function source(sourceName, name, { description = '', columns = [], sourceDescription = '' } = {}) {
  const id = `source.${PROJECT}.${sourceName}.${name}`;
  sources[id] = {
    database: 'lakeside',
    schema: `raw_${sourceName}`,
    name,
    resource_type: 'source',
    package_name: PROJECT,
    path: `models/staging/${sourceName}/_${sourceName}__sources.yml`,
    original_file_path: `models/staging/${sourceName}/_${sourceName}__sources.yml`,
    unique_id: id,
    fqn: [PROJECT, 'staging', sourceName, sourceName, name],
    source_name: sourceName,
    source_description: sourceDescription,
    loader: '',
    identifier: name,
    quoting: { database: null, schema: null, identifier: null, column: null },
    loaded_at_field: null,
    freshness: { warn_after: { count: null, period: null }, error_after: { count: null, period: null }, filter: null },
    external: null,
    description,
    columns: columnsOf(columns),
    meta: {},
    source_meta: {},
    tags: [],
    config: { enabled: true, event_time: null },
    patch_path: null,
    unrendered_config: {},
    relation_name: `"lakeside"."raw_${sourceName}"."${name}"`,
    created_at: 1764482801.4,
  };
  return id;
}

const nodes = {};
function node(resourceType, name, { dir, deps = [], description = '', columns = [], materialized = 'view', code = '' }) {
  const id = `${resourceType}.${PROJECT}.${name}`;
  const ext = resourceType === 'seed' ? 'csv' : 'sql';
  const file = `${dir}/${name}.${ext}`;
  nodes[id] = {
    database: 'lakeside',
    schema: resourceType === 'snapshot' ? 'snapshots' : 'analytics',
    name,
    resource_type: resourceType,
    package_name: PROJECT,
    path: file.replace(/^(models|seeds|snapshots)\//, ''),
    original_file_path: file,
    unique_id: id,
    fqn: [PROJECT, ...file.replace(/\.\w+$/, '').split('/').slice(1)],
    alias: name,
    checksum: { name: 'sha256', checksum: suffix(id).repeat(6).slice(0, 64) },
    config: { enabled: true, materialized, tags: [], meta: {}, on_schema_change: 'ignore', contract: { enforced: false } },
    tags: [],
    description,
    columns: columnsOf(columns),
    meta: {},
    group: null,
    docs: { show: true, node_color: null },
    patch_path: description || columns.length ? `${PROJECT}://${dir}/_${dir.split('/').pop()}__models.yml` : null,
    build_path: null,
    unrendered_config: { materialized },
    created_at: 1764482801.7,
    relation_name: `"lakeside"."analytics"."${name}"`,
    raw_code: code,
    language: 'sql',
    refs: deps.filter((d) => !d.startsWith('source.')).map((d) => ({ name: d.split('.').pop(), package: null, version: null })),
    sources: deps.filter((d) => d.startsWith('source.')).map((d) => d.split('.').slice(2)),
    metrics: [],
    depends_on: { macros: [], nodes: deps },
    compiled_path: null,
    contract: { enforced: false, alias_types: true, checksum: null },
    access: 'protected',
    constraints: [],
    version: null,
    latest_version: null,
    deprecation_date: null,
  };
  return id;
}

/** A generic test (unique, not_null, accepted_values, relationships) on a model's column. */
function genericTest(test, model, columnName, { kwargs = {}, severity = 'ERROR', also = [] } = {}) {
  const modelName = model.split('.').pop();
  const short = `${test}_${modelName}_${columnName}`;
  const id = `test.${PROJECT}.${short}.${suffix(short)}`;
  nodes[id] = {
    database: 'lakeside',
    schema: 'analytics_dbt_test__audit',
    name: short,
    resource_type: 'test',
    package_name: PROJECT,
    path: `${short}.sql`,
    original_file_path: `models/_schema.yml`,
    unique_id: id,
    fqn: [PROJECT, short],
    alias: short,
    checksum: { name: 'none', checksum: '' },
    config: { enabled: true, materialized: 'test', severity, store_failures: null, warn_if: '!= 0', error_if: '!= 0', fail_calc: 'count(*)', limit: null, where: null, tags: [], meta: {} },
    tags: [],
    description: '',
    columns: {},
    meta: {},
    group: null,
    docs: { show: true, node_color: null },
    patch_path: null,
    build_path: null,
    unrendered_config: {},
    created_at: 1764482802.1,
    relation_name: null,
    raw_code: `{{ test_${test}(**_dbt_generic_test_kwargs) }}`,
    language: 'sql',
    refs: [{ name: modelName, package: null, version: null }, ...also.map((a) => ({ name: a.split('.').pop(), package: null, version: null }))],
    sources: [],
    metrics: [],
    depends_on: { macros: [`macro.dbt.test_${test}`], nodes: [model, ...also] },
    compiled_path: null,
    contract: { enforced: false, alias_types: true, checksum: null },
    column_name: columnName,
    file_key_name: `models.${modelName}`,
    attached_node: model,
    test_metadata: { name: test, kwargs: { column_name: columnName, model: `{{ get_where_subquery(ref('${modelName}')) }}`, ...kwargs }, namespace: null },
  };
  return id;
}

/** A singular test: a SQL file in tests/ that refers to one model. It has no test_metadata or column. */
function singularTest(name, model) {
  const id = `test.${PROJECT}.${name}`;
  nodes[id] = {
    database: 'lakeside',
    schema: 'analytics_dbt_test__audit',
    name,
    resource_type: 'test',
    package_name: PROJECT,
    path: `${name}.sql`,
    original_file_path: `tests/${name}.sql`,
    unique_id: id,
    fqn: [PROJECT, name],
    alias: name,
    checksum: { name: 'sha256', checksum: suffix(id).repeat(7).slice(0, 64) },
    config: { enabled: true, materialized: 'test', severity: 'ERROR', tags: [], meta: {} },
    tags: [],
    description: '',
    columns: {},
    meta: {},
    depends_on: { macros: [], nodes: [model] },
    raw_code: `select * from {{ ref('${model.split('.').pop()}') }} where revenue < 0`,
    language: 'sql',
    refs: [{ name: model.split('.').pop(), package: null, version: null }],
    sources: [],
    metrics: [],
    relation_name: null,
    created_at: 1764482802.2,
    column_name: null,
    file_key_name: null,
    attached_node: null,
  };
  return id;
}

// Sources
const srcCustomers = source('shop_db', 'customers', {
  description: 'One row per customer account in the shop database.',
  sourceDescription: 'Replica of the online shop database.',
  columns: [column('id', 'Customer key.'), column('email')],
});
const srcOrders = source('shop_db', 'orders', { description: 'Orders placed in the online shop.', sourceDescription: 'Replica of the online shop database.' });
const srcLines = source('shop_db', 'order_lines', { sourceDescription: 'Replica of the online shop database.' });
const srcCharges = source('payments', 'charges', { description: 'Card charges from the payment processor export.' });

// Seed and snapshot
const seedRegions = node('seed', 'store_regions', {
  dir: 'seeds',
  materialized: 'seed',
  description: 'Maps each store to its sales region.',
  columns: [column('store_id', 'Store key.'), column('region', 'Sales region name.')],
});
const snapCustomers = node('snapshot', 'customers_snapshot', {
  dir: 'snapshots',
  deps: [srcCustomers],
  materialized: 'snapshot',
  description: 'Type 2 history of customer accounts.',
});

// Staging
const stgCustomers = node('model', 'stg_shop__customers', {
  dir: 'models/staging/shop_db',
  deps: [srcCustomers],
  description: 'Customers, renamed and typed.',
  columns: [column('customer_id', 'Customer key.'), column('email'), column('created_at', 'When the account was created (UTC).')],
  code: "select id as customer_id, lower(email) as email, created_at from {{ source('shop_db', 'customers') }}",
});
const stgOrders = node('model', 'stg_shop__orders', {
  dir: 'models/staging/shop_db',
  deps: [srcOrders],
  description: 'Orders, one row per order.',
  columns: [column('order_id', 'Order key.'), column('customer_id', 'Who placed the order.'), column('status', 'Order status.'), column('ordered_at')],
});
const stgLines = node('model', 'stg_shop__order_lines', { dir: 'models/staging/shop_db', deps: [srcLines] });
const stgCharges = node('model', 'stg_payments__charges', {
  dir: 'models/staging/payments',
  deps: [srcCharges],
  description: 'Card charges in the store currency.',
  columns: [column('charge_id', 'Charge key.'), column('order_id', 'The order charged.'), column('amount_cents')],
});

// Intermediate and marts
const intTotals = node('model', 'int_order_totals', {
  dir: 'models/intermediate',
  deps: [stgOrders, stgLines, stgCharges],
  materialized: 'ephemeral',
});
const intLifetime = node('model', 'int_customer_lifetime', {
  dir: 'models/intermediate',
  deps: [intTotals, stgCustomers],
  materialized: 'table',
  description: 'Lifetime order count and value per customer.',
});
const dimCustomers = node('model', 'dim_customers', {
  dir: 'models/marts',
  deps: [intLifetime, seedRegions],
  materialized: 'table',
  description: 'One row per customer with lifetime value and home region.',
  columns: [column('customer_id', 'Customer key.'), column('lifetime_value', 'Sum of paid orders, in dollars.'), column('region')],
});
const fctOrders = node('model', 'fct_orders', {
  dir: 'models/marts',
  deps: [intTotals, stgCustomers],
  materialized: 'incremental',
  description: 'One row per order with totals, tax and payment status.',
  columns: [column('order_id', 'Order key.'), column('customer_id', 'Who placed the order.'), column('order_total', 'Total including tax, in dollars.')],
});
const fctDaily = node('model', 'fct_daily_revenue', {
  dir: 'models/marts',
  deps: [fctOrders],
  materialized: 'table',
  description: 'Revenue per store per day.',
});
const rptWeekly = node('model', 'rpt_weekly_sales', { dir: 'models/reports', deps: [fctDaily, seedRegions], materialized: 'table' });

// Tests
const t = {
  custUnique: genericTest('unique', stgCustomers, 'customer_id'),
  custNotNull: genericTest('not_null', stgCustomers, 'customer_id'),
  ordUnique: genericTest('unique', stgOrders, 'order_id'),
  ordNotNull: genericTest('not_null', stgOrders, 'order_id'),
  ordCustNotNull: genericTest('not_null', stgOrders, 'customer_id'),
  ordCustRel: genericTest('relationships', stgOrders, 'customer_id', { kwargs: { to: "ref('stg_shop__customers')", field: 'customer_id' }, also: [stgCustomers] }),
  ordStatus: genericTest('accepted_values', stgOrders, 'status', { kwargs: { values: ['placed', 'shipped', 'delivered', 'returned'] } }),
  chargeUnique: genericTest('unique', stgCharges, 'charge_id', { severity: 'warn' }),
  dimUnique: genericTest('unique', dimCustomers, 'customer_id'),
  dimNotNull: genericTest('not_null', dimCustomers, 'customer_id'),
  fctUnique: genericTest('unique', fctOrders, 'order_id'),
  fctNotNull: genericTest('not_null', fctOrders, 'order_id'),
  regionsUnique: genericTest('unique', seedRegions, 'store_id'),
  daily: singularTest('assert_daily_revenue_non_negative', fctDaily),
};

const exposures = {
  [`exposure.${PROJECT}.weekly_sales_dashboard`]: {
    name: 'weekly_sales_dashboard',
    resource_type: 'exposure',
    package_name: PROJECT,
    path: 'marts/_exposures.yml',
    original_file_path: 'models/marts/_exposures.yml',
    unique_id: `exposure.${PROJECT}.weekly_sales_dashboard`,
    fqn: [PROJECT, 'marts', 'weekly_sales_dashboard'],
    type: 'dashboard',
    owner: { email: 'analytics@example.com', name: 'Analytics team' },
    description: 'Weekly sales by region for store managers.',
    label: 'Weekly sales',
    maturity: 'high',
    meta: {},
    tags: [],
    config: { enabled: true },
    unrendered_config: {},
    url: 'https://bi.example.com/dashboards/weekly-sales',
    depends_on: { macros: [], nodes: [rptWeekly, dimCustomers] },
    refs: [{ name: 'rpt_weekly_sales', package: null, version: null }, { name: 'dim_customers', package: null, version: null }],
    sources: [],
    metrics: [],
    created_at: 1764482802.4,
  },
};

const unitTestId = `unit_test.${PROJECT}.fct_orders.order_total_includes_tax`;
const unitTests = {
  [unitTestId]: {
    model: 'fct_orders',
    given: [],
    expect: { rows: [], format: 'dict', fixture: null },
    name: 'order_total_includes_tax',
    resource_type: 'unit_test',
    package_name: PROJECT,
    path: 'marts/_marts__unit_tests.yml',
    original_file_path: 'models/marts/_marts__unit_tests.yml',
    unique_id: unitTestId,
    fqn: [PROJECT, 'marts', 'fct_orders', 'order_total_includes_tax'],
    description: '',
    overrides: null,
    depends_on: { macros: [], nodes: [fctOrders] },
    config: { tags: [], meta: {}, enabled: true },
    checksum: suffix(unitTestId),
    schema: 'analytics',
    created_at: 1764482802.5,
    versions: null,
    version: null,
  },
};

function maps() {
  const parent = {};
  const child = {};
  const all = { ...nodes, ...sources, ...exposures, ...unitTests };
  for (const id of Object.keys(all)) {
    parent[id] = [...(all[id].depends_on?.nodes ?? [])];
    child[id] ??= [];
    for (const p of parent[id]) (child[p] ??= []).push(id);
  }
  return { parent_map: parent, child_map: child };
}

const manifest = {
  metadata: manifestMetadata(),
  nodes,
  sources,
  macros: {},
  docs: {},
  exposures,
  metrics: {},
  groups: {},
  selectors: {},
  disabled: {},
  ...maps(),
  group_map: {},
  saved_queries: {},
  semantic_models: {},
  unit_tests: unitTests,
};

// Run results: `dbt build`. int_customer_lifetime errors, so dim_customers and its tests are skipped.
const RUN_START = Date.parse('2026-11-30T06:07:01.000Z');
let clock = RUN_START;
const iso = (ms) => new Date(ms).toISOString().replace('Z', '000Z');
let thread = 0;
function result(id, status, seconds, { message = null, failures = null, rows = null } = {}) {
  const compile = Math.min(0.4, seconds / 10);
  const start = clock;
  clock += Math.round(seconds * 1000) + 40;
  thread = (thread % 4) + 1;
  const skipped = status === 'skipped';
  return {
    status,
    timing: skipped
      ? []
      : [
          { name: 'compile', started_at: iso(start), completed_at: iso(start + compile * 1000) },
          { name: 'execute', started_at: iso(start + compile * 1000), completed_at: iso(start + seconds * 1000) },
        ],
    thread_id: `Thread-${thread}`,
    execution_time: seconds,
    adapter_response: skipped ? {} : { _message: rows === null ? 'SELECT' : `SELECT ${rows}`, code: 'SELECT', rows_affected: rows ?? -1 },
    message: message ?? (skipped ? null : status === 'success' ? (rows === null ? 'SELECT' : `SELECT ${rows}`) : null),
    failures,
    unique_id: id,
    compiled: !skipped,
    compiled_code: null,
    relation_name: nodes[id]?.relation_name ?? null,
    batch_results: null,
  };
}
const pass = (id, s) => result(id, 'pass', s, { failures: 0 });

const results = [
  result(seedRegions, 'success', 1.31, { message: 'INSERT 48', rows: 48 }),
  pass(t.regionsUnique, 0.42),
  result(snapCustomers, 'success', 6.84, { message: 'INSERT 0 112', rows: 112 }),
  result(stgCustomers, 'success', 0.88, { message: 'CREATE VIEW' }),
  result(stgOrders, 'success', 0.91, { message: 'CREATE VIEW' }),
  result(stgLines, 'success', 0.79, { message: 'CREATE VIEW' }),
  result(stgCharges, 'success', 0.83, { message: 'CREATE VIEW' }),
  pass(t.custUnique, 1.12),
  pass(t.custNotNull, 0.61),
  pass(t.ordUnique, 2.07),
  pass(t.ordNotNull, 0.95),
  pass(t.ordCustNotNull, 0.97),
  pass(t.ordCustRel, 3.48),
  result(t.ordStatus, 'fail', 1.74, { message: 'Got 3 results, configured to fail if != 0', failures: 3 }),
  result(t.chargeUnique, 'warn', 1.36, { message: 'Got 2 results, configured to warn if != 0', failures: 2 }),
  result(intLifetime, 'error', 4.12, {
    message:
      'Database Error in model int_customer_lifetime (models/intermediate/int_customer_lifetime.sql)\n  division by zero\n  compiled code at target/run/lakeside_analytics/models/intermediate/int_customer_lifetime.sql',
  }),
  result(fctOrders, 'success', 248.66, { message: 'INSERT 0 18240', rows: 18240 }),
  result(unitTestId, 'pass', 0.58, { failures: 0 }),
  pass(t.fctUnique, 3.91),
  pass(t.fctNotNull, 1.18),
  result(dimCustomers, 'skipped', 0),
  result(t.dimUnique, 'skipped', 0),
  result(t.dimNotNull, 'skipped', 0),
  result(fctDaily, 'success', 37.25, { message: 'SELECT 365', rows: 365 }),
  pass(t.daily, 0.73),
  result(rptWeekly, 'success', 12.4, { message: 'SELECT 53', rows: 53 }),
];

const runResults = {
  metadata: metadata(RUN_RESULTS_V6),
  results,
  // The steps above run one after another, so the run takes at least as long as all of them.
  elapsed_time: (clock - RUN_START) / 1000,
  args: { which: 'build', threads: 4, target: 'prod', select: [], exclude: [], full_refresh: false },
};

// Edge cases
const minimal = (version, extra = {}) => ({
  metadata: { dbt_schema_version: version, dbt_version: '1.10.4', generated_at: GENERATED, invocation_id: INVOCATION, project_name: 'edge_case' },
  nodes: {},
  sources: {},
  exposures: {},
  ...extra,
});
const cycleNode = (name, dep) => ({
  name,
  resource_type: 'model',
  package_name: 'edge_case',
  unique_id: `model.edge_case.${name}`,
  original_file_path: `models/${name}.sql`,
  description: '',
  columns: {},
  depends_on: { macros: [], nodes: [`model.edge_case.${dep}`] },
});

function write(path, value, raw = false) {
  const file = join(here, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, raw ? value : `${JSON.stringify(value, null, 2)}\n`);
}

write('sample/manifest.json', manifest);
write('sample/run_results.json', runResults);
write('edge/malformed.json', `{"metadata": {"dbt_schema_version": "${MANIFEST_V12}"}, "nodes": {"model.edge_case.a": {"name": "a",\n`, true);
write('edge/catalog.json', { metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/catalog/v1.json', dbt_version: '1.10.4' }, nodes: {}, sources: {}, errors: null });
write('edge/manifest-v5.json', minimal('https://schemas.getdbt.com/dbt/manifest/v5.json'));
write('edge/empty-nodes.json', minimal(MANIFEST_V12));
write(
  'edge/cycle.json',
  minimal(MANIFEST_V12, {
    nodes: {
      'model.edge_case.a': cycleNode('a', 'c'),
      'model.edge_case.b': cycleNode('b', 'a'),
      'model.edge_case.c': cycleNode('c', 'b'),
      'model.edge_case.d': cycleNode('d', 'c'),
    },
  }),
);
