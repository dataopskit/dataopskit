import { describe, expect, it } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';
import fixtures from './fixtures.json';
import { explainCron, heatLevel, type Profile } from './logic.ts';
const options = {
  profile: 'unix' as Profile,
  timezone: 'UTC',
  after: '2026-12-04T00:00:00Z',
};
describe('scheduler fixtures', () => {
  for (const f of fixtures)
    it(f.name, () => {
      const result = explainCron(
        { expression: f.expression },
        { profile: f.profile as Profile, timezone: f.timezone, after: f.after },
      );
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) {
        const times = result.output.matches.map((m) => m.utc);
        expect(times.slice(0, f.first.length)).toEqual(f.first);
        expect(
          times.every(
            (v, i) => Date.parse(v) > Date.parse(i ? times[i - 1]! : f.after),
          ),
        ).toBe(true);
        if (!f.first.length) expect(times).toEqual([]);
      }
    });
});
it.each([
  '',
  '60 * * * *',
  '0 24 * * *',
  '0 0 0 * *',
  '0 0 * 13 *',
  '*/0 * * * *',
  '1//2 * * * *',
  '0 0 * * FUNDAY',
  '0 0 * * FRI-MON',
  '* * * * ?',
  '0 0 15W * *',
  '0 0 * * 0L',
  '0 0 * * MON#0',
])('rejects invalid or unsupported %s', (expression) => {
  expect(explainCron({ expression }, options).ok).toBe(false);
});
it('separates field counts, day numbering and Quartz day requirements', () => {
  for (const expression of [
    '0 9 * * MON-FRI',
    '0 0 9 * * *',
    '0 0 9 ? * ?',
    '0 0 9 ? * 0',
  ]) {
    expect(
      explainCron({ expression }, { ...options, profile: 'quartz' }).ok,
    ).toBe(false);
  }
  expect(
    explainCron(
      { expression: '0 0 * * 7' },
      { ...options, profile: 'snowflake' },
    ).ok,
  ).toBe(false);
});
it('reports input, start and timezone errors safely', () => {
  expect(
    explainCron({ expression: 'x'.repeat(1025) }, options).diagnostics[0]?.code,
  ).toBe('INPUT_LIMIT');
  for (const after of [
    'bad',
    '2026-12-04T00:00Z',
    '2026-12-04T00:00:00',
    '2026-02-30T00:00:00Z',
    '2100-01-01T00:00:00Z',
  ]) {
    expect(
      explainCron({ expression: '0 9 * * *' }, { ...options, after }).ok,
    ).toBe(false);
  }
  expect(
    explainCron(
      { expression: '0 9 * * *' },
      { ...options, timezone: 'bad/zone' },
    ).diagnostics[0]?.code,
  ).toBe('INVALID_TIMEZONE');
});
it('avoids claiming non-UTC Airflow timetable equivalence', () => {
  expect(
    explainCron(
      { expression: '0 9 * * *' },
      { ...options, profile: 'airflow', timezone: 'America/New_York' },
    ).diagnostics[0]?.code,
  ).toBe('AIRFLOW_TIMEZONE_LIMIT');
});

it.each(['5/15 * * * *', '0 0 1 4/3 *', '0 0 * * MON/2'])(
  'refuses Cronie single-value steps: %s',
  (expression) => {
    expect(explainCron({ expression }, options).diagnostics[0]?.code).toBe(
      'INVALID_CRON',
    );
  },
);
it('labels unverified Snowflake behavior and refuses unsupported preview syntax', () => {
  const r = explainCron(
    { expression: '0 0 */2 * MON' },
    { ...options, profile: 'snowflake' },
  );
  expect(r.ok).toBe(true);
  expect(r.diagnostics.map((d) => d.code)).toContain('UNVERIFIED_DAY_RULE');
  expect(
    explainCron(
      { expression: '5/15 * * * *' },
      { ...options, profile: 'snowflake' },
    ).diagnostics[0]?.code,
  ).toBe('UNSUPPORTED_SYNTAX');
  for (const profile of ['snowflake', 'quartz'] as const) {
    const expression = profile === 'quartz' ? '0 0 9 ? * FRIL' : '0 9 * * FRIL';
    expect(explainCron({ expression }, { ...options, profile }).ok).toBe(false);
  }
});
it.each(['UTC', 'utc', 'Etc/UTC', 'Etc/GMT'])(
  'accepts UTC alias %s in Airflow without a DST warning',
  (timezone) => {
    const result = explainCron(
      { expression: '0 9 * * *' },
      { ...options, timezone, profile: 'airflow' },
    );
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  },
);

