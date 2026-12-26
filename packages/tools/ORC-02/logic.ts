/**
 * ORC-02 · Airflow logical_date and data-interval explainer (guide.md).
 *
 * Pure TypeScript. Given a cron schedule, a timetable, start_date, timezone, catchup and a
 * reference "now", it lists the DAG runs Airflow's scheduler would create, with their
 * logical_date, data interval and run_after (when the run may start).
 *
 * The rules follow Airflow's own code (apache/airflow main, airflow-core/src/airflow/timetables):
 * - interval.py `_DataIntervalTimetable.next_dagrun_info` and
 *   `CronDataIntervalTimetable._skip_to_latest` (catchup=False);
 * - trigger.py `_TriggerTimetable.next_dagrun_info`;
 * - _cron.py `CronMixin._get_next` / `_get_prev` for DST: a wall-clock tick in a spring-forward
 *   gap moves later by the gap; in a fall-back fold it takes the later instant. Only when the
 *   hour field is `*` (the schedule fires every hour) do both fold instants run and gap ticks drop.
 * Cron fields follow croniter, which Airflow uses: day-of-month and day-of-week are ORed when
 * both are restricted.
 */
import { Temporal } from '@js-temporal/polyfill';
import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const TIMETABLES = ['CronDataIntervalTimetable', 'CronTriggerTimetable'] as const;
export type Timetable = (typeof TIMETABLES)[number];
export const TIMETABLE_LABELS: Record<Timetable, string> = {
  CronDataIntervalTimetable: 'CronDataIntervalTimetable (Airflow 2 default)',
  CronTriggerTimetable: 'CronTriggerTimetable (Airflow 3 default)',
};

export const MIN_RUNS = 1;
export const MAX_RUNS = 8;

export interface ScheduleInput {
  /** A 5-field cron expression or an Airflow preset such as @daily. */
  schedule: string;
  /** DAG start_date: an ISO 8601 instant with Z or an offset. */
  startDate: string;
}

export interface ScheduleOptions {
  timetable: Timetable;
  /** IANA time zone of the DAG (its start_date timezone or [core] default_timezone). */
  timezone: string;
  catchup: boolean;
  /** When the DAG is first parsed, as an ISO instant with Z or an offset. */
  now: string;
  runs: number;
}

export interface Stamp {
  /** e.g. 2026-12-07T00:00:00Z */
  utc: string;
  /** e.g. 2026-12-06T19:00:00-05:00 */
  local: string;
  epochMs: number;
}

export interface DagRun {
  index: number;
  runId: string;
  logicalDate: Stamp;
  dataIntervalStart: Stamp;
  dataIntervalEnd: Stamp;
  /** When the run may start: run_after. */
  runAfter: Stamp;
  /** data_interval_end − data_interval_start in hours (0 for a zero-width trigger run). */
  intervalHours: number;
  /** The same span measured on the local wall clock, in hours. */
  wallHours: number;
  /** Set when the interval crosses a DST change: 'short' (e.g. 23 h) or 'long' (e.g. 25 h). */
  dst: 'short' | 'long' | null;
  /** run_after ≤ now: the scheduler can create it at once (catchup or the latest tick). */
  due: boolean;
  explanation: string;
  templates: { ds: string; ds_nodash: string; ts: string; logical_date: string; data_interval_start: string; data_interval_end: string };
}

export interface ScheduleReport {
  expression: string;
  timetable: Timetable;
  timezone: string;
  runs: DagRun[];
  /** Why the first run is the one it is. */
  firstRun: string;
  notes: string[];
}

class InputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const fail = (code: string, message: string): never => {
  throw new InputError(code, message);
};

// ---------------------------------------------------------------------------
// Cron (croniter semantics, five fields)

/** Airflow's cron_presets (airflow-core/src/airflow/utils/dates.py). */
export const PRESETS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@quarterly': '0 0 1 */3 *',
  '@yearly': '0 0 1 1 *',
};

const MONTHS = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
const DAYS = 'SUN MON TUE WED THU FRI SAT'.split(' ');

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: string[];
  nameBase?: number;
}
const FIELDS: FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { name: 'day of week', min: 0, max: 7, names: DAYS, nameBase: 0 },
];

