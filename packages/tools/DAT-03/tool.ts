// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import { z } from '@dataopskit/core/zod';
import type { FileMatcher, ToolDef, ToolResult } from '@dataopskit/core';
import {
  FILE_LIMITS,
  importFile,
  MAX_FILE_BYTES,
  PREVIEW_ROWS,
  STUDIO_SIZE_LIMITS,
  viewTable,
  type DataDiagnostic,
  type ViewerOutput,
} from './logic.ts';
import sampleCsv from './samples/orders.csv?raw';
import { ORDERS_PARQUET_BASE64 } from './samples/orders-parquet.ts';

export interface FileInput {
  name: string;
  bytes: Uint8Array;
}

export interface ViewerOptions {
  delimiter: 'auto' | ',' | ';' | '\t';
}

function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Synthetic samples, bundled with the page: nothing is fetched. */
export const SAMPLE_FILES = {
  csv: (): FileInput => ({ name: 'orders.csv', bytes: new TextEncoder().encode(sampleCsv) }),
  parquet: (): FileInput => ({ name: 'orders.parquet', bytes: base64Bytes(ORDERS_PARQUET_BASE64) }),
} as const;

/**
 * The files every Data Studio data panel reads (issue #62): Parquet by its PAR1 header, whatever
 * its name, then CSV, TSV, JSON and NDJSON text by extension, then JSON text by its shape. Each
 * rule carries its format's size limit (issue #57), so the home page names the right one.
 */
export const DATA_FILE_DETECTS: readonly FileMatcher[] = [
  { magic: ['PAR1'], maxInputBytes: FILE_LIMITS.Parquet },
  { extensions: ['.csv', '.tsv'], maxInputBytes: FILE_LIMITS.CSV },
  { extensions: ['.json', '.ndjson', '.jsonl'], maxInputBytes: FILE_LIMITS.JSON },
  { jsonKeys: [], maxInputBytes: FILE_LIMITS.JSON },
];

/** Spec "Limits" text (packages/tools/DAT-03/spec.md), verbatim. */
export const DAT03_LIMITS = [
  `Preview shows the first 100 records. A file with more than 100 columns shows fewer, so that the preview holds at most 10,000 values, but always at least one record. ${STUDIO_SIZE_LIMITS}`,
  "CSV infers integer, decimal, approximate floating-point, date, timestamp and Boolean columns from every record; a column whose values don't all fit one type stays text, and the Preview lets you change any column's type. Parquet preserves its declared types.",
  'JSON whole numbers are exact up to 38 digits, and longer ones become text. A JSON number with a fraction or exponent is approximate floating-point, and the page warns when that rounded a value.',
  'CSV, Parquet and JSON files are read in this browser. Avro files are not supported.',
  'Downloads save every record as CSV, JSON, NDJSON or Parquet, up to 1,000,000 rows. JSON and NDJSON downloads refuse NaN and Infinity, which JSON cannot hold; CSV and Parquet keep them. Files are built in this browser and never uploaded.',
] as const;

export const dat03Tool: ToolDef<FileInput, ViewerOptions, ViewerOutput> = {
  id: 'DAT-03',
  slug: 'parquet-csv-json-viewer',
  name: 'Parquet, CSV and JSON Viewer',
  summary: 'See the schema, metadata, row groups, compression and first rows of a local Parquet, CSV or JSON file.',
  keywords: [
    'parquet viewer',
    'csv viewer',
    'open parquet',
    'read parquet',
    'read csv',
    'json viewer',
    'ndjson viewer',
    'file schema',
    'row groups',
    'parquet metadata',
  ],
  category: 'data',
  roles: ['D', 'A', 'P'],
  inputs: ['File'],
  outputs: ['Table'],
  detects: DATA_FILE_DETECTS,
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }),
  optionsSchema: z.object({ delimiter: z.enum(['auto', ',', ';', '\t']) }).strict(),
  limits: { maxInputBytes: MAX_FILE_BYTES, maxRows: PREVIEW_ROWS, notes: DAT03_LIMITS },
  sample: { input: SAMPLE_FILES.csv(), options: { delimiter: 'auto' }, label: 'Synthetic orders (CSV)' },
  related: ['DAT-04', 'DAT-01', 'SQL-07', 'SQL-04'],
  async run(input, options, ctx): Promise<ToolResult<ViewerOutput>> {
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
    const output = await viewTable(ctx.engine, imported.table, ctx.signal);
    return { ok: true, output, diagnostics: imported.table.diagnostics };
  },
};
