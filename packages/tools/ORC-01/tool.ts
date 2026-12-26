import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  explainCron,
  type CronInput,
  type CronOptions,
  type CronReport,
} from './logic.ts';

export const orc01Tool: ToolDef<CronInput, CronOptions, CronReport> = {
  id: 'ORC-01',
  slug: 'scheduler-cron-lab',
  name: 'Scheduler-aware Cron Lab',
  summary:
    'Explain a cron expression and preview its next five matches under Unix, Quartz, Airflow or Snowflake field rules.',
  keywords: ['crontab', 'cron expression', 'cron schedule', 'quartz cron', 'schedule', 'next run', 'cron parser'],
  category: 'orchestration',
  roles: ['D', 'P', 'S'],
  inputs: ['Text'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({ expression: z.string().max(1024) }),
  optionsSchema: z.object({
    profile: z.enum(['unix', 'quartz', 'airflow', 'snowflake']),
    timezone: z.string().max(128),
    after: z.string().max(80),
  }),
  limits: {
    maxInputBytes: 1024,
    notes: [
      'Common syntax: wildcards, lists, non-wrapping ranges, steps after * or ranges, month and weekday names. Single-value steps are accepted in Quartz and Airflow. Quartz adds seconds and optional year, with one ? day field.',
      'This preview supports L and numbered weekday-L only in Quartz/Snowflake; weekday#n in Quartz/Airflow. W, L offsets, random/hash syntax and other extensions are outside this preview.',
      'Five matches strictly after the start, within five years, years 1970–2099, and 200,000 candidate times. Airflow preview uses UTC and its aliases.',
      'Non-UTC output is a wall-clock preview. DST, scheduler state, delays, throttling and task overlap can change actual runs.',
    ],
  },
  sample: {
    input: { expression: '0 9 * * MON-FRI' },
    options: {
      profile: 'unix',
      timezone: 'UTC',
      after: '2026-12-04T00:00:00Z',
    },
    label: 'Weekdays at 09:00 UTC',
  },
  related: ['ORC-02', 'ORC-03', 'SNF-01'],
  async run(input, options) {
    return explainCron(input, options);
  },
};
