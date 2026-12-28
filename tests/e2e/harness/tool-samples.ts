/** The "Try a sample" result each live tool shows, keyed by its slug. Shared by the reflow and markup audits. */
export const sample = 'Try a sample';

export interface Sample {
  output: string;
  scrolls?: boolean;
  /** The buttons that show the sample result, in order, when it is not the one "Try a sample". */
  actions?: readonly string[];
}

/** The buttons to click, in order, for a tool's sample result. */
export const sampleActions = (tool: Sample): readonly string[] => tool.actions ?? [sample];

export const tools: Record<string, Sample> = {
  'airflow-logical-date-explainer': { output: '.orc02-table-wrap', scrolls: true },
  'api-response-inspector': { actions: ['Try a REST sample'], output: '[aria-label="Pages table"]', scrolls: true },
  'aws-arn-builder': { output: '[data-field="arn"]' },
  'base64-url-encoder': { output: '[data-field="text"]' },
  'cidr-overlap-subnet-planner': { output: '[aria-label="Overlapping pairs table"]', scrolls: true },
  'column-profiler': { actions: ['Try a CSV sample'], output: '[aria-label="Column profile"]' },
  'paste-to-table': { output: '[data-field="output"]' },
  'compare-two-lists': { output: '[aria-label="Group values preview"]' },
  'date-format-translator': { output: '[data-target="spark"] [data-field="pattern"]' },
  'data-type-mapper': { output: '[aria-label="Mapped types table"]', scrolls: true },
  'dim-date-fiscal-calendar': { output: '[aria-label="Calendar preview table"]', scrolls: true },
  'duplicate-finder': { output: '.dat22-group-card:first-child .studio-table-wrap', scrolls: true },
  'csv-json-parquet-converter': { actions: ['Try a CSV sample'], output: '.studio-convert [aria-label="Schema"]' },
  'data-diff': { output: '[aria-label="Changed rows"]', scrolls: true },
  'csv-file-load-doctor': { output: '[aria-label="Ragged records"]' },
  'delta-log-explorer': { output: '[aria-label="Commit history table"]', scrolls: true },
  'dbt-artifact-analyzer': { output: '[aria-label="Failures and warnings table"]' },
  'data-quality-rule-generator': { actions: ['Try a CSV sample'], output: '.studio-rules textarea' },
  'hash-uuid-workbench': { output: '[data-field="sha256-hex"]' },
  'incremental-load-simulator': { output: '.orc14-stage', scrolls: true },
  'ipv4-address-classifier': { output: '[data-field="address"]' },
  'ipv4-cidr-calculator': { output: '[data-field="network"]' },
  'json-flattener': { output: '[aria-label="Flattened rows"]' },
  'json-formatter': { output: '[data-field="Root type"]' },
  'file-manifest-checker': { output: '.dat23-results' },
  'scd-type-2-debugger': { output: '.dat24-results' },
  'join-checker': { output: '[aria-label="Repeated keys"]', scrolls: true },
  'jwt-inspector': { output: '[data-field="claims"]' },
  'parquet-csv-json-viewer': { actions: ['Try a CSV sample'], output: '.studio-preview [aria-label="All 6 records"]', scrolls: true },
  'scheduler-cron-lab': { output: '[aria-label="Cron explanation"] [data-field="fields"]' },
  'schema-to-ddl': { actions: ['Try a CSV sample'], output: '.studio-ddl textarea' },
  'slo-error-budget-calculator': { output: '[data-field="budgetPercent"]' },
  'snowflake-warehouse-idle-credits': { output: '[aria-label="Report"]' },
  // SQL Studio's one sample action loads the sample; Run runs it (#34).
  'sql-studio': { output: '.studio-sql .studio-table-wrap', actions: ['Load sample data', 'Run'] },
  'unix-epoch-converter': { output: '[data-field="isoUtc"]' },
  'utc-timezone-converter': { output: '[data-field="localIso"]' },
  'text-json-yaml-diff': { output: '[data-field="diff"]' },
  'yaml-json-toml-converter': { output: '[data-field="summary"]' },
};
