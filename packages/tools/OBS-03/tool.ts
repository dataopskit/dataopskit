import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  calculateSlo,
  MAX_INPUT_BYTES,
  type SloInput,
  type SloOptions,
  type SloOutput,
} from './logic.ts';
export const obs03Tool: ToolDef<SloInput, SloOptions, SloOutput> = {
  id: 'OBS-03',
  slug: 'slo-error-budget-calculator',
  name: 'SLO & Error Budget Calculator',
  summary:
    'Calculate exact time and event error budgets, full-budget burn projections and multi-window alert references locally.',
  keywords: ['sla', 'slo', 'error budget', 'burn rate', 'availability', 'uptime', 'nines', 'sre'],
  category: 'observability',
  roles: ['P', 'D', 'S'],
  inputs: ['JSON'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({
    target: z.string(),
    customDays: z.string(),
    totalEvents: z.string(),
    burnRate: z.string(),
  }),
  optionsSchema: z.object({
    window: z.enum(['7d', '28d', '30d', '90d', '365d', 'custom']),
  }),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      '2 KiB combined UTF-8 input. Target strictly between 0 and 100 with up to 9 decimal places; no % suffix or exponent notation. Custom windows are 1–3650 fixed 24-hour days.',
      'Optional event volume is a nonnegative integer of up to 60 digits. Allowed bad events are floored to whole events. Optional burn rate is 0–10^12 with up to 9 decimal places and cannot imply an error rate over 100%.',
      'Time and event budgets are distinct SLI interpretations. No observed availability, traffic, used budget, rolling-window replenishment, calendar or DST data is read.',
      'Exhaustion assumes a full unused budget, constant burn and (for event-based SLOs) steady traffic relative to the window average. Zero burn does not exhaust it. Repeating durations display an approximate value truncated to 0.000001 ms; exact rational values remain in copied JSON.',
      'Reference lookbacks scale with the selected window from a 30-day baseline. They are illustrative, not deployed alert rules or a Prometheus for-duration. The 1×/100% row is an arithmetic baseline, not Google alert guidance.',
    ],
  },
  sample: {
    label: '99.9% for 30 days',
    input: {
      target: '99.9',
      customDays: '30',
      totalEvents: '1000000',
      burnRate: '2',
    },
    options: { window: '30d' },
  },
  related: ['ORC-01', 'ORC-03', 'ORC-14'],
  async run(input, options) {
    return calculateSlo(input, options);
  },
};
