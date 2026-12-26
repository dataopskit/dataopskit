import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import { flatten, MAX_BYTES, MAX_COLUMNS, MAX_ROWS, TIMEOUT_MS, type Options, type Table } from './logic.ts';

export const dat05Tool: ToolDef<{ text: string }, Options, Table> = {
  id: 'DAT-05',
  slug: 'json-flattener',
  name: 'JSON Flattener',
  summary: 'Flatten nested JSON or NDJSON into CSV. See the table size, expand arrays and resolve duplicate column names locally.',
  keywords: ['json to csv', 'flatten json', 'explode arrays', 'unnest', 'ndjson to csv', 'jsonl', 'nested json to table'],
  category: 'data',
  roles: ['D', 'A', 'P', 'S'],
  inputs: ['Text', 'File'],
  outputs: ['Table', 'Text'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({ text: z.string() }),
  optionsSchema: z.object({
    separator: z.enum(['.', '_', '/']),
    arrays: z.enum(['keep', 'explode', 'index']),
    collisions: z.enum(['suffix', 'first', 'error']),
    depth: z.number().int().min(1).max(32),
  }),
  limits: {
    maxInputBytes: MAX_BYTES, maxRows: MAX_ROWS, maxColumns: MAX_COLUMNS, timeoutMs: TIMEOUT_MS,
    notes: [
      'UTF-8 JSON or NDJSON up to 2 MiB, 128 nested levels and 300,000 tokens. Each step stops after 8 seconds. A name repeated in one object keeps its last value, with a warning.',
      'Up to 50,000 rows, 200 columns, 500,000 cells and 8 MiB of CSV. Preview shows the first 25 rows. Array expansion multiplies sibling lengths.',
      'CSV loses types. Missing, null and empty strings all become blank. Import untrusted CSV as text to avoid running spreadsheet formulas.',
    ],
  },
  sample: {
    label: 'Orders with line items',
    input: { text: '[\n  {"order": 101, "buyer": {"name": "Ana"}, "items": [{"sku":"A"}, {"sku":"B"}]},\n  {"order": 102, "buyer": {"name": "Ben"}, "items": [{"sku":"C"}]}\n]' },
    options: { separator: '.', arrays: 'explode', collisions: 'suffix', depth: 8 },
  },
  related: ['DAT-02', 'DAT-03', 'DAT-04'],
  async run(input, options) {
    return flatten(input.text, options);
  },
};
