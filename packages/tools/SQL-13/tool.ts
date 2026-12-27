import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import { MAX_INPUT_BYTES, MAX_LINES, MAX_NESTING_DEPTH, mapTypes, PLATFORMS, type MapperInput, type MapperOptions, type MapperOutput, type Platform } from './logic.ts';

const platform = z.enum(PLATFORMS as unknown as [Platform, ...Platform[]]);

/** The sample: a Teradata customer table moving to Snowflake, with the usual traps. */
export const SQL13_SAMPLE_TYPES = `customer_id INTEGER NOT NULL,
customer_name VARCHAR(200) CHARACTER SET UNICODE NOT CASESPECIFIC,
country_code CHAR(2) CHARACTER SET LATIN,
balance DECIMAL(18,2),
credit_score NUMBER,
is_active BYTEINT,
opened_at TIMESTAMP(6),
updated_at TIMESTAMP(6) WITH TIME ZONE,
tenure INTERVAL DAY(4) TO SECOND(6),
preferences JSON`;

export const sql13Tool: ToolDef<MapperInput, MapperOptions, MapperOutput> = {
  id: 'SQL-13',
  slug: 'data-type-mapper',
  name: 'Warehouse Data Type Mapper',
  summary:
    'Map column types between Snowflake, Databricks Delta, BigQuery, PostgreSQL, Teradata and DuckDB, with precision, time zone and compatibility pitfalls flagged.',
  keywords: ['type mapping', 'data types', 'type conversion', 'migration', 'column types', 'varchar', 'timestamp_ntz'],
  category: 'sql',
  roles: ['D', 'P'],
  inputs: ['Text', 'SQL'],
  outputs: ['SQL'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({ types: z.string() }),
  optionsSchema: z.object({ source: platform, target: platform }).strict(),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      `Up to ${MAX_LINES} types or column lines, 16 KiB in all, and up to ${MAX_NESTING_DEPTH} levels of type nesting. One type per line, or a CREATE TABLE column list; constraints, defaults and comments are dropped.`,
      'Types only: no data is read, so value ranges, text lengths and time zones in the data are not checked. Ratings say what to check, not what the data holds.',
      'Mappings follow each vendor’s documentation as checked on 2026-12-06 (sources in the guide). Teradata defaults are unverified. Account settings, such as Snowflake TIMESTAMP_TYPE_MAPPING, can change what a type means.',
      'Not covered: spatial types, ranges, PostgreSQL enums and domains, Teradata PERIOD and user-defined types, and collations.',
    ],
  },
  sample: {
    label: 'Teradata customer table to Snowflake',
    input: { types: SQL13_SAMPLE_TYPES },
    options: { source: 'teradata', target: 'snowflake' },
  },
  related: ['SQL-07', 'SQL-12', 'DBX-07'],
  async run(input, options) {
    return mapTypes(input, options);
  },
};
