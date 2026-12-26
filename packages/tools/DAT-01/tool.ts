// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import { z } from '@dataopskit/core/zod';
import type { ToolDef, ToolResult } from '@dataopskit/core';
import { importFile, MAX_FILE_BYTES, STUDIO_SIZE_LIMITS, type DataDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { DATA_FILE_DETECTS, SAMPLE_FILES, type FileInput, type ViewerOptions } from '@dataopskit/tool-dat-03';
import { profileTable, type ProfileOutput } from './logic.ts';

/** Spec "Limits" text (packages/tools/DAT-01/spec.md), verbatim. */
export const DAT01_LIMITS = [
  'NULL and empty text are counted separately. Above 100,000 rows, distinct values are estimated on scalar columns, and some statistics are unavailable.',
  'Files with up to 5,000 columns are tested. Column shapes cover the first 100 columns, and the table covers them all.',
  'The profile downloads as CSV, JSON or NDJSON, and as a data dictionary in CSV or Markdown, built in this browser. JSON and NDJSON refuse NaN and Infinity, which JSON cannot hold; CSV keeps them.',
  STUDIO_SIZE_LIMITS,
] as const;

export const dat01Tool: ToolDef<FileInput, ViewerOptions, ProfileOutput> = {
  id: 'DAT-01',
  slug: 'column-profiler',
  name: 'Column Profiler',
  summary: 'Count missing, empty and distinct values, and see top values, min, max, mean, median and standard deviation for every column of a local file.',
  keywords: ['data profiling', 'column stats', 'null count', 'missing value checker', 'distinct values', 'csv analyzer', 'summary statistics', 'eda'],
  category: 'data',
  roles: ['D', 'A'],
  inputs: ['File'],
  outputs: ['Table'],
  detects: DATA_FILE_DETECTS,
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }),
  optionsSchema: z.object({ delimiter: z.enum(['auto', ',', ';', '\t']) }).strict(),
  limits: { maxInputBytes: MAX_FILE_BYTES, notes: DAT01_LIMITS },
  sample: { input: SAMPLE_FILES.csv(), options: { delimiter: 'auto' }, label: 'Synthetic orders (CSV)' },
  related: ['DAT-03', 'DAT-12', 'SQL-07', 'SQL-04'],
  async run(input, options, ctx): Promise<ToolResult<ProfileOutput>> {
    if (!ctx.engine) {
      const diagnostic: DataDiagnostic = {
        level: 'error',
        code: 'READER_UNAVAILABLE',
        message: 'The local engine is not available, so the file cannot be read.',
      };
      return { ok: false, diagnostics: [diagnostic] };
    }
    const imported = await importFile(ctx.engine, input, { delimiter: options.delimiter, signal: ctx.signal });
    if (!imported.ok) return { ok: false, diagnostics: imported.diagnostics };
    const { output, diagnostics } = await profileTable(ctx.engine, imported.table, ctx.signal);
    return { ok: true, output, diagnostics };
  },
};
