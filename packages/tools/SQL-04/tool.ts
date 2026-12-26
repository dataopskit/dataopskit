// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import { z } from '@dataopskit/core/zod';
import type { ToolDef, ToolResult } from '@dataopskit/core';
import { importFile, MAX_CLAIMED_BYTES, MAX_FILE_BYTES, STUDIO_SIZE_LIMITS, type DataDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { STUDIO_TABLES_LIMITS } from '@dataopskit/tool-dat-03/budget';
import { DATA_FILE_DETECTS, SAMPLE_FILES, type FileInput, type ViewerOptions } from '@dataopskit/tool-dat-03';
import { MAX_ROWS, MAX_SQL_CHARS, runQuery, type QueryOutput } from './logic.ts';

/**
 * The query is the input; the file it runs on is attached separately and never shared. A shared
 * link may carry the query only when the user opts in, and opening it fills the editor only.
 */
export interface QueryInput {
  sql: string;
  file?: FileInput;
}

/** Spec "Limits" text (packages/tools/SQL-04/spec.md), verbatim. */
export const SQL04_LIMITS = [
  'One read-only query per Run, 1,000 displayed rows, 30 seconds. A result with more than 25 columns displays fewer rows, at most 25,000 values, but always at least one. Files stay in this browser. Network reads, extensions and exports through SQL are disabled.',
  'Downloads hold the full result, not only the rows shown, up to 1,000,000 rows; a larger result is refused. JSON and NDJSON downloads refuse NaN and Infinity, which JSON cannot hold; CSV and Parquet keep them. Files are built in this browser and never uploaded.',
  STUDIO_SIZE_LIMITS,
  STUDIO_TABLES_LIMITS,
] as const;

export const sql04Tool: ToolDef<QueryInput, ViewerOptions, QueryOutput> = {
  id: 'SQL-04',
  slug: 'sql-studio',
  name: 'SQL Studio',
  summary: 'Run read-only SQL on up to 4 local Parquet, CSV or JSON files together, one query at a time, with DuckDB in your browser.',
  keywords: ['duckdb', 'sql query', 'query csv', 'query parquet', 'sql editor', 'sql playground', 'select', 'merge', 'combine', 'union'],
  category: 'sql',
  roles: ['D', 'A', 'P'],
  inputs: ['File', 'SQL'],
  outputs: ['Table'],
  // A .sql file opens in the editor; a data file becomes the relation the SQL queries.
  detects: [{ extensions: ['.sql'], maxInputBytes: MAX_CLAIMED_BYTES }, ...DATA_FILE_DETECTS],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'beta',
  inputSchema: z
    .object({
      sql: z.string().max(MAX_SQL_CHARS),
      file: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }).optional(),
    })
    .strict(),
  optionsSchema: z.object({ delimiter: z.enum(['auto', ',', ';', '\t']) }).strict(),
  limits: { maxInputBytes: MAX_FILE_BYTES, maxRows: MAX_ROWS, notes: SQL04_LIMITS },
  sample: {
    input: { sql: 'SELECT region, count(*) AS orders, sum(quantity) AS units FROM "input" GROUP BY region ORDER BY orders DESC, region', file: SAMPLE_FILES.csv() },
    options: { delimiter: 'auto' },
    label: 'Synthetic orders (CSV)',
  },
  related: ['DAT-03', 'DAT-01', 'SQL-07'],
  async run(input, options, ctx): Promise<ToolResult<QueryOutput>> {
    const fail = (code: string, message: string): ToolResult<QueryOutput> => {
      const diagnostic: DataDiagnostic = { level: 'error', code, message };
      return { ok: false, diagnostics: [diagnostic] };
    };
    if (!ctx.engine) return fail('READER_UNAVAILABLE', 'The local engine is not available, so the query cannot run.');
    if (!input.file) {
      const outcome = await runQuery(ctx.engine, null, input.sql, ctx.signal);
      return outcome.ok
        ? { ok: true, output: outcome.output, diagnostics: outcome.diagnostics }
        : { ok: false, diagnostics: outcome.diagnostics };
    }
    // Import errors prevent Run; an empty valid table is queryable.
    const imported = await importFile(ctx.engine, input.file, { delimiter: options.delimiter, signal: ctx.signal });
    if (!imported.ok) return { ok: false, diagnostics: imported.diagnostics };
    const outcome = await runQuery(ctx.engine, imported.table, input.sql, ctx.signal);
    return outcome.ok
      ? { ok: true, output: outcome.output, diagnostics: [...imported.table.diagnostics, ...outcome.diagnostics] }
      : { ok: false, diagnostics: [...imported.table.diagnostics, ...outcome.diagnostics] };
  },
};
