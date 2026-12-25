import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { orc02Tool } from './tool.ts';
import { explainSchedule, parseCron, SCENARIOS, stepRun, type ScheduleInput, type ScheduleOptions } from './logic.ts';

const base: ScheduleOptions = { timetable: 'CronDataIntervalTimetable', timezone: 'UTC', catchup: true, now: '2026-12-01T00:00:00Z', runs: 3 };
function runs(schedule: string, startDate: string, options: Partial<ScheduleOptions> = {}) {
  const r = explainSchedule({ schedule, startDate }, { ...base, ...options });
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return r.output.runs;
}
const codes = (input: ScheduleInput, options: Partial<ScheduleOptions> = {}) => {
  const r = explainSchedule(input, { ...base, ...options });
  return r.ok ? [] : r.diagnostics.map((d) => d.code);
};

describe('ORC-02 Airflow 2 vs Airflow 3 trigger semantics', () => {
  it("CronDataIntervalTimetable: Monday's daily run (logical_date 2026-12-07) starts at 2026-12-08T00:00Z", () => {
    const [run] = runs('@daily', '2026-12-07T00:00:00Z', { runs: 1 });
    expect(run!.logicalDate.utc).toBe('2026-12-07T00:00:00Z');
    expect(run!.dataIntervalStart.utc).toBe('2026-12-07T00:00:00Z');
    expect(run!.dataIntervalEnd.utc).toBe('2026-12-08T00:00:00Z');
    expect(run!.runAfter.utc).toBe('2026-12-08T00:00:00Z');
    expect(run!.intervalHours).toBe(24);
    expect(run!.templates).toEqual({
      ds: '2026-12-07',
      ds_nodash: '20261207',
      ts: '2026-12-07T00:00:00+00:00',
      logical_date: '2026-12-07T00:00:00+00:00',
      data_interval_start: '2026-12-07T00:00:00+00:00',
      data_interval_end: '2026-12-08T00:00:00+00:00',
    });
    expect(run!.runId).toBe('scheduled__2026-12-08T00:00:00+00:00');
    expect(run!.explanation).toContain('Under CronTriggerTimetable, the run with this logical_date would start at 2026-12-07T00:00:00Z');
  });

  it('CronTriggerTimetable: the same run starts at 2026-12-07T00:00Z with a zero-width interval', () => {
    const [run] = runs('@daily', '2026-12-07T00:00:00Z', { runs: 1, timetable: 'CronTriggerTimetable' });
    for (const s of [run!.logicalDate, run!.dataIntervalStart, run!.dataIntervalEnd, run!.runAfter]) expect(s.utc).toBe('2026-12-07T00:00:00Z');
    expect(run!.intervalHours).toBe(0);
    expect(run!.runId).toBe('scheduled__2026-12-07T00:00:00+00:00');
    expect(run!.explanation).toContain('would cover 2026-12-07T00:00:00Z to 2026-12-08T00:00:00Z');
  });

  it('consecutive data intervals chain end to start', () => {
    const list = runs('0 9 * * MON-FRI', '2026-12-04T00:00:00Z', { runs: 3 });
    expect(list.map((r) => [r.dataIntervalStart.utc, r.dataIntervalEnd.utc])).toEqual([
      ['2026-12-04T09:00:00Z', '2026-12-07T09:00:00Z'],
      ['2026-12-07T09:00:00Z', '2026-12-08T09:00:00Z'],
      ['2026-12-08T09:00:00Z', '2026-12-09T09:00:00Z'],
    ]);
    expect(list[0]!.intervalHours).toBe(72);
  });
});

