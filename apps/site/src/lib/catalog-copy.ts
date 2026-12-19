/** Short card copy only. Full summaries still feed search, tool pages and metadata. */
const descriptions: Readonly<Record<string, string>> = {
  'DAT-01': 'Count missing and distinct values and see each column’s distribution.',
  'DAT-02': 'Validate JSON, format or minify it, and sort nested keys.',
  'DAT-03': 'Preview the first rows of a file and inspect its schema and metadata.',
  'DAT-05': 'Flatten nested JSON or NDJSON into CSV and preview how arrays expand.',
  'DAT-04': 'Convert a file between CSV, JSON, NDJSON and Parquet and check its types.',
  'DAT-07': 'Compare schemas and find added, removed or changed rows by key.',
  'DAT-12': 'Draft dbt tests, SodaCL checks or a Great Expectations suite from a file.',
  'DAT-23': 'Find missing partitions, empty files and late arrivals in a folder or listing.',
  'DAT-24': 'Find overlaps, gaps and conflicting current rows in dimension history.',
  'DAT-18': 'Predict join row counts and spot unmatched keys and fan-out.',
  'DAT-19': 'Diagnose CSV loading problems and repair only the issues you choose.',
  'DBX-07': 'Inspect Delta commits, schema changes and small files in the transaction log.',
  'IDN-01': 'Decode JWT claims and check expiry. Signatures are not verified.',
  'NET-01': 'Calculate IPv4 subnet ranges and masks, and see if a block is public or private.',
  'NET-02': 'Identify private, loopback and other special IPv4 ranges.',
  'NET-03': 'Find overlaps, split IPv4 and IPv6 networks, and aggregate routes.',
  'OBS-03': 'Calculate time and event error budgets and project when they’ll run out.',
  'ORC-01': 'Explain a cron expression and preview the next five runs for your scheduler.',
  'ORC-02': 'See Airflow run times, logical dates and data intervals on a timeline.',
  'ORC-03': 'Convert times across zones and spot skipped or repeated hours.',
  'ORC-04': 'Convert Unix timestamps to ISO dates and back with nanosecond precision.',
  'ORC-11': 'Explore dbt failures, slow models, test coverage and lineage.',
  'ORC-14': 'See which rows an incremental load misses or reads twice, run by run.',
  'SNF-01': 'Find idle compute credits in your Snowflake metering export.',
  'SQL-04': 'Run read-only SQL queries on local CSV, JSON and Parquet files.',
  'SQL-07': 'Generate an editable CREATE TABLE statement from a file’s schema.',
  'SQL-12': 'Translate date formats across SQL dialects, Java and Python.',
  'SQL-13': 'Map column types across warehouses and flag conversion risks.',
  'SQL-24': 'Generate a dim_date table with 4-5-4 fiscal periods, CSV and SQL.',
  'SWE-01': 'Encode or decode text with Base64, Base64URL or URL encoding.',
  'SWE-04': 'Hash text or files and generate UUIDs and ULIDs.',
  'SWE-08': 'Find records and pagination in API responses, and catch repeated pages.',
};

export function catalogDescription(id: string): string | undefined {
  return descriptions[id];
}
