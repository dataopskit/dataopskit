/**
 * SQL-24 · dim_date and fiscal calendar generator.
 *
 * Pure TypeScript, zero DOM access. All date arithmetic runs on UTC epoch days so
 * local browser time zones and DST transitions never shift calendar dates.
 *
 * Supports:
 * - Standard Gregorian calendar attributes (ISO 8601 week and US Sunday-start week)
 * - Calendar-month fiscal years starting on any month and day (including mid-month starts)
 * - 52/53-week retail fiscal calendars (4-5-4 NRF, 4-4-5, 5-4-4) with configurable
 *   week start (Sunday or Monday), fiscal start anchor, 53-week rule (nearest vs last),
 *   and fiscal year label convention (start-year vs end-year)
 * - CSV export and CREATE TABLE + generation SQL for Snowflake, Databricks, BigQuery,
 *   PostgreSQL and DuckDB
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const MIN_YEAR = 1900;
export const MAX_YEAR = 2199;
export const MAX_DAYS = 36_600;
export const PREVIEW_LIMIT = 31;
export const MAX_TABLE_NAME_LEN = 64;

export const DIALECTS = ['snowflake', 'databricks', 'bigquery', 'postgres', 'duckdb'] as const;
export type SqlDialect = (typeof DIALECTS)[number];

export const DIALECT_LABELS: Readonly<Record<SqlDialect, string>> = {
  snowflake: 'Snowflake',
  databricks: 'Databricks',
  bigquery: 'BigQuery',
  postgres: 'PostgreSQL',
  duckdb: 'DuckDB',
};

export const FISCAL_MODES = ['none', '4-5-4', '4-4-5', '5-4-4', 'calendar'] as const;
export type FiscalMode = (typeof FISCAL_MODES)[number];

export const FISCAL_MODE_LABELS: Readonly<Record<FiscalMode, string>> = {
  none: 'None (calendar year only)',
  '4-5-4': '4-5-4 retail (NRF standard)',
  '4-4-5': '4-4-5 retail',
  '5-4-4': '5-4-4 retail',
  calendar: 'Calendar-month fiscal year',
};

export const RULE_53_MODES = ['nearest', 'last'] as const;
export type Rule53Mode = (typeof RULE_53_MODES)[number];

export const RULE_53_LABELS: Readonly<Record<Rule53Mode, string>> = {
  nearest: 'Nearest week-end to anchor (NRF rule: 4+ days remaining)',
  last: 'Last week-end on or before anchor (never crosses into next month)',
};

export const FISCAL_YEAR_LABELS = ['start-year', 'end-year'] as const;
export type FiscalYearLabel = (typeof FISCAL_YEAR_LABELS)[number];

export const WEEK_STARTS = [0, 1] as const;
export type WeekStart = (typeof WEEK_STARTS)[number];

export const COLUMN_GROUPS = ['dateKey', 'calendar', 'dayOfWeek', 'weekend', 'isoWeek', 'usWeek'] as const;
export type ColumnGroup = (typeof COLUMN_GROUPS)[number];

export interface ColumnSelection {
  dateKey: boolean;
  calendar: boolean;
  dayOfWeek: boolean;
  weekend: boolean;
  isoWeek: boolean;
  usWeek: boolean;
}

export interface DimDateOptions {
  startDate: string;
  endDate: string;
  tableName: string;
  dialect: SqlDialect;
  columns: ColumnSelection;
  fiscalMode: FiscalMode;
  /** 1 = January .. 12 = December. NRF retail default is 2 (February). */
  fiscalStartMonth: number;
  /** 1..28. Default 1; supports mid-month starts such as April 6 (UK tax year). */
  fiscalStartDay: number;
  /** 0 = Sunday (NRF default, ends Saturday), 1 = Monday (ends Sunday). */
  weekStart: WeekStart;
  /** 53-week year rule for 4-5-4 / 4-4-5 / 5-4-4 calendars. */
  rule53: Rule53Mode;
  /** Whether FY is named after its nominal start year (NRF: Feb 2026 -> FY2026) or nominal end year (FY2027). */
  fiscalYearLabel: FiscalYearLabel;
  /** Opt-in destructive SQL mode: emit CREATE OR REPLACE / DROP+CREATE instead of non-replacing CREATE TABLE. */
  replaceExisting: boolean;
}

export interface DimDateRow {
  date_key?: number;
  full_date: string;
  calendar_year?: number;
  calendar_quarter?: number;
  calendar_month?: number;
  month_name?: string;
  day_of_month?: number;
  day_of_year?: number;
  day_of_week_iso?: number;
  day_of_week_us?: number;
  day_name?: string;
  is_weekend?: boolean;
  iso_week_year?: number;
  iso_week?: number;
  us_week?: number;
  fiscal_year?: number;
  fiscal_quarter?: number;
  fiscal_month?: number;
  fiscal_week?: number;
  fiscal_day_of_year?: number;
  is_53_week_year?: boolean;
}

export interface FiscalYearSummary {
  fiscalYear: number;
  startDate: string;
  endDate: string;
  days: number;
  weeks: number;
  is53WeekYear: boolean;
  /** Period week counts for retail modes, e.g. [4,5,4, 4,5,4, 4,5,4, 4,5,5], or null for calendar fiscal. */
  periodWeeks: readonly number[] | null;
}

export interface ColumnDef {
  name: keyof DimDateRow;
  type: 'int' | 'date' | 'string' | 'bool';
  description: string;
}

export interface DimDateOutput {
  startDate: string;
  endDate: string;
  totalDays: number;
  leapDaysInRange: number;
  columns: ColumnDef[];
  previewRows: DimDateRow[];
  fiscalYears: FiscalYearSummary[];
  fiftyThreeWeekYears: number[];
  sql: string;
  dialect: SqlDialect;
}

export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,2}$/;

