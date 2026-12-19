import { z } from '@dataopskit/core/zod';
import type { FileMatcher, ToolDef } from '@dataopskit/core';
import {
  analyzeArtifacts,
  DEFAULT_LINEAGE_DEPTH,
  MAX_LINEAGE_DEPTH,
  MAX_LINEAGE_ENTRIES,
  MAX_MANIFEST_BYTES,
  MAX_NODES,
  MAX_RESULTS,
  MAX_RUN_RESULTS_BYTES,
  type Orc11Input,
  type Orc11Options,
  type Orc11Output,
} from './logic.ts';
import { MAX_COMPARE_BYTES } from './compare.ts';
import sampleManifest from './fixtures/sample/manifest.json';
import sampleRunResults from './fixtures/sample/run_results.json';

const MIB = 1024 * 1024;

export const orc11InputSchema = z.object({
  manifest: z.string().max(MAX_MANIFEST_BYTES, `manifest.json is larger than ${MAX_MANIFEST_BYTES / MIB} MiB.`),
  runResults: z.string().max(MAX_RUN_RESULTS_BYTES, `run_results.json is larger than ${MAX_RUN_RESULTS_BYTES / MIB} MiB.`),
});

export const orc11OptionsSchema = z.object({
  focus: z.string().max(2048, 'The lineage resource ID is too long.'),
  direction: z.enum(['both', 'up', 'down']),
  depth: z
    .number({ error: 'Enter a lineage depth.' })
    .int('The lineage depth must be a whole number.')
    .min(1, 'The lineage depth must be at least 1.')
    .max(MAX_LINEAGE_DEPTH, `The lineage depth must be ${MAX_LINEAGE_DEPTH} or less.`),
});

/**
 * Home drop zone (issue #62): dbt writes `metadata` first, then `nodes` (a manifest) or `results`
 * (run results), so both keys are in the first bytes even of a large, minified artifact.
 */
export const ORC11_DETECTS: readonly FileMatcher[] = [
  { jsonKeys: ['metadata', 'nodes'], label: 'dbt manifest.json', maxInputBytes: MAX_MANIFEST_BYTES },
  { jsonKeys: ['metadata', 'results'], label: 'dbt run_results.json', maxInputBytes: MAX_RUN_RESULTS_BYTES },
];

export const ORC11_SAMPLE_INPUT: Orc11Input = {
  manifest: JSON.stringify(sampleManifest),
  runResults: JSON.stringify(sampleRunResults),
};

export const orc11Tool: ToolDef<Orc11Input, Orc11Options, Orc11Output> = {
  id: 'ORC-11',
  slug: 'dbt-artifact-analyzer',
  name: 'dbt Artifact Analyzer',
  summary:
    'Open dbt manifest.json and run_results.json to see failed models and tests, the slowest models, test and documentation coverage, and lineage. Compare two manifests to see what a change removed.',
  keywords: ['dbt', 'dbt manifest viewer', 'manifest.json', 'run_results.json', 'dbt test failures', 'dbt lineage', 'dbt docs', 'model timing', 'dbt manifest diff'],
  category: 'orchestration',
  roles: ['D', 'A', 'P'],
  inputs: ['File', 'JSON'],
  outputs: ['Table', 'Graph'],
  detects: ORC11_DETECTS,
  network: 'assets-only',
  // Artifacts hold compiled SQL, file paths, database names and error messages.
  shareInput: 'never',
  status: 'beta',
  inputSchema: orc11InputSchema,
  optionsSchema: orc11OptionsSchema,
  limits: {
    maxInputBytes: MAX_MANIFEST_BYTES,
    notes: [
      `manifest.json up to ${MAX_MANIFEST_BYTES / MIB} MiB and ${MAX_NODES.toLocaleString('en-US')} resources; run_results.json up to ${MAX_RUN_RESULTS_BYTES / MIB} MiB and ${MAX_RESULTS.toLocaleString('en-US')} results. Both are read in this tab and never uploaded.`,
      'Reads manifest v12 and run_results v6, which dbt 1.8 to 2.0 write. Older versions back to manifest v7 and run_results v4 (dbt 1.3) are read with a warning.',
      'A static snapshot of the files you open: no live warehouse metadata, query history or row counts beyond what dbt recorded. SQL and Jinja in the artifacts are never run.',
      `Coverage counts the root project's models and generic, singular and unit tests. Lineage follows depends_on, up to ${MAX_LINEAGE_DEPTH} levels and ${MAX_LINEAGE_ENTRIES} rows per tree, and leaves tests out.`,
      'The data dictionary lists declared column types only: warehouse types live in catalog.json, which is not read.',
      `The comparison reads two manifests of up to ${MAX_COMPARE_BYTES / MIB} MiB together. It compares what the project declares: resources, YAML columns and types, tests, descriptions and dependencies. It does not compare SQL, configuration or test severity, and it never guesses that something was renamed.`,
      'The critical path adds execution times along dependencies. dbt runs on several threads, so it is a lower bound for the run, not a schedule.',
    ],
  },
  sample: {
    label: 'Synthetic dbt build with a failed model and tests',
    input: ORC11_SAMPLE_INPUT,
    options: { focus: 'model.lakeside_analytics.fct_orders', direction: 'both', depth: DEFAULT_LINEAGE_DEPTH },
  },
  related: ['DAT-12', 'ORC-02', 'DAT-02'],
  async run(input, options) {
    return analyzeArtifacts(input, options);
  },
};

export default orc11Tool;
