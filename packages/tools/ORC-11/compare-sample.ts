/**
 * The comparison's sample (#70): two versions of the analyzer's synthetic project, made from its
 * manifest so the page doesn't carry two more 80 KB files. Every name is invented.
 */
import type { CompareInput } from './compare.ts';
import sampleManifest from './fixtures/sample/manifest.json';

const P = 'lakeside_analytics';
const model = (name: string) => `model.${P}.${name}`;

interface Column {
  name: string;
  description: string;
  data_type: string | null;
}
interface Entry {
  name: string;
  resource_type: string;
  package_name: string;
  unique_id: string;
  original_file_path: string;
  description: string;
  columns: Record<string, Column>;
  depends_on: { macros: string[]; nodes: string[] };
  attached_node?: string | null;
  column_name?: string | null;
  test_metadata?: { name: string; kwargs: Record<string, unknown>; namespace: string | null };
}
interface Manifest {
  metadata: { generated_at: string };
  nodes: Record<string, Entry>;
}

const copy = () => structuredClone(sampleManifest) as unknown as Manifest;

function addModel(m: Manifest, name: string, dir: string, parents: string[], description: string) {
  const id = model(name);
  m.nodes[id] = {
    name,
    resource_type: 'model',
    package_name: P,
    unique_id: id,
    original_file_path: `${dir}/${name}.sql`,
    description,
    columns: {},
    depends_on: { macros: [], nodes: parents },
  };
}

/** What `main` had: it loses a model, a column, a test and two descriptions on the way to the current one. */
function baseline(): Manifest {
  const m = copy();
  m.metadata.generated_at = '2026-11-23T06:11:08.204511Z';
  addModel(m, 'dim_stores', 'models/marts', [`seed.${P}.store_regions`], 'One row per store.');
  m.nodes[model('rpt_weekly_sales')]!.depends_on.nodes = [model('fct_daily_revenue'), model('dim_stores')];
  const orders = m.nodes[model('fct_orders')]!.columns;
  orders.order_total!.data_type = 'integer';
  orders.discount_total = { name: 'discount_total', description: 'Discounts on the order, in dollars.', data_type: 'integer' };
  m.nodes[model('int_order_totals')]!.description = 'Order totals before tax, one row per order.';
  m.nodes[model('stg_shop__customers')]!.columns.email!.description = 'Lowercased contact address.';
  delete m.nodes[model('stg_payments__charges')]!.columns.amount_cents;
  const status = Object.keys(m.nodes).find((id) => id.startsWith(`test.${P}.accepted_values_stg_shop__orders_status`))!;
  delete m.nodes[status];
  const id = `test.${P}.relationships_fct_orders_customer_id.7c41d09be2`;
  m.nodes[id] = {
    name: 'relationships_fct_orders_customer_id',
    resource_type: 'test',
    package_name: P,
    unique_id: id,
    original_file_path: 'models/_schema.yml',
    description: '',
    columns: {},
    depends_on: { macros: ['macro.dbt.test_relationships'], nodes: [model('stg_shop__customers'), model('fct_orders')] },
    attached_node: model('fct_orders'),
    column_name: 'customer_id',
    test_metadata: { name: 'relationships', kwargs: { column_name: 'customer_id', to: "ref('stg_shop__customers')", field: 'customer_id' }, namespace: null },
  };
  return m;
}

function current(): Manifest {
  const m = copy();
  m.nodes[model('fct_orders')]!.columns.order_total!.data_type = 'numeric(12,2)';
  addModel(m, 'fct_order_refunds', 'models/marts', [model('fct_orders')], 'One row per refunded order.');
  return m;
}

export const compareSample = (): CompareInput => ({ baseline: JSON.stringify(baseline()), current: JSON.stringify(current()) });
