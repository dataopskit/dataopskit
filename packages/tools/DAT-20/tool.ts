import type { ToolDef } from '@dataopskit/core';
import { z } from '@dataopskit/core/zod';
import { run, type Input, type Output, type Options } from './logic.ts';
import { formats } from './logic.ts';
import { MAX_INPUT_BYTES, sources } from './parse.ts';
import { SQL_LIST_DIALECTS, SQL_VALUE_TYPES } from '@dataopskit/sql-list';
export const dat20Tool: ToolDef<Input, Options, Output> = {
  id: 'DAT-20',
  slug: 'paste-to-table',
  name: 'Paste to Table',
  category: 'data',
  status: 'beta',
  roles: ['D', 'A', 'S'],
  inputs: ['Text'],
  outputs: ['Text', 'SQL'],
  summary:
    'Convert terminal, spreadsheet, Markdown and HTML tables to CSV, Markdown or SQL. Preview the rows and copy a column as an IN list.',
  keywords: [
    'psql',
    'snowsql',
    'terminal table',
    'spreadsheet paste',
    'excel paste',
    'excel to sql',
    'html table',
    'markdown to csv',
    'tsv',
    'sql insert',
  ],
  network: 'assets-only',
  shareInput: 'opt-in',
  inputSchema: z.object({ text: z.string(), table: z.string() }),
  optionsSchema: z.object({
    source: z.enum(sources),
    header: z.boolean(),
    format: z.enum(formats),
    dialect: z.enum(SQL_LIST_DIALECTS),
    column: z.number().int().min(0).max(99),
    valueType: z.enum(SQL_VALUE_TYPES),
    deduplicate: z.boolean(),
  }),
  sample: {
    label: 'Terminal query result',
    input: {
      text: " id  | customer | region\n-----+----------+-------\n 007 | O'Brien  | East\n 008 | Mei      | West\n 007 | O'Brien  | East\n(3 rows)",
      table: 'orders',
    },
    options: {
      source: 'auto',
      header: true,
      format: 'csv',
      dialect: 'duckdb',
      column: 0,
      valueType: 'auto',
      deduplicate: true,
    },
  },
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      '256 KiB, 25,000 data rows and 100 columns. Paste one rectangular table. Spans and nested HTML tables are unsupported.',
      'Terminal cells are trimmed. Use TSV for literal pipes or ambiguous wraps. INSERT and SQL Studio use text for every cell. SQL lists skip blanks and literal NULL.',
      'SQL Studio handoffs use temporary tab storage, require unique headers and must fit a 16 KiB handoff. Review SQL before running.',
    ],
  },
  related: ['DAT-21', 'SQL-04', 'DAT-19'],
  async run(input, options) {
    return run(input, options);
  },
};
