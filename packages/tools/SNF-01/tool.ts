import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import { analyze, MAX_BYTES, MAX_ROWS, REQUIRED_COLUMNS, type Report } from './logic.ts';
import { sample } from './sample.ts';

export const snf01Tool: ToolDef<string, Record<string, never>, Report> = {
  id: 'SNF-01',
  slug: 'snowflake-warehouse-idle-credits',
  name: 'Snowflake Warehouse Idle Credits',
  summary:
    'Compare hourly compute credits with query attribution in your own Snowflake metering export.',
  keywords: ['warehouse cost', 'snowflake cost', 'credits', 'finops', 'idle warehouse', 'auto suspend', 'metering', 'cost'],
  category: 'snowflake',
  roles: ['D', 'P', 'A'],
  inputs: ['Text', 'File'],
  outputs: ['JSON'],
  // A metering export is a CSV whose header names every required column.
  detects: [{ extensions: ['.csv'], csvColumns: REQUIRED_COLUMNS, label: 'Snowflake WAREHOUSE_METERING_HISTORY export' }],
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.string(),
  optionsSchema: z.object({}).strict(),
  limits: {
    maxInputBytes: MAX_BYTES,
    maxRows: MAX_ROWS,
    notes: [
      'CSV up to 16 MiB, 100,000 records, and 256 columns. Timestamps must include an explicit offset (such as Z or ±HH:MM).',
      'Credits describe the warehouse-hours present in your export. Adaptive Warehouses have no query attribution in this view.',
      'Recent attribution can take six hours to arrive. Missing attribution alone cannot identify the cause.',
      'Partial totals cover only rows with both measures. This export cannot establish idle duration, oversizing, or auto-suspend savings.',
    ],
  },
  sample: { input: sample, options: {}, label: 'Two weeks of warehouse usage' },
  related: ['ORC-01', 'SQL-04', 'ORC-11'],
  async run(csv) {
    return analyze(csv);
  },
};
