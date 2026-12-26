import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import { DATA_FILE_DETECTS } from '@dataopskit/tool-dat-03';
import { FILE_LIMITS, formatLimit, PARQUET_DATA_LIMIT } from '@dataopskit/tool-dat-03/logic';
import { EXPORT_ROW_CAP } from '@dataopskit/tool-dat-03/export';
import { MAX_GROUPS_PREVIEW, MAX_KEYS, MAX_ROWS_PER_GROUP, type DuplicateOptions } from './logic.ts';

export const SAMPLE_CSV = [
  'order_id,customer_code,status,amount,updated_at',
  '1001,CUST-10,paid,42.50,2026-12-01',
  '1001,CUST-10,paid,42.50,2026-12-01',
  '1002,CUST-10,pending,18.00,2026-12-01',
  '1002,CUST-10,paid,18.00,2026-12-03',
  '1003,cust-10,paid,95.00,2026-12-02',
  '1004,CUST-20,paid,12.00,2026-12-02',
  '1005,CUST-20 ,paid,15.00,2026-12-02',
  ',CUST-30,open,5.00,2026-12-01',
  ',CUST-30,open,5.00,2026-12-02',
  '1006,CUST-40,paid,60.00,2026-12-04',
].join('\n');

export const SAMPLE_FILE_NAME = 'orders-with-duplicates.csv';

export const SAMPLE_OPTIONS: DuplicateOptions = {
  keyMode: 'columns',
  keys: ['order_id'],
  nulls: 'equal',
  keepRule: 'max',
  orderColumn: 'updated_at',
};

export const dat22Tool: ToolDef<{ fileName: string }, DuplicateOptions, { status: string }> = {
  id: 'DAT-22',
  slug: 'duplicate-finder',
  name: 'Duplicate Finder',
  summary:
    'Open a CSV, Parquet or JSON file to find repeated keys or rows, inspect conflicting columns side by side, and download duplicates or a deduplicated file.',
  keywords: [
    'duplicate finder',
    'duplicates',
    'find duplicates',
    'duplicate rows',
    'deduplicate csv',
    'deduplicate parquet',
    'remove duplicates',
    'unique key check',
    'repeated keys',
  ],
  category: 'data',
  roles: ['D', 'A'],
  inputs: ['File'],
  outputs: ['Table', 'File'],
  detects: DATA_FILE_DETECTS,
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ fileName: z.string() }).strict(),
  optionsSchema: z
    .object({
      keyMode: z.enum(['columns', 'whole-row']),
      keys: z.array(z.string()).max(MAX_KEYS),
      nulls: z.enum(['equal', 'distinct']),
      keepRule: z.enum(['first', 'last', 'max', 'min']),
      orderColumn: z.string(),
    })
    .strict(),
  limits: {
    maxRows: EXPORT_ROW_CAP,
    notes: [
      `Parquet up to ${formatLimit(FILE_LIMITS.Parquet)} holding up to ${formatLimit(PARQUET_DATA_LIMIT)} of data uncompressed, CSV and JSON up to ${formatLimit(FILE_LIMITS.CSV)}.`,
      `Shows the top ${MAX_GROUPS_PREVIEW} repeated key groups (up to ${MAX_ROWS_PER_GROUP} rows each) on screen. Downloads include every matching row up to ${EXPORT_ROW_CAP.toLocaleString('en-US')} rows.`,
      'JSON and NDJSON downloads are refused when a floating-point column holds NaN or Infinity, which JSON has no form for. CSV and Parquet keep them.',
      'Keys match exactly by default (letter case and surrounding spaces matter). Near-matches on text key columns are flagged as a warning.',
      'Deduplication never chooses a surviving row silently: you choose first in file, last in file, or largest/smallest value in a column, and ties are reported before download.',
      'Everything runs locally in DuckDB-WASM. No file data leaves this browser tab, and no share links are created.',
    ],
  },
  sample: {
    label: 'Orders CSV with exact copies, versioned conflicts, NULL keys, and case/space near-matches',
    input: { fileName: SAMPLE_FILE_NAME },
    options: SAMPLE_OPTIONS,
  },
  related: ['DAT-07', 'DAT-18', 'DAT-01'],
  async run() {
    return { ok: true, output: { status: 'interactive' }, diagnostics: [] };
  },
};
