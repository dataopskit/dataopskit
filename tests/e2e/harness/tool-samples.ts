/** The "Try a sample" result each live tool shows, keyed by its slug. Shared by the reflow and markup audits. */
export const sample = 'Try a sample';

export interface Sample {
  output: string;
  scrolls?: boolean;
}

export const tools: Record<string, Sample> = {
  'airflow-logical-date-explainer': { output: '.orc02-table-wrap', scrolls: true },
  'base64-url-encoder': { output: '[data-field="text"]' },
  'cidr-overlap-subnet-planner': { output: '[aria-label="Overlapping pairs table"]', scrolls: true },
  'column-profiler': { output: '[aria-label="Column profile"]' },
  'date-format-translator': { output: '[data-target="spark"] [data-field="pattern"]' },
  'data-type-mapper': { output: '[aria-label="Mapped types table"]', scrolls: true },
  'data-diff': { output: '[aria-label="Changed rows"]', scrolls: true },
  'csv-file-load-doctor': { output: '[aria-label="Ragged records"]' },
  'delta-log-explorer': { output: '[aria-label="Commit history table"]', scrolls: true },
  'dbt-artifact-analyzer': { output: '[aria-label="Failures and warnings table"]' },
  'data-quality-rule-generator': { output: '.studio-rules textarea' },
  'ipv4-address-classifier': { output: '[data-field="address"]' },
  'ipv4-cidr-calculator': { output: '[data-field="network"]' },
  'json-formatter': { output: '[data-field="Root type"]' },
  'jwt-inspector': { output: '[data-field="claims"]' },
  'parquet-csv-json-viewer': { output: '.studio-preview [aria-label="All 6 records"]', scrolls: true },
  'scheduler-cron-lab': { output: '[aria-label="Cron explanation"]' },
  'schema-to-ddl': { output: '.studio-ddl textarea' },
  'slo-error-budget-calculator': { output: '[data-field="budgetPercent"]' },
  'snowflake-warehouse-idle-credits': { output: '[aria-label="Report"]' },
  'sql-studio': { output: '.studio-sql .studio-table-wrap' },
  'unix-epoch-converter': { output: '[data-field="isoUtc"]' },
  'utc-timezone-converter': { output: '[data-field="localIso"]' },
};
