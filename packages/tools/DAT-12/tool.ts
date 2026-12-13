// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef, ToolResult } from '@dataopskit/core';
import { importFile, MAX_FILE_BYTES, STUDIO_SIZE_LIMITS, type DataDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { DATA_FILE_DETECTS, SAMPLE_FILES, type FileInput, type ViewerOptions } from '@dataopskit/tool-dat-03';
import {
  collectRuleFacts,
  DBT_SYNTAXES,
  DEFAULT_ACCEPTED_VALUES,
  emitRules,
  FORMATS,
  inferRules,
  MAX_ACCEPTED_VALUES,
  MIN_ACCEPTED_VALUES,
  nameProblem,
  ruleName,
  type DbtSyntax,
  type Format,
  type Rule,
  type SkipNote,
} from './logic.ts';

export interface RuleOptions extends ViewerOptions {
  format: Format;
  /** Model, dataset or suite base name. Left out, it comes from the file name (`ruleName`). */
  name?: string | undefined;
  dbtSyntax: DbtSyntax;
  maxAcceptedValues: number;
}

export interface RuleOutput {
  format: Format;
  /** Every suggestion; `text` holds the ones suggested on by default. */
  rules: Rule[];
  skipped: SkipNote[];
  text: string;
}

/** Spec "Limits" text (packages/tools/DAT-12/spec.md), verbatim. */
export const DAT12_LIMITS = [
  'Rules are drafts inferred from this file only. A rule that holds here can fail on new data; review each one before you commit it.',
  'Suggests not_null, unique, accepted values for text, and optional numeric ranges. Date ranges, relationships and freshness are outside this release.',
  STUDIO_SIZE_LIMITS,
] as const;

export const dat12Tool: ToolDef<FileInput, RuleOptions, RuleOutput> = {
  id: 'DAT-12',
  slug: 'data-quality-rule-generator',
  name: 'Data Quality Rule Generator',
  summary: 'Turn the profile of a local Parquet, CSV or JSON file into draft dbt data tests, SodaCL checks or a Great Expectations suite.',
  keywords: ['dbt test', 'great expectations', 'soda', 'sodacl', 'data quality', 'data contract', 'expectations', 'assertions', 'primary key'],
  category: 'data',
  roles: ['D', 'A'],
  inputs: ['File'],
  outputs: ['Text'],
  detects: DATA_FILE_DETECTS,
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }),
  optionsSchema: z
    .object({
      delimiter: z.enum(['auto', ',', ';', '\t']),
      format: z.enum(FORMATS),
      name: z.string().max(200).optional(),
      dbtSyntax: z.enum(DBT_SYNTAXES),
      maxAcceptedValues: z.number().int().min(MIN_ACCEPTED_VALUES).max(MAX_ACCEPTED_VALUES),
    })
    .strict(),
  limits: { maxInputBytes: MAX_FILE_BYTES, notes: DAT12_LIMITS },
  sample: {
    input: SAMPLE_FILES.csv(),
    options: { delimiter: 'auto', format: 'dbt', name: 'orders', dbtSyntax: 'arguments', maxAcceptedValues: DEFAULT_ACCEPTED_VALUES },
    label: 'Synthetic orders (CSV)',
  },
  related: ['DAT-01', 'DAT-03', 'SQL-07'],
  async run(input, options, ctx): Promise<ToolResult<RuleOutput>> {
    const name = options.name ?? ruleName(input.name);
    const problem = nameProblem(name);
    if (problem) return { ok: false, diagnostics: [{ level: 'error', code: 'INVALID_NAME', message: problem }] };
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
    const { facts, diagnostics } = await collectRuleFacts(ctx.engine, imported.table, ctx.signal);
    const { rules, skipped } = inferRules(facts, { maxAcceptedValues: options.maxAcceptedValues });
    const text = emitRules(
      options.format,
      rules.filter((r) => r.defaultOn),
      { name: name.trim(), dbtSyntax: options.dbtSyntax },
    );
    return { ok: true, output: { format: options.format, rules, skipped, text }, diagnostics };
  },
};