describe('ORC-02 start_date alignment and catchup', () => {
  it('aligns start_date to the first tick at or after it', () => {
    expect(runs('@daily', '2026-12-01T00:00:00Z', { runs: 1 })[0]!.logicalDate.utc).toBe('2026-12-01T00:00:00Z');
    expect(runs('@daily', '2026-12-01T00:00:01Z', { runs: 1 })[0]!.logicalDate.utc).toBe('2026-12-02T00:00:00Z');
    expect(runs('30 1 * * *', '2026-12-01T06:00:00+05:30', { runs: 1 })[0]!.logicalDate.utc).toBe('2026-12-01T01:30:00Z');
  });

  it('catchup off, data interval: the latest completed interval', () => {
    const between = runs('@daily', '2026-11-01T00:00:00Z', { catchup: false, now: '2026-12-07T12:00:00Z', runs: 2 });
    expect(between.map((r) => r.logicalDate.utc)).toEqual(['2026-12-06T00:00:00Z', '2026-12-07T00:00:00Z']);
    expect(between.map((r) => r.due)).toEqual([true, false]);
    // On a boundary, the interval that just ended.
    const onBoundary = runs('@daily', '2026-11-01T00:00:00Z', { catchup: false, now: '2026-12-07T00:00:00Z', runs: 1 });
    expect(onBoundary[0]!.logicalDate.utc).toBe('2026-12-06T00:00:00Z');
    expect(onBoundary[0]!.due).toBe(true);
  });

  it('catchup off, trigger: the latest tick at or before now', () => {
    const list = runs('0 9 * * *', '2026-11-01T00:00:00Z', { timetable: 'CronTriggerTimetable', catchup: false, now: '2026-12-07T12:00:00Z', runs: 2 });
    expect(list.map((r) => r.logicalDate.utc)).toEqual(['2026-12-07T09:00:00Z', '2026-12-08T09:00:00Z']);
  });

  it('catchup off with a future start_date starts at start_date', () => {
    for (const timetable of ['CronDataIntervalTimetable', 'CronTriggerTimetable'] as const) {
      const r = explainSchedule({ schedule: '@daily', startDate: '2027-01-10T00:00:00Z' }, { ...base, timetable, catchup: false, now: '2026-12-07T12:00:00Z', runs: 1 });
      expect(r.ok && r.output.runs[0]!.logicalDate.utc).toBe('2027-01-10T00:00:00Z');
      expect(r.ok && r.output.firstRun).toMatch(/start_date is later/);
    }
  });

  it('catchup on creates every run since start_date, marked due', () => {
    const list = runs('0 9 * * *', '2026-12-01T00:00:00Z', { timetable: 'CronTriggerTimetable', now: '2026-12-04T10:00:00Z', runs: 6 });
    expect(list.map((r) => r.due)).toEqual([true, true, true, true, false, false]);
  });
});

describe('ORC-02 time zones and DST', () => {
  const ny = { timezone: 'America/New_York', runs: 5 };
  it('a 23-hour interval when US clocks spring forward (2027-03-14)', () => {
    const list = runs('@daily', '2027-03-12T00:00:00-05:00', ny);
    expect(list.map((r) => r.intervalHours)).toEqual([24, 24, 23, 24, 24]);
    expect(list[2]!.dst).toBe('short');
    expect(list[2]!.dataIntervalStart.local).toBe('2027-03-14T00:00:00-05:00');
    expect(list[2]!.dataIntervalEnd.local).toBe('2027-03-15T00:00:00-04:00');
    expect(list[2]!.explanation).toContain('so it lasts 23 h, not 24 h');
  });

  it('a 25-hour interval when US clocks fall back (2027-11-07)', () => {
    const list = runs('@daily', '2027-11-05T00:00:00-04:00', ny);
    expect(list.map((r) => r.intervalHours)).toEqual([24, 24, 25, 24, 24]);
    expect(list[2]!.dst).toBe('long');
  });

  it('keeps wall-clock time across DST: 09:00 local is 14:00Z then 13:00Z', () => {
    const list = runs('0 9 * * *', '2027-03-13T00:00:00-05:00', { timezone: 'America/New_York', timetable: 'CronTriggerTimetable', runs: 2 });
    expect(list.map((r) => r.runAfter.utc)).toEqual(['2027-03-13T14:00:00Z', '2027-03-14T13:00:00Z']);
  });

  it('a daily tick inside the spring-forward gap moves later by the gap (_cron.py make_aware)', () => {
    const list = runs('30 2 * * *', '2027-03-13T00:00:00-05:00', { timezone: 'America/New_York', timetable: 'CronTriggerTimetable', runs: 2 });
    expect(list.map((r) => r.runAfter.local)).toEqual(['2027-03-13T02:30:00-05:00', '2027-03-14T03:30:00-04:00']);
  });

  it('a daily tick in the fall-back fold runs once, at the later instant', () => {
    const list = runs('30 1 * * *', '2027-11-06T00:00:00-04:00', { timezone: 'America/New_York', timetable: 'CronTriggerTimetable', runs: 3 });
    expect(list.map((r) => r.runAfter.local)).toEqual(['2027-11-06T01:30:00-04:00', '2027-11-07T01:30:00-05:00', '2027-11-08T01:30:00-05:00']);
  });

  it('an every-hour schedule runs both fold instants and skips gap ticks', () => {
    const fall = runs('30 * * * *', '2027-11-07T00:00:00-04:00', { timezone: 'America/New_York', timetable: 'CronTriggerTimetable', runs: 4 });
    expect(fall.map((r) => r.runAfter.local)).toEqual(['2027-11-07T00:30:00-04:00', '2027-11-07T01:30:00-04:00', '2027-11-07T01:30:00-05:00', '2027-11-07T02:30:00-05:00']);
    const spring = runs('30 * * * *', '2027-03-14T01:00:00-05:00', { timezone: 'America/New_York', timetable: 'CronTriggerTimetable', runs: 2 });
    expect(spring.map((r) => r.runAfter.local)).toEqual(['2027-03-14T01:30:00-05:00', '2027-03-14T03:30:00-04:00']);
  });

  it('ds is the UTC date: a Tokyo midnight run has the previous day as ds', () => {
    const [run] = runs('@daily', '2026-12-07T00:00:00+09:00', { timezone: 'Asia/Tokyo', runs: 1 });
    expect(run!.logicalDate.local).toBe('2026-12-07T00:00:00+09:00');
    expect(run!.templates.ds).toBe('2026-12-06');
    expect(run!.templates.ts).toBe('2026-12-06T15:00:00+00:00');
  });
});

