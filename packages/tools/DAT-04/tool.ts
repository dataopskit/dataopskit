// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef, ToolResult } from '@dataopskit/core';
import { importFile, MAX_FILE_BYTES, STUDIO_SIZE_LIMITS, type DataDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { ENGINE_FORMATS, EXPORT_ROW_CAP, type ExportEngine } from '@dataopskit/tool-dat-03/export';
import { DATA_FILE_DETECTS, SAMPLE_FILES, type FileInput, type ViewerOptions } from '@dataopskit/tool-dat-03';
import { COMPRESSION_CHOICES, convertTable, DELIMITER_CHOICES, outputName, type ConvertSettings } from './logic.ts';

/** `delimiter` is how the CSV source is read; the rest is what to write. */
export interface ConvertOptions extends ViewerOptions {
  output: ConvertSettings;
}

export interface ConvertOutput {
  fileName: string;
  rows: number;
  bytes: Uint8Array;
}

/** Spec "Limits" text (packages/tools/DAT-04/spec.md), verbatim. */
export const DAT04_LIMITS = [
  'Converts one file at a time, up to 1,000,000 rows. A longer file is refused rather than cut short: filter it in SQL Studio first.',
  'Reads and writes CSV, JSON, NDJSON and Parquet. Excel (.xlsx) and Avro files are not supported.',
  'A CSV source must be UTF-8 with a header row, separated by commas, semicolons or tabs. CSV files can also be written with pipes, but not read back here.',
  STUDIO_SIZE_LIMITS,
] as const;

export const dat04Tool: ToolDef<FileInput, ConvertOptions, ConvertOutput> = {
  id: 'DAT-04',
  slug: 'csv-json-parquet-converter',
  name: 'CSV, JSON and Parquet Converter',
  summary: 'Convert a local file between CSV, JSON, NDJSON and Parquet. Check the column types, then choose the delimiter, header or compression.',
  keywords: [
    'convert csv',
    'file format converter',
    'parquet to csv',
    'csv to parquet',
    'csv to json',
    'json to csv',
    'json to parquet',
    'parquet to json',
    'jsonl',
    'json lines',
    'tsv',
    'zstd',
  ],
  category: 'data',
  roles: ['D', 'A', 'P'],
  inputs: ['File'],
  outputs: ['File'],
  detects: DATA_FILE_DETECTS,
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }),
  optionsSchema: z
    .object({
      delimiter: z.enum(['auto', ',', ';', '\t']),
      output: z
        .object({
          format: z.enum(ENGINE_FORMATS as ['csv', 'json', 'ndjson', 'parquet']),
          delimiter: z.enum(DELIMITER_CHOICES as [',', ';', '\t', '|']),
          header: z.boolean(),
          compression: z.enum(COMPRESSION_CHOICES as ['snappy', 'zstd', 'gzip', 'uncompressed']),
        })
        .strict(),
    })
    .strict(),
  limits: { maxInputBytes: MAX_FILE_BYTES, maxRows: EXPORT_ROW_CAP, notes: DAT04_LIMITS },
  sample: {
    input: SAMPLE_FILES.csv(),
    options: { delimiter: 'auto', output: { format: 'parquet', delimiter: ',', header: true, compression: 'snappy' } },
    label: 'Synthetic orders (CSV)',
  },
  related: ['DAT-03', 'SQL-04', 'DAT-19'],
  async run(input, options, ctx): Promise<ToolResult<ConvertOutput>> {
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
    const outcome = await convertTable(ctx.engine as ExportEngine, imported.table, options.output, { signal: ctx.signal });
    if (!outcome.ok) return { ok: false, diagnostics: outcome.diagnostics };
    const { rows, bytes } = outcome.file;
    return { ok: true, output: { fileName: outputName(input.name, options.output), rows, bytes }, diagnostics: imported.table.diagnostics };
  },
};
