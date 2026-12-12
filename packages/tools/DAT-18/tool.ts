// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef, ToolResult } from '@dataopskit/core';
import { MAX_FILE_BYTES, releaseTable, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import type { FileInput } from '@dataopskit/tool-dat-03';
import {
  checkJoin,
  DEFAULT_OPTIONS,
  importSide,
  JOIN_COMBINED_LIMIT,
  JOIN_SIZE_LIMITS,
  MAX_KEYS,
  ORPHAN_EXAMPLES,
  prepareSide,
  suggestKeyChoices,
  TOP_FANOUT,
  type JoinOptions,
  type JoinReport,
} from './logic.ts';
import ordersCsv from './samples/orders.csv?raw';
import customersCsv from './samples/customers.csv?raw';

export interface JoinInput {
  left: FileInput;
  right: FileInput;
}

/** Synthetic samples, bundled with the page: nothing is fetched. */
export const SAMPLE_PAIR = {
  left: (): FileInput => ({ name: 'orders.csv', bytes: new TextEncoder().encode(ordersCsv) }),
  right: (): FileInput => ({ name: 'customers.csv', bytes: new TextEncoder().encode(customersCsv) }),
} as const;

/** The sample's options: orders.customer_id = customers.customer_id, NULL never matches (SQL =). */
export const SAMPLE_OPTIONS: JoinOptions = { ...DEFAULT_OPTIONS, keys: [{ left: 'customer_id', right: 'customer_id' }] };

export const DAT18_LIMITS = [
  `Checks a join on up to ${MAX_KEYS} key columns, matched by equality only: no ranges, no expressions, no ASOF or fuzzy joins. Row counts are exact, from grouped key counts; the join itself is never run.`,
  JOIN_SIZE_LIMITS,
  `Lists up to ${TOP_FANOUT} repeated matched keys ranked by extra LEFT JOIN rows and the first ${ORPHAN_EXAMPLES} unmatched keys on each side. Hygiene checks look for unmatched keys that would match after trimming whitespace, ignoring case or dropping leading zeros, one check at a time.`,
  'Keys whose types differ are matched as text, except two integer types, which match exactly; a database may convert one side instead. A note says when this happens.',
] as const;

const fileSchema = z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) });

export const dat18Tool: ToolDef<JoinInput, JoinOptions, JoinReport> = {
  id: 'DAT-18',
  slug: 'join-checker',
  name: 'Join Checker',
  summary: 'Check a join between two local CSV, Parquet or JSON files before you run it: cardinality, exact row counts per join type, unmatched and NULL keys, fan-out and key hygiene.',
  keywords: [
    'join',
    'sql join duplicates',
    'find duplicate keys',
    'duplicate rows after join',
    'join cardinality',
    'fan-out',
    'fanout',
    'row explosion',
    'many to many',
    'orphan rows',
    'referential integrity',
    'join keys',
    'left join count',
  ],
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
      keys: z.array(z.object({ left: z.string().max(1000), right: z.string().max(1000) }).strict()).max(MAX_KEYS),
      nulls: z.enum(['equal', 'distinct']),
    })
    .strict(),
  limits: { maxInputBytes: Math.min(MAX_FILE_BYTES, JOIN_COMBINED_LIMIT), notes: DAT18_LIMITS },
  sample: { input: { left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, options: SAMPLE_OPTIONS, label: 'Synthetic orders and customers' },
  related: ['DAT-07', 'DAT-01', 'SQL-04'],
  async run(input, options, ctx): Promise<ToolResult<JoinReport>> {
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

      const keys = options.keys.length > 0 ? options.keys : suggestKeyChoices(left.table, right.table);
      const checked = await checkJoin(engine, left.table, right.table, { ...options, keys }, ctx.signal);
      if (!checked.ok) return { ok: false, diagnostics: checked.diagnostics };
      const notes = [...tag(left.table.diagnostics, 'left'), ...tag(right.table.diagnostics, 'right'), ...checked.report.diagnostics];
      return { ok: true, output: checked.report, diagnostics: notes };
    } finally {
      for (const t of tables) await releaseTable(engine, t);
    }
  },
};

/** Says which file a diagnostic is about. */
export function tag(diagnostics: readonly DataDiagnostic[], side: 'left' | 'right'): DataDiagnostic[] {
  return diagnostics.map((d) => ({ ...d, path: side, message: `${side === 'left' ? 'Left' : 'Right'} file: ${d.message}` }));
}