/** Base 12-period week patterns (sum = 52 weeks). In a 53-week year, period 12 gets +1 week. */
export const RETAIL_PATTERNS: Readonly<Record<'4-5-4' | '4-4-5' | '5-4-4', readonly number[]>> = {
  '4-5-4': [4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5, 4],
  '4-4-5': [4, 4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 5],
  '5-4-4': [5, 4, 4, 5, 4, 4, 5, 4, 4, 5, 4, 4],
};

export function isRetailMode(mode: FiscalMode): mode is '4-5-4' | '4-4-5' | '5-4-4' {
  return mode === '4-5-4' || mode === '4-4-5' || mode === '5-4-4';
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function toEpochDay(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

export function fromEpochDay(epochDay: number): { year: number; month: number; day: number; dow: number } {
  const d = new Date(epochDay * DAY_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dow: d.getUTCDay(), // 0 = Sunday .. 6 = Saturday
  };
}

export function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function epochDayToIso(epochDay: number): string {
  const { year, month, day } = fromEpochDay(epochDay);
  return formatIsoDate(year, month, day);
}

/**
 * True for a YYYY-MM-DD text whose year isn't supported. It reads the year as typed: `Date.UTC`,
 * behind `daysInMonth` and `toEpochDay`, turns years 0 to 99 into 1900 to 1999.
 */
function yearOutOfRange(raw: string): boolean {
  const m = DATE_RE.exec(raw.trim());
  return !!m && (Number(m[1]) < MIN_YEAR || Number(m[1]) > MAX_YEAR);
}

/** Strict YYYY-MM-DD parser that rejects unsupported years and invalid calendar dates such as 2025-02-29. */
export function parseIsoDate(raw: string): number | null {
  const m = DATE_RE.exec(raw.trim());
  if (!m || yearOutOfRange(raw)) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return toEpochDay(year, month, day);
}

/** ISO 8601 week year and week number (Monday start; week 1 contains Jan 4 / the year's first Thursday). */
export function isoWeekInfo(epochDay: number): { isoWeekYear: number; isoWeek: number } {
  const { dow } = fromEpochDay(epochDay);
  const isoDow = dow === 0 ? 7 : dow; // 1 = Mon .. 7 = Sun
  const thursday = epochDay + (4 - isoDow);
  const thuYear = fromEpochDay(thursday).year;
  const jan4 = toEpochDay(thuYear, 1, 4);
  const jan4Dow = fromEpochDay(jan4).dow;
  const jan4IsoDow = jan4Dow === 0 ? 7 : jan4Dow;
  const week1Monday = jan4 - (jan4IsoDow - 1);
  const isoWeek = Math.floor((epochDay - week1Monday) / 7) + 1;
  return { isoWeekYear: thuYear, isoWeek };
}

/** US week number (1..53): weeks start on Sunday, and January 1 is always in week 1. */
export function usWeekNumber(year: number, dayOfYear: number): number {
  const jan1Dow = fromEpochDay(toEpochDay(year, 1, 1)).dow; // 0 = Sun .. 6 = Sat
  return Math.floor((dayOfYear - 1 + jan1Dow) / 7) + 1;
}

interface FiscalYearSpan {
  /** Calendar year in which the fiscal year starts (used as internal anchor key). */
  startCalendarYear: number;
  /** Displayed fiscal year number under the chosen start-year / end-year convention. */
  fiscalYear: number;
  startEpoch: number;
  endEpoch: number;
  days: number;
  weeks: number;
  is53WeekYear: boolean;
  periodWeeks: readonly number[] | null;
}

/**
 * Computes the end epoch day of a 52/53-week retail fiscal year whose nominal start is
 * (startCalYear, startMonth, startDay).
 *
 * The nominal end anchor is the day before the next fiscal year's nominal start:
 * - For startMonth = 1, startDay = 1: Dec 31 of startCalYear
 * - For startMonth = 2, startDay = 1 (NRF): Jan 31 of startCalYear + 1
 * - For startMonth = 4, startDay = 6: Apr 5 of startCalYear + 1
 */
function retailYearEndEpoch(
  startCalYear: number,
  startMonth: number,
  startDay: number,
  weekStart: WeekStart,
  rule53: Rule53Mode,
): number {
  const anchor = toEpochDay(startCalYear + 1, startMonth, startDay) - 1;
  const weekEndDow = (weekStart + 6) % 7; // 6 (Saturday) for Sun-start; 0 (Sunday) for Mon-start
  const anchorDow = fromEpochDay(anchor).dow;
  const back = (anchorDow - weekEndDow + 7) % 7; // 0..6 days back to reach weekEndDow
  if (rule53 === 'last') {
    return anchor - back;
  }
  // 'nearest': snap to weekEndDow within [-3, +3] days of anchor.
  // If back <= 3, the previous/same weekEndDow is closer; otherwise forward (7 - back) <= 3 is closer.
  return back <= 3 ? anchor - back : anchor + (7 - back);
}

/**
 * Computes the fiscal year number from its nominal anchor range:
 * (startCalYear, startMonth, startDay) through the day before (startCalYear + 1, startMonth, startDay).
 *
 * When startMonth = 1 and startDay = 1, the nominal fiscal year starts and ends in startCalYear
 * (Jan 1 – Dec 31), so both conventions return startCalYear even when a 52/53-week retail boundary
 * snaps a few days into late December or early January — preventing duplicate fiscal year numbers.
 */
function fiscalLabel(startCalYear: number, startMonth: number, startDay: number, labelRule: FiscalYearLabel): number {
  if (startMonth === 1 && startDay === 1) return startCalYear;
  return labelRule === 'start-year' ? startCalYear : startCalYear + 1;
}

/** Builds a contiguous list of fiscal year spans covering [startEpoch, endEpoch]. */
export function buildFiscalYearSpans(startEpoch: number, endEpoch: number, options: DimDateOptions): FiscalYearSpan[] {
  if (options.fiscalMode === 'none') return [];
  const startY = fromEpochDay(startEpoch).year - 2;
  const endY = fromEpochDay(endEpoch).year + 2;
  const spans: FiscalYearSpan[] = [];

  for (let y = startY; y <= endY; y++) {
    let fyStart: number;
    let fyEnd: number;
    let periodWeeks: readonly number[] | null = null;

    if (options.fiscalMode === 'calendar') {
      fyStart = toEpochDay(y, options.fiscalStartMonth, options.fiscalStartDay);
      fyEnd = toEpochDay(y + 1, options.fiscalStartMonth, options.fiscalStartDay) - 1;
    } else {
      fyStart =
        retailYearEndEpoch(y - 1, options.fiscalStartMonth, options.fiscalStartDay, options.weekStart, options.rule53) +
        1;
      fyEnd = retailYearEndEpoch(
        y,
        options.fiscalStartMonth,
        options.fiscalStartDay,
        options.weekStart,
        options.rule53,
      );
      const base = RETAIL_PATTERNS[options.fiscalMode];
      const days = fyEnd - fyStart + 1;
      const is53 = days === 371;
      periodWeeks = is53 ? [...base.slice(0, 11), base[11]! + 1] : base;
    }

    if (fyEnd < startEpoch || fyStart > endEpoch) continue;
    const days = fyEnd - fyStart + 1;
    const weeks = Math.ceil(days / 7);
    const is53WeekYear = options.fiscalMode === 'calendar' ? false : days === 371;
    spans.push({
      startCalendarYear: y,
      fiscalYear: fiscalLabel(y, options.fiscalStartMonth, options.fiscalStartDay, options.fiscalYearLabel),
      startEpoch: fyStart,
      endEpoch: fyEnd,
      days,
      weeks,
      is53WeekYear,
      periodWeeks,
    });
  }
  return spans;
}

/** Resolves fiscal month (1..12), quarter (1..4), week (1..53), and day of fiscal year for one date. */
function fiscalAttributesForDate(
  epochDay: number,
  span: FiscalYearSpan,
  options: DimDateOptions,
): {
  fiscal_year: number;
  fiscal_quarter: number;
  fiscal_month: number;
  fiscal_week: number;
  fiscal_day_of_year: number;
  is_53_week_year: boolean;
} {
  const dayIndex = epochDay - span.startEpoch; // 0-based
  const fiscalDayOfYear = dayIndex + 1;
  const fiscalWeek = Math.floor(dayIndex / 7) + 1;

  if (options.fiscalMode === 'calendar') {
    const { year, month, day } = fromEpochDay(epochDay);
    let monthsElapsed = (year - span.startCalendarYear) * 12 + (month - options.fiscalStartMonth);
    if (day < options.fiscalStartDay) monthsElapsed -= 1;
    const fiscalMonth = Math.min(12, Math.max(1, monthsElapsed + 1));
    const fiscalQuarter = Math.floor((fiscalMonth - 1) / 3) + 1;
    return {
      fiscal_year: span.fiscalYear,
      fiscal_quarter: fiscalQuarter,
      fiscal_month: fiscalMonth,
      fiscal_week: fiscalWeek,
      fiscal_day_of_year: fiscalDayOfYear,
      is_53_week_year: false,
    };
  }

  const periods = span.periodWeeks!;
  let cumulative = 0;
  let fiscalMonth = 12;
  for (let i = 0; i < periods.length; i++) {
    cumulative += periods[i]!;
    if (fiscalWeek <= cumulative) {
      fiscalMonth = i + 1;
      break;
    }
  }
  const fiscalQuarter = Math.floor((fiscalMonth - 1) / 3) + 1;
  return {
    fiscal_year: span.fiscalYear,
    fiscal_quarter: fiscalQuarter,
    fiscal_month: fiscalMonth,
    fiscal_week: fiscalWeek,
    fiscal_day_of_year: fiscalDayOfYear,
    is_53_week_year: span.is53WeekYear,
  };
}

export function activeColumns(options: DimDateOptions): ColumnDef[] {
  const cols: ColumnDef[] = [];
  if (options.columns.dateKey) {
    cols.push({ name: 'date_key', type: 'int', description: 'Integer YYYYMMDD surrogate key' });
  }
  cols.push({ name: 'full_date', type: 'date', description: 'Calendar date (YYYY-MM-DD)' });
  if (options.columns.calendar) {
    cols.push(
      { name: 'calendar_year', type: 'int', description: 'Gregorian calendar year' },
      { name: 'calendar_quarter', type: 'int', description: 'Calendar quarter (1–4)' },
      { name: 'calendar_month', type: 'int', description: 'Calendar month (1–12)' },
      { name: 'month_name', type: 'string', description: 'English month name' },
      { name: 'day_of_month', type: 'int', description: 'Day of month (1–31)' },
      { name: 'day_of_year', type: 'int', description: 'Day of calendar year (1–366)' },
    );
  }
  if (options.columns.dayOfWeek) {
    cols.push(
      { name: 'day_of_week_iso', type: 'int', description: 'ISO day of week (1 = Monday .. 7 = Sunday)' },
      { name: 'day_of_week_us', type: 'int', description: 'US day of week (1 = Sunday .. 7 = Saturday)' },
      { name: 'day_name', type: 'string', description: 'English weekday name' },
    );
  }
  if (options.columns.weekend) {
    cols.push({ name: 'is_weekend', type: 'bool', description: 'True on Saturday and Sunday' });
  }
  if (options.columns.isoWeek) {
    cols.push(
      { name: 'iso_week_year', type: 'int', description: 'ISO 8601 week-numbering year' },
      { name: 'iso_week', type: 'int', description: 'ISO 8601 week (1–53, Monday start, 4-day rule)' },
    );
  }
  if (options.columns.usWeek) {
    cols.push({ name: 'us_week', type: 'int', description: 'US week (1–53, Sunday start, Jan 1 in week 1)' });
  }
  if (options.fiscalMode !== 'none') {
    cols.push(
      { name: 'fiscal_year', type: 'int', description: 'Fiscal year' },
      { name: 'fiscal_quarter', type: 'int', description: 'Fiscal quarter (1–4)' },
      { name: 'fiscal_month', type: 'int', description: 'Fiscal period / month (1–12)' },
      { name: 'fiscal_week', type: 'int', description: 'Fiscal week of year (1–53)' },
      { name: 'fiscal_day_of_year', type: 'int', description: 'Day of fiscal year (1–371)' },
      { name: 'is_53_week_year', type: 'bool', description: 'True when the fiscal year has 53 weeks' },
    );
  }
  return cols;
}

function buildRow(
  epochDay: number,
  options: DimDateOptions,
  span: FiscalYearSpan | null,
): DimDateRow {
  const { year, month, day, dow } = fromEpochDay(epochDay);
  const fullDate = formatIsoDate(year, month, day);
  const dayOfYear = epochDay - toEpochDay(year, 1, 1) + 1;
  const isoDow = dow === 0 ? 7 : dow;
  const usDow = dow + 1;

  const row: DimDateRow = { full_date: fullDate };
  if (options.columns.dateKey) {
    row.date_key = year * 10000 + month * 100 + day;
  }
  if (options.columns.calendar) {
    row.calendar_year = year;
    row.calendar_quarter = Math.floor((month - 1) / 3) + 1;
    row.calendar_month = month;
    row.month_name = MONTH_NAMES[month - 1]!;
    row.day_of_month = day;
    row.day_of_year = dayOfYear;
  }
  if (options.columns.dayOfWeek) {
    row.day_of_week_iso = isoDow;
    row.day_of_week_us = usDow;
    row.day_name = DAY_NAMES[dow]!;
  }
  if (options.columns.weekend) {
    row.is_weekend = dow === 0 || dow === 6;
  }
  if (options.columns.isoWeek) {
    const { isoWeekYear, isoWeek } = isoWeekInfo(epochDay);
    row.iso_week_year = isoWeekYear;
    row.iso_week = isoWeek;
  }
  if (options.columns.usWeek) {
    row.us_week = usWeekNumber(year, dayOfYear);
  }
  if (span) {
    Object.assign(row, fiscalAttributesForDate(epochDay, span, options));
  }
  return row;
}

export function validateOptions(options: DimDateOptions): { ok: true; startEpoch: number; endEpoch: number; tableName: string } | { ok: false; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const startEpoch = parseIsoDate(options.startDate);
  const endEpoch = parseIsoDate(options.endDate);

  for (const [name, path] of [['Start', 'startDate'], ['End', 'endDate']] as const) {
    if (!yearOutOfRange(options[path])) continue;
    diagnostics.push({
      level: 'error',
      code: 'YEAR_OUT_OF_RANGE',
      message: `${name} date "${options[path]}" must fall between ${MIN_YEAR}-01-01 and ${MAX_YEAR}-12-31.`,
      path,
    });
  }
  if (startEpoch === null && !yearOutOfRange(options.startDate)) {
    diagnostics.push({
      level: 'error',
      code: 'INVALID_START_DATE',
      message: `Start date "${options.startDate}" must be a real YYYY-MM-DD calendar date.`,
      path: 'startDate',
    });
  }
  if (endEpoch === null && !yearOutOfRange(options.endDate)) {
    diagnostics.push({
      level: 'error',
      code: 'INVALID_END_DATE',
      message: `End date "${options.endDate}" must be a real YYYY-MM-DD calendar date.`,
      path: 'endDate',
    });
  }

  const trimmedTable = options.tableName.trim() || 'dim_date';
  if (trimmedTable.length > MAX_TABLE_NAME_LEN || !TABLE_NAME_RE.test(trimmedTable)) {
    diagnostics.push({
      level: 'error',
      code: 'INVALID_TABLE_NAME',
      message: 'Table name may contain letters, digits, underscores and up to two dot-separated schema/catalog prefixes (max 64 chars).',
      path: 'tableName',
    });
  }

  if (options.fiscalStartMonth < 1 || options.fiscalStartMonth > 12 || !Number.isInteger(options.fiscalStartMonth)) {
    diagnostics.push({
      level: 'error',
      code: 'INVALID_FISCAL_START',
      message: 'Fiscal start month must be an integer between 1 and 12.',
      path: 'fiscalStartMonth',
    });
  }
  if (options.fiscalStartDay < 1 || options.fiscalStartDay > 28 || !Number.isInteger(options.fiscalStartDay)) {
    diagnostics.push({
      level: 'error',
      code: 'INVALID_FISCAL_START',
      message: 'Fiscal start day must be an integer between 1 and 28.',
      path: 'fiscalStartDay',
    });
  }

  if (startEpoch !== null && endEpoch !== null) {
    if (endEpoch < startEpoch) {
      diagnostics.push({
        level: 'error',
        code: 'INVALID_RANGE',
        message: `End date (${options.endDate}) must be on or after start date (${options.startDate}).`,
        path: 'endDate',
      });
    } else if (endEpoch - startEpoch + 1 > MAX_DAYS) {
      diagnostics.push({
        level: 'error',
        code: 'RANGE_TOO_LARGE',
        message: `Range exceeds ${MAX_DAYS.toLocaleString('en-US')} days (~100 years). Shorten the date range.`,
        path: 'endDate',
      });
    }
  }

  if (diagnostics.length > 0) return { ok: false, diagnostics };
  return { ok: true, startEpoch: startEpoch!, endEpoch: endEpoch!, tableName: trimmedTable };
}

/** Generates all rows for a validated date range (used for CSV download and tests). */
export function generateRows(options: DimDateOptions): DimDateRow[] {
  const checked = validateOptions(options);
  if (!checked.ok) return [];
  const { startEpoch, endEpoch } = checked;
  const spans = buildFiscalYearSpans(startEpoch, endEpoch, options);
  let spanIdx = 0;
  const rows: DimDateRow[] = [];

  for (let d = startEpoch; d <= endEpoch; d++) {
    let span: FiscalYearSpan | null = null;
    if (spans.length > 0) {
      while (spanIdx < spans.length - 1 && d > spans[spanIdx]!.endEpoch) spanIdx++;
      span = spans[spanIdx]!;
    }
    rows.push(buildRow(d, options, span));
  }
  return rows;
}

/** Formats all rows as RFC 4180 CSV with CRLF line endings. */
export function buildCsv(options: DimDateOptions): string {
  const cols = activeColumns(options);
  const rows = generateRows(options);
  const header = cols.map((c) => c.name).join(',');
  const lines = [header];
  for (const row of rows) {
    lines.push(
      cols
        .map((c) => {
          const val = row[c.name];
          if (val === undefined) return '';
          return typeof val === 'boolean' ? (val ? 'true' : 'false') : String(val);
        })
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

/* ── SQL generation across Snowflake, Databricks, BigQuery, PostgreSQL & DuckDB ── */

/**
 * Quotes each dot-separated identifier component for the target SQL dialect so reserved words
 * such as `order` or `select.order` always produce valid SQL.
 * Callers must pass a validated tableName (ASCII letters, digits, underscores and dots only).
 */
export function quoteTableName(dialect: SqlDialect, tableName: string): string {
  const q = dialect === 'bigquery' || dialect === 'databricks' ? '`' : '"';
  return tableName
    .split('.')
    .map((part) => `${q}${part}${q}`)
    .join('.');
}

function sqlType(dialect: SqlDialect, type: ColumnDef['type']): string {
  switch (type) {
    case 'int':
      return dialect === 'bigquery' ? 'INT64' : 'INTEGER';
    case 'date':
      return 'DATE';
    case 'string':
      return dialect === 'bigquery' || dialect === 'databricks' ? 'STRING' : dialect === 'snowflake' ? 'VARCHAR(16)' : 'VARCHAR';
    case 'bool':
      return dialect === 'bigquery' ? 'BOOL' : 'BOOLEAN';
  }
}

function sqlMonthName(monthExpr: string): string {
  return (
    `CASE ${monthExpr}\n` +
    MONTH_NAMES.map((name, i) => `      WHEN ${i + 1} THEN '${name}'`).join('\n') +
    '\n    END'
  );
}

function sqlDayName(usDowExpr: string): string {
  return (
    `CASE ${usDowExpr}\n` +
    DAY_NAMES.map((name, i) => `      WHEN ${i + 1} THEN '${name}'`).join('\n') +
    '\n    END'
  );
}

function sqlDateDiff(dialect: SqlDialect, laterExpr: string, earlierExpr: string): string {
  switch (dialect) {
    case 'snowflake':
      return `DATEDIFF(day, ${earlierExpr}, ${laterExpr})`;
    case 'databricks':
      return `DATEDIFF(${laterExpr}, ${earlierExpr})`;
    case 'bigquery':
      return `DATE_DIFF(${laterExpr}, ${earlierExpr}, DAY)`;
    case 'postgres':
      return `(${laterExpr} - ${earlierExpr})`;
    case 'duckdb':
      return `CAST(${laterExpr} - ${earlierExpr} AS INTEGER)`;
  }
}

function pickCteName(base: string, blocked: ReadonlySet<string>): string {
  let name = base;
  let suffix = 1;
  while (blocked.has(name.toLowerCase())) {
    name = `${base}_cte${suffix === 1 ? '' : suffix}`;
    suffix++;
  }
  return name;
}

function sqlDateSpine(dialect: SqlDialect, cteName: string, startIso: string, endIso: string, totalDays: number): string {
  switch (dialect) {
    case 'snowflake':
      return (
        `${cteName} AS (\n` +
        `  SELECT DATEADD(day, ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1, DATE '${startIso}') AS full_date\n` +
        `  FROM TABLE(GENERATOR(ROWCOUNT => ${totalDays}))\n` +
        `)`
      );
    case 'databricks':
      return (
        `${cteName} AS (\n` +
        `  SELECT EXPLODE(SEQUENCE(DATE '${startIso}', DATE '${endIso}', INTERVAL 1 DAY)) AS full_date\n` +
        `)`
      );
    case 'bigquery':
      return (
        `${cteName} AS (\n` +
        `  SELECT full_date\n` +
        `  FROM UNNEST(GENERATE_DATE_ARRAY(DATE '${startIso}', DATE '${endIso}', INTERVAL 1 DAY)) AS full_date\n` +
        `)`
      );
    case 'postgres':
      return (
        `${cteName} AS (\n` +
        `  SELECT gs::DATE AS full_date\n` +
        `  FROM generate_series(DATE '${startIso}', DATE '${endIso}', INTERVAL '1 day') AS gs\n` +
        `)`
      );
    case 'duckdb':
      return (
        `${cteName} AS (\n` +
        `  SELECT CAST(gs AS DATE) AS full_date\n` +
        `  FROM generate_series(DATE '${startIso}', DATE '${endIso}', INTERVAL 1 DAY) AS t(gs)\n` +
        `)`
      );
  }
}

function sqlBaseFields(dialect: SqlDialect): {
  year: string;
  quarter: string;
  month: string;
  day: string;
  doy: string;
  isoDow: string;
  usDow: string;
  isoWeekYear: string;
  isoWeek: string;
  jan1UsDow0: string;
} {
  switch (dialect) {
    case 'snowflake':
      return {
        year: 'YEAR(full_date)',
        quarter: 'QUARTER(full_date)',
        month: 'MONTH(full_date)',
        day: 'DAY(full_date)',
        doy: 'DAYOFYEAR(full_date)',
        isoDow: 'DAYOFWEEKISO(full_date)',
        usDow: '(DAYOFWEEKISO(full_date) % 7) + 1',
        isoWeekYear: 'YEAROFWEEKISO(full_date)',
        isoWeek: 'WEEKISO(full_date)',
        jan1UsDow0: '(DAYOFWEEKISO(DATE_TRUNC(\'year\', full_date)) % 7)',
      };
    case 'databricks':
      return {
        year: 'YEAR(full_date)',
        quarter: 'QUARTER(full_date)',
        month: 'MONTH(full_date)',
        day: 'DAY(full_date)',
        doy: 'DAYOFYEAR(full_date)',
        isoDow: 'WEEKDAY(full_date) + 1',
        usDow: 'DAYOFWEEK(full_date)',
        isoWeekYear: 'YEAR(DATE_ADD(full_date, 3 - WEEKDAY(full_date)))',
        isoWeek: 'WEEKOFYEAR(full_date)',
        jan1UsDow0: '(DAYOFWEEK(TRUNC(full_date, \'YEAR\')) - 1)',
      };
    case 'bigquery':
      return {
        year: 'EXTRACT(YEAR FROM full_date)',
        quarter: 'EXTRACT(QUARTER FROM full_date)',
        month: 'EXTRACT(MONTH FROM full_date)',
        day: 'EXTRACT(DAY FROM full_date)',
        doy: 'EXTRACT(DAYOFYEAR FROM full_date)',
        isoDow: 'MOD(EXTRACT(DAYOFWEEK FROM full_date) + 5, 7) + 1',
        usDow: 'EXTRACT(DAYOFWEEK FROM full_date)',
        isoWeekYear: 'EXTRACT(ISOYEAR FROM full_date)',
        isoWeek: 'EXTRACT(ISOWEEK FROM full_date)',
        jan1UsDow0: '(EXTRACT(DAYOFWEEK FROM DATE_TRUNC(full_date, YEAR)) - 1)',
      };
    case 'postgres':
      return {
        year: 'CAST(EXTRACT(YEAR FROM full_date) AS INTEGER)',
        quarter: 'CAST(EXTRACT(QUARTER FROM full_date) AS INTEGER)',
        month: 'CAST(EXTRACT(MONTH FROM full_date) AS INTEGER)',
        day: 'CAST(EXTRACT(DAY FROM full_date) AS INTEGER)',
        doy: 'CAST(EXTRACT(DOY FROM full_date) AS INTEGER)',
        isoDow: 'CAST(EXTRACT(ISODOW FROM full_date) AS INTEGER)',
        usDow: 'CAST(EXTRACT(DOW FROM full_date) AS INTEGER) + 1',
        isoWeekYear: 'CAST(EXTRACT(ISOYEAR FROM full_date) AS INTEGER)',
        isoWeek: 'CAST(EXTRACT(WEEK FROM full_date) AS INTEGER)',
        jan1UsDow0: "CAST(EXTRACT(DOW FROM DATE_TRUNC('year', full_date)) AS INTEGER)",
      };
    case 'duckdb':
      return {
        year: 'CAST(EXTRACT(YEAR FROM full_date) AS INTEGER)',
        quarter: 'CAST(EXTRACT(QUARTER FROM full_date) AS INTEGER)',
        month: 'CAST(EXTRACT(MONTH FROM full_date) AS INTEGER)',
        day: 'CAST(EXTRACT(DAY FROM full_date) AS INTEGER)',
        doy: 'CAST(EXTRACT(DOY FROM full_date) AS INTEGER)',
        isoDow: 'CAST(EXTRACT(ISODOW FROM full_date) AS INTEGER)',
        usDow: 'CAST(EXTRACT(DOW FROM full_date) AS INTEGER) + 1',
        isoWeekYear: 'CAST(EXTRACT(ISOYEAR FROM full_date) AS INTEGER)',
        isoWeek: 'CAST(EXTRACT(WEEK FROM full_date) AS INTEGER)',
        jan1UsDow0: "CAST(EXTRACT(DOW FROM DATE_TRUNC('year', full_date)) AS INTEGER)",
      };
  }
}

function sqlFloorDiv(dialect: SqlDialect, expr: string, divisor: number): string {
  const intType = dialect === 'bigquery' ? 'INT64' : 'INTEGER';
  return `CAST(FLOOR((${expr}) / ${divisor}.0) AS ${intType})`;
}

function sqlFiscalMonthCase(mode: '4-5-4' | '4-4-5' | '5-4-4', weekExpr: string): string {
  const base = RETAIL_PATTERNS[mode];
  const branches: string[] = [];
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    sum += base[i]!;
    branches.push(`      WHEN ${weekExpr} <= ${sum} THEN ${i + 1}`);
  }
  branches.push('      ELSE 12');
  return `CASE\n${branches.join('\n')}\n    END`;
}

export function generateSql(
  options: DimDateOptions,
  startIso: string,
  endIso: string,
  totalDays: number,
  tableName: string,
  spans: readonly FiscalYearSpan[],
): string {
  const d = options.dialect;
  const cols = activeColumns(options);
  const f = sqlBaseFields(d);
  const intType = d === 'bigquery' ? 'INT64' : 'INTEGER';

  const quotedTable = quoteTableName(d, tableName);

  const ddlCols = cols
    .map((c) => {
      const pk = c.name === 'full_date' && d !== 'bigquery' && d !== 'databricks' ? ' PRIMARY KEY' : '';
      return `  ${c.name} ${sqlType(d, c.type)} NOT NULL${pk}`;
    })
    .join(',\n');

  const createHeader = options.replaceExisting
    ? d === 'postgres'
      ? `-- WARNING: Replaces any existing ${quotedTable} table and discards its current data.\nDROP TABLE IF EXISTS ${quotedTable};\nCREATE TABLE ${quotedTable} (\n${ddlCols}\n);`
      : `-- WARNING: Replaces any existing ${quotedTable} table and discards its current data.\nCREATE OR REPLACE TABLE ${quotedTable} (\n${ddlCols}\n);`
    : `CREATE TABLE ${quotedTable} (\n${ddlCols}\n);`;

  // Ensure generated CTE names never collide case-insensitively with the destination table name,
  // otherwise WHERE NOT EXISTS (SELECT 1 FROM <table>) would read the CTE instead of the target table.
  const blockedCteNames = new Set(tableName.toLowerCase().split('.'));
  const spineCte = pickCteName('date_spine', blockedCteNames);
  blockedCteNames.add(spineCte.toLowerCase());
  const fiscalCte = pickCteName('fiscal_years', blockedCteNames);
  blockedCteNames.add(fiscalCte.toLowerCase());
  const enrichedCte = pickCteName('enriched', blockedCteNames);
  blockedCteNames.add(enrichedCte.toLowerCase());
  const withFiscalCte = pickCteName('with_fiscal', blockedCteNames);

  const ctes: string[] = [sqlDateSpine(d, spineCte, startIso, endIso, totalDays)];

  if (options.fiscalMode !== 'none' && spans.length > 0) {
    const unionRows = spans
      .map((s) => {
        const startStr = epochDayToIso(s.startEpoch);
        const endStr = epochDayToIso(s.endEpoch);
        const note = s.is53WeekYear ? ' -- 53-week year' : '';
        return `  SELECT ${s.fiscalYear} AS fiscal_year, ${s.startCalendarYear} AS fy_start_cal_year, DATE '${startStr}' AS fy_start_date, DATE '${endStr}' AS fy_end_date, ${s.is53WeekYear ? 'TRUE' : 'FALSE'} AS is_53_week_year${note}`;
      })
      .join('\n  UNION ALL\n');
    ctes.push(`${fiscalCte} AS (\n${unionRows}\n)`);
  }

  const baseSelect: string[] = ['  ds.full_date'];
  if (options.columns.dateKey || options.columns.calendar || options.columns.usWeek || options.fiscalMode === 'calendar') {
    baseSelect.push(`  ${f.year} AS cal_year`);
    baseSelect.push(`  ${f.month} AS cal_month`);
    baseSelect.push(`  ${f.day} AS cal_day`);
  }
  if (options.columns.calendar) {
    baseSelect.push(`  ${f.quarter} AS cal_quarter`);
  }
  if (options.columns.calendar || options.columns.usWeek) {
    baseSelect.push(`  ${f.doy} AS cal_doy`);
  }
  if (options.columns.dayOfWeek || options.columns.weekend) {
    baseSelect.push(`  ${f.isoDow} AS iso_dow`);
    baseSelect.push(`  ${f.usDow} AS us_dow`);
  }
  if (options.columns.isoWeek) {
    baseSelect.push(`  ${f.isoWeekYear} AS iso_week_year`);
    baseSelect.push(`  ${f.isoWeek} AS iso_week`);
  }
  if (options.columns.usWeek) {
    baseSelect.push(`  ${f.jan1UsDow0} AS jan1_us_dow0`);
  }
  if (options.fiscalMode !== 'none' && spans.length > 0) {
    baseSelect.push(
      '  fy.fiscal_year',
      '  fy.fy_start_cal_year',
      '  fy.is_53_week_year',
      `  ${sqlDateDiff(d, 'ds.full_date', 'fy.fy_start_date')} AS fy_day_offset`,
    );
  }

  const joinClause =
    options.fiscalMode !== 'none' && spans.length > 0
      ? `\n  JOIN ${fiscalCte} AS fy ON ds.full_date BETWEEN fy.fy_start_date AND fy.fy_end_date`
      : '';

  ctes.push(`${enrichedCte} AS (\nSELECT\n${baseSelect.join(',\n')}\nFROM ${spineCte} AS ds${joinClause}\n)`);

  // Compute fiscal_month and fiscal_week once in a second lightweight CTE if fiscal columns are active.
  let finalFrom = enrichedCte;
  if (options.fiscalMode !== 'none' && spans.length > 0) {
    const fiscalWeekExpr = `${sqlFloorDiv(d, 'fy_day_offset', 7)} + 1`;
    let fiscalMonthExpr: string;
    if (options.fiscalMode === 'calendar') {
      const mDiff = `(cal_year - fy_start_cal_year) * 12 + (cal_month - ${options.fiscalStartMonth}) - CASE WHEN cal_day < ${options.fiscalStartDay} THEN 1 ELSE 0 END + 1`;
      fiscalMonthExpr = `CAST(${mDiff} AS ${intType})`;
    } else {
      fiscalMonthExpr = sqlFiscalMonthCase(options.fiscalMode, `${sqlFloorDiv(d, 'fy_day_offset', 7)} + 1`);
    }
    ctes.push(
      `${withFiscalCte} AS (\n  SELECT\n    e.*,\n    ${fiscalWeekExpr} AS fiscal_week,\n    ${fiscalMonthExpr} AS fiscal_month\n  FROM ${enrichedCte} AS e\n)`,
    );
    finalFrom = withFiscalCte;
  }

  const finalCols: string[] = [];
  for (const c of cols) {
    switch (c.name) {
      case 'date_key':
        finalCols.push('  cal_year * 10000 + cal_month * 100 + cal_day AS date_key');
        break;
      case 'full_date':
        finalCols.push('  full_date');
        break;
      case 'calendar_year':
        finalCols.push('  cal_year AS calendar_year');
        break;
      case 'calendar_quarter':
        finalCols.push('  cal_quarter AS calendar_quarter');
        break;
      case 'calendar_month':
        finalCols.push('  cal_month AS calendar_month');
        break;
      case 'month_name':
        finalCols.push(`  ${sqlMonthName('cal_month')} AS month_name`);
        break;
      case 'day_of_month':
        finalCols.push('  cal_day AS day_of_month');
        break;
      case 'day_of_year':
        finalCols.push('  cal_doy AS day_of_year');
        break;
      case 'day_of_week_iso':
        finalCols.push('  iso_dow AS day_of_week_iso');
        break;
      case 'day_of_week_us':
        finalCols.push('  us_dow AS day_of_week_us');
        break;
      case 'day_name':
        finalCols.push(`  ${sqlDayName('us_dow')} AS day_name`);
        break;
      case 'is_weekend':
        finalCols.push('  (iso_dow IN (6, 7)) AS is_weekend');
        break;
      case 'iso_week_year':
        finalCols.push('  iso_week_year');
        break;
      case 'iso_week':
        finalCols.push('  iso_week');
        break;
      case 'us_week':
        finalCols.push(`  ${sqlFloorDiv(d, 'cal_doy - 1 + jan1_us_dow0', 7)} + 1 AS us_week`);
        break;
      case 'fiscal_year':
        finalCols.push('  fiscal_year');
        break;
      case 'fiscal_quarter':
        finalCols.push(`  ${sqlFloorDiv(d, 'fiscal_month - 1', 3)} + 1 AS fiscal_quarter`);
        break;
      case 'fiscal_month':
        finalCols.push('  fiscal_month');
        break;
      case 'fiscal_week':
        finalCols.push('  fiscal_week');
        break;
      case 'fiscal_day_of_year':
        finalCols.push('  fy_day_offset + 1 AS fiscal_day_of_year');
        break;
      case 'is_53_week_year':
        finalCols.push('  is_53_week_year');
        break;
    }
  }

  const labelDesc =
    options.fiscalStartMonth === 1 && options.fiscalStartDay === 1
      ? 'nominal anchor year'
      : `nominal ${options.fiscalYearLabel}`;

  const headerComment = [
    `-- ${DIALECT_LABELS[d]} dim_date (${startIso} to ${endIso}, ${totalDays.toLocaleString('en-US')} days)`,
    options.fiscalMode === 'none'
      ? '-- Calendar year only (ISO 8601 week = Mon start, US week = Sun start with Jan 1 in week 1)'
      : options.fiscalMode === 'calendar'
        ? `-- Fiscal calendar: calendar months starting ${MONTH_NAMES[options.fiscalStartMonth - 1]} ${options.fiscalStartDay} (${labelDesc})`
        : `-- Fiscal calendar: ${options.fiscalMode} retail, anchor ${MONTH_NAMES[options.fiscalStartMonth - 1]} ${options.fiscalStartDay}, ${options.weekStart === 0 ? 'Sun–Sat' : 'Mon–Sun'} weeks, 53-week rule: ${options.rule53} (${labelDesc})`,
  ].join('\n');

  const insertGuard = options.replaceExisting ? '' : `\nWHERE NOT EXISTS (SELECT 1 FROM ${quotedTable})`;
  const insertBody = `WITH\n${ctes.join(',\n')}\nSELECT\n${finalCols.join(',\n')}\nFROM ${finalFrom}${insertGuard}\nORDER BY full_date;`;

  return `${headerComment}\n${createHeader}\n\nINSERT INTO ${quotedTable}\n${insertBody}\n`;
}

export function generateDimDate(options: DimDateOptions): ToolResult<DimDateOutput> {
  const checked = validateOptions(options);
  if (!checked.ok) {
    return { ok: false, diagnostics: checked.diagnostics };
  }
  const { startEpoch, endEpoch, tableName } = checked;
  const totalDays = endEpoch - startEpoch + 1;
  const startIso = epochDayToIso(startEpoch);
  const endIso = epochDayToIso(endEpoch);
  const cols = activeColumns(options);
  const spans = buildFiscalYearSpans(startEpoch, endEpoch, options);

  // Count Feb 29 occurrences in range.
  let leapDaysInRange = 0;
  const firstYear = fromEpochDay(startEpoch).year;
  const lastYear = fromEpochDay(endEpoch).year;
  for (let y = firstYear; y <= lastYear; y++) {
    if (isLeapYear(y)) {
      const feb29 = toEpochDay(y, 2, 29);
      if (feb29 >= startEpoch && feb29 <= endEpoch) leapDaysInRange++;
    }
  }

  // Build preview rows (first PREVIEW_LIMIT days).
  const previewRows: DimDateRow[] = [];
  let spanIdx = 0;
  const previewEnd = Math.min(endEpoch, startEpoch + PREVIEW_LIMIT - 1);
  for (let d = startEpoch; d <= previewEnd; d++) {
    let span: FiscalYearSpan | null = null;
    if (spans.length > 0) {
      while (spanIdx < spans.length - 1 && d > spans[spanIdx]!.endEpoch) spanIdx++;
      span = spans[spanIdx]!;
    }
    previewRows.push(buildRow(d, options, span));
  }

  const fiscalYears: FiscalYearSummary[] = spans.map((s) => ({
    fiscalYear: s.fiscalYear,
    startDate: epochDayToIso(s.startEpoch),
    endDate: epochDayToIso(s.endEpoch),
    days: s.days,
    weeks: s.weeks,
    is53WeekYear: s.is53WeekYear,
    periodWeeks: s.periodWeeks,
  }));

  const fiftyThreeWeekYears = fiscalYears.filter((fy) => fy.is53WeekYear).map((fy) => fy.fiscalYear);
  const sql = generateSql(options, startIso, endIso, totalDays, tableName, spans);

  const diagnostics: Diagnostic[] = [];
  if (options.replaceExisting) {
    diagnostics.push({
      level: 'warning',
      code: 'REPLACE_EXISTING_TABLE',
      message: `Generated SQL will replace any existing ${quoteTableName(options.dialect, tableName)} table and discard its current data.`,
    });
  }
  if (fiftyThreeWeekYears.length > 0) {
    diagnostics.push({
      level: 'info',
      code: 'FIFTY_THREE_WEEK_YEARS',
      message: `${fiftyThreeWeekYears.length === 1 ? 'One 53-week fiscal year falls' : `${fiftyThreeWeekYears.length} 53-week fiscal years fall`} in this range: ${fiftyThreeWeekYears.map((y) => `FY${y}`).join(', ')}. Period 12 (Q4) carries the extra week.`,
    });
  }

  return {
    ok: true,
    output: {
      startDate: startIso,
      endDate: endIso,
      totalDays,
      leapDaysInRange,
      columns: cols,
      previewRows,
      fiscalYears,
      fiftyThreeWeekYears,
      sql,
      dialect: options.dialect,
    },
    diagnostics,
  };
}