describe('cadence grid (#140)', () => {
  const grid = (expression: string, over: Partial<typeof options> = {}) => {
    const r = explainCron({ expression }, { ...options, ...over });
    if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
    return r.output.cadence;
  };

  it('weekdays at 09:00 UTC: one run in the 9 o’clock cell, Monday to Friday', () => {
    const c = grid('0 9 * * MON-FRI', { after: '2026-12-07T00:00:00Z' });
    expect(c.days.map((d) => d.weekday)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(c.days[0]!.date).toBe('2026-12-07');
    expect(c.days.map((d) => d.hours[9])).toEqual([1, 1, 1, 1, 1, 0, 0]);
    expect(c.total).toBe(5);
    expect(c.peak).toBe(1);
    expect(c.days.every((d) => d.dst.every((x) => x === null))).toBe(true);
  });

  it('every minute fills every cell with 60, and Quartz seconds multiply', () => {
    const c = grid('* * * * *');
    expect(c.total).toBe(7 * 24 * 60);
    expect(c.peak).toBe(60);
    expect(grid('0/15 * * ? * *', { profile: 'quartz' }).peak).toBe(240);
  });

  it('spring forward: a 02:30 run in New York is skipped on the transition day', () => {
    const c = grid('30 2 * * *', { timezone: 'America/New_York', after: '2026-03-07T12:00:00Z' });
    const day = c.days.find((d) => d.date === '2026-03-08')!;
    expect(day.hours[2]).toBe(0);
    expect(day.dst[2]).toBe('skipped');
    expect(c.total).toBe(6);
  });

  it('fall back: a 01:30 run in New York runs twice on the transition day', () => {
    const c = grid('30 1 * * *', { timezone: 'America/New_York', after: '2026-10-31T12:00:00Z' });
    const day = c.days.find((d) => d.date === '2026-11-01')!;
    expect(day.hours[1]).toBe(2);
    expect(day.dst[1]).toBe('repeated');
    expect(c.total).toBe(8);
    expect(c.peak).toBe(2);
  });

  it('a half-hour shift (Lord Howe) skips only the missing minutes', () => {
    const tz = { timezone: 'Australia/Lord_Howe', after: '2026-10-03T00:00:00Z' };
    const missing = grid('15 2 * * *', tz).days.find((d) => d.date === '2026-10-04')!;
    expect(missing.hours[2]).toBe(0);
    expect(missing.dst[2]).toBe('skipped');
    const kept = grid('45 2 * * *', tz).days.find((d) => d.date === '2026-10-04')!;
    expect(kept.hours[2]).toBe(1);
    expect(kept.dst[2]).toBe('skipped');
  });

  it('no runs in the week leaves an empty grid', () => {
    const c = grid('0 0 29 2 *', { after: '2026-12-04T00:00:00Z' });
    expect(c.total).toBe(0);
    expect(c.peak).toBe(0);
  });

  it('heat bands are 0, 1, 2–5, 6–15 and 16+', () => {
    expect([0, 1, 2, 5, 6, 15, 16, 3600].map(heatLevel)).toEqual([0, 1, 2, 2, 3, 3, 4, 4]);
  });
});

describe('Airflow day fields match croniter and ORC-02 (#179)', () => {
  const days = (expression: string) => {
    const r = explainCron({ expression }, { ...options, profile: 'airflow' });
    if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
    return r.output.matches.slice(0, 3).map((m) => m.utc.slice(0, 10));
  };
  it.each([
    ['0 0 */1 * 1', ['2026-12-05', '2026-12-06', '2026-12-07']],
    ['0 0 1-31 * 1', ['2026-12-05', '2026-12-06', '2026-12-07']],
    ['0 0 15 * */1', ['2026-12-05', '2026-12-06', '2026-12-07']],
    ['0 0 *,15 * 1', ['2026-12-07', '2026-12-14', '2026-12-21']],
    ['0 0 1-31 * */2', ['2026-12-05', '2026-12-06', '2026-12-08']],
  ])('%s', (expression, expected) => {
    expect(days(expression)).toEqual(expected);
  });
});

describe('non-UTC fast path equivalence and performance', () => {
  /** Brute-force reference matching the original day-by-day wall-clock scan. */
  function referenceMatches(
    hours: number[],
    minutes: number[],
    seconds: number[],
    timezone: string,
    afterIso: string,
  ) {
    const after = Temporal.Instant.from(afterIso);
    let date = after.toZonedDateTimeISO(timezone).toPlainDate();
    const matches: { utc: string; local: string }[] = [];
    for (let day = 0; day < 10 && matches.length < 5; day++) {
      const dayMatches = new Map<number, Temporal.ZonedDateTime>();
      for (const hour of hours) {
        for (const minute of minutes) {
          for (const second of seconds) {
            const wall = date.toPlainDateTime({ hour, minute, second });
            for (const disambiguation of ['earlier', 'later'] as const) {
              const candidate = wall.toZonedDateTime(timezone, { disambiguation });
              if (
                candidate.toPlainDateTime().equals(wall) &&
                candidate.epochMilliseconds > after.epochMilliseconds
              ) {
                dayMatches.set(candidate.epochMilliseconds, candidate);
              }
            }
          }
        }
      }
      const ordered = [...dayMatches.values()].sort(
        (a, b) => a.epochMilliseconds - b.epochMilliseconds,
      );
      for (const run of ordered) {
        matches.push({
          utc: run.toInstant().toString(),
          local: run.toString({ timeZoneName: 'never' }),
        });
        if (matches.length === 5) break;
      }
      date = date.add({ days: 1 });
    }
    return matches;
  }

  const range = (n: number, step = 1) =>
    Array.from({ length: Math.ceil(n / step) }, (_, i) => i * step);

  // Step through actual UTC minutes, independent of how the preview enumerates local days.
  it.each([
    ['America/St_Johns', '2010-11-07T02:29:59Z'],
    ['America/St_Johns', '2010-11-07T02:30:01Z'],
    ['America/Goose_Bay', '1987-10-25T02:59:59Z'],
    ['Antarctica/Casey', '2010-03-04T14:59:59Z'],
    ['America/Havana', '2026-11-01T04:59:59Z'],
    ['America/Santiago', '2026-04-05T02:59:59Z'],
  ] as const)('orders minutes across midnight in %s after %s', (timezone, after) => {
    const res = explainCron({ expression: '* * * * *' }, { ...options, timezone, after });
    const start = Temporal.Instant.from(after).round({ smallestUnit: 'minute', roundingMode: 'floor' });
    const expected = range(5).map((i) => {
      const instant = start.add({ minutes: i + 1 });
      return { utc: instant.toString(), local: instant.toZonedDateTimeISO(timezone).toString({ timeZoneName: 'never' }) };
    });
    expect(res.ok && res.output.matches).toEqual(expected);
  });

  it('keeps only matching local minutes from both dates as the clock moves back', () => {
    const timezone = 'America/St_Johns';
    const after = '2010-11-07T02:24:01Z';
    const result = explainCron({ expression: '*/5 0,23 * * *' }, { ...options, timezone, after });
    const expected: string[] = [];
    for (let minute = 0; minute < 60 && expected.length < 5; minute++) {
      const instant = Temporal.Instant.from('2010-11-07T02:25:00Z').add({ minutes: minute });
      const local = instant.toZonedDateTimeISO(timezone);
      if ((local.hour === 0 || local.hour === 23) && local.minute % 5 === 0)
        expected.push(instant.toString());
    }
    expect(result.ok && result.output.matches.map((m) => m.utc)).toEqual(expected);
  });

  it('matches the brute-force reference across timezones, expressions and DST transitions', () => {
    const cases: {
      name: string;
      profile: Profile;
      expression: string;
      hours: number[];
      minutes: number[];
      seconds: number[];
      timezone: string;
      after: string;
    }[] = [
      {
        name: 'NY normal day every 15 min',
        profile: 'unix',
        expression: '*/15 * * * *',
        hours: range(24),
        minutes: range(60, 15),
        seconds: [0],
        timezone: 'America/New_York',
        after: '2026-06-15T12:00:00Z',
      },
      {
        name: 'NY spring-forward across skipped 02:00 hour (every 15 min)',
        profile: 'unix',
        expression: '*/15 * * * *',
        hours: range(24),
        minutes: range(60, 15),
        seconds: [0],
        timezone: 'America/New_York',
        after: '2026-03-08T06:30:00Z',
      },
      {
        name: 'NY spring-forward 02:30 skipped completely',
        profile: 'unix',
        expression: '30 2 * * *',
        hours: [2],
        minutes: [30],
        seconds: [0],
        timezone: 'America/New_York',
        after: '2026-03-08T05:00:00Z',
      },
      {
        name: 'NY fall-back before repeated hour (every 20 min)',
        profile: 'unix',
        expression: '*/20 * * * *',
        hours: range(24),
        minutes: range(60, 20),
        seconds: [0],
        timezone: 'America/New_York',
        after: '2026-11-01T04:45:00Z',
      },
      {
        name: 'NY fall-back inside first pass of repeated hour (every 20 min)',
        profile: 'unix',
        expression: '*/20 * * * *',
        hours: range(24),
        minutes: range(60, 20),
        seconds: [0],
        timezone: 'America/New_York',
        after: '2026-11-01T05:25:00Z',
      },
      {
        name: 'NY fall-back inside second pass of repeated hour (every 20 min)',
        profile: 'unix',
        expression: '*/20 * * * *',
        hours: range(24),
        minutes: range(60, 20),
        seconds: [0],
        timezone: 'America/New_York',
        after: '2026-11-01T06:15:00Z',
      },
      {
        name: 'NY fall-back Quartz seconds around repeated 01:00',
        profile: 'quartz',
        expression: '0/30 0/30 1 * * ?',
        hours: [1],
        minutes: [0, 30],
        seconds: [0, 30],
        timezone: 'America/New_York',
        after: '2026-11-01T04:59:59Z',
      },
      {
        name: 'London spring-forward 01:00 skipped',
        profile: 'unix',
        expression: '*/30 0-3 * * *',
        hours: [0, 1, 2, 3],
        minutes: [0, 30],
        seconds: [0],
        timezone: 'Europe/London',
        after: '2026-03-29T00:15:00Z',
      },
      {
        name: 'London fall-back 01:00 repeated',
        profile: 'unix',
        expression: '*/30 0-3 * * *',
        hours: [0, 1, 2, 3],
        minutes: [0, 30],
        seconds: [0],
        timezone: 'Europe/London',
        after: '2026-10-25T00:15:00Z',
      },
      {
        name: 'Lord Howe 30-minute spring-forward',
        profile: 'unix',
        expression: '*/15 1-3 * * *',
        hours: [1, 2, 3],
        minutes: [0, 15, 30, 45],
        seconds: [0],
        timezone: 'Australia/Lord_Howe',
        after: '2026-10-03T15:10:00Z',
      },
      {
        name: 'Lord Howe 30-minute fall-back',
        profile: 'unix',
        expression: '*/15 1-3 * * *',
        hours: [1, 2, 3],
        minutes: [0, 15, 30, 45],
        seconds: [0],
        timezone: 'Australia/Lord_Howe',
        after: '2026-04-04T14:40:00Z',
      },
      {
        name: 'Havana midnight spring-forward',
        profile: 'unix',
        expression: '*/30 0-2 * * *',
        hours: [0, 1, 2],
        minutes: [0, 30],
        seconds: [0],
        timezone: 'America/Havana',
        after: '2026-03-08T04:45:00Z',
      },
      {
        name: 'Havana midnight fall-back',
        profile: 'unix',
        expression: '*/30 0-2 * * *',
        hours: [0, 1, 2],
        minutes: [0, 30],
        seconds: [0],
        timezone: 'America/Havana',
        after: '2026-11-01T03:45:00Z',
      },
      {
        name: 'Kolkata +05:30 half-hour offset',
        profile: 'quartz',
        expression: '0/20 0/30 * * * ?',
        hours: range(24),
        minutes: [0, 30],
        seconds: [0, 20, 40],
        timezone: 'Asia/Kolkata',
        after: '2026-06-15T18:29:50Z',
      },
      {
        name: 'St. Johns 2010 fall-back just after midnight (repeats 23:01-24:00 on evening before)',
        profile: 'unix',
        expression: '14 23 * * *',
        hours: [23],
        minutes: [14],
        seconds: [0],
        timezone: 'America/St_Johns',
        after: '2010-11-06T16:33:27Z',
      },
    ];

    for (const tc of cases) {
      const res = explainCron(
        { expression: tc.expression },
        { profile: tc.profile, timezone: tc.timezone, after: tc.after },
      );
      expect(res.ok, tc.name).toBe(true);
      if (res.ok) {
        const expected = referenceMatches(
          tc.hours,
          tc.minutes,
          tc.seconds,
          tc.timezone,
          tc.after,
        );
        expect(res.output.matches, tc.name).toEqual(expected);
        if (tc.timezone === 'America/St_Johns') {
          expect(res.output.matches.slice(0, 3).map((m) => m.local)).toEqual([
            '2010-11-06T23:14:00-02:30',
            '2010-11-06T23:14:00-03:30',
            '2010-11-07T23:14:00-03:30',
          ]);
        }
      }
    }
  });

  it('evaluates * * * * * ? in non-UTC timezones well under 1 second', () => {
    const t0 = performance.now();
    const res = explainCron(
      { expression: '* * * * * ?' },
      { profile: 'quartz', timezone: 'America/New_York', after: '2026-06-15T12:00:00Z' },
    );
    const elapsed = performance.now() - t0;
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.output.matches.map((m) => m.local)).toEqual([
        '2026-06-15T08:00:01-04:00',
        '2026-06-15T08:00:02-04:00',
        '2026-06-15T08:00:03-04:00',
        '2026-06-15T08:00:04-04:00',
        '2026-06-15T08:00:05-04:00',
      ]);
    }
    expect(elapsed).toBeLessThan(500);
  });
});
