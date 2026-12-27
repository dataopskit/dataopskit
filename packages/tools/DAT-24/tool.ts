import type { ToolDef } from '@dataopskit/core';
import { z } from '@dataopskit/core/zod';
import { importFile, releaseTable, MAX_FILE_BYTES, STUDIO_SIZE_LIMITS } from '@dataopskit/tool-dat-03/logic';
import type { FileInput } from '@dataopskit/tool-dat-03';
import { defaults, analyze, type Options } from './logic.ts';
export const sample = {
  name: 'history.csv',
  bytes: new TextEncoder().encode(`id,valid_from,valid_to,is_current
A,2025-01-01,2025-03-01,false
A,2025-02-01,2025-02-15,false
A,2025-04-01,,true
B,2025-01-01,,true
B,2025-03-01,9999-12-31,true
C,2025-05-01,2025-04-01,false
D,2025-01-01,2025-02-01,false
D,2025-02-01,2025-03-01,false
D,2025-03-01,,true
`),
};
export const dat24Tool: ToolDef<FileInput, Options, Awaited<ReturnType<typeof analyze>>> = {
  id: 'DAT-24',
  slug: 'scd-type-2-debugger',
  name: 'SCD Type 2 Debugger',
  summary:
    'Find gaps, overlaps and conflicting current rows in a CSV, Parquet or JSON history table. Inspect timelines and download problem rows.',
  keywords: ['slowly changing dimension', 'snapshot', 'scd2', 'valid_from', 'overlap'],
  category: 'data',
  roles: ['D', 'A'],
  inputs: ['File'],
  outputs: ['Table', 'File'],
  network: 'assets-only',
  shareInput: 'never',
  status: 'stable',
  related: ['DAT-03', 'DAT-07', 'DAT-18'],
  inputSchema: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }),
  optionsSchema: z.object({
    keys: z.array(z.string()),
    from: z.string(),
    to: z.string(),
    current: z.string(),
    sentinel: z.string(),
    inclusive: z.boolean(),
    precision: z.enum(['second', 'millisecond', 'microsecond']),
  }),
  sample: { input: sample, options: defaults, label: 'Customer history' },
  limits: {
    maxInputBytes: MAX_FILE_BYTES,
    notes: [
      STUDIO_SIZE_LIMITS,
      'Up to 10,000 versions and 200,000 cells. Reports the first 20 affected keys and 50 versions each. CSV includes all flagged rows as text.',
      'NULL, the chosen UTC end date and infinity are open. A -infinity start is valid from the beginning. An infinity start or a -infinity end is an empty version. Closed DATE ranges (including text columns whose readable values are dates without times, apart from open ends on the sentinel day) advance by one day. Inclusive timestamps allow one step at the selected precision (seconds by default).',
    ],
  },
  async run(input, o, { engine, signal }) {
    if (!engine)
      return { ok: false, diagnostics: [{ level: 'error', code: 'ENGINE', message: 'Local engine unavailable' }] };
    const loaded = await importFile(engine, input, { signal });
    if (!loaded.ok) return loaded;
    try {
      return {
        ok: true,
        output: await analyze(engine, loaded.table, o, signal),
        diagnostics: loaded.table.diagnostics,
      };
    } catch (e) {
      return { ok: false, diagnostics: [{ level: 'error', code: 'CHECK', message: String(e) }] };
    } finally {
      await releaseTable(engine, loaded.table);
    }
  },
};