export interface Cron {
  minutes: number[];
  hours: number[];
  dom: Set<number>;
  months: Set<number>;
  dow: Set<number>;
  domAll: boolean;
  dowAll: boolean;
  everyHour: boolean;
}

function value(text: string, spec: FieldSpec): number {
  const upper = text.toUpperCase();
  if (spec.names) {
    const i = spec.names.indexOf(upper);
    if (i >= 0) return i + spec.nameBase!;
  }
  if (!/^\d+$/.test(text)) fail('INVALID_CRON', `"${text}" is not a valid ${spec.name} value.`);
  const n = Number(text);
  if (n < spec.min || n > spec.max) fail('INVALID_CRON', `${spec.name} must be ${spec.min}–${spec.max}; got ${text}.`);
  return n;
}

function parseField(source: string, spec: FieldSpec): Set<number> {
  const out = new Set<number>();
  for (const item of source.split(',')) {
    if (item === '') fail('INVALID_CRON', `Empty list item in the ${spec.name} field.`);
    if (/[LW#?H]/i.test(item) && !(spec.names && spec.names.some((nm) => item.toUpperCase().includes(nm)))) {
      fail('UNSUPPORTED_CRON', `"${item}" uses L, W, #, ? or H, which this preview does not support.`);
    }
    const m = /^([^/]+)(?:\/(\d+))?$/.exec(item);
    if (!m) fail('INVALID_CRON', `"${item}" is not a valid ${spec.name} item.`);
    const [, range, stepText] = m!;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) fail('INVALID_CRON', `A step must be at least 1 in "${item}".`);
    let lo: number;
    let hi: number;
    if (range === '*') {
      lo = spec.min;
      hi = spec.name === 'day of week' ? 6 : spec.max;
    } else if (range!.includes('-')) {
      const parts = range!.split('-');
      if (parts.length !== 2) fail('INVALID_CRON', `"${item}" is not a valid range.`);
      lo = value(parts[0]!, spec);
      hi = value(parts[1]!, spec);
      if (lo > hi) fail('INVALID_CRON', `The range "${range}" runs backwards; wrapping ranges are outside this preview.`);
    } else {
      lo = value(range!, spec);
      // croniter reads "N/step" as N to the field maximum.
      hi = stepText === undefined ? lo : spec.name === 'day of week' ? 6 : spec.max;
    }
    for (let v = lo; v <= hi; v += step) out.add(spec.name === 'day of week' && v === 7 ? 0 : v);
  }
  return out;
}

/**
 * Whether croniter treats a day field as unrestricted (#179). From croniter's _expand: a bare "*"
 * item stays in the list as "*" (so "*,15" is unrestricted), while a star with step 1 and "1-31"
 * expand to plain values. A list of every value collapses to "*" only when the other day field's text
 * contains a "*". So day-of-month 1-31 with weekday 1 ORs the fields and runs daily, while
 * "0 0 *,15 * 1" runs on Mondays only.
 */
function unrestrictedDay(source: string, full: boolean, otherSource: string): boolean {
  return source.split(',').includes('*') || (full && otherSource.includes('*'));
}

export function parseCron(expression: string): Cron {
  const trimmed = expression.trim();
  if (trimmed === '') fail('INVALID_CRON', 'Enter a cron expression or a preset such as @daily.');
  if (trimmed.startsWith('@')) {
    if (trimmed === '@once' || trimmed === '@continuous') fail('UNSUPPORTED_CRON', `${trimmed} is not a cron schedule, so it has no data intervals to show.`);
    const preset = PRESETS[trimmed.toLowerCase()];
    if (!preset) fail('INVALID_CRON', `Unknown preset ${trimmed}. Use ${Object.keys(PRESETS).join(', ')}.`);
    return parseCron(preset!);
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) fail('INVALID_CRON', `Expected 5 fields (minute hour day-of-month month day-of-week); got ${parts.length}.`);
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]!));
  const [minutes, hours, dom, months, dow] = sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return {
    minutes: [...minutes].sort((a, b) => a - b),
    hours: [...hours].sort((a, b) => a - b),
    dom,
    months,
    dow,
    domAll: unrestrictedDay(parts[2]!, dom.size === 31, parts[4]!),
    dowAll: unrestrictedDay(parts[4]!, dow.size === 7, parts[2]!),
    everyHour: hours.size === 24,
  };
}

