import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  convertEpoch,
  MAX_INPUT_BYTES,
  type EpochInput,
  type EpochOptions,
  type EpochOutput,
} from './logic.ts';
export const orc04Tool: ToolDef<EpochInput, EpochOptions, EpochOutput> = {
  id: 'ORC-04',
  slug: 'unix-epoch-converter',
  name: 'Unix Epoch Converter',
  summary:
    'Convert integer seconds, milliseconds, microseconds or nanoseconds to ISO UTC and back with exact sub-second precision.',
  keywords: ['unix time', 'timestamp', 'epoch time', 'posix time', 'milliseconds', 'datetime', 'unix timestamp', 'epoch ms'],
  category: 'orchestration',
  roles: ['D', 'P', 'S'],
  inputs: ['Text'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({ value: z.string() }),
  optionsSchema: z.object({
    direction: z.enum(['epoch-to-iso', 'iso-to-epoch']),
    unit: z.enum([
      'auto',
      'seconds',
      'milliseconds',
      'microseconds',
      'nanoseconds',
    ]),
  }),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      '2 KiB UTF-8 input. Signed decimal integer epochs only; outer whitespace is ignored. No scientific notation or floating-point epochs.',
      'UTC years 0000–9999, proleptic Gregorian calendar, T or a space between date and time, Z or ±HH:MM offset, up to 9 fractional digits. No leap seconds, naive timestamps, 24:00 or unknown -00:00 offsets.',
      'Numeric offsets allow hours 00–23 and minutes 00–59. The normalized UTC instant must remain in the supported year range.',
      'Auto uses absolute magnitude: <10^11 seconds; <10^14 milliseconds; <10^17 microseconds; otherwise nanoseconds. This is a heuristic. Explicit units are safer for small or historical values.',
      'All epoch outputs are decimal strings. Coarser integer units floor toward negative infinity; finer sub-second information remains exact in ISO and nanoseconds. No timezone lookup or live clock runs.',
    ],
  },
  sample: {
    label: 'Y2038 boundary',
    input: { value: '2147483647' },
    options: { direction: 'epoch-to-iso', unit: 'seconds' },
  },
  related: ['ORC-03', 'IDN-01', 'SWE-04'],
  async run(input, options) {
    return convertEpoch(input, options);
  },
};
