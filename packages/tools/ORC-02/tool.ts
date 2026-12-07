// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef } from '@dataopskit/core';
import { explainSchedule, MAX_RUNS, MIN_RUNS, SCENARIOS, TIMETABLES, type ScheduleInput, type ScheduleOptions, type ScheduleReport } from './logic.ts';

/** Limits box text; guide.md repeats it. */
export const ORC02_LIMITS = [
  'Five-field cron and Airflow presets only: lists, ranges, steps and names. L, W, #, seconds, timedelta schedules, custom timetables and CronTriggerTimetable interval= are outside this preview.',
  'A static preview of scheduling rules. Scheduler state, max_active_runs, pools, paused DAGs, manual and asset-triggered runs, and delays can change what actually runs.',
  'Up to 8 runs, dates 1970–2099. DST rules come from your browser’s time zone database.',
] as const;

const sample = SCENARIOS[0]!;

export const orc02Tool: ToolDef<ScheduleInput, ScheduleOptions, ScheduleReport> = {
  id: 'ORC-02',
  slug: 'airflow-logical-date-explainer',
  name: 'Airflow logical_date Explainer',
  summary:
    'See on a timeline when each Airflow DAG run starts, and its logical_date and data interval, under CronDataIntervalTimetable or CronTriggerTimetable, across time zones and DST.',
  keywords: ['airflow schedule', 'data interval', 'execution date', 'timetable', 'dag run', 'backfill', 'catchup'],
  category: 'orchestration',
  roles: ['D', 'P'],
  inputs: ['Text'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'beta',
  inputSchema: z.object({ schedule: z.string().max(256), startDate: z.string().max(80) }).strict(),
  optionsSchema: z
    .object({
      timetable: z.enum(TIMETABLES),
      timezone: z.string().max(128),
      catchup: z.boolean(),
      now: z.string().max(80),
      runs: z.number().int().min(MIN_RUNS).max(MAX_RUNS),
    })
    .strict(),
  limits: { maxInputBytes: 336, notes: ORC02_LIMITS },
  sample: { input: sample.input, options: sample.options, label: sample.label },
  related: ['ORC-01', 'ORC-03'],
  async run(input, options) {
    return explainSchedule(input, options);
  },
};
