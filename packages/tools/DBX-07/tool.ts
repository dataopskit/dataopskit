import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  exploreDeltaLog,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_TOTAL_BYTES,
  MIB,
  type Dbx07Input,
  type Dbx07Options,
  type Dbx07Output,
} from './logic.ts';
import { buildSampleLog } from './sample.ts';

export const dbx07InputSchema = z.object({
  files: z
    .array(
      z.object({
        name: z.string().max(1024),
        text: z.string().max(MAX_FILE_BYTES, `A commit file is larger than ${MAX_FILE_BYTES / MIB} MiB.`),
      }),
    )
    .max(MAX_FILES, `Choose at most ${MAX_FILES.toLocaleString('en-US')} files.`),
});

export const dbx07OptionsSchema = z
  .object({
    smallMiB: z
      .number({ error: 'Enter the small-file size in MiB.' })
      .int('Use a whole number of MiB.')
      .min(1, 'The small-file size must be at least 1 MiB.')
      .max(4096, 'The small-file size must be 4,096 MiB or less.'),
    mediumMiB: z
      .number({ error: 'Enter the second size in MiB.' })
      .int('Use a whole number of MiB.')
      .min(2, 'The second size must be at least 2 MiB.')
      .max(8192, 'The second size must be 8,192 MiB or less.'),
  })
  .refine((o) => o.mediumMiB > o.smallMiB, { message: 'The second size must be larger than the small-file size.', path: ['mediumMiB'] });

export const DBX07_DEFAULT_OPTIONS: Dbx07Options = { smallMiB: 16, mediumMiB: 64 };

export const dbx07Tool: ToolDef<Dbx07Input, Dbx07Options, Dbx07Output> = {
  id: 'DBX-07',
  slug: 'delta-log-explorer',
  name: 'Delta Lake Transaction Log Explorer',
  summary:
    'Open the commit files of a Delta table\'s _delta_log to see its commit history, schema changes, protocol upgrades and small-file health.',
  keywords: ['delta log', '_delta_log', 'delta table history', 'time travel', 'spark', 'small files', 'commit log', 'databricks'],
  category: 'databricks',
  roles: ['D', 'P'],
  inputs: ['File', 'JSON'],
  outputs: ['Table'],
  detects: [
    {
      extensions: ['.json'],
      namePattern: '^\\d{20}\\.json$',
      jsonKeys: [],
      label: 'Delta transaction log commit',
      maxInputBytes: MAX_FILE_BYTES,
    },
  ],
  network: 'assets-only',
  // Commit logs name storage paths, users, notebooks, clusters and table properties.
  shareInput: 'never',
  status: 'beta',
  inputSchema: dbx07InputSchema,
  optionsSchema: dbx07OptionsSchema,
  limits: {
    maxInputBytes: MAX_TOTAL_BYTES,
    notes: [
      `Reads commit files (a 20-digit version, then .json) from a _delta_log folder: up to ${MAX_FILES.toLocaleString('en-US')} files, ${MAX_FILE_BYTES / MIB} MiB each and ${MAX_TOTAL_BYTES / MIB} MiB in all.`,
      'Parquet checkpoints, .crc checksums and compacted log files are left out. Without version 0, active files and the schema count only what the commits you open wrote.',
      'When schema history has gaps, comparisons show net changes between readable versions. Intermediate changes are unknown.',
      'Commit times come from commitInfo (inCommitTimestamp, else timestamp). Without them Delta uses the file\'s modification time, which a dropped file does not carry.',
      'A view of the log only: no data files are read and no storage cost is estimated.',
      'Record counts are physical records from the add actions\' stats, including rows marked deleted by a deletion vector. Live rows for the active files are shown only when every file has a record count and every deletion vector has a cardinality.',
      'commitInfo is free-form. Operation names and metrics are what Delta Lake and Databricks write; other writers may record different ones or none.',
    ],
  },
  sample: {
    label: 'Synthetic streaming table: small files, a new column, OPTIMIZE and deletion vectors',
    input: { files: buildSampleLog() },
    options: DBX07_DEFAULT_OPTIONS,
  },
  related: ['DAT-03', 'DAT-23', 'SQL-07', 'SQL-13'],
  async run(input, options) {
    return exploreDeltaLog(input, options);
  },
};

export default dbx07Tool;