function dayMatches(c: Cron, d: Temporal.PlainDate): boolean {
  if (!c.months.has(d.month)) return false;
  const domOk = c.dom.has(d.day);
  const dowOk = c.dow.has(d.dayOfWeek % 7);
  if (!c.domAll && !c.dowAll) return domOk || dowOk; // croniter ORs two restricted day fields
  return domOk && dowOk;
}

/** Every instant the cron fires on one local date, sorted (see the DST rules in the header). */
function ticksOnDay(c: Cron, date: Temporal.PlainDate, tz: string): Temporal.Instant[] {
  if (!dayMatches(c, date)) return [];
  const out: Temporal.Instant[] = [];
  for (const hour of c.hours) {
    for (const minute of c.minutes) {
      const wall = date.toPlainDateTime({ hour, minute });
      const earlier = wall.toZonedDateTime(tz, { disambiguation: 'earlier' });
      const later = wall.toZonedDateTime(tz, { disambiguation: 'later' });
      const exists = Temporal.PlainDateTime.compare(earlier.toPlainDateTime(), wall) === 0;
      if (c.everyHour) {
        if (!exists) continue; // a gap tick never happens
        out.push(earlier.toInstant());
        if (!earlier.toInstant().equals(later.toInstant())) out.push(later.toInstant()); // both fold instants
      } else {
        out.push(later.toInstant());
      }
    }
  }
  return out;
}

const MAX_SCAN_DAYS = 366 * 30;
const cmp = (a: Temporal.Instant, b: Temporal.Instant) => Temporal.Instant.compare(a, b);

/** The first tick strictly after (or, with inclusive, at or after) `t`. */
export function nextTick(c: Cron, tz: string, t: Temporal.Instant, inclusive = false): Temporal.Instant | null {
  // A gap shift can move a tick from the previous day past midnight, so start a day early.
  let day = t.toZonedDateTimeISO(tz).toPlainDate().subtract({ days: 1 });
  for (let i = 0; i < MAX_SCAN_DAYS; i += 1, day = day.add({ days: 1 })) {
    const hit = ticksOnDay(c, day, tz)
      .filter((x) => (inclusive ? cmp(x, t) >= 0 : cmp(x, t) > 0))
      .sort(cmp)[0];
    if (hit) {
      // A later day can't hold an earlier tick, but the next day might hold one moved back by nothing;
      // checking one more day keeps ordering exact around gap shifts.
      const following = ticksOnDay(c, day.add({ days: 1 }), tz).filter((x) => (inclusive ? cmp(x, t) >= 0 : cmp(x, t) > 0));
      return [hit, ...following].sort(cmp)[0]!;
    }
  }
  return null;
}

