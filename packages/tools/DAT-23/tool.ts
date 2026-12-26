import type { ToolDef } from '@dataopskit/core';
import { z } from '@dataopskit/core/zod';
import { check, type Options, type Entry } from './logic.ts';
export const defaults = {
  pattern: 'orders/dt=YYYY-MM-DD/part-*.parquet',
  start: '2026-01-01',
  end: '2026-01-04',
  minimum: 100,
  grace: 0,
  offset: '+00:00',
};
export const sample =
  '2026-01-01 09:00:00 512 orders/dt=2026-01-01/part-a.parquet\n2026-01-03 10:00:00 0 orders/dt=2026-01-03/part-b.parquet\n2026-01-04 10:00:00 314 orders/dt=2026-01-04/part-a.parquet\n2026-01-04 12:00:00 103 stray.txt';
export const dat23Tool: ToolDef<string | Entry[], Options, ReturnType<typeof check>> = {
  id: 'DAT-23',
  slug: 'file-manifest-checker',
  name: 'File Manifest Checker',
  summary:
    'Check a folder, CSV manifest or cloud listing for missing partitions, empty files and late deliveries. Download findings as CSV.',
  keywords: ['s3', 'gsutil', 'completeness', 'bucket listing', 'ingestion', 'partition', 'missing partitions'],
  category: 'data',
  roles: ['D', 'A'],
  inputs: ['File'],
  outputs: ['Table', 'File'],
  network: 'assets-only',
  shareInput: 'never',
  status: 'beta',
  related: ['DAT-03', 'DAT-07', 'DBX-07'],
  inputSchema: z.union([
    z.string(),
    z.array(z.object({ path: z.string(), size: z.number(), modified: z.number().optional() })),
  ]),
  optionsSchema: z.object({
    pattern: z.string(),
    start: z.string(),
    end: z.string(),
    minimum: z.number(),
    grace: z.number(),
    offset: z.string(),
  }),
  limits: {
    maxInputBytes: 8000000,
    notes: [
      'Up to 10,000 files and 10,000 UTC partitions. Paste at most 2 million characters. CSV records must fit on one line.',
      'Only metadata is checked. Modification time approximates arrival. Duplicate paths do not prove duplicate contents. No cloud connection.',
    ],
  },
  sample: { input: sample, options: defaults, label: 'Daily orders' },
  async run(input, o) {
    try {
      return { ok: true, output: check(input, o), diagnostics: [] };
    } catch (e) {
      return { ok: false, diagnostics: [{ code: 'INVALID_INPUT', level: 'error', message: String(e) }] };
    }
  },
};
