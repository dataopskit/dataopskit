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
  quoteTableName,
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

  describe('refuses a year outside 1900 to 2199, under the date it is in', () => {
    const codes = (over: Parameters<typeof opts>[0]) => {
      const res = generateDimDate(opts({ fiscalMode: 'none', ...over }));
      return res.ok ? 'ok' : res.diagnostics.map((d) => `${d.path} ${d.code}`);
    };
    // Date.UTC reads 0 to 99 as 1900 to 1999, so 0096 used to build a calendar for 1996.
    const early = Array.from({ length: 100 }, (_, y) => String(y).padStart(4, '0'));

    it.each([...early, '0100', '1899', '2200', '9999'])('%s', (year) => {
      expect(codes({ startDate: `${year}-01-01`, endDate: '1996-12-31' })).toEqual(['startDate YEAR_OUT_OF_RANGE']);
      expect(codes({ startDate: '1996-01-01', endDate: `${year}-12-31` })).toEqual(['endDate YEAR_OUT_OF_RANGE']);
      expect(codes({ startDate: `${year}-01-01`, endDate: `${year}-12-31` })).toEqual([
        'startDate YEAR_OUT_OF_RANGE',
        'endDate YEAR_OUT_OF_RANGE',
      ]);
      expect(generateRows(opts({ startDate: `${year}-01-01`, endDate: `${year}-01-02` }))).toEqual([]);
    });

    it('names the date and the supported range', () => {
      const res = generateDimDate(opts({ startDate: '0096-02-29', endDate: '1996-03-01' }));
      expect(res.ok).toBe(false);
      if (!res.ok) for (const part of ['0096-02-29', '1900', '2199']) expect(res.diagnostics[0]?.message).toContain(part);
    });

    it('checks the year before the day, and still reports a bad day in the other date', () => {
      // 1900 has no 29 February, though year 0 would: the answer is about the year either way.
      expect(codes({ startDate: '0000-02-29', endDate: '2025-02-29' })).toEqual([
        'startDate YEAR_OUT_OF_RANGE',
        'endDate INVALID_END_DATE',
      ]);
      expect(codes({ startDate: '1900-02-29', endDate: '1900-03-01' })).toEqual(['startDate INVALID_START_DATE']);
      expect(codes({ startDate: '96-01-01', endDate: '1996-03-01' })).toEqual(['startDate INVALID_START_DATE']);
    });

    it('accepts the first and last supported days, in every fiscal mode', () => {
      for (const fiscalMode of ['none', 'calendar', '4-5-4'] as const) {
        const first = generateRows(opts({ fiscalMode, startDate: '1900-01-01', endDate: '1900-12-31' }));
        expect([first.length, first[0]?.full_date, first.at(-1)?.full_date]).toEqual([365, '1900-01-01', '1900-12-31']);
        const last = generateRows(opts({ fiscalMode, startDate: '2199-01-01', endDate: '2199-12-31' }));
        expect([last.length, last[0]?.full_date, last.at(-1)?.full_date]).toEqual([365, '2199-01-01', '2199-12-31']);
      }
    });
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
      const quoted = quoteTableName(dialect, 'analytics.dim_date');
      expect(res.output.sql, dialect).toContain(`CREATE TABLE ${quoted}`);
      expect(res.output.sql, dialect).not.toContain('CREATE OR REPLACE');
      expect(res.output.sql, dialect).not.toContain('DROP TABLE');
      expect(res.output.sql, dialect).toContain(`WHERE NOT EXISTS (SELECT 1 FROM ${quoted})`);
      expect(res.output.sql, dialect).toContain('-- 53-week year');

      const destructive = generateDimDate(
        opts({ startDate: '2023-01-01', endDate: '2024-02-10', dialect, tableName: 'analytics.dim_date', replaceExisting: true }),
      );
      expect(destructive.ok, dialect).toBe(true);
      if (!destructive.ok) continue;
      expect(destructive.diagnostics.some((d) => d.level === 'warning' && d.code === 'REPLACE_EXISTING_TABLE')).toBe(true);
      if (dialect === 'postgres') {
        expect(destructive.output.sql).toContain(`DROP TABLE IF EXISTS ${quoted};`);
        expect(destructive.output.sql).toContain(`CREATE TABLE ${quoted}`);
      } else {
        expect(destructive.output.sql).toContain(`CREATE OR REPLACE TABLE ${quoted}`);
      }
      expect(destructive.output.sql).not.toContain('WHERE NOT EXISTS');
    }
  });

  it('uses nominal anchor-year labels consistently across New Year without duplicate FY numbers', () => {
    // Jan 1 retail anchor (Sunday start, nearest, 4-5-4): 2024-12-29..2026-01-03 is a 53-week year
    // whose nominal range is Jan 1..Dec 31 2025, so both conventions label it FY2025 and every year stays unique.
    for (const label of ['start-year', 'end-year'] as const) {
      const res = generateDimDate(
        opts({
          startDate: '2023-01-01',
          endDate: '2029-12-31',
          fiscalMode: '4-5-4',
          fiscalStartMonth: 1,
          fiscalStartDay: 1,
          weekStart: 0,
          rule53: 'nearest',
          fiscalYearLabel: label,
        }),
      );
      expect(res.ok, label).toBe(true);
      if (!res.ok) continue;
      const fy2025 = res.output.fiscalYears.find((fy) => fy.startDate === '2024-12-29');
      expect(fy2025, label).toMatchObject({ fiscalYear: 2025, startDate: '2024-12-29', endDate: '2026-01-03', days: 371, is53WeekYear: true });
      const labels = res.output.fiscalYears.map((fy) => fy.fiscalYear);
      expect(new Set(labels).size, label).toBe(labels.length);
    }

    // Cross-New-Year anchors (e.g. Feb 1 NRF and Dec 1 retail) differ by 1 between nominal start-year and end-year.
    for (const fiscalStartMonth of [2, 12] as const) {
      const startRes = generateDimDate(
        opts({ startDate: '2025-06-01', endDate: '2025-06-01', fiscalMode: '4-5-4', fiscalStartMonth, fiscalYearLabel: 'start-year' }),
      );
      const endRes = generateDimDate(
        opts({ startDate: '2025-06-01', endDate: '2025-06-01', fiscalMode: '4-5-4', fiscalStartMonth, fiscalYearLabel: 'end-year' }),
      );
      expect(startRes.ok && endRes.ok).toBe(true);
      if (!startRes.ok || !endRes.ok) continue;
      expect(endRes.output.fiscalYears[0]!.fiscalYear - startRes.output.fiscalYears[0]!.fiscalYear).toBe(1);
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

  it('protects pre-existing tables by default and supports quoted reserved and qualified names in DuckDB', async () => {
    const engine = new NodeDuckDBEngine();
    await engine.ready();
    try {
      const splitSql = (sql: string) =>
        sql
          .split(/;\s*\n/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0);

      // 1. Pre-existing table with sentinel row: default SQL must refuse CREATE and skip INSERT.
      await engine.query(
        'CREATE TABLE "dim_existing" (date_key INTEGER NOT NULL, full_date DATE NOT NULL PRIMARY KEY, is_weekend BOOLEAN NOT NULL)',
      );
      await engine.query(`INSERT INTO "dim_existing" VALUES (19990101, DATE '1999-01-01', FALSE)`);

      const safeOpts = opts({
        startDate: '2026-01-01',
        endDate: '2026-01-03',
        dialect: 'duckdb',
        tableName: 'dim_existing',
        fiscalMode: 'none',
        columns: { dateKey: true, calendar: false, dayOfWeek: false, weekend: true, isoWeek: false, usWeek: false },
      });
      const safeRes = generateDimDate(safeOpts);
      expect(safeRes.ok).toBe(true);
      if (!safeRes.ok) return;

      const [createStmt, insertStmt] = splitSql(safeRes.output.sql);
      await expect(engine.query(createStmt!)).rejects.toThrow(/already exists/i);
      // Running only the INSERT statement against the populated existing table must insert 0 rows.
      await engine.query(insertStmt!);
      const preserved = await engine.query('SELECT date_key FROM "dim_existing" ORDER BY full_date');
      expect(preserved.rows).toEqual([{ date_key: 19990101 }]);

      // Opt-in destructive replacement explicitly replaces the table and loads the 3 new rows.
      const replaceRes = generateDimDate({ ...safeOpts, replaceExisting: true });
      expect(replaceRes.ok).toBe(true);
      if (!replaceRes.ok) return;
      for (const stmt of splitSql(replaceRes.output.sql)) {
        await engine.query(stmt);
      }
      const replaced = await engine.query('SELECT date_key FROM "dim_existing" ORDER BY full_date');
      expect(replaced.rows).toEqual([{ date_key: 20260101 }, { date_key: 20260102 }, { date_key: 20260103 }]);

      // 2. Reserved keyword table name (`order`) and qualified reserved name (`select.order`).
      await engine.query('CREATE SCHEMA "select"');
      for (const tableName of ['order', 'select.order']) {
        const res = generateDimDate({ ...safeOpts, tableName });
        expect(res.ok, tableName).toBe(true);
        if (!res.ok) continue;
        for (const stmt of splitSql(res.output.sql)) {
          await engine.query(stmt);
        }
        const quoted = quoteTableName('duckdb', tableName);
        const check = await engine.query(`SELECT COUNT(*) AS n FROM ${quoted}`);
        expect(Number(check.rows[0]?.n), tableName).toBe(3);
      }

      // 3. Table names colliding with internal CTE names (including case-insensitive matches) must still
      // insert all rows into fresh tables and must not shadow the WHERE NOT EXISTS destination check.
      const fiscalOpts = opts({
        startDate: '2024-01-01',
        endDate: '2024-01-03',
        dialect: 'duckdb',
        fiscalMode: '4-5-4',
        replaceExisting: false,
      });
      for (const tableName of ['date_spine', 'DATE_SPINE', 'enriched', 'fiscal_years', 'with_fiscal']) {
        const res = generateDimDate({ ...fiscalOpts, tableName });
        expect(res.ok, tableName).toBe(true);
        if (!res.ok) continue;
        const quoted = quoteTableName('duckdb', tableName);
        await engine.query(`DROP TABLE IF EXISTS ${quoted}`);
        for (const stmt of splitSql(res.output.sql)) {
          await engine.query(stmt);
        }
        const check = await engine.query(`SELECT COUNT(*) AS n FROM ${quoted}`);
        expect(Number(check.rows[0]?.n), tableName).toBe(3);
        // Running the INSERT a second time on the now-populated table must still insert 0 rows.
        const [, secondInsert] = splitSql(res.output.sql);
        await engine.query(secondInsert!);
        const afterSecond = await engine.query(`SELECT COUNT(*) AS n FROM ${quoted}`);
        expect(Number(afterSecond.rows[0]?.n), `${tableName} second insert`).toBe(3);
      }
    } finally {
      await engine.close();
    }
  });
});
