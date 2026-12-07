import { describe, expect, it } from 'vitest';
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
