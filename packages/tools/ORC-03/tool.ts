import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  convertTimezone,
  ORC03_MAX_INPUT_BYTES,
  type TimezoneInput,
  type TimezoneOptions,
  type TimezoneOutput,
} from './logic.ts';

export const orc03InputSchema = z.object({
  instant: z
    .string()
    .max(ORC03_MAX_INPUT_BYTES, `Input exceeds the ${ORC03_MAX_INPUT_BYTES}-byte limit.`),
});

export const orc03OptionsSchema = z.object({
  timezone: z.string().max(128, 'Timezone identifier is too long.'),
  sourceTimezone: z.string().max(128, 'Timezone identifier is too long.').optional(),
  occurrence: z.enum(['earlier', 'later']).optional(),
});

export const orc03Tool: ToolDef<TimezoneInput, TimezoneOptions, TimezoneOutput> = {
  id: 'ORC-03',
  slug: 'utc-timezone-converter',
  name: 'UTC & Timezone Converter',
  summary:
    'Convert an ISO 8601 instant, or a local wall time in a source timezone, into any IANA timezone, with date-specific DST offsets, DST gaps and repeated hours called out, and Unix epoch seconds.',
  keywords: ['timezone', 'time zone', 'dst', 'daylight saving', 'iso 8601', 'utc offset', 'tz database', 'convert timestamp', 'timestamp timezone', 'timestamp to local time'],
  category: 'orchestration',
  roles: ['D', 'A', 'P', 'S'],
  inputs: ['Text'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: orc03InputSchema,
  optionsSchema: orc03OptionsSchema,
  limits: {
    maxInputBytes: ORC03_MAX_INPUT_BYTES,
    notes: [
      'Takes ISO 8601 with T or a space, seconds, and Z or an explicit ±HH:mm offset (years 1000–9999; maximum offset ±14:00), or a wall time without an offset plus the source timezone it was recorded in. Up to 9 fractional digits are accepted; digits past milliseconds are truncated (never rounded) with a note.',
      'A wall time inside a DST spring-forward gap is refused; one in a fall-back hour happens twice, so both instants are listed and you pick which one to use.',
      'Timezones need full IANA names. Abbreviations that can mean several places, such as BST or CST, are refused.',
      'Leap seconds (:60) are not supported.',
      'Timezone offsets and DST rules come from your browser or runtime IANA timezone database.',
    ],
  },
  sample: {
    label: '2026-12-02T18:30:00Z → Asia/Kolkata',
    input: { instant: '2026-12-02T18:30:00Z' },
    options: { timezone: 'Asia/Kolkata' },
  },
  related: ['ORC-04', 'ORC-01', 'SQL-12', 'OBS-03'],
  async run(input, options) {
    return convertTimezone(input, options);
  },
};

export default orc03Tool;
