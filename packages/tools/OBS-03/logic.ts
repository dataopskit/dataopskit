import type { Diagnostic, ToolResult } from '@dataopskit/core';
export const MAX_INPUT_BYTES = 2048;
const SCALE = 1_000_000_000n;
const PERCENT = 100n * SCALE;
const DAY_MS = 86_400_000n;
export interface SloInput {
  target: string;
  customDays: string;
  totalEvents: string;
  burnRate: string;
}
export interface SloOptions {
  window: '7d' | '28d' | '30d' | '90d' | '365d' | 'custom';
}
export interface Duration {
  totalMilliseconds: string;
  days: string;
  hours: string;
  minutes: string;
  seconds: string;
  milliseconds: string;
  human: string;
  approximate: boolean;
  numerator: string;
  denominator: string;
}
export interface BurnReference {
  rate: string;
  budgetPercent: string;
  kind: string;
  longWindow: Duration;
  shortWindow: Duration | null;
  timeToExhaustion: Duration;
  feasible: boolean;
}
export interface SloOutput {
  targetPercent: string;
  windowDays: string;
  errorBudgetPercent: string;
  errorBudgetFraction: string;
  allowedDowntime: Duration;
  allowedBadEvents: string | null;
  timeToExhaustion: Duration | null;
  burnRate: string | null;
  zeroBurn: boolean;
  references: BurnReference[];
  summary: string;
}
const presets = { '7d': 7n, '28d': 28n, '30d': 30n, '90d': 90n, '365d': 365n };
const error = (code: string, message: string): ToolResult<SloOutput> => ({
  ok: false,
  diagnostics: [{ level: 'error', code, message }],
});
function scaled(s: string): bigint | null {
  if (!/^\d+(?:\.\d{1,9})?$/.test(s)) return null;
  const [whole, fraction = ''] = s.split('.');
  return BigInt(whole!) * SCALE + BigInt(fraction.padEnd(9, '0'));
}
export function decimal(
  n: bigint,
  d: bigint,
  places = 12,
): { text: string; exact: boolean } {
  let text = (n / d).toString(),
    r = n % d;
  if (r) {
    text += '.';
    for (let i = 0; i < places && r; i++) {
      r *= 10n;
      text += (r / d).toString();
      r %= d;
    }
  }
  return {
    text: text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''),
    exact: r === 0n,
  };
}
export function duration(n: bigint, d = 1n): Duration {
  const total = decimal(n, d, 6);
  let r = n;
  const take = (unit: bigint) => {
    const q = r / (unit * d);
    r %= unit * d;
    return q;
  };
  const days = take(DAY_MS),
    hours = take(3_600_000n),
    minutes = take(60_000n),
    seconds = take(1000n);
  const ms = decimal(r, d, 6);
  const secondsText = decimal(seconds * 1000n * d + r, 1000n * d, 9);
  const parts = [
    days ? days + 'd' : '',
    hours ? hours + 'h' : '',
    minutes ? minutes + 'm' : '',
    seconds ? secondsText.text + 's' : r ? ms.text + ' ms' : '',
  ].filter(Boolean);
  return {
    totalMilliseconds: total.text,
    days: days.toString(),
    hours: hours.toString(),
    minutes: minutes.toString(),
    seconds: seconds.toString(),
    milliseconds: ms.text,
    human: (total.exact ? '' : '≈ ') + (parts.join(' ') || '0 ms'),
    approximate: !total.exact,
    numerator: n.toString(),
    denominator: d.toString(),
  };
}
/** Fixed-window arithmetic with exact scaled decimals. These are scenarios, not observed SLI measurements. */
export function calculateSlo(
  input: SloInput,
  options: SloOptions,
): ToolResult<SloOutput> {
  const strings = [
    input.target,
    input.customDays,
    input.totalEvents,
    input.burnRate,
  ];
  if (
    strings.some((s) => s.length > MAX_INPUT_BYTES) ||
    new TextEncoder().encode(strings.join('\n')).byteLength > MAX_INPUT_BYTES
  )
    return error('INPUT_LIMIT', 'Combined input exceeds 2 KiB of UTF-8 text.');
  const target = scaled(input.target.trim());
  if (target === null || target <= 0n || target >= PERCENT)
    return error(
      'INVALID_TARGET',
      'Enter a target strictly between 0 and 100, with up to 9 decimal places, without a % sign or exponent.',
    );
  let days: bigint;
  if (options.window === 'custom') {
    if (!/^\d+$/.test(input.customDays.trim()))
      return error(
        'INVALID_WINDOW',
        'Custom days must be a whole number from 1 to 3650.',
      );
    days = BigInt(input.customDays.trim());
    if (days < 1n || days > 3650n)
      return error('INVALID_WINDOW', 'Custom days must be from 1 to 3650.');
  } else if (Object.hasOwn(presets, options.window))
    days = presets[options.window as keyof typeof presets];
  else
    return error(
      'INVALID_WINDOW',
      'Choose a preset or custom compliance window.',
    );
  const countText = input.totalEvents.trim();
  let count: bigint | null = null;
  if (countText) {
    if (!/^\d{1,60}$/.test(countText))
      return error(
        'INVALID_EVENT_COUNT',
        'Total events must be a nonnegative integer of up to 60 digits.',
      );
    count = BigInt(countText);
  }
  const burnText = input.burnRate.trim();
  let burn: bigint | null = null;
  if (burnText) {
    burn = scaled(burnText);
    if (burn === null || burn > 1_000_000_000_000n * SCALE)
      return error(
        'INVALID_BURN_RATE',
        'Burn rate must be from 0 to 10^12, with up to 9 decimal places.',
      );
  }
  const budget = PERCENT - target;
  // 0.999 is a valid target, but it usually means 99.9% written as a fraction (#135).
  const fractionHint =
    target < SCALE
      ? `The target is a percentage, so this is ${decimal(target, SCALE).text}%. If you meant ${decimal(target * 100n, SCALE).text}%, enter ${decimal(target * 100n, SCALE).text}.`
      : null;
  const windowMs = days * DAY_MS;
  if (burn !== null && burn * budget > PERCENT * SCALE)
    return error(
      'IMPOSSIBLE_BURN_RATE',
      `${fractionHint ? `${fractionHint} ` : ''}This target and burn rate imply an error rate above 100%. Choose a physically possible rate.`,
    );
  const diagnostics: Diagnostic[] = [];
  if (fractionHint)
    diagnostics.push({ level: 'warning', code: 'TARGET_BELOW_ONE', message: fractionHint });
  const rules = [
    ['14.4', '2', 'Workbook paging example', 144n, 10n, 2n],
    ['6', '5', 'Workbook paging example', 6n, 1n, 5n],
    ['3', '10', 'Workbook ticket example', 3n, 1n, 10n],
    ['1', '10', 'Workbook ticket recommendation', 1n, 1n, 10n],
    [
      '1',
      '100',
      'Full-budget baseline (not an alert recommendation)',
      1n,
      1n,
      100n,
    ],
  ] as const;
  const references = rules.map(
    ([rate, budgetPercent, kind, rn, rd, share]) => ({
      rate,
      budgetPercent,
      kind,
      longWindow: duration(windowMs * share * rd, 100n * rn),
      shortWindow:
        share === 100n ? null : duration(windowMs * share * rd, 1200n * rn),
      timeToExhaustion: duration(windowMs * rd, rn),
      feasible: rn * budget <= PERCENT * rd,
    }),
  );
  if (references.some((r) => !r.feasible))
    diagnostics.push({
      level: 'warning',
      code: 'INFEASIBLE_REFERENCE',
      message:
        'Some reference burn rates imply more than 100% failed events at this target. They are labeled unattainable; do not deploy them as alerts.',
    });
  const allowedDowntime = duration(windowMs * budget, PERCENT);
  const allowedBadEvents =
    count === null ? null : ((count * budget) / PERCENT).toString();
  const timeToExhaustion =
    burn !== null && burn > 0n ? duration(windowMs * SCALE, burn) : null;
  const targetPercent = decimal(target, SCALE).text,
    errorBudgetPercent = decimal(budget, SCALE).text,
    errorBudgetFraction = decimal(budget, PERCENT).text;
  const summary =
    `${targetPercent}% SLO over ${days} fixed days: ${errorBudgetPercent}% error budget; time-based allowance ${allowedDowntime.human}.` +
    (allowedBadEvents !== null
      ? ` Event-based allowance: ${allowedBadEvents} whole bad events.`
      : '') +
    (burn !== null
      ? ` At ${decimal(burn, SCALE).text}× burn, a full unused budget ${burn === 0n ? 'is not exhausted.' : 'lasts ' + timeToExhaustion!.human + '.'}`
      : '');
  return {
    ok: true,
    diagnostics,
    output: {
      targetPercent,
      windowDays: days.toString(),
      errorBudgetPercent,
      errorBudgetFraction,
      allowedDowntime,
      allowedBadEvents,
      timeToExhaustion,
      burnRate: burn === null ? null : decimal(burn, SCALE).text,
      zeroBurn: burn === 0n,
      references,
      summary,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Chart helpers (#140). Plain numbers: these feed pictures, the exact values stay in the tables.
// ---------------------------------------------------------------------------------------------

/** The Workbook's reference burn rates, plus 1× (budget lasts exactly the window). */
export const CHART_BURN_RATES = [1, 2, 6, 14.4] as const;

export interface BurnCurve {
  key: string;
  label: string;
  rate: number;
  /** Days from a full budget, and the percent of budget left. */
  points: { x: number; y: number }[];
  /** Days until the budget is gone, or null when it outlasts the window (or the rate is 0). */
  exhaustedAtDays: number | null;
}

/**
 * Remaining error budget over the window at each constant burn rate: a straight line from 100%
 * that reaches 0% at window / rate days. A rate above 0 that is not one of the references is
 * added as "Your rate"; rates are sorted, and each curve ends where it hits zero or at the window.
 */
export function burnCurves(windowDays: number, userRate: number | null = null): BurnCurve[] {
  if (!(windowDays > 0) || !Number.isFinite(windowDays)) return [];
  const rates: { rate: number; label: string; key: string }[] = CHART_BURN_RATES.map((r) => ({ rate: r, label: `${r}×`, key: `r${r}` }));
  if (userRate !== null && Number.isFinite(userRate) && userRate > 0 && !CHART_BURN_RATES.some((r) => r === userRate))
    rates.push({ rate: userRate, label: `Your rate ${userRate}×`, key: 'user' });
  rates.sort((a, b) => a.rate - b.rate);
  return rates.map(({ rate, label, key }) => {
    const zeroAt = windowDays / rate;
    const end = Math.min(zeroAt, windowDays);
    const left = Math.max(0, 100 - (100 * rate * end) / windowDays);
    return {
      key,
      label,
      rate,
      points: [
        { x: 0, y: 100 },
        { x: round3(end), y: round3(left) },
      ],
      exhaustedAtDays: zeroAt <= windowDays ? round3(zeroAt) : null,
    };
  });
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

export const COMMON_TARGETS = ['99', '99.5', '99.9', '99.95', '99.99'] as const;

export interface NinesRow {
  key: string;
  label: string;
  /** Allowed downtime in minutes per 30 days. */
  minutes: number;
  current: boolean;
}

/** Downtime allowed per 30 days at common targets, with the current target marked (added if new). */
export function ninesComparison(targetPercent: string): NinesRow[] {
  const target = scaled(targetPercent);
  const valid = target !== null && target > 0n && target < PERCENT;
  const list: string[] = [...COMMON_TARGETS];
  if (valid && !list.some((t) => scaled(t) === target)) list.push(targetPercent);
  return list
    .map((t) => ({
      key: t,
      label: `${t}%`,
      // Exact, so a very strict target keeps its small allowance instead of rounding to 0.
      minutes: Number(decimal(30n * 24n * 60n * (PERCENT - scaled(t)!), PERCENT).text),
      current: valid && scaled(t) === target,
    }))
    .sort((a, b) => b.minutes - a.minutes);
}

/**
 * Only the input fields shown for the active compliance window, so a hidden custom day count is
 * never serialized into an opted-in share link for a preset window.
 */
export function visibleShareInput(input: SloInput, options: Pick<SloOptions, 'window'>): SloInput {
  return options.window === 'custom' ? input : { ...input, customDays: '' };
}
