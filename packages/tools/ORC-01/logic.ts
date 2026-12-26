import { Temporal } from '@js-temporal/polyfill';
import type { Diagnostic, ToolResult } from '@dataopskit/core';

export type Profile = 'unix' | 'quartz' | 'airflow' | 'snowflake';
export interface CronInput {
  expression: string;
}
export interface CronOptions {
  profile: Profile;
  timezone: string;
  after: string;
}
export interface Match {
  utc: string;
  local: string;
}
/** One local day of the cadence grid (#140). */
export interface CadenceDay {
  /** Local date, YYYY-MM-DD. */
  date: string;
  weekday: string;
  /** Runs in each local hour, 0 to 23. */
  hours: number[];
  /** DST in each hour: 'skipped' (spring forward) or 'repeated' (fall back), or null. */
  dst: (null | 'skipped' | 'repeated')[];
}
export interface Cadence {
  /** Seven local days from the start date, in the selected timezone. */
  days: CadenceDay[];
  total: number;
  peak: number;
}
export interface CronReport {
  expression: string;
  fields: { name: string; source: string; meaning: string }[];
  dayRule: string;
  matches: Match[];
  notes: string[];
  cadence: Cadence;
}
export const PROFILE_LABELS: Record<Profile, string> = {
  unix: 'Unix (Cronie)',
  quartz: 'Quartz / Databricks Jobs',
  airflow: 'Airflow',
  snowflake: 'Snowflake Tasks',
};
const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
const weekdays = 'SUN MON TUE WED THU FRI SAT'.split(' ');
const presets: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};
class CronError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
function fail(message: string): never {
  throw new CronError('INVALID_CRON', message);
}
interface Field {
  source: string;
  values: number[];
  any: boolean;
}
function field(
  source: string,
  min: number,
  max: number,
  names: string[] = [],
  nameStart = min,
): Field {
  const number = (token: string) => {
    const alias = names.indexOf(token);
    const value =
      alias >= 0
        ? alias + nameStart
        : /^\d{1,4}$/.test(token)
          ? Number(token)
          : NaN;
    if (!Number.isInteger(value) || value < min || value > max)
      fail('Value outside ' + min + '–' + max + ': ' + token);
    return value;
  };
  const values = new Set<number>();
  for (const part of source.split(',')) {
    const pieces = part.split('/');
    if (pieces.length > 2) fail('Invalid step: ' + part);
    const [base = '', stepText] = pieces;
    const step =
      stepText === undefined
        ? 1
        : /^\d{1,4}$/.test(stepText)
          ? Number(stepText)
          : 0;
    if (step < 1 || step > max - min + 1) fail('Invalid step: ' + part);
    let lo: number, hi: number;
    if (base === '*') {
      lo = min;
      hi = max;
    } else {
      const ends = base.split('-');
      if (ends.length > 2) fail('Invalid range: ' + part);
      lo = number(ends[0]!);
      hi =
        ends[1] === undefined
          ? stepText === undefined
            ? lo
            : max
          : number(ends[1]);
    }
    if (hi < lo)
      fail(
        'Wraparound ranges are outside this preview. Split the range into a list.',
      );
    for (let n = lo; n <= hi; n += step) values.add(n);
  }
  return {
    source,
    values: [...values].sort((a, b) => a - b),
    any: source.split(',').includes('*'),
  };
}
interface DayField {
  source: string;
  any: boolean;
  /** Lists every day of the month (or week), as 1-31 or a star with step 1 do; set only for plain value lists. */
  full?: boolean;
  matches(date: Temporal.PlainDate): boolean;
  meaning: string;
}
function dayField(source: string, dow: boolean, profile: Profile): DayField {
  if (source === '?') {
    if (profile !== 'quartz')
      fail('? is supported only in the Quartz profile.');
    return {
      source,
      any: true,
      matches: () => true,
      meaning: 'No specific day',
    };
  }
  const min = dow ? (profile === 'quartz' ? 1 : 0) : 1;
  const max = dow
    ? profile === 'quartz' || profile === 'unix' || profile === 'airflow'
      ? 7
      : 6
    : 31;
  const dayNumber = (date: Temporal.PlainDate) =>
    profile === 'quartz' ? (date.dayOfWeek % 7) + 1 : date.dayOfWeek % 7;
  const named = (token: string) =>
    field(token, min, max, dow ? weekdays : [], profile === 'quartz' ? 1 : 0)
      .values[0]!;
  const last = /^(\d)?L$/.exec(source);
  if (last) {
    if (profile === 'unix' || profile === 'airflow' || (dow && !last[1]))
      throw new CronError(
        'UNSUPPORTED_SYNTAX',
        'This L form is outside the supported preview. See Limits for this profile.',
      );
    const target = dow ? named(last[1]!) : 0;
    if (!dow && source !== 'L') fail('Use L alone for the last day of month.');
    return {
      source,
      any: false,
      matches: (d) =>
        dow
          ? dayNumber(d) === target && d.day + 7 > d.daysInMonth
          : d.day === d.daysInMonth,
      meaning: dow
        ? 'Last matching weekday of the month'
        : 'Last day of the month',
    };
  }
  const nth = /^(\d|SUN|MON|TUE|WED|THU|FRI|SAT)#([1-5])$/.exec(source);
  if (nth) {
    if (!dow || !['quartz', 'airflow'].includes(profile))
      throw new CronError(
        'UNSUPPORTED_SYNTAX',
        '# is supported in Quartz and Airflow weekday fields.',
      );
    const target = named(nth[1]!);
    return {
      source,
      any: false,
      matches: (d) =>
        (profile === 'quartz' ? dayNumber(d) : dayNumber(d) % 7) ===
          (profile === 'quartz' ? target : target % 7) &&
        Math.ceil(d.day / 7) === Number(nth[2]),
      meaning: 'Occurrence ' + nth[2] + ' of the specified weekday each month',
    };
  }
  if (/[LW#?]/.test(source.replace(/WED/g, '')))
    throw new CronError(
      'UNSUPPORTED_SYNTAX',
      'This special day expression is outside the supported preview. See Limits.',
    );
  const parsed = field(
    source,
    min,
    max,
    dow ? weekdays : [],
    profile === 'quartz' ? 1 : 0,
  );
  return {
    source,
    // Cronie flags only a leading star; croniter preserves a bare star token anywhere in the list.
    // A stepped star expands to ordinary values in croniter, so it remains a restriction.
    any: profile === 'unix' ? source.startsWith('*') : parsed.any,
    full: new Set(parsed.values.map((v) => (dow && profile !== 'quartz' ? v % 7 : v))).size === (dow ? 7 : 31),
    matches: (d) =>
      parsed.values.some(
        (v) =>
          (dow && profile !== 'quartz' ? v % 7 : v) ===
          (dow ? dayNumber(d) : d.day),
      ),
    meaning: dow
      ? 'Weekdays ' +
        [
          ...new Set(
            parsed.values.map(
              (value) => weekdays[profile === 'quartz' ? value - 1 : value % 7],
            ),
          ),
        ].join(', ')
      : parsed.source === '*'
        ? 'Every day of the month'
        : 'Days of month ' + parsed.values.join(', '),
  };
}
interface Schedule {
  seconds: Field;
  minutes: Field;
  hours: Field;
  month: Field;
  year: Field;
  dom: DayField;
  dow: DayField;
  expression: string;
}
function parse(expression: string, profile: Profile): Schedule {
  let text = expression.trim().toUpperCase();
  if (text.startsWith('@')) {
    if (!['unix', 'airflow'].includes(profile) || !presets[text.toLowerCase()])
      throw new CronError(
        'UNSUPPORTED_SYNTAX',
        'Use numeric cron fields. This preset has no preview.',
      );
    text = presets[text.toLowerCase()]!;
  }
  const p = text.split(/\s+/);
  const quartz = profile === 'quartz';
  if (quartz ? p.length !== 6 && p.length !== 7 : p.length !== 5)
    fail(
      quartz
        ? 'Quartz requires seconds first: six fields with an optional seventh year.'
        : 'This profile requires five fields: minute hour day-of-month month day-of-week.',
    );
  if (profile === 'unix' || profile === 'snowflake') {
    const numericStep = p.some((token) =>
      token.split(',').some((part) => /^[A-Z0-9]+\/\d+$/.test(part)),
    );
    if (numericStep)
      throw new CronError(
        profile === 'unix' ? 'INVALID_CRON' : 'UNSUPPORTED_SYNTAX',
        profile === 'unix'
          ? 'Cronie requires steps after * or a range. Replace 5/15 with 5-59/15 in the minute field.'
          : 'A single value followed by /step is outside this Snowflake preview. Use * or an explicit range before the step.',
      );
  }
  const [sec, minute, hour, dom, month, dow, year] = quartz ? p : ['0', ...p];
  if (quartz && (dom === '?') === (dow === '?'))
    fail('Quartz requires exactly one day field to be ?.');
  return {
    seconds: field(sec!, 0, 59),
    minutes: field(minute!, 0, 59),
    hours: field(hour!, 0, 23),
    ...airflowDays(dayField(dom!, false, profile), dayField(dow!, true, profile), profile),
    month: field(month!, 1, 12, months, 1),
    year: field(year ?? '*', 1970, 2099),
    expression: text,
  };
}
/**
 * croniter also treats a day field that lists every day as unrestricted, but only when the other
 * day field's text contains a "*" (its _expand collapses the list to ["*"] then). So 1-31 with a
 * day-of-week of 1 is still a restriction (either day matches: every day), while 1-31 with a
 * stepped star weekday is not (only those weekdays). See ORC-02's parseCron, which follows the same rule (#179).
 */
function airflowDays(dom: DayField, dow: DayField, profile: Profile): { dom: DayField; dow: DayField } {
  if (profile !== 'airflow') return { dom, dow };
  return {
    dom: !dom.any && dom.full && dow.source.includes('*') ? { ...dom, any: true } : dom,
    dow: !dow.any && dow.full && dom.source.includes('*') ? { ...dow, any: true } : dow,
  };
}
function matchesDay(s: Schedule, date: Temporal.PlainDate) {
  if (
    !s.year.values.includes(date.year) ||
    !s.month.values.includes(date.month)
  )
    return false;
  const a = s.dom.matches(date),
    b = s.dow.matches(date);
  return s.dom.any || s.dow.any ? a && b : a || b;
}
/** Heat band for a cell: 0, 1, 2–5, 6–15 or 16+ runs in the hour. */
export function heatLevel(count: number): 0 | 1 | 2 | 3 | 4 {
  return count <= 0 ? 0 : count === 1 ? 1 : count <= 5 ? 2 : count <= 15 ? 3 : 4;
}
const weekdayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/**
 * Runs per local hour over the seven days from `start`, with the same DST rule as the preview:
 * a wall time that does not exist is skipped, and a repeated one runs twice. An hour with no
 * transition is |minutes| × |seconds| runs; only an hour that holds a transition is walked
 * minute by minute, so even * * * * * costs 168 hour checks.
 */
function cadence(s: Schedule, start: Temporal.PlainDate, timezone: string): Cadence {
  const perMinute = s.seconds.values.length;
  const perHour = s.minutes.values.length * perMinute;
  const days: CadenceDay[] = [];
  let total = 0;
  let peak = 0;
  for (let d = 0; d < 7; d++) {
    const date = start.add({ days: d });
    const hours: number[] = Array(24).fill(0);
    const dst: CadenceDay['dst'] = Array(24).fill(null);
    for (let hour = 0; hour < 24; hour++) {
      const wall = date.toPlainDateTime({ hour });
      const at = wall.toZonedDateTime(timezone, { disambiguation: 'earlier' });
      const next = wall.add({ hours: 1 }).toZonedDateTime(timezone, { disambiguation: 'earlier' });
      const steady = at.toPlainDateTime().equals(wall) && next.epochMilliseconds - at.epochMilliseconds === 3_600_000;
      if (steady) {
        if (matchesDay(s, date) && s.hours.values.includes(hour)) hours[hour] = perHour;
      } else {
        // A transition inside this hour: classify it, then count the minutes that run.
        let skipped = false;
        let repeated = false;
        let count = 0;
        for (let minute = 0; minute < 60; minute++) {
          const w = date.toPlainDateTime({ hour, minute });
          const early = w.toZonedDateTime(timezone, { disambiguation: 'earlier' });
          const exists = early.toPlainDateTime().equals(w);
          const twice = exists && w.toZonedDateTime(timezone, { disambiguation: 'later' }).epochMilliseconds !== early.epochMilliseconds;
          if (!exists) skipped = true;
          if (twice) repeated = true;
          if (exists && matchesDay(s, date) && s.hours.values.includes(hour) && s.minutes.values.includes(minute))
            count += perMinute * (twice ? 2 : 1);
        }
        hours[hour] = count;
        dst[hour] = skipped ? 'skipped' : repeated ? 'repeated' : null;
      }
      total += hours[hour]!;
      peak = Math.max(peak, hours[hour]!);
    }
    days.push({ date: date.toString(), weekday: weekdayNames[date.dayOfWeek - 1]!, hours, dst });
  }
  return { days, total, peak };
}
const notes: Record<Profile, string[]> = {
  unix: [
    'Unix preview uses Cronie-style day matching. Steps restart within each field, rather than measuring elapsed intervals.',
  ],
  quartz: [
    'Quartz adds seconds first and numbers Sunday as 1. Databricks Jobs enforces at least 10 seconds between scheduled runs. Matches here do not apply that throttle or job delays.',
  ],
  airflow: [
    'These are cron boundaries. Airflow 3 defaults to CronTriggerTimetable unless configured otherwise. CronDataIntervalTimetable schedules after an interval ends, with logical_date at its start. start_date, catchup, custom timetables and scheduler state affect actual runs.',
  ],
  snowflake: [
    'Snowflake task execution also depends on task state and overlap policy. A cron match can be skipped when a previous run is active.',
  ],
};
function describeTime(f: Field, unit: string) {
  if (f.source === '*') return 'Every ' + unit;
  if (/^\*\/\d+$/.test(f.source))
    return (
      'Every ' +
      f.source.slice(2) +
      ' ' +
      unit +
      ' values, restarting within each field'
    );
  return (
    (f.values.length === 1 ? 'At ' : 'At each of ') +
    unit +
    ' ' +
    f.values.join(', ')
  );
}

function preview(
  input: CronInput,
  options: CronOptions,
): ToolResult<CronReport> {
  if (!Object.hasOwn(PROFILE_LABELS, options.profile))
    fail('Choose a supported scheduler.');
  if (new TextEncoder().encode(input.expression).length > 1024)
    throw new CronError('INPUT_LIMIT', 'Use at most 1 KiB of cron text.');
  const s = parse(input.expression, options.profile);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(
      options.after,
    )
  )
    throw new CronError(
      'INVALID_START',
      'Use an ISO start instant with seconds and an explicit UTC offset.',
    );
  let after: Temporal.Instant;
  try {
    after = Temporal.Instant.from(options.after);
  } catch {
    throw new CronError(
      'INVALID_START',
      'Use an ISO start instant with seconds and an explicit UTC offset.',
    );
  }
  let zoned: Temporal.ZonedDateTime;
  let isUtc = false;
  try {
    if (/^[+-]/.test(options.timezone)) throw new Error();
    zoned = after.toZonedDateTimeISO(options.timezone);
    isUtc =
      new Intl.DateTimeFormat('en', {
        timeZone: options.timezone,
      }).resolvedOptions().timeZone === 'UTC';
  } catch {
    throw new CronError(
      'INVALID_TIMEZONE',
      'Choose an IANA timezone, such as UTC or America/New_York.',
    );
  }
  if (zoned.year < 1970 || zoned.year > 2099)
    throw new CronError('INVALID_START', 'Preview years are 1970–2099.');
  if (options.profile === 'airflow' && !isUtc)
    throw new CronError(
      'AIRFLOW_TIMEZONE_LIMIT',
      'Airflow preview uses UTC. Non-UTC timetables have additional DST rules. Select UTC or inspect the cron under another profile.',
    );
  const diagnostics: Diagnostic[] = [];
  if (!isUtc)
    diagnostics.push({
      level: 'warning',
      code: 'DST_PREVIEW',
      message:
        'Wall-clock preview skips nonexistent local times and includes both repeated times. Verify your scheduler’s DST policy before deployment.',
    });
  if (options.profile === 'snowflake' && !s.dom.any && !s.dow.any)
    diagnostics.push({
      level: 'warning',
      code: 'UNVERIFIED_DAY_RULE',
      message:
        'This preview assumes OR between the two restricted Snowflake day fields. That combination is unverified against a live task; confirm it before use.',
    });
  const runs: Temporal.ZonedDateTime[] = [];
  let date = zoned.toPlainDate();
  const last = date.add({ years: 5 });
  // A rollback just after midnight can return to yesterday while we are already
  // on today's first pass. Start there too, still filtering strictly by instant.
  const transition = isUtc ? null : zoned.getTimeZoneTransition('next');
  if (
    transition && transition.year >= 1970 &&
    Temporal.PlainDate.compare(transition.toPlainDate(), date) < 0
  ) {
    date = transition.toPlainDate();
  }

  const afterMs = after.epochMilliseconds;
  let overlap = false;
  let attempts = 0;
  while (Temporal.PlainDate.compare(date, last) <= 0 && date.year <= 2099) {
    if (matchesDay(s, date)) {
      // A repeated evening can come after the following day's first minutes.
      // In that case either day may supply all five earliest runs.
      const needed = overlap ? 5 : 5 - runs.length;
      const dayStartWall = date.toPlainDateTime({ hour: 0, minute: 0, second: 0 });
      const dayStart = dayStartWall.toZonedDateTime(options.timezone, {
        disambiguation: 'earlier',
      });
      const nextDayStart = date
        .add({ days: 1 })
        .toPlainDateTime({ hour: 0, minute: 0, second: 0 })
        .toZonedDateTime(options.timezone, { disambiguation: 'earlier' });
      const nextTransition = isUtc
        ? null
        : dayStart.getTimeZoneTransition('next');
      const steadyDay =
        isUtc ||
        (dayStart.toPlainDateTime().equals(dayStartWall) &&
          dayStartWall.toZonedDateTime(options.timezone, {
            disambiguation: 'later',
          }).epochMilliseconds === dayStart.epochMilliseconds &&
          nextDayStart.epochMilliseconds - dayStart.epochMilliseconds ===
            86_400_000 &&
          // Require the next transition to be at least 24 hours past the end of the day so a
          // fall-back just after midnight (e.g. America/St_Johns 00:01 -> 23:01 the evening before)
          // never skips the repeated evening hour.
          (nextTransition === null ||
            nextTransition.epochMilliseconds >=
              nextDayStart.epochMilliseconds + 86_400_000));

      if (steadyDay) {
        if (nextDayStart.epochMilliseconds > afterMs) {
          const baseMs = dayStart.epochMilliseconds;
          let added = 0;
          steady: for (const hour of s.hours.values) {
            const hourBaseMs = baseMs + hour * 3_600_000;
            if (hourBaseMs + 3_599_000 <= afterMs) continue;
            for (const minute of s.minutes.values) {
              const minBaseMs = hourBaseMs + minute * 60_000;
              if (minBaseMs + 59_000 <= afterMs) continue;
              for (const second of s.seconds.values) {
                if (++attempts > 200000)
                  throw new CronError(
                    'SEARCH_LIMIT',
                    'Preview exceeded 200,000 candidate times. Narrow the schedule or move the start time.',
                  );
                const ms = minBaseMs + second * 1_000;
                if (ms <= afterMs) continue;
                const run = Temporal.Instant.fromEpochMilliseconds(
                  ms,
                ).toZonedDateTimeISO(options.timezone);
                runs.push(run);
                if (++added === needed) break steady;
              }
            }
          }
        }
      } else {
        const dayMatches = new Map<number, Temporal.ZonedDateTime>();
        const kthEpoch = () => {
          if (dayMatches.size < needed) return Infinity;
          const sorted = [...dayMatches.keys()].sort((a, b) => a - b);
          return sorted[needed - 1]!;
        };
        candidates: for (const hour of s.hours.values) {
          const hourStartWall = date.toPlainDateTime({
            hour,
            minute: 0,
            second: 0,
          });
          const hourStartEarly = hourStartWall.toZonedDateTime(
            options.timezone,
            { disambiguation: 'earlier' },
          );
          const hourEndLate = date
            .toPlainDateTime({ hour, minute: 59, second: 59 })
            .toZonedDateTime(options.timezone, { disambiguation: 'later' });
          if (hourEndLate.epochMilliseconds <= afterMs) continue;
          if (hourStartEarly.epochMilliseconds > kthEpoch()) break candidates;

          const hourNextT = hourStartEarly.getTimeZoneTransition('next');
          const nextHourStart = hourStartWall
            .add({ hours: 1 })
            .toZonedDateTime(options.timezone, { disambiguation: 'earlier' });
          const steadyHour =
            hourStartEarly.toPlainDateTime().equals(hourStartWall) &&
            hourStartWall.toZonedDateTime(options.timezone, {
              disambiguation: 'later',
            }).epochMilliseconds === hourStartEarly.epochMilliseconds &&
            nextHourStart.epochMilliseconds -
              hourStartEarly.epochMilliseconds ===
              3_600_000 &&
            (hourNextT === null ||
              hourNextT.epochMilliseconds >=
                nextHourStart.epochMilliseconds + 3 * 3_600_000);

          if (steadyHour) {
            const hourBaseMs = hourStartEarly.epochMilliseconds;
            let addedInHour = 0;
            hourLoop: for (const minute of s.minutes.values) {
              const minBaseMs = hourBaseMs + minute * 60_000;
              if (minBaseMs + 59_000 <= afterMs) continue;
              for (const second of s.seconds.values) {
                if (++attempts > 200000)
                  throw new CronError(
                    'SEARCH_LIMIT',
                    'Preview exceeded 200,000 candidate times. Narrow the schedule or move the start time.',
                  );
                const ms = minBaseMs + second * 1_000;
                if (ms <= afterMs) continue;
                const run = Temporal.Instant.fromEpochMilliseconds(
                  ms,
                ).toZonedDateTimeISO(options.timezone);
                dayMatches.set(ms, run);
                if (++addedInHour === needed) break hourLoop;
              }
            }
          } else {
            for (const minute of s.minutes.values) {
              const minStartEarly = date
                .toPlainDateTime({ hour, minute, second: 0 })
                .toZonedDateTime(options.timezone, {
                  disambiguation: 'earlier',
                });
              if (minStartEarly.epochMilliseconds > kthEpoch())
                break candidates;
              const minEndLate = date
                .toPlainDateTime({ hour, minute, second: 59 })
                .toZonedDateTime(options.timezone, { disambiguation: 'later' });
              if (minEndLate.epochMilliseconds <= afterMs) continue;
              for (const second of s.seconds.values) {
                if (++attempts > 200000)
                  throw new CronError(
                    'SEARCH_LIMIT',
                    'Preview exceeded 200,000 candidate times. Narrow the schedule or move the start time.',
                  );
                const wall = date.toPlainDateTime({ hour, minute, second });
                for (const disambiguation of ['earlier', 'later'] as const) {
                  const candidate = wall.toZonedDateTime(options.timezone, {
                    disambiguation,
                  });
                  if (
                    candidate.toPlainDateTime().equals(wall) &&
                    candidate.epochMilliseconds > afterMs
                  )
                    dayMatches.set(candidate.epochMilliseconds, candidate);
                }
              }
            }
          }
        }
        const ordered = [...dayMatches.values()].sort(
          (a, b) => a.epochMilliseconds - b.epochMilliseconds,
        );
        runs.push(...ordered.slice(0, needed));
      }
      if (overlap) {
        runs.sort((a, b) => a.epochMilliseconds - b.epochMilliseconds);
        runs.splice(5);
      }
      // The later occurrence of yesterday's last hour may already have filled
      // the list. Inspect tomorrow before stopping if its first midnight is earlier.
      overlap =
        !steadyDay &&
        runs.length > 0 &&
        runs[runs.length - 1]!.epochMilliseconds > nextDayStart.epochMilliseconds &&
        matchesDay(s, date.add({ days: 1 }));
      if (runs.length === 5 && !overlap) break;
    }
    date = date.add({ days: 1 });
  }
  const matches: Match[] = runs.map((run) => ({
    utc: run.toInstant().toString(),
    local: run.toString({ timeZoneName: 'never' }),
  }));
  if (matches.length < 5)
    diagnostics.push({
      level: 'warning',
      code: 'SEARCH_HORIZON',
      message:
        'Found ' +
        matches.length +
        ' matches within five years and the supported 1970–2099 range.',
    });
  const fields = [
    ...(options.profile === 'quartz'
      ? [
          {
            name: 'Seconds',
            source: s.seconds.source,
            meaning: describeTime(s.seconds, 'second'),
          },
        ]
      : []),
    {
      name: 'Minutes',
      source: s.minutes.source,
      meaning: describeTime(s.minutes, 'minute'),
    },
    {
      name: 'Hours',
      source: s.hours.source,
      meaning: describeTime(s.hours, 'hour'),
    },
    { name: 'Day of month', source: s.dom.source, meaning: s.dom.meaning },
    {
      name: 'Month',
      source: s.month.source,
      meaning: s.month.values.map((v) => months[v - 1]).join(', '),
    },
    { name: 'Day of week', source: s.dow.source, meaning: s.dow.meaning },
    ...(options.profile === 'quartz'
      ? [
          {
            name: 'Year',
            source: s.year.source,
            meaning:
              s.year.source === '*'
                ? 'Any supported year'
                : s.year.values.join(', '),
          },
        ]
      : []),
  ];
  return {
    ok: true,
    diagnostics,
    output: {
      expression: s.expression,
      fields,
      dayRule:
        options.profile === 'quartz'
          ? 'Only the day field without ? constrains the date.'
          : options.profile === 'unix'
            ? 'Cronie requires both day conditions when either field starts with *. Otherwise either day condition may match.'
            : options.profile === 'airflow'
              ? 'Airflow/croniter requires both day conditions when either field contains a bare * token. Stepped wildcards such as */2 are restrictions, so either restricted day may match, except that a field listing every day counts as * when the other day field contains a *.'
              : 'Snowflake preview assumes either restricted day may match. A bare wildcard leaves the other day condition in control. Combinations of restricted day fields are unverified.',
      matches,
      notes: notes[options.profile],
      cadence: cadence(s, zoned.toPlainDate(), options.timezone),
    },
  };
}
export function explainCron(
  input: CronInput,
  options: CronOptions,
): ToolResult<CronReport> {
  try {
    return preview(input, options);
  } catch (error) {
    if (error instanceof CronError)
      return {
        ok: false,
        diagnostics: [
          { level: 'error', code: error.code, message: error.message },
        ],
      };
    throw error;
  }
}
