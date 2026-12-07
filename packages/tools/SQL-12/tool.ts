import { z } from 'zod';
import type { ToolDef } from '@dataopskit/core';
import {
  DIALECTS,
  MAX_INPUT_BYTES,
  translateFormat,
  type Dialect,
  type TranslateInput,
  type TranslateOptions,
  type TranslateOutput,
} from './logic.ts';

export const sql12Tool: ToolDef<TranslateInput, TranslateOptions, TranslateOutput> = {
  id: 'SQL-12',
  slug: 'date-format-translator',
  name: 'Date Format String Translator',
  summary:
    'Translate date format strings between Snowflake, Spark, Java, Python strftime, BigQuery and PostgreSQL, token by token, with a live example and lossy-token warnings.',
  keywords: ['strftime', 'date format', 'to_char', 'to_date', 'simpledateformat', 'datetime format', 'format string'],
  category: 'sql',
  roles: ['D', 'A', 'S'],
  inputs: ['Text'],
  outputs: ['Text'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'beta',
  inputSchema: z.object({ pattern: z.string() }),
  optionsSchema: z.object({
    from: z.enum(DIALECTS as unknown as [Dialect, ...Dialect[]]),
  }),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      '2 KiB format string. Formatting semantics only: parse-only behaviour (lenient widths, optional sections, FX) is not modelled.',
      'Names and AM/PM assume English (en-US or the C locale). Java and Spark week fields follow the formatter locale; the example uses en-US.',
      'The example is a fixed instant, 2024-03-07 15:04:05.123456789 at −05:00 (EST). Two patterns can agree on it and still differ on other dates; those cases are flagged.',
      'ISO 8601 is a reference notation (YYYY-MM-DDThh:mm:ss), not a function argument. Snowflake, Python and BigQuery quoting of unusual characters follows their docs where they say anything; gaps are flagged, never guessed.',
    ],
  },
  sample: {
    label: 'Snowflake ISO timestamp',
    input: { pattern: 'YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM' },
    options: { from: 'snowflake' },
  },
  related: ['ORC-04', 'ORC-03', 'SQL-04'],
  async run(input, options) {
    return translateFormat(input, options);
  },
};
