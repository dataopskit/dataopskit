import { describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import {
  buildCsv,
  buildFiscalYearSpans,
  DIALECTS,
  generateDimDate,
  generateRows,
  isoWeekInfo,
  parseIsoDate,
  toEpochDay,
  usWeekNumber,
  type DimDateOptions,
} from './logic.ts';
import { DEFAULT_OPTIONS, sql24Tool } from './tool.ts';

function opts(overrides: Partial<DimDateOptions> = {}): DimDateOptions {
  return {
    ...DEFAULT_OPTIONS,
    ...overrides,
    columns: { ...DEFAULT_OPTIONS.columns, ...(overrides.columns ?? {}) },
  };
}

describe('SQL-24 logic', () => {
  it('matches the published NRF 4-5-4 calendar for FY2017 and FY2023–FY2029', () => {
    const res = generateDimDate(opts({ startDate: '2017-01-29', endDate: '2030-02-02' }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const byFy = new Map(res.output.fiscalYears.map((fy) => [fy.fiscalYear, fy]));

    // Published NRF 4-5-4 dates (https://nrf.com/resources/4-5-4-calendar)
    expect(byFy.get(2017)).toMatchObject({ startDate: '2017-01-29', endDate: '2018-02-03', days: 371, weeks: 53, is53WeekYear: true });
    expect(byFy.get(2023)).toMatchObject({ startDate: '2023-01-29', endDate: '2024-02-03', days: 371, weeks: 53, is53WeekYear: true });
    expect(byFy.get(2024)).toMatchObject({ startDate: '2024-02-04', endDate: '2025-02-01', days: 364, weeks: 52, is53WeekYear: false });
    expect(byFy.get(2025)).toMatchObject({ startDate: '2025-02-02', endDate: '2026-01-31', days: 364, weeks: 52, is53WeekYear: false });
    expect(byFy.get(2026)).toMatchObject({ startDate: '2026-02-01', endDate: '2027-01-30', days: 364, weeks: 52, is53WeekYear: false });
    expect(byFy.get(2027)).toMatchObject({ startDate: '2027-01-31', endDate: '2028-01-29', days: 364, weeks: 52, is53WeekYear: false });
    expect(byFy.get(2028)).toMatchObject({ startDate: '2028-01-30', endDate: '2029-02-03', days: 371, weeks: 53, is53WeekYear: true });
    expect(byFy.get(2029)).toMatchObject({ startDate: '2029-02-04', endDate: '2030-02-02', days: 364, weeks: 52, is53WeekYear: false });

    // 53-week years put the extra week in period 12 (Q4 becomes 4-5-5).
    expect(byFy.get(2023)?.periodWeeks).toEqual([4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5, 5]);
    expect(byFy.get(2026)?.periodWeeks).toEqual([4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5, 4]);
  });

  it('assigns week 53 to fiscal month 12 and Q4, with contiguous fiscal years and no gaps', () => {
    const rows = generateRows(opts({ startDate: '2023-01-28', endDate: '2024-02-04' }));
    const byDate = new Map(rows.map((r) => [r.full_date, r]));

    // Day before FY2023 starts -> end of FY2022 (52-week year)
    expect(byDate.get('2023-01-28')).toMatchObject({
      fiscal_year: 2022,
      fiscal_quarter: 4,
      fiscal_month: 12,
      fiscal_week: 52,
      is_53_week_year: false,
    });
    // First day of FY2023 (Sunday)
    expect(byDate.get('2023-01-29')).toMatchObject({
      fiscal_year: 2023,
      fiscal_quarter: 1,
      fiscal_month: 1,
      fiscal_week: 1,
      fiscal_day_of_year: 1,
      is_53_week_year: true,
    });
    // Last day of FY2023 (Saturday, week 53, day 371)
    expect(byDate.get('2024-02-03')).toMatchObject({
      fiscal_year: 2023,
      fiscal_quarter: 4,
      fiscal_month: 12,
      fiscal_week: 53,
      fiscal_day_of_year: 371,
      is_53_week_year: true,
    });
    // First day of FY2024 (Sunday)
    expect(byDate.get('2024-02-04')).toMatchObject({
      fiscal_year: 2024,
      fiscal_quarter: 1,
      fiscal_month: 1,
      fiscal_week: 1,
      fiscal_day_of_year: 1,
      is_53_week_year: false,
    });
  });

  it('supports 4-4-5 and 5-4-4 patterns, last-in-month 53-week rule, Monday start and end-year label', () => {
    const rows445 = generateRows(opts({ startDate: '2026-02-01', endDate: '2026-05-09', fiscalMode: '4-4-5' }));
    // Week 5 starts on day 29 (2026-03-01) -> month 2; week 9 starts day 57 (2026-03-29) -> month 3 (5 weeks long).
    const by445 = new Map(rows445.map((r) => [r.full_date, r]));
    expect(by445.get('2026-02-28')?.fiscal_month).toBe(1);
    expect(by445.get('2026-03-01')?.fiscal_month).toBe(2);
    expect(by445.get('2026-03-28')?.fiscal_month).toBe(2);
    expect(by445.get('2026-03-29')?.fiscal_month).toBe(3);
    expect(by445.get('2026-05-02')?.fiscal_month).toBe(3); // end of week 13 (Q1)
    expect(by445.get('2026-05-03')).toMatchObject({ fiscal_month: 4, fiscal_quarter: 2, fiscal_week: 14 });

    const rows544 = generateRows(opts({ startDate: '2026-02-01', endDate: '2026-03-15', fiscalMode: '5-4-4' }));
    const by544 = new Map(rows544.map((r) => [r.full_date, r]));
    expect(by544.get('2026-03-07')?.fiscal_month).toBe(1); // week 5 still period 1 in 5-4-4
    expect(by544.get('2026-03-08')?.fiscal_month).toBe(2); // week 6 starts period 2

    // 'last' rule: FY end never crosses into February (always <= Jan 31).
    const lastSpans = buildFiscalYearSpans(
      toEpochDay(2023, 1, 1),
      toEpochDay(2029, 12, 31),
      opts({ rule53: 'last', fiscalYearLabel: 'end-year', weekStart: 1 }),
    );
    for (const s of lastSpans) {
      expect(s.days === 364 || s.days === 371).toBe(true);
      // Anchor is Jan 31 -> under 'last', end month must be January (01) and weekday Sunday (Mon-Sun week).
      const endIso = new Date(s.endEpoch * 86_400_000);
      expect(endIso.getUTCMonth() + 1).toBe(1);
      expect(endIso.getUTCDay()).toBe(0);
    }
    // Under end-year label, FY ending Jan 2024 is labeled 2024.
    expect(lastSpans.some((s) => s.fiscalYear === 2024 && s.startCalendarYear === 2023)).toBe(true);
  });

  it('handles mid-month calendar fiscal year starts (e.g. April 6 UK tax year)', () => {
    const rows = generateRows(
      opts({
        startDate: '2025-04-04',
        endDate: '2026-05-08',
        fiscalMode: 'calendar',
        fiscalStartMonth: 4,
        fiscalStartDay: 6,
        fiscalYearLabel: 'start-year',
      }),
    );
    const byDate = new Map(rows.map((r) => [r.full_date, r]));

    expect(byDate.get('2025-04-05')).toMatchObject({ fiscal_year: 2024, fiscal_quarter: 4, fiscal_month: 12 });
    expect(byDate.get('2025-04-06')).toMatchObject({ fiscal_year: 2025, fiscal_quarter: 1, fiscal_month: 1, fiscal_day_of_year: 1 });
    expect(byDate.get('2025-05-05')).toMatchObject({ fiscal_year: 2025, fiscal_quarter: 1, fiscal_month: 1 });
    expect(byDate.get('2025-05-06')).toMatchObject({ fiscal_year: 2025, fiscal_quarter: 1, fiscal_month: 2 });
    expect(byDate.get('2026-04-05')).toMatchObject({ fiscal_year: 2025, fiscal_quarter: 4, fiscal_month: 12, fiscal_day_of_year: 365 });
    expect(byDate.get('2026-04-06')).toMatchObject({ fiscal_year: 2026, fiscal_quarter: 1, fiscal_month: 1, fiscal_day_of_year: 1 });
  });

  it('handles leap years and ISO vs US week conventions across year boundaries', () => {
    // 2024 is a leap year; 2023-01-01 (Sunday) is ISO 2022-W52 and US week 1.
    // 2025-12-29 (Monday) is ISO 2026-W01 and US week 53.
    const res = generateDimDate(opts({ startDate: '2022-12-30', endDate: '2026-01-04', fiscalMode: 'none' }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.leapDaysInRange).toBe(1);

    expect(isoWeekInfo(toEpochDay(2023, 1, 1))).toEqual({ isoWeekYear: 2022, isoWeek: 52 });
    expect(usWeekNumber(2023, 1)).toBe(1);

    expect(isoWeekInfo(toEpochDay(2025, 12, 29))).toEqual({ isoWeekYear: 2026, isoWeek: 1 });
    expect(usWeekNumber(2025, 363)).toBe(53);

    const rows = generateRows(opts({ startDate: '2024-02-28', endDate: '2024-03-01', fiscalMode: 'none' }));
    expect(rows.map((r) => r.full_date)).toEqual(['2024-02-28', '2024-02-29', '2024-03-01']);
    expect(rows[1]).toMatchObject({ date_key: 20240229, day_of_year: 60, day_name: 'Thursday', is_weekend: false });
  });

  it('rejects invalid dates, reversed ranges, century non-leap dates, huge ranges and bad table names', () => {
    expect(parseIsoDate('2025-02-29')).toBeNull();
    expect(parseIsoDate('2100-02-29')).toBeNull();
    expect(parseIsoDate('2000-02-29')).not.toBeNull();

    const invalidDate = generateDimDate(opts({ startDate: '2025-02-29' }));
    expect(invalidDate.ok).toBe(false);
    if (!invalidDate.ok) expect(invalidDate.diagnostics[0]?.code).toBe('INVALID_START_DATE');

    const reversed = generateDimDate(opts({ startDate: '2026-06-01', endDate: '2026-05-01' }));
    expect(reversed.ok).toBe(false);
    if (!reversed.ok) expect(reversed.diagnostics[0]?.code).toBe('INVALID_RANGE');

    const tooLong = generateDimDate(opts({ startDate: '1950-01-01', endDate: '2100-12-31' }));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.diagnostics[0]?.code).toBe('RANGE_TOO_LARGE');

    const badTable = generateDimDate(opts({ tableName: 'dim_date; DROP TABLE x' }));
    expect(badTable.ok).toBe(false);
    if (!badTable.ok) expect(badTable.diagnostics[0]?.code).toBe('INVALID_TABLE_NAME');
  });

  it('builds CSV matching the selected columns and generates SQL for all five dialects', () => {
    const minOpts = opts({
      startDate: '2026-01-01',
      endDate: '2026-01-03',
      fiscalMode: 'none',
      columns: { dateKey: true, calendar: false, dayOfWeek: false, weekend: true, isoWeek: false, usWeek: false },
    });
    const csv = buildCsv(minOpts);
    expect(csv).toBe('date_key,full_date,is_weekend\r\n20260101,2026-01-01,false\r\n20260102,2026-01-02,false\r\n20260103,2026-01-03,true\r\n');

    for (const dialect of DIALECTS) {
      const res = generateDimDate(opts({ startDate: '2023-01-01', endDate: '2024-02-10', dialect, tableName: 'analytics.dim_date' }));
      expect(res.ok, dialect).toBe(true);
      if (!res.ok) continue;
      expect(res.output.sql, dialect).toContain('analytics.dim_date');
      expect(res.output.sql, dialect).toContain('-- 53-week year');
    }
  });

  it('runs the default tool sample cleanly', async () => {
    const res = await sql24Tool.run(sql24Tool.sample.input, sql24Tool.sample.options, { signal: new AbortController().signal });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.totalDays).toBe(2557); // 2023-01-01..2029-12-31
    expect(res.output.fiftyThreeWeekYears).toEqual([2023, 2028]);
    expect(res.output.previewRows).toHaveLength(31);
  });

  it('executes generated DuckDB SQL and matches TypeScript rows 100% across NRF 53-week, mid-month fiscal, and calendar modes', async () => {
    const engine = new NodeDuckDBEngine();
    await engine.ready();
    try {
      const scenarios: DimDateOptions[] = [
        // 1. NRF 4-5-4 across FY2023 (53-week) and leap day 2024-02-29
        opts({ startDate: '2023-01-25', endDate: '2024-03-05', dialect: 'duckdb', tableName: 'dim_nrf' }),
        // 2. Mid-month calendar fiscal year (April 6 start) across year boundary
        opts({
          startDate: '2025-04-01',
          endDate: '2026-04-15',
          dialect: 'duckdb',
          tableName: 'dim_uk',
          fiscalMode: 'calendar',
          fiscalStartMonth: 4,
          fiscalStartDay: 6,
        }),
        // 3. Calendar only across ISO year boundary (2022-12-26..2023-01-08)
        opts({
          startDate: '2022-12-26',
          endDate: '2023-01-08',
          dialect: 'duckdb',
          tableName: 'dim_cal',
          fiscalMode: 'none',
        }),
      ];

      for (const sc of scenarios) {
        const res = generateDimDate(sc);
        expect(res.ok, sc.tableName).toBe(true);
        if (!res.ok) continue;

        // Run CREATE TABLE and INSERT statements separately.
        const statements = res.output.sql
          .split(/;\s*\n/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        for (const stmt of statements) {
          await engine.query(stmt);
        }

        const table = await engine.query(`SELECT * FROM ${sc.tableName} ORDER BY full_date`);
        const expected = generateRows(sc);
        const colNames = res.output.columns.map((c) => c.name);
        expect(table.rows.length, sc.tableName).toBe(expected.length);
        expect(table.columns.map((c) => c.name), sc.tableName).toEqual(colNames);

        for (let i = 0; i < expected.length; i++) {
          const gotRow = table.rows[i]!;
          const expRow = expected[i]!;
          for (const key of colNames) {
            const raw = gotRow[key];
            const got = typeof expRow[key] === 'number' && typeof raw === 'string' ? Number(raw) : raw;
            expect(got, `${sc.tableName} row ${i} (${expRow.full_date}) col ${key}`).toEqual(expRow[key]);
          }
        }
      }
    } finally {
      await engine.close();
    }
  });
});
