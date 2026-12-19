// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef } from '@dataopskit/core';
import {
  COMPARISONS,
  CURSORS,
  DIALECTS,
  MAX_INPUT_BYTES,
  MAX_MINUTES,
  MAX_ROWS,
  MAX_RUNS,
  MAX_RUNS_TEXT,
  SCENARIOS,
  simulate,
  type Simulation,
  type SimulatorInput,
  type SimulatorOptions,
} from './logic.ts';

const minutes = (name: string) => {
  const error = `${name} must be a whole number of minutes from 0 to ${MAX_MINUTES.toLocaleString('en-US')}.`;
  return z.number({ error }).int({ error }).min(0, { error }).max(MAX_MINUTES, { error });
};

const sample = SCENARIOS[0]!;

export const orc14Tool: ToolDef<SimulatorInput, SimulatorOptions, Simulation> = {
  id: 'ORC-14',
  slug: 'incremental-load-simulator',
  name: 'Incremental Load Simulator',
  summary:
    'See which rows an incremental load reads, misses or reads twice, run by run, for a cursor on updated_at or (updated_at, id) with > or >=, late rows and a lookback window.',
  keywords: ['high water mark', 'watermark', 'cursor', 'updated_at', 'incremental model', 'lookback window', 'late arriving data', 'delta load', 'missing rows'],
  category: 'orchestration',
  roles: ['D', 'A'],
  inputs: ['Text'],
  outputs: ['JSON', 'SQL'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'beta',
  inputSchema: z.object({ rows: z.string() }).strict(),
  optionsSchema: z
    .object({
      runs: z.string().max(MAX_RUNS_TEXT, { error: `Run times can take up to ${MAX_RUNS_TEXT} characters.` }),
      cursor: z.enum(CURSORS),
      comparison: z.enum(COMPARISONS),
      lookbackMinutes: minutes('The lookback'),
      lateMinutes: minutes('The late arrival'),
      dialect: z.enum(DIALECTS),
    })
    .strict(),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    maxRows: MAX_ROWS,
    notes: [
      `A model of the filter, not a connection to your database. Up to ${MAX_ROWS} row versions and ${MAX_RUNS} runs, with whole-number ids.`,
      'Each run reads everything the filter lets through at one instant, succeeds, and saves the largest value it has read so far. Batch limits, failed runs, and loads that save the clock time instead are not simulated.',
      'Times are UTC, to the microsecond, with dates from 1970 to 2254. Offsets, NULL cursor values and deletes are not read.',
      'The WHERE clauses assume columns named updated_at and id. They are templates: check the types and the plan on your own database.',
    ],
  },
  sample: { label: sample.label, input: sample.input, options: sample.options },
  related: ['ORC-02', 'DAT-07', 'ORC-03'],
  async run(input, options) {
    return simulate(input, options);
  },
};
