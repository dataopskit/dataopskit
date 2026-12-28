// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  convertConfig,
  MAX_INPUT_BYTES,
  type ConverterInput,
  type ConverterOptions,
  type ConverterOutput,
} from './logic.ts';

const SAMPLE_YAML = `# Service deployment config (YAML 1.2 Core Schema)
defaults: &service_defaults
  retries: 3
  timeout_seconds: 30

service:
  name: orders-ingest
  account_id: 9007199254740993123
  feature_flag: on
  region: NO
  runtime: *service_defaults
  200: ok
`;

export const swe07Tool: ToolDef<ConverterInput, ConverterOptions, ConverterOutput> = {
  id: 'SWE-07',
  slug: 'yaml-json-toml-converter',
  name: 'YAML, JSON & TOML Converter',
  category: 'software',
  roles: ['D', 'P', 'S'],
  inputs: ['Text'],
  outputs: ['Text', 'JSON'],
  summary:
    'Validate and convert YAML, JSON and TOML with line/column errors, exact large integers and explicit lossy-conversion warnings.',
  keywords: [
    'yaml',
    'yml',
    'json',
    'toml',
    'check yaml',
    'yaml to json',
    'json to yaml',
    'toml to json',
    'json to toml',
    'yaml to toml',
    'toml to yaml',
    'pyproject.toml',
    'dbt_project.yml',
    'databricks.yml',
    'config converter',
    'yaml validator',
    'toml validator',
  ],
  status: 'beta',
  detects: [
    { extensions: ['.yaml', '.yml'], label: 'YAML' },
    { extensions: ['.toml'], label: 'TOML' },
  ],
  shareInput: 'never',
  network: 'assets-only',
  inputSchema: z.object({
    text: z.string(),
  }),
  optionsSchema: z.object({
    sourceFormat: z.enum(['auto', 'yaml', 'json', 'toml']).default('auto'),
    targetFormat: z.enum(['json', 'yaml', 'toml']).default('json'),
    indent: z.union([z.literal(2), z.literal(4)]).default(2),
  }),
  sample: {
    label: 'YAML config with anchor, comments, large ID and YAML 1.1 words',
    input: { text: SAMPLE_YAML },
    options: {
      sourceFormat: 'auto',
      targetFormat: 'json',
      indent: 2,
    },
  },
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      'Accepts up to 1 MiB of UTF-8 text; live conversion as you type pauses above 64 KiB until you click Convert.',
      'YAML uses YAML 1.2 Core Schema only (no custom tags, no code execution); alias expansion is capped at 100 aliases, 200,000 values and 8 MiB of repeated text to guard against billion-laughs payloads.',
      'Output is limited to 8 MiB: deep nesting, aliases and TOML table paths can make a small file grow a lot.',
      'Comments are dropped on conversion, YAML anchors and aliases are expanded in place, TOML rejects nulls and non-table roots, integers above 2^53 and long decimals stay exact in JSON and YAML text but may be rounded by readers such as JSON.parse, and long decimals are rounded to 64-bit floats in TOML.',
      'Config files often hold credentials: shared links are disabled.',
    ],
  },
  related: ['DAT-02', 'DAT-05', 'SWE-03'],
  async run(input, options) {
    return convertConfig(input, options);
  },
};