describe('ORC-02 cron fields (croniter rules)', () => {
  it('expands presets, names, steps and ranges', () => {
    expect(parseCron('@quarterly').months).toEqual(new Set([1, 4, 7, 10]));
    expect(parseCron('0 0 * * MON-FRI').dow).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(parseCron('0 0 * * 7').dow).toEqual(new Set([0]));
    expect(parseCron('10/20 * * * *').minutes).toEqual([10, 30, 50]);
    expect(parseCron('0 */6 * * *').hours).toEqual([0, 6, 12, 18]);
    expect(parseCron('0 * * * *').everyHour).toBe(true);
    expect(parseCron('0 0-23 * * *').everyHour).toBe(true);
  });

  it('ORs two restricted day fields, as croniter does', () => {
    const list = runs('0 0 1 * MON', '2026-12-01T00:00:00Z', { timetable: 'CronTriggerTimetable', runs: 3 });
    expect(list.map((r) => r.logicalDate.utc)).toEqual(['2026-12-01T00:00:00Z', '2026-12-07T00:00:00Z', '2026-12-14T00:00:00Z']);
  });

  it('decides day fields the way croniter _expand does (#179)', () => {
    const first3 = (schedule: string) =>
      runs(schedule, '2026-12-01T00:00:00Z', { timetable: 'CronTriggerTimetable', runs: 3 }).map((r) => r.logicalDate.utc.slice(0, 10));
    const daily = ['2026-12-01', '2026-12-02', '2026-12-03'];
    const mondays = ['2026-12-07', '2026-12-14', '2026-12-21'];
    // */1 and 1-31 expand to plain values, which stay a restriction: either field may match.
    expect(first3('0 0 */1 * 1')).toEqual(daily);
    expect(first3('0 0 1-31 * 1')).toEqual(daily);
    expect(first3('0 0 15 * */1')).toEqual(daily);
    // A bare * in the list leaves day-of-month unrestricted, so only the weekday counts.
    expect(first3('0 0 *,15 * 1')).toEqual(mondays);
    // A full list collapses to * when the other field's text has a *: only */2 weekdays.
    expect(first3('0 0 1-31 * */2')).toEqual(['2026-12-01', '2026-12-03', '2026-12-05']);
  });

  it('finds rare schedules such as 29 February', () => {
    const list = runs('0 0 29 2 *', '2026-12-01T00:00:00Z', { timetable: 'CronTriggerTimetable', runs: 2 });
    expect(list.map((r) => r.logicalDate.utc)).toEqual(['2028-02-29T00:00:00Z', '2032-02-29T00:00:00Z']);
  });
});