/** The last tick strictly before (or, with inclusive, at or before) `t`. */
export function prevTick(c: Cron, tz: string, t: Temporal.Instant, inclusive = false): Temporal.Instant | null {
  let day = t.toZonedDateTimeISO(tz).toPlainDate().add({ days: 1 });
  for (let i = 0; i < MAX_SCAN_DAYS; i += 1, day = day.subtract({ days: 1 })) {
    const hits = ticksOnDay(c, day, tz).filter((x) => (inclusive ? cmp(x, t) <= 0 : cmp(x, t) < 0));
    if (hits.length > 0) {
      const before = ticksOnDay(c, day.subtract({ days: 1 }), tz).filter((x) => (inclusive ? cmp(x, t) <= 0 : cmp(x, t) < 0));
      return [...hits, ...before].sort(cmp).at(-1)!;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Timetables (interval.py and trigger.py)

function parseInstant(text: string, label: string): Temporal.Instant {
  const trimmed = text.trim();
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) fail('INVALID_INSTANT', `${label} needs a time zone: end it with Z or an offset such as +00:00.`);
  try {
    return Temporal.Instant.from(trimmed);
  } catch {
    return fail('INVALID_INSTANT', `${label} is not a valid ISO 8601 instant, e.g. 2026-12-01T00:00:00Z.`);
  }
}

export function canonicalZone(timezone: string): string {
  const trimmed = timezone.trim();
  if (trimmed === '') fail('INVALID_TIMEZONE', 'Enter an IANA time zone such as UTC or America/New_York.');
  try {
    return Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(trimmed).timeZoneId;
  } catch {
    return fail('INVALID_TIMEZONE', `"${trimmed}" is not an IANA time zone this browser knows.`);
  }
}

function stamp(t: Temporal.Instant, tz: string): Stamp {
  const local = t.toZonedDateTimeISO(tz);
  return {
    utc: t.toString({ smallestUnit: 'second' }),
    local: `${local.toPlainDateTime().toString({ smallestUnit: 'second' })}${local.offset}`,
    epochMs: t.epochMilliseconds,
  };
}

/** Airflow renders template datetimes in UTC with +00:00 (templates-ref "ts" example). */
const utcIso = (t: Temporal.Instant) => t.toZonedDateTimeISO('UTC').toPlainDateTime().toString({ smallestUnit: 'second' }) + '+00:00';

function hours(a: Temporal.Instant, b: Temporal.Instant): number {
  return Math.round((b.epochMilliseconds - a.epochMilliseconds) / 36_000) / 100;
}
function wallHours(a: Temporal.Instant, b: Temporal.Instant, tz: string): number {
  const span = a.toZonedDateTimeISO(tz).toPlainDateTime().until(b.toZonedDateTimeISO(tz).toPlainDateTime(), { largestUnit: 'hours' });
  return Math.round(span.total({ unit: 'hours' }) * 100) / 100;
}
const fmtHours = (h: number) => `${Number.isInteger(h) ? h : h.toFixed(2).replace(/0+$/, '')} h`;

export function explainSchedule(input: ScheduleInput, options: ScheduleOptions): ToolResult<ScheduleReport> {
  try {
    const { output, diagnostics } = build(input, options);
    return { ok: true, output, diagnostics };
  } catch (error) {
    if (error instanceof InputError) {
      const d: Diagnostic = { level: 'error', code: error.code, message: error.message };
      return { ok: false, diagnostics: [d] };
    }
    throw error;
  }
}

function build(input: ScheduleInput, options: ScheduleOptions): { output: ScheduleReport; diagnostics: Diagnostic[] } {
  const runsWanted = Math.floor(options.runs);
  if (!(runsWanted >= MIN_RUNS && runsWanted <= MAX_RUNS)) fail('INVALID_RUNS', `Preview ${MIN_RUNS} to ${MAX_RUNS} runs.`);
  const cron = parseCron(input.schedule);
  const tz = canonicalZone(options.timezone);
  const start = parseInstant(input.startDate, 'start_date');
  const now = parseInstant(options.now, 'Now');
  const yearOf = (t: Temporal.Instant) => t.toZonedDateTimeISO('UTC').year;
  const inRange = (t: Temporal.Instant) => {
    const utcYear = yearOf(t);
    const localYear = t.toZonedDateTimeISO(tz).year;
    return utcYear >= 1970 && utcYear <= 2099 && localYear >= 1970 && localYear <= 2099;
  };
  if (yearOf(start) < 1970 || yearOf(start) > 2099 || yearOf(now) < 1970 || yearOf(now) > 2099) {
    fail('OUT_OF_RANGE', 'Use dates between 1970 and 2099.');
  }
  const none = (): never => fail('NO_RUNS', 'The schedule never fires within 30 years of these dates, so there are no runs to show.');
  const next = (t: Temporal.Instant) => nextTick(cron, tz, t) ?? none();
  const prev = (t: Temporal.Instant) => prevTick(cron, tz, t) ?? none();
  const alignNext = (t: Temporal.Instant) => nextTick(cron, tz, t, true) ?? none();
  const alignPrev = (t: Temporal.Instant) => prevTick(cron, tz, t, true) ?? none();
  const later = (a: Temporal.Instant, b: Temporal.Instant) => (cmp(a, b) >= 0 ? a : b);

  const isData = options.timetable === 'CronDataIntervalTimetable';
  const firstFromStart = alignNext(start);
  let first: Temporal.Instant;
  let firstRun: string;
  if (isData) {
    if (options.catchup) {
      first = firstFromStart;
      firstRun = 'With catchup on, the first data interval starts at the first schedule tick at or after start_date, and every interval since then gets a run.';
    } else {
      // interval.py _skip_to_latest: the most recently completed interval whose end is not after now.
      const lastStart = prev(now);
      const nextStart = next(lastStart);
      const completed = nextStart.equals(now) ? lastStart : prev(lastStart);
      first = later(completed, firstFromStart);
      firstRun = cmp(completed, firstFromStart) >= 0
        ? 'With catchup off, the first run is for the most recently completed interval: the latest one whose end is not after now. Earlier intervals are skipped.'
        : 'With catchup off, Airflow would start at the latest completed interval, but start_date is later, so the first interval starts at the first tick at or after start_date.';
    }
  } else if (options.catchup) {
    first = firstFromStart;
    firstRun = 'With catchup on, the first run is at the first schedule tick at or after start_date, and every tick since then gets a run.';
  } else {
    // trigger.py: max(align_to_prev(now), align_to_next(start_date)).
    const latest = alignPrev(now);
    first = later(latest, firstFromStart);
    firstRun = cmp(latest, firstFromStart) >= 0
      ? 'With catchup off, the first run is for the most recent tick at or before now. Earlier ticks are skipped.'
      : 'With catchup off, Airflow would take the most recent tick, but start_date is later, so the first run is at the first tick at or after start_date.';
  }

  const runs: DagRun[] = [];
  const diagnostics: Diagnostic[] = [];
  let tick: Temporal.Instant | null = first;
  for (let i = 0; i < runsWanted; i += 1) {
    if (!tick || !inRange(tick)) break;
    const intervalStart: Temporal.Instant = tick;
    const intervalEnd: Temporal.Instant | null = isData ? nextTick(cron, tz, tick) : tick;
    if (!intervalEnd || !inRange(intervalEnd)) break;
    const logical = intervalStart;
    const runAfter = intervalEnd;
    const h = hours(intervalStart, intervalEnd);
    const wh = wallHours(intervalStart, intervalEnd, tz);
    const dst = h === wh ? null : h < wh ? 'short' : 'long';
    const due = cmp(runAfter, now) <= 0;
    const nextAfterTrigger: Temporal.Instant | null = isData ? null : nextTick(cron, tz, tick);
    runs.push({
      index: i + 1,
      runId: `scheduled__${utcIso(runAfter)}`,
      logicalDate: stamp(logical, tz),
      dataIntervalStart: stamp(intervalStart, tz),
      dataIntervalEnd: stamp(intervalEnd, tz),
      runAfter: stamp(runAfter, tz),
      intervalHours: h,
      wallHours: wh,
      dst,
      due,
      explanation: explain(
        isData,
        logical,
        intervalEnd,
        h,
        wh,
        dst,
        tz,
        nextAfterTrigger && inRange(nextAfterTrigger) ? nextAfterTrigger : null,
      ),
      templates: {
        ds: utcIso(logical).slice(0, 10),
        ds_nodash: utcIso(logical).slice(0, 10).replace(/-/g, ''),
        ts: utcIso(logical),
        logical_date: utcIso(logical),
        data_interval_start: utcIso(intervalStart),
        data_interval_end: utcIso(intervalEnd),
      },
    });
    tick = isData ? intervalEnd : nextAfterTrigger;
  }

  if (runs.length === 0) {
    fail('NO_RUNS', 'No runs fall within the supported 1970–2099 range.');
  }
  if (runs.length < runsWanted) {
    diagnostics.push({
      level: 'warning',
      code: 'RANGE_LIMIT',
      message: `Stopped at the end of 2099: showing ${runs.length} of ${runsWanted} requested runs within the supported 1970–2099 range.`,
    });
  }

  const notes = [
    isData
      ? 'CronDataIntervalTimetable: logical_date is data_interval_start, and the run starts after the interval ends (run_after = data_interval_end).'
      : 'CronTriggerTimetable: the run starts at the cron tick. logical_date, data_interval_start and data_interval_end all equal that tick, so the interval has zero width.',
    'Template values are shown in UTC, as Airflow renders them by default. A local midnight east of UTC gives a ds on the previous day.',
    'run_id is an illustration: its timestamp comes from run_after, as in Airflow 3. Airflow 2 used the logical date.',
  ];
  if (cron.everyHour && tz !== 'UTC') notes.push('This schedule fires every hour, so on fall-back days both occurrences of the repeated hour run, and ticks in a spring-forward gap are skipped.');
  return {
    output: { expression: input.schedule.trim(), timetable: options.timetable, timezone: tz, runs, firstRun, notes },
    diagnostics,
  };
}

function explain(
  isData: boolean,
  logical: Temporal.Instant,
  end: Temporal.Instant,
  h: number,
  wh: number,
  dst: DagRun['dst'],
  tz: string,
  nextTrigger: Temporal.Instant | null,
): string {
  const l = stamp(logical, tz);
  const e = stamp(end, tz);
  const dstText =
    dst === 'short'
      ? ` Clocks sprang forward inside this interval, so it lasts ${fmtHours(h)}, not ${fmtHours(wh)}.`
      : dst === 'long'
        ? ` Clocks fell back inside this interval, so it lasts ${fmtHours(h)}, not ${fmtHours(wh)}.`
        : '';
  if (isData) {
    return `This run covers ${l.utc} to ${e.utc} (${fmtHours(h)}). Airflow waits for the interval to end, so it starts at ${e.utc}, one period after its logical_date ${l.utc}. Under CronTriggerTimetable, the run with this logical_date would start at ${l.utc}.${dstText}`;
  }
  const nextText = nextTrigger ? ` Under CronDataIntervalTimetable, a run with this logical_date would cover ${l.utc} to ${stamp(nextTrigger, tz).utc} and wait until ${stamp(nextTrigger, tz).utc}.` : '';
  return `This run starts at the cron tick ${l.utc}. Its logical_date, data_interval_start and data_interval_end are all ${l.utc}.${nextText}`;
}

// ---------------------------------------------------------------------------
// Scenario presets (synthetic). DST in America/New_York: 2027-03-14 (spring) and 2027-11-07 (fall).

export interface Scenario {
  id: string;
  label: string;
  input: ScheduleInput;
  options: ScheduleOptions;
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'daily-utc',
    label: 'Daily UTC (Airflow 2 vs 3)',
    input: { schedule: '@daily', startDate: '2026-12-01T00:00:00Z' },
    options: { timetable: 'CronDataIntervalTimetable', timezone: 'UTC', catchup: false, now: '2026-12-07T12:00:00Z', runs: 5 },
  },
  {
    id: 'spring-forward',
    label: 'US spring forward (23 h interval)',
    input: { schedule: '@daily', startDate: '2027-03-12T00:00:00-05:00' },
    options: { timetable: 'CronDataIntervalTimetable', timezone: 'America/New_York', catchup: true, now: '2027-03-10T00:00:00-05:00', runs: 5 },
  },
  {
    id: 'fall-back',
    label: 'US fall back (25 h interval)',
    input: { schedule: '@daily', startDate: '2027-11-05T00:00:00-04:00' },
    options: { timetable: 'CronDataIntervalTimetable', timezone: 'America/New_York', catchup: true, now: '2027-11-03T00:00:00-04:00', runs: 5 },
  },
  {
    id: 'catchup',
    label: 'Backfill / catchup',
    input: { schedule: '0 9 * * *', startDate: '2026-12-01T00:00:00Z' },
    options: { timetable: 'CronTriggerTimetable', timezone: 'UTC', catchup: true, now: '2026-12-04T10:00:00Z', runs: 6 },
  },
];

/**
 * Keyboard step for the timeline's run rows (#140): arrows move one run, Home and End jump to the
 * ends, clamped. Null for any other key.
 */
export function stepRun(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  const i = Math.min(Math.max(index, 0), last);
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return Math.min(i + 1, last);
    case 'ArrowUp':
    case 'ArrowLeft':
      return Math.max(i - 1, 0);
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
}
