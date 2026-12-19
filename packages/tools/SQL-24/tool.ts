// Loaded first so z.config({ jitless: true }) runs before schemas are built.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef } from '@dataopskit/core';
import {
  DIALECTS,
  FISCAL_MODES,
  FISCAL_YEAR_LABELS,
  generateDimDate,
  MAX_DAYS,
  MAX_YEAR,
  MIN_YEAR,
  RULE_53_MODES,
  type DimDateOptions,
  type DimDateOutput,
} from './logic.ts';

export const DEFAULT_OPTIONS: DimDateOptions = {
  startDate: '2023-01-01',
  endDate: '2029-12-31',
  tableName: 'dim_date',
  dialect: 'snowflake',
  columns: {
    dateKey: true,
    calendar: true,
    dayOfWeek: true,
    weekend: true,
    isoWeek: true,
    usWeek: true,
  },
  fiscalMode: '4-5-4',
  fiscalStartMonth: 2,
  fiscalStartDay: 1,
  weekStart: 0,
  rule53: 'nearest',
  fiscalYearLabel: 'start-year',
  replaceExisting: false,
};

export const sql24Tool: ToolDef<Record<string, never>, DimDateOptions, DimDateOutput> = {
  id: 'SQL-24',
  slug: 'dim-date-fiscal-calendar',
  name: 'dim_date & Fiscal Calendar Generator',
  summary:
    'Generate a warehouse dim_date table with 4-5-4, 4-4-5, 5-4-4 or calendar fiscal periods, 53-week years, CSV download and SQL for five dialects.',
  keywords: [
    'dim_date',
    'date dimension',
    'fiscal calendar',
    '4-5-4 calendar',
    '4-4-5 calendar',
    '5-4-4 calendar',
    'nrf calendar',
    '53 week year',
    'retail calendar',
    'date spine',
  ],
  category: 'sql',
  roles: ['D', 'A'],
  inputs: ['JSON'],
  outputs: ['Table', 'SQL', 'File'],
  network: 'assets-only',
  // Settings-only tool: all configuration lives in options, so shared links carry the calendar setup.
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({}).strict(),
  optionsSchema: z
    .object({
      startDate: z.string(),
      endDate: z.string(),
      tableName: z.string(),
      dialect: z.enum(DIALECTS),
      columns: z
        .object({
          dateKey: z.boolean(),
          calendar: z.boolean(),
          dayOfWeek: z.boolean(),
          weekend: z.boolean(),
          isoWeek: z.boolean(),
          usWeek: z.boolean(),
        })
        .strict(),
      fiscalMode: z.enum(FISCAL_MODES),
      fiscalStartMonth: z.number().int().min(1).max(12),
      fiscalStartDay: z.number().int().min(1).max(28),
      weekStart: z.union([z.literal(0), z.literal(1)]),
      rule53: z.enum(RULE_53_MODES),
      fiscalYearLabel: z.enum(FISCAL_YEAR_LABELS),
      replaceExisting: z.boolean().default(false),
    })
    .strict(),
  limits: {
    maxRows: MAX_DAYS,
    notes: [
      `Ranges from ${MIN_YEAR}-01-01 to ${MAX_YEAR}-12-31, up to ${MAX_DAYS.toLocaleString('en-US')} days (~100 years). Preview displays the first 31 rows; CSV and SQL include the full range.`,
      '52/53-week retail calendars place the 53rd week in period 12 (Q4). NRF restated comparative-year offsets are not computed.',
      'No public holidays or custom company closures are included. Week columns state their convention explicitly: ISO 8601 (Monday start, 4-day rule) and US (Sunday start, Jan 1 in week 1).',
      'Generated SQL is tested against DuckDB in CI; Snowflake, Databricks, BigQuery and PostgreSQL dialects follow published syntax and should be reviewed before deploying.',
    ],
  },
  sample: {
    label: 'NRF 4-5-4 retail calendar (2023–2029, two 53-week years)',
    input: {},
    options: DEFAULT_OPTIONS,
  },
  related: ['SQL-07', 'SQL-12', 'ORC-03'],
  async run(_input, options) {
    return generateDimDate(options);
  },
};
