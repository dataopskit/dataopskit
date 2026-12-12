// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef, ToolResult } from '@dataopskit/core';
import { importFile, MAX_FILE_BYTES, STUDIO_SIZE_LIMITS, type DataDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { DATA_FILE_DETECTS, SAMPLE_FILES, type FileInput, type ViewerOptions } from '@dataopskit/tool-dat-03';
import { collectFacts, defaultTableName, generateDdl, TARGETS, type Target } from './logic.ts';

export interface DdlInput extends FileInput {
  tableName?: string | undefined;
}

export interface DdlOptions extends ViewerOptions {
  target: Target;
  unquotedIdentifiers?: boolean | undefined;
}

export interface DdlOutput {
  target: Target;
  sql: string;
}

/** Spec "Limits" text (packages/tools/SQL-07/spec.md), verbatim. */
export const SQL07_LIMITS = [
  'Generated DDL is a starting schema. Check text lengths, timestamp precision, nested values, and constraints before running it in your warehouse.',
  STUDIO_SIZE_LIMITS,
] as const;

export const sql07Tool: ToolDef<DdlInput, DdlOptions, DdlOutput> = {
  id: 'SQL-07',
  slug: 'schema-to-ddl',
  name: 'Schema to DDL',
  summary: 'Turn the schema of a local Parquet, CSV or JSON file into an editable CREATE TABLE for Snowflake, Databricks Delta, Teradata or PostgreSQL.',
  keywords: ['create table from csv', 'ddl generator', 'schema inference', 'table definition', 'postgres', 'teradata', 'delta'],
  category: 'sql',
  roles: ['D', 'P'],
  inputs: ['File'],
  outputs: ['SQL'],
  detects: DATA_FILE_DETECTS,
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array), tableName: z.string().optional() }),
  optionsSchema: z.object({ delimiter: z.enum(['auto', ',', ';', '\t']), target: z.enum(TARGETS), unquotedIdentifiers: z.boolean().optional() }).strict(),
  limits: { maxInputBytes: MAX_FILE_BYTES, notes: SQL07_LIMITS },
  sample: { input: SAMPLE_FILES.parquet(), options: { delimiter: 'auto', target: 'snowflake' }, label: 'Synthetic orders (Parquet)' },
  related: ['DAT-03', 'DAT-01', 'SQL-04'],
  async run(input, options, ctx): Promise<ToolResult<DdlOutput>> {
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
    const facts = await collectFacts(ctx.engine, imported.table, ctx.signal);
    const { sql, diagnostics } = generateDdl(imported.table, options.target, facts, {
      tableName: input.tableName ?? defaultTableName(imported.table.file.name),
      unquotedIdentifiers: options.unquotedIdentifiers,
    });
    return sql === null ? { ok: false, diagnostics } : { ok: true, output: { target: options.target, sql }, diagnostics };
  },
};
