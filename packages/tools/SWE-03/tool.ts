import type { ToolDef } from '@dataopskit/core';
import { z } from '@dataopskit/core/zod';
import { MAX_BYTES, run, type Input, type Output, type Options } from './logic.ts';

export const swe03Tool: ToolDef<Input, Options, Output> = {
  id: 'SWE-03',
  slug: 'text-json-yaml-diff',
  name: 'Text, JSON and YAML Diff',
  category: 'software',
  status: 'beta',
  roles: ['S', 'D', 'P'],
  inputs: ['Text'],
  outputs: ['Text'],
  summary:
    'Compare two versions of a config by key path, or review inserted and removed text lines. See value and type changes.',
  keywords: ['diff', 'compare configs', 'line differences', 'json diff', 'yaml diff', 'key paths', 'compare text'],
  detects: [{ extensions: ['.yaml', '.yml'], label: 'YAML' }],
  network: 'assets-only',
  shareInput: 'never',
  inputSchema: z.object({ before: z.string(), after: z.string() }),
  optionsSchema: z.object({ format: z.enum(['text', 'json', 'yaml']) }),
  sample: {
    label: 'Deployment settings',
    input: {
      before: 'service: orders\nreplicas: 2\nregions: [east, west]\ndebug: true',
      after: 'regions: [east, north]\nservice: orders\nreplicas: "2"\ntimeout: 30',
    },
    options: { format: 'yaml' },
  },
  limits: {
    maxInputBytes: MAX_BYTES,
    notes: [
      '128 KiB per side. Text compares up to two million line pairs after trimming matching ends. Line endings are normalized.',
      'Lists compare by position. Inserting an item can change every subsequent position. Added and removed containers count once.',
      'One YAML 1.2 document with string keys per side. Aliases are limited to 100 expansions and 8 MiB of repeated text. YAML numbers are compared without rounding.',
      'Shows and copies the first 500 changes. Long paths and values are shortened after 500 characters.',
    ],
  },
  related: ['SWE-07', 'DAT-02', 'DAT-07'],
  async run(input, options) {
    return run(input, options);
  },
};