describe('ORC-02 invalid inputs', () => {
  it('rejects bad schedules', () => {
    expect(codes({ schedule: '', startDate: '2026-12-01T00:00:00Z' })).toEqual(['INVALID_CRON']);
    expect(codes({ schedule: '0 0 * *', startDate: '2026-12-01T00:00:00Z' })).toEqual(['INVALID_CRON']);
    expect(codes({ schedule: '0 0 0 * * *', startDate: '2026-12-01T00:00:00Z' })).toEqual(['INVALID_CRON']);
    expect(codes({ schedule: '60 * * * *', startDate: '2026-12-01T00:00:00Z' })).toEqual(['INVALID_CRON']);
    expect(codes({ schedule: '0 0 L * *', startDate: '2026-12-01T00:00:00Z' })).toEqual(['UNSUPPORTED_CRON']);
    expect(codes({ schedule: '0 0 * * 5-1', startDate: '2026-12-01T00:00:00Z' })).toEqual(['INVALID_CRON']);
    expect(codes({ schedule: '*/0 * * * *', startDate: '2026-12-01T00:00:00Z' })).toEqual(['INVALID_CRON']);
    expect(codes({ schedule: '@once', startDate: '2026-12-01T00:00:00Z' })).toEqual(['UNSUPPORTED_CRON']);
    expect(codes({ schedule: '@fortnightly', startDate: '2026-12-01T00:00:00Z' })).toEqual(['INVALID_CRON']);
    expect(codes({ schedule: '0 0 31 2 *', startDate: '2026-12-01T00:00:00Z' })).toEqual(['NO_RUNS']);
  });

  it('rejects instants without an offset, unknown zones and out-of-range values', () => {
    expect(codes({ schedule: '@daily', startDate: '2026-12-01T00:00:00' })).toEqual(['INVALID_INSTANT']);
    expect(codes({ schedule: '@daily', startDate: 'yesterday Z' })).toEqual(['INVALID_INSTANT']);
    expect(codes({ schedule: '@daily', startDate: '2026-12-01T00:00:00Z' }, { now: 'now' })).toEqual(['INVALID_INSTANT']);
    expect(codes({ schedule: '@daily', startDate: '2026-12-01T00:00:00Z' }, { timezone: 'Mars/Olympus' })).toEqual(['INVALID_TIMEZONE']);
    expect(codes({ schedule: '@daily', startDate: '2026-12-01T00:00:00Z' }, { runs: 9 })).toEqual(['INVALID_RUNS']);
    expect(codes({ schedule: '@daily', startDate: '2026-12-01T00:00:00Z' }, { runs: Number.NaN })).toEqual(['INVALID_RUNS']);
    expect(codes({ schedule: '@daily', startDate: '1969-12-01T00:00:00Z' })).toEqual(['OUT_OF_RANGE']);
  });

  it('stops listing runs at the end of 2099 instead of spilling into 2100', () => {
    const trigger = explainSchedule(
      { schedule: '@daily', startDate: '2099-12-30T00:00:00Z' },
      { ...base, timetable: 'CronTriggerTimetable', now: '2099-12-30T00:00:00Z', runs: 5 },
    );
    expect(trigger.ok).toBe(true);
    if (trigger.ok) {
      expect(trigger.output.runs.map((r) => r.logicalDate.utc)).toEqual([
        '2099-12-30T00:00:00Z',
        '2099-12-31T00:00:00Z',
      ]);
      expect(trigger.diagnostics.map((d) => d.code)).toEqual(['RANGE_LIMIT']);
    }

    const interval = explainSchedule(
      { schedule: '@daily', startDate: '2099-12-30T00:00:00Z' },
      { ...base, timetable: 'CronDataIntervalTimetable', now: '2099-12-30T00:00:00Z', runs: 5 },
    );
    expect(interval.ok).toBe(true);
    if (interval.ok) {
      expect(interval.output.runs.map((r) => [r.dataIntervalStart.utc, r.dataIntervalEnd.utc])).toEqual([
        ['2099-12-30T00:00:00Z', '2099-12-31T00:00:00Z'],
      ]);
      expect(interval.diagnostics.map((d) => d.code)).toEqual(['RANGE_LIMIT']);
    }

    const noneInRange = explainSchedule(
      { schedule: '@yearly', startDate: '2099-06-01T00:00:00Z' },
      { ...base, now: '2099-06-01T00:00:00Z', runs: 3 },
    );
    expect(noneInRange.ok).toBe(false);
    if (!noneInRange.ok) {
      expect(noneInRange.diagnostics[0]?.code).toBe('NO_RUNS');
    }
  });
});

describe('ORC-02 tool contract', () => {
  it('runs every scenario preset, and the sample through executeTool', async () => {
    for (const s of SCENARIOS) expect(explainSchedule(s.input, s.options).ok, s.id).toBe(true);
    const r = await executeTool(orc02Tool, orc02Tool.sample.input, orc02Tool.sample.options);
    expect(r.ok).toBe(true);
    expect(orc02Tool.shareInput).toBe('opt-in');
  });

  it('is deterministic', () => {
    const a = explainSchedule(SCENARIOS[1]!.input, SCENARIOS[1]!.options);
    const b = explainSchedule(SCENARIOS[1]!.input, SCENARIOS[1]!.options);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('stepRun (#140)', () => {
  it('moves one run with arrows, jumps with Home and End, and clamps', () => {
    expect(stepRun('ArrowDown', 0, 5)).toBe(1);
    expect(stepRun('ArrowRight', 4, 5)).toBe(4);
    expect(stepRun('ArrowUp', 0, 5)).toBe(0);
    expect(stepRun('ArrowLeft', 3, 5)).toBe(2);
    expect(stepRun('Home', 3, 5)).toBe(0);
    expect(stepRun('End', 0, 5)).toBe(4);
    expect(stepRun('ArrowDown', 9, 5)).toBe(4);
    expect(stepRun('Enter', 1, 5)).toBeNull();
    expect(stepRun('ArrowDown', 0, 0)).toBeNull();
  });
});
