import { z } from 'zod';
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
});

export const orc03Tool: ToolDef<TimezoneInput, TimezoneOptions, TimezoneOutput> = {
  id: 'ORC-03',
  slug: 'utc-timezone-converter',
  name: 'UTC & Timezone Converter',
  summary:
    'Convert an explicit ISO 8601 instant (UTC or offset) into any IANA timezone, with date-specific DST offsets and Unix epoch seconds.',
  keywords: ['timezone', 'time zone', 'dst', 'daylight saving', 'iso 8601', 'utc offset', 'tz database'],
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
      'Requires ISO 8601 with seconds and Z or an explicit ±HH:mm offset (years 1000–9999; maximum offset ±14:00).',
      'Bare local wall-clock times without an offset are rejected intentionally to prevent DST ambiguity.',
      'Leap seconds (:60) are not supported.',
      'Timezone offsets and DST rules come from your browser or runtime IANA timezone database.',
    ],
  },
  sample: {
    label: '2026-12-02T18:30:00Z → Asia/Kolkata',
    input: { instant: '2026-12-02T18:30:00Z' },
    options: { timezone: 'Asia/Kolkata' },
  },
  related: ['NET-01', 'IDN-01'],
  async run(input, options) {
    return convertTimezone(input, options);
  },
};

export default orc03Tool;
