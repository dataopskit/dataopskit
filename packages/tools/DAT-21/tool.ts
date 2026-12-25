import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  compareLists,
  MAX_INPUT_BYTES,
  MAX_ITEMS_PER_LIST,
  RESULT_GROUPS,
  type CompareListsInput,
  type CompareListsOptions,
  type CompareListsOutput,
} from './logic.ts';
import { SQL_LIST_DIALECTS, SQL_LIST_FORMATS, SQL_VALUE_TYPES } from '@dataopskit/sql-list';

export const DEFAULT_INPUT: CompareListsInput = {
  listA: [
    '007',
    '014',
    'ORD-1001',
    'ORD-1002',
    'ORD-1002',
    'Alice',
    'bob ',
    "O'Brien",
    'NULL',
    '',
  ].join('\n'),
  listB: [
    '007',
    '7',
    'ORD-1001',
    'ORD-1003',
    'ORD-1003',
    'alice',
    'bob',
    "O'Brien",
    'C:\\exports\\q4',
  ].join('\n'),
};

export const DEFAULT_OPTIONS: CompareListsOptions = {
  ignoreCase: false,
  trimWhitespace: false,
  sqlGroup: 'onlyA',
  sqlDialect: 'snowflake',
  sqlFormat: 'in',
  sqlValueType: 'auto',
  sqlDeduplicate: true,
  sqlSkipNulls: true,
};

export const dat21Tool: ToolDef<CompareListsInput, CompareListsOptions, CompareListsOutput> = {
  id: 'DAT-21',
  slug: 'compare-two-lists',
  name: 'List Comparator',
  summary:
    'Paste two lists to find values only in A, only in B, in both, repeats, case or space near-matches, and copy any group as a SQL IN or VALUES list.',
  keywords: [
    'compare two lists',
    'compare lists',
    'list diff',
    'set difference',
    'vlookup',
    'sql in clause',
    'sql in list',
    'values list',
    'reconcile ids',
    'near match',
  ],
  category: 'data',
  roles: ['D', 'A', 'S'],
  inputs: ['Text'],
  outputs: ['Table', 'SQL', 'Text'],
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ listA: z.string(), listB: z.string() }).strict(),
  optionsSchema: z
    .object({
      ignoreCase: z.boolean(),
      trimWhitespace: z.boolean(),
      sqlGroup: z.enum(RESULT_GROUPS),
      sqlDialect: z.enum(SQL_LIST_DIALECTS),
      sqlFormat: z.enum(SQL_LIST_FORMATS),
      sqlValueType: z.enum(SQL_VALUE_TYPES),
      sqlDeduplicate: z.boolean(),
      sqlSkipNulls: z.boolean(),
    })
    .strict(),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    maxRows: MAX_ITEMS_PER_LIST,
    notes: [
      `Up to ${MAX_INPUT_BYTES / (1024 * 1024)} MiB combined and ${MAX_ITEMS_PER_LIST.toLocaleString('en-US')} lines per list. Live comparison pauses above 128 KiB until you select Compare lists.`,
      'Compares one value per line verbatim by default (007 and 7 differ). Multi-column pastes are flagged rather than split automatically.',
      'Pasted lists often contain customer IDs or emails, so everything stays in this tab and no share links are created.',
      'SQL quoting follows documented lexical rules for each database. DuckDB IN and VALUES output is executed in CI; Snowflake, Databricks, BigQuery and PostgreSQL output should be reviewed before running in production.',
      'With "Remove duplicates" unticked, "In both" keeps paired occurrences (min of List A and List B counts, like SQL INTERSECT ALL) in List A’s order and spelling.',
    ],
  },
  sample: {
    label: 'Order IDs with leading zeros, duplicates, and case/space near-matches',
    input: DEFAULT_INPUT,
    options: DEFAULT_OPTIONS,
  },
  related: ['DAT-20', 'DAT-07'],
  async run(input, options) {
    return compareLists(input, options);
  },
};
