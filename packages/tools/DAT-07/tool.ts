// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef, ToolResult } from '@dataopskit/core';
import { MAX_FILE_BYTES, releaseTable, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import type { FileInput } from '@dataopskit/tool-dat-03';
import {
  DEFAULT_OPTIONS,
  DIFF_COMBINED_LIMIT,
  DIFF_PREVIEW_ROWS,
  DIFF_SIZE_LIMITS,
  compareSchemas,
  importSide,
  MAX_KEYS,
  prepareSide,
  runDiff,
  suggestKeys,
  type DiffOptions,
  type DiffResult,
} from './logic.ts';
import beforeCsv from './samples/orders_before.csv?raw';
import afterCsv from './samples/orders_after.csv?raw';

export interface DiffInput {
  left: FileInput;
  right: FileInput;
}

/** Synthetic samples, bundled with the page: nothing is fetched. */
export const SAMPLE_PAIR = {
  left: (): FileInput => ({ name: 'orders_before.csv', bytes: new TextEncoder().encode(beforeCsv) }),
  right: (): FileInput => ({ name: 'orders_after.csv', bytes: new TextEncoder().encode(afterCsv) }),
} as const;

/** The sample's options: keyed on order_id, NULL = NULL, no tolerance. */
export const SAMPLE_OPTIONS: DiffOptions = { ...DEFAULT_OPTIONS, keys: ['order_id'] };

/** Spec "Limits" text (packages/tools/DAT-07/spec.md), verbatim. */
export const DAT07_LIMITS = [
  `Compares two files by up to ${MAX_KEYS} key columns. Keys must be unique on each side: a repeated key stops the row comparison to avoid multiplying rows.`,
  `Measure totals include all records, even for repeated keys. Up to ${DIFF_PREVIEW_ROWS} groups are shown by absolute change. Floating-point measures use approximate DOUBLE arithmetic. Downloads include row differences only.`,
  DIFF_SIZE_LIMITS,
  `Shows the first ${DIFF_PREVIEW_ROWS} changed, removed and added rows. Downloads hold every differing row as CSV, JSON, NDJSON or Parquet, up to 1,000,000 rows; JSON and NDJSON refuse NaN and Infinity. Files are built in this browser and never uploaded.`,
  'Absolute tolerance is exact for integer and DECIMAL columns; relative tolerance, and any FLOAT or DOUBLE column, is compared as DOUBLE. Columns whose types differ are compared as numbers when both are numeric, otherwise as text. Nested values are compared whole.',
] as const;

const fileSchema = z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) });

export const dat07Tool: ToolDef<DiffInput, DiffOptions, DiffResult> = {
  id: 'DAT-07',
  slug: 'data-diff',
  name: 'Data Diff and Reconciliation',
  summary: 'Compare two local Parquet, CSV or JSON files by key: schema changes, added, removed and changed rows, with NULL rules and numeric tolerance.',
  keywords: ['diff', 'reconcile', 'reconciliation', 'compare files', 'row diff', 'data comparison', 'before and after'],
  category: 'data',
  roles: ['D', 'A'],
  inputs: ['File', 'File'],
  outputs: ['Table'],
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ left: fileSchema, right: fileSchema }),
  optionsSchema: z
    .object({
      keys: z.array(z.string().max(1000)).max(MAX_KEYS),
      nulls: z.enum(['equal', 'distinct']),
      absTolerance: z.string().max(40),
      relTolerance: z.string().max(40),
    })
    .strict(),
  limits: { maxInputBytes: Math.min(MAX_FILE_BYTES, DIFF_COMBINED_LIMIT), maxRows: DIFF_PREVIEW_ROWS, notes: DAT07_LIMITS },
  sample: { input: { left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, options: SAMPLE_OPTIONS, label: 'Synthetic orders, before and after' },
  related: ['DAT-03', 'DAT-01', 'SQL-04'],
  async run(input, options, ctx): Promise<ToolResult<DiffResult>> {
    const engine = ctx.engine;
    if (!engine) {
      const diagnostic: DataDiagnostic = {
        level: 'error',
        code: 'READER_UNAVAILABLE',
        message: 'The local engine is not available, so the files cannot be read.',
      };
      return { ok: false, diagnostics: [diagnostic] };
    }
    const tables: ImportedTable[] = [];
    try {
      // Before the engine reads either: the combined limit by file size, then each file's own checks.
      const leftPrep = await prepareSide(input.left, input.right.bytes.byteLength, { signal: ctx.signal });
      if (!leftPrep.ok) return { ok: false, diagnostics: tag(leftPrep.diagnostics, 'left') };
      const rightPrep = await prepareSide(input.right, input.left.bytes.byteLength, { signal: ctx.signal });
      if (!rightPrep.ok) return { ok: false, diagnostics: tag(rightPrep.diagnostics, 'right') };

      const left = await importSide(engine, 'left', input.left, input.right.bytes.byteLength, { signal: ctx.signal, prepared: leftPrep.prepared });
      if (!left.ok) return { ok: false, diagnostics: tag(left.diagnostics, 'left') };
      tables.push(left.table);
      const right = await importSide(engine, 'right', input.right, left.table.dataBytes ?? 0, { signal: ctx.signal, prepared: rightPrep.prepared });
      if (!right.ok) return { ok: false, diagnostics: tag(right.diagnostics, 'right') };
      tables.push(right.table);

      const keys = options.keys.length > 0 ? options.keys : suggestKeys(compareSchemas(left.table, right.table));
      const diffed = await runDiff(engine, left.table, right.table, { ...options, keys }, ctx.signal);
      if (!diffed.ok) return { ok: false, diagnostics: diffed.diagnostics };
      const notes = [...tag(left.table.diagnostics, 'left'), ...tag(right.table.diagnostics, 'right'), ...diffed.result.diagnostics];
      return { ok: true, output: diffed.result, diagnostics: notes };
    } finally {
      for (const t of tables) await releaseTable(engine, t);
    }
  },
};

/** Says which file a diagnostic is about. */
export function tag(diagnostics: readonly DataDiagnostic[], side: 'left' | 'right'): DataDiagnostic[] {
  return diagnostics.map((d) => ({ ...d, path: side, message: `${side === 'left' ? 'Left' : 'Right'} file: ${d.message}` }));
}
