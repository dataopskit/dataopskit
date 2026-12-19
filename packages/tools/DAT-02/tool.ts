import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  formatJson,
  MAX_INPUT_BYTES,
  TIMEOUT_MS,
  type JsonInput,
  type JsonOptions,
  type JsonOutput,
} from './logic.ts';
export const dat02Tool: ToolDef<JsonInput, JsonOptions, JsonOutput> = {
  id: 'DAT-02',
  slug: 'json-formatter',
  name: 'JSON Formatter & Validator',
  summary:
    'Validate strict JSON, pretty-print or minify it, sort nested object keys and inspect document statistics locally.',
  keywords: ['json lint', 'pretty print', 'beautify', 'minify', 'prettify', 'validate json', 'json viewer'],
  category: 'data',
  roles: ['D', 'A', 'P', 'S'],
  inputs: ['Text'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({ text: z.string() }),
  optionsSchema: z.object({
    mode: z.enum(['pretty', 'compact']),
    indent: z.enum(['2', '4', 'tab']),
    sortKeys: z.boolean(),
  }),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    timeoutMs: TIMEOUT_MS,
    notes: [
      'Strict JSON only: no comments, JSON5, trailing commas, NDJSON or schema validation.',
      '4 MiB UTF-8 input, 8 MiB output, 128 container levels and 100,000 parsed values. Browser runs stop after 5 seconds and can be cancelled.',
      'JSON.parse keeps the last duplicate key. JavaScript numbers can round large integers and decimals; quote exact values as strings. Non-finite parsed numbers are refused.',
      'Key sorting uses UTF-16 lexical order, including numeric-looking keys; array order is preserved. This is not cryptographic JSON canonicalization.',
      'Error locations are shown only when the native parser provides them. Offsets are zero-based UTF-16 code units; lines and columns are one-based.',
      'The secret warning beside the share option only checks key names and JWT-shaped text. It can miss secrets and flag harmless names, and its silence does not make a document safe to share.',
    ],
  },
  sample: {
    label: 'Daily orders pipeline',
    input: {
      text: '{"pipeline":"daily_orders","enabled":true,"owners":["data","platform"],"retries":3}',
    },
    options: { mode: 'pretty', indent: '2', sortKeys: false },
  },
  related: ['DAT-03', 'IDN-01'],
  async run(input, options) {
    return formatJson(input, options);
  },
};
