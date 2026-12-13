import type { Diagnostic, ToolResult } from '@dataopskit/core';

/**
 * SQL-12 date format string translator. Pure TypeScript, no DOM and no clock: every example is
 * rendered for the fixed SAMPLE instant below, so results and tests are deterministic.
 *
 * A pattern is read into tokens. Each field token maps to a dialect-neutral Field. A target dialect
 * then emits code for each Field, or says it has no equivalent. Every translation is checked twice:
 * the sample is rendered with the source and the target semantics (a difference is reported), and
 * the emitted pattern is read back with the target tokenizer (a different reading is reported).
 */

export const MAX_INPUT_BYTES = 2048;

export type Dialect =
  | 'snowflake'
  | 'spark'
  | 'java'
  | 'python'
  | 'bigquery'
  | 'postgresql';
export type TargetDialect = Dialect | 'iso8601';

export const DIALECTS: readonly Dialect[] = [
  'snowflake',
  'spark',
  'java',
  'python',
  'bigquery',
  'postgresql',
];
export const TARGETS: readonly TargetDialect[] = [...DIALECTS, 'iso8601'];

export const DIALECT_LABELS: Record<TargetDialect, string> = {
  snowflake: 'Snowflake',
  spark: 'Spark / Databricks',
  java: 'Java DateTimeFormatter',
  python: 'Python strftime',
  bigquery: 'BigQuery',
  postgresql: 'PostgreSQL to_char',
  iso8601: 'ISO 8601 notation',
};

/** Fractional-second digits each dialect's timestamp type holds; extra digits print as 0. */
const PRECISION: Record<TargetDialect, number> = {
  snowflake: 9,
  spark: 6,
  java: 9,
  python: 6,
  bigquery: 6,
  postgresql: 6,
  iso8601: 9,
};

export interface TranslateInput {
  pattern: string;
}
export interface TranslateOptions {
  /** A dialect whose format string is pasted, or 'example' for a pasted date (#150). */
  from: Source;
}

type Case = 'upper' | 'title' | 'lower';

/** A dialect-neutral date or time field. Two fields are equivalent only if their keys match. */
export type Field =
  | {
      k: 'year';
      w: 4 | 3 | 2 | 1 | 'min' | 'comma' | '2min';
      basis: 'cal' | 'iso' | 'loc';
    }
  | { k: 'century' }
  | { k: 'month'; w: 2 | 1 }
  | { k: 'monthName'; full: boolean; c: Case; pad: boolean }
  | { k: 'quarter' }
  | { k: 'day'; w: 2 | 1 | 'space' }
  | { k: 'doy'; w: 3 | 'min'; basis: 'cal' | 'iso' }
  | { k: 'week'; basis: 'iso' | 'sun' | 'mon' | 'loc' | 'jan1'; w: 2 | 1 }
  | { k: 'weekdayName'; full: boolean; c: Case; pad: boolean }
  | { k: 'weekdayNum'; basis: 'iso' | 'sun0' | 'sun1' | 'loc' }
  | { k: 'hour'; clock: '24' | '12' | '1-24' | '0-11'; w: 2 | 1 | 'space' }
  | { k: 'minute'; w: 2 | 1 }
  | { k: 'second'; w: 2 | 1 }
  | { k: 'fraction'; n: number }
  /** short: one letter, A or P (Snowflake's A and P elements). */
  | { k: 'ampm'; c: 'upper' | 'lower'; dots: boolean; short?: boolean }
  | {
      k: 'offset';
      style: 'colon' | 'nocolon' | 'hour' | 'minute' | 'hourMin' | 'hourMinColon';
      z: boolean;
    }
  | { k: 'gmt'; full: boolean }
  | { k: 'zone'; style: 'abbr' | 'name' | 'id'; c: Case }
  | { k: 'era' }
  | { k: 'epoch' }
  | { k: 'ordinal'; c: 'upper' | 'lower' }
  | { k: 'other'; id: string; meaning: string; sample: string };

export function fieldKey(f: Field): string {
  const o = f as unknown as Record<string, unknown>;
  return Object.keys(o)
    .filter((k) => k !== 'meaning' && k !== 'sample')
    .sort()
    .map((k) => `${k}=${String(o[k])}`)
    .join(';');
}

/** A moment to render fields for: the fixed SAMPLE, or a date read from an example (#150). */
export interface Instant {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Fraction of a second, 9 digits. */
  nanos: string;
  offsetMinutes: number;
  zoneAbbr: string;
  zoneName: string;
  zoneId: string;
  dayOfYear: number;
  isoYear: number;
  isoWeek: number;
  isoWeekday: number;
  weekSunday: number;
  weekMonday: number;
  weekLocale: number;
  weekJan1: number;
  weekOfMonthLocale: number;
  weekOfMonth: number;
}

// ---------------------------------------------------------------------------------------------
// The fixed sample instant: Thursday 2024-03-07 15:04:05.123456789 at -05:00 (America/New_York,
// EST; DST starts 2024-03-10). Derived values are fixed here and cross-checked in the tests.
// ---------------------------------------------------------------------------------------------
export const SAMPLE = {
  year: 2024,
  month: 3,
  day: 7,
  hour: 15,
  minute: 4,
  second: 5,
  nanos: '123456789',
  offsetMinutes: -300,
  zoneAbbr: 'EST',
  zoneName: 'Eastern Standard Time',
  zoneId: 'America/New_York',
  dayOfYear: 67,
  isoYear: 2024,
  isoWeek: 10,
  isoWeekday: 4,
  weekSunday: 9, // %U: weeks start Sunday, days before the first Sunday are week 0
  weekMonday: 10, // %W: weeks start Monday, days before the first Monday are week 0
  weekLocale: 10, // Java w in en-US: Sunday start, week 1 contains 1 January
  weekJan1: 10, // PostgreSQL WW: week 1 starts on 1 January
  weekOfMonthLocale: 2, // Java W in en-US
  weekOfMonth: 1, // PostgreSQL W: week 1 starts on the 1st
} as const;
export const SAMPLE_LABEL =
  'Thursday 7 March 2024, 15:04:05.123456789 at UTC−05:00 (America/New_York, EST)';

const EPOCH_DAYS = Math.floor(
  Date.UTC(SAMPLE.year, SAMPLE.month - 1, SAMPLE.day) / 86_400_000,
);
const JULIAN_DAY = EPOCH_DAYS + 2_440_588;
const SECONDS_OF_DAY = SAMPLE.hour * 3600 + SAMPLE.minute * 60 + SAMPLE.second;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const pad = (n: number, w: number) => String(n).padStart(w, '0');
const cased = (s: string, c: Case) =>
  c === 'upper' ? s.toUpperCase() : c === 'lower' ? s.toLowerCase() : s;

const DAY_MS = 86_400_000;
/** Days since 1970-01-01 for a proleptic Gregorian date. Date.UTC would map years 0–99 to 1900s. */
function utcDays(year: number, month: number, day: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return Math.round(d.getTime() / DAY_MS);
}
const yearOfDays = (days: number) => new Date(days * DAY_MS).getUTCFullYear();
/** Sunday = 0 … Saturday = 6; 1970-01-01 was a Thursday. */
const weekdaySun0 = (days: number) => (((days + 4) % 7) + 7) % 7;
export function daysInMonth(year: number, month: number): number {
  return utcDays(year, month + 1, 1) - utcDays(year, month, 1);
}

/** Builds an Instant, with every derived week and day number, from its calendar parts. */
export function makeInstant(p: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  nanos: string;
  offsetMinutes: number;
}): Instant {
  const days = utcDays(p.year, p.month, p.day);
  const wd = weekdaySun0(days);
  const isoWeekday = wd || 7;
  const jan1 = utcDays(p.year, 1, 1);
  const dayOfYear = days - jan1 + 1;
  const thursday = days + (4 - isoWeekday);
  const isoYear = yearOfDays(thursday);
  const isoWeek = Math.floor((thursday - utcDays(isoYear, 1, 1)) / 7) + 1;
  // Java w in en-US: weeks start on Sunday and week 1 is the week that holds 1 January.
  const weekStart = days - wd;
  const weekLocale = yearOfDays(weekStart + 6) > p.year ? 1 : Math.floor((dayOfYear - 1 + weekdaySun0(jan1)) / 7) + 1;
  return {
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour,
    minute: p.minute,
    second: p.second,
    nanos: p.nanos,
    offsetMinutes: p.offsetMinutes,
    zoneAbbr: SAMPLE.zoneAbbr,
    zoneName: SAMPLE.zoneName,
    zoneId: SAMPLE.zoneId,
    dayOfYear,
    isoYear,
    isoWeek,
    isoWeekday,
    weekSunday: Math.floor((dayOfYear - 1 + 7 - wd) / 7),
    weekMonday: Math.floor((dayOfYear - 1 + 7 - (isoWeekday - 1)) / 7),
    weekLocale,
    weekJan1: Math.floor((dayOfYear - 1) / 7) + 1,
    weekOfMonthLocale: Math.floor((p.day - 1 + weekdaySun0(utcDays(p.year, p.month, 1))) / 7) + 1,
    weekOfMonth: Math.floor((p.day - 1) / 7) + 1,
  };
}

function epochSeconds(at: Instant): number {
  return utcDays(at.year, at.month, at.day) * 86_400 + at.hour * 3600 + at.minute * 60 + at.second - at.offsetMinutes * 60;
}

function offsetParts(at: Instant) {
  const m: number = at.offsetMinutes;
  const sign = m < 0 ? '-' : '+';
  const a = Math.abs(m);
  return { sign, hh: pad(Math.floor(a / 60), 2), mm: pad(a % 60, 2), zero: m === 0, h: Math.floor(a / 60), mins: a % 60 };
}

/**
 * Render one field for an instant, by default the fixed sample. `precision` is the dialect's
 * fractional-second precision.
 */
export function renderField(f: Field, precision = 9, at: Instant = SAMPLE): string {
  const s = at;
  switch (f.k) {
    case 'year': {
      const y = f.basis === 'cal' ? s.year : s.isoYear;
      if (f.w === 'min') return String(y);
      if (f.w === 'comma') return `${Math.floor(y / 1000)},${pad(y % 1000, 3)}`;
      if (f.w === '2min') return String(y % 100);
      return pad(y, 4).slice(4 - f.w);
    }
    case 'century':
      return pad(Math.floor(s.year / 100), 2);
    case 'month':
      return f.w === 2 ? pad(s.month, 2) : String(s.month);
    case 'monthName': {
      const name = MONTHS[s.month - 1]!;
      const text = cased(f.full ? name : name.slice(0, 3), f.c);
      return f.full && f.pad ? text.padEnd(9, ' ') : text;
    }
    case 'quarter':
      return String(Math.ceil(s.month / 3));
    case 'day':
      return f.w === 2 ? pad(s.day, 2) : f.w === 1 ? String(s.day) : String(s.day).padStart(2, ' ');
    case 'doy': {
      const d = f.basis === 'cal' ? s.dayOfYear : (s.isoWeek - 1) * 7 + s.isoWeekday;
      return f.w === 3 ? pad(d, 3) : String(d);
    }
    case 'week': {
      const v = { iso: s.isoWeek, sun: s.weekSunday, mon: s.weekMonday, loc: s.weekLocale, jan1: s.weekJan1 }[f.basis];
      return f.w === 2 ? pad(v, 2) : String(v);
    }
    case 'weekdayName': {
      const name = WEEKDAYS[s.isoWeekday - 1]!;
      const text = cased(f.full ? name : name.slice(0, 3), f.c);
      return f.full && f.pad ? text.padEnd(9, ' ') : text;
    }
    case 'weekdayNum': {
      const iso = s.isoWeekday;
      return String(f.basis === 'iso' ? iso : f.basis === 'sun0' ? iso % 7 : (iso % 7) + 1);
    }
    case 'hour': {
      const h = s.hour;
      const v = f.clock === '24' ? h : f.clock === '12' ? h % 12 || 12 : f.clock === '1-24' ? h || 24 : h % 12;
      return f.w === 2 ? pad(v, 2) : f.w === 1 ? String(v) : String(v).padStart(2, ' ');
    }
    case 'minute':
      return f.w === 2 ? pad(s.minute, 2) : String(s.minute);
    case 'second':
      return f.w === 2 ? pad(s.second, 2) : String(s.second);
    case 'fraction':
      return s.nanos.slice(0, Math.min(f.n, precision)).padEnd(f.n, '0');
    case 'ampm': {
      const t = s.hour < 12 ? 'AM' : 'PM';
      const d = f.short ? t[0]! : f.dots ? `${t[0]}.${t[1]}.` : t;
      return f.c === 'lower' ? d.toLowerCase() : d;
    }
    case 'offset': {
      const o = offsetParts(s);
      if (f.z && o.zero && f.style !== 'minute') return 'Z';
      switch (f.style) {
        case 'colon':
          return `${o.sign}${o.hh}:${o.mm}`;
        case 'nocolon':
          return `${o.sign}${o.hh}${o.mm}`;
        case 'hour':
          return `${o.sign}${o.hh}`;
        case 'minute':
          return o.mm;
        case 'hourMin':
          return o.mins ? `${o.sign}${o.hh}${o.mm}` : `${o.sign}${o.hh}`;
        case 'hourMinColon':
          return o.mins ? `${o.sign}${o.hh}:${o.mm}` : `${o.sign}${o.hh}`;
      }
      return '';
    }
    case 'gmt': {
      const o = offsetParts(s);
      if (o.zero) return 'GMT';
      return f.full ? `GMT${o.sign}${o.hh}:${o.mm}` : `GMT${o.sign}${o.h}${o.mins ? ':' + o.mm : ''}`;
    }
    case 'zone':
      return f.style === 'abbr' ? cased(s.zoneAbbr, f.c) : f.style === 'name' ? s.zoneName : s.zoneId;
    case 'era':
      return 'AD';
    case 'epoch':
      return String(epochSeconds(s));
    case 'ordinal':
      return 'TH'; // replaced by renderSequence, which knows the preceding number
    case 'other':
      return f.sample;
  }
}

function ordinalSuffix(n: number): string {
  const t = n % 100;
  if (t >= 11 && t <= 13) return 'th';
  return ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
}

export function describeField(f: Field): string {
  const widths: Record<string, string> = { '2': '2 digits', '1': 'no leading zero', space: 'space-padded to 2' };
  switch (f.k) {
    case 'year': {
      const what = f.basis === 'cal' ? 'Year' : f.basis === 'iso' ? 'ISO 8601 week-numbering year' : 'Week-based year (locale week rules)';
      const w = { 4: '4 digits', 3: 'last 3 digits', 2: 'last 2 digits', 1: 'last digit', min: 'no zero padding', comma: 'with a thousands comma', '2min': 'last 2 digits, no leading zero' }[f.w];
      return `${what}, ${w}`;
    }
    case 'century':
      return 'Century (year ÷ 100), 2 digits';
    case 'month':
      return `Month number, ${widths[String(f.w)]}`;
    case 'monthName':
      return `Month name, ${f.full ? 'full' : 'abbreviated'}${f.c === 'upper' ? ', upper case' : f.c === 'lower' ? ', lower case' : ''}${f.full && f.pad ? ', blank-padded to 9' : ''}`;
    case 'quarter':
      return 'Quarter, 1–4';
    case 'day':
      return `Day of month, ${widths[String(f.w)]}`;
    case 'doy':
      return `${f.basis === 'iso' ? 'Day of ISO week-numbering year' : 'Day of year'}, ${f.w === 3 ? '3 digits' : 'no leading zeros'}`;
    case 'week':
      return {
        iso: 'ISO 8601 week of year (01–53, weeks start Monday)',
        sun: 'Week of year, weeks start Sunday (days before the first Sunday are week 00)',
        mon: 'Week of year, weeks start Monday (days before the first Monday are week 00)',
        loc: 'Week of week-based year (locale week rules)',
        jan1: 'Week of year, week 1 starts on 1 January',
      }[f.basis] + (f.w === 1 ? ', no leading zero' : '');
    case 'weekdayName':
      return `Weekday name, ${f.full ? 'full' : 'abbreviated'}${f.c === 'upper' ? ', upper case' : f.c === 'lower' ? ', lower case' : ''}${f.full && f.pad ? ', blank-padded to 9' : ''}`;
    case 'weekdayNum':
      return {
        iso: 'Weekday number, Monday = 1 … Sunday = 7',
        sun0: 'Weekday number, Sunday = 0 … Saturday = 6',
        sun1: 'Weekday number, Sunday = 1 … Saturday = 7',
        loc: 'Localized weekday number (Sunday = 1 in en-US)',
      }[f.basis];
    case 'hour':
      return `${{ '24': 'Hour 00–23', '12': 'Hour 01–12 (12-hour clock)', '1-24': 'Hour 1–24', '0-11': 'Hour 0–11 (12-hour clock)' }[f.clock]}, ${widths[String(f.w)]}`;
    case 'minute':
      return `Minute, ${widths[String(f.w)]}`;
    case 'second':
      return `Second, ${widths[String(f.w)]}`;
    case 'fraction':
      return `Fraction of a second, ${f.n} digit${f.n === 1 ? '' : 's'}`;
    case 'ampm':
      if (f.short) return 'AM/PM marker, one letter (A or P)';
      return `AM/PM marker${f.c === 'lower' ? ', lower case' : ''}${f.dots ? ', with periods' : ''}`;
    case 'offset': {
      const st = {
        colon: 'UTC offset ±HH:MM',
        nocolon: 'UTC offset ±HHMM',
        hour: 'UTC offset hours ±HH',
        minute: 'UTC offset minutes MM',
        hourMin: 'UTC offset ±HH, plus MM when not whole hours',
        hourMinColon: 'UTC offset ±HH, plus :MM when not whole hours',
      }[f.style];
      return st + (f.z ? ', Z for UTC' : '');
    }
    case 'gmt':
      return f.full ? 'Localized offset GMT±HH:MM' : 'Localized offset GMT±H';
    case 'zone':
      return { abbr: `Time zone abbreviation${f.c === 'lower' ? ', lower case' : ''}`, name: 'Time zone full name', id: 'Time zone ID (region)' }[f.style];
    case 'era':
      return 'Era (AD/BC)';
    case 'epoch':
      return 'Seconds since 1970-01-01 00:00:00 UTC';
    case 'ordinal':
      return `Ordinal suffix for the preceding number (${f.c === 'upper' ? 'ST, ND, RD, TH' : 'st, nd, rd, th'})`;
    case 'other':
      return f.meaning;
  }
}

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------

export interface SrcToken {
  raw: string;
  field?: Field;
  literal?: string;
  /** A token the dialect does not define. */
  unknown?: boolean;
  /** Dialect-specific remark shown next to the meaning. */
  note?: string;
  /** Set on every sub-token of a composite such as BigQuery %F. */
  group?: string;
}

interface TokenizeResult {
  tokens: SrcToken[];
  diagnostics: Diagnostic[];
  fatal?: Diagnostic;
}

const diag = (level: Diagnostic['level'], code: string, message: string, path?: string): Diagnostic =>
  path ? { level, code, message, path } : { level, code, message };

const other = (id: string, meaning: string, sample: string): Field => ({ k: 'other', id, meaning, sample });

function pushLiteral(tokens: SrcToken[], ch: string) {
  const last = tokens[tokens.length - 1];
  if (last && last.literal !== undefined && !last.field && !last.unknown && last.raw === last.literal && !last.group && !last.note)
    { last.raw += ch; last.literal += ch; }
  else tokens.push({ raw: ch, literal: ch });
}

// --- Java and Spark --------------------------------------------------------------------------

const SPARK_LETTERS = new Set('GyDMLdQqEFahKkHmsSVzOXxZ'.split(''));
const SPARK_WEEK_LETTERS = new Set('YwWuec'.split(''));
const JAVA_LETTERS = new Set('GuyDMLdQqYwWEecFahKkHmsSAnNVvzOXxZpgB'.split(''));

type Mapped = { field: Field; note?: string } | { error: string };

function mapJava(letter: string, n: number, spark: boolean): Mapped {
  const tooMany = { error: `Too many pattern letters: ${letter.repeat(n)}.` };
  const year = (basis: 'cal' | 'loc'): Mapped =>
    n === 2 ? { field: { k: 'year', w: 2, basis } }
    : n === 4 ? { field: { k: 'year', w: 4, basis } }
    : n < 4 ? { field: { k: 'year', w: 'min', basis }, note: n === 3 ? 'At least 3 digits; same as y for years from 100.' : undefined }
    : n <= (spark ? 6 : 19) ? { field: other(`year${n}`, `Year, zero-padded to ${n} digits`, pad(SAMPLE.year, n)) }
    : tooMany;
  switch (letter) {
    case 'G':
      return n <= 3 ? { field: { k: 'era' } } : n === 4 ? { field: other('era-full', 'Era, full text', 'Anno Domini') } : n === 5 ? { field: other('era-narrow', 'Era, narrow', 'A') } : tooMany;
    case 'u':
      return { ...year('cal'), note: 'Proleptic year (can be zero or negative); same as y for AD years.' } as Mapped;
    case 'y':
      return year('cal');
    case 'Y': {
      const m = year('loc');
      return 'field' in m ? { ...m, note: 'Week-based year: differs from yyyy in the last days of December and the first days of January.' } : m;
    }
    case 'D':
      return n === 1 ? { field: { k: 'doy', w: 'min', basis: 'cal' } }
        : n === 2 ? { field: other('doy2', 'Day of year, at least 2 digits', String(SAMPLE.dayOfYear)), note: 'D is day of year, not day of month.' }
        : n === 3 ? { field: { k: 'doy', w: 3, basis: 'cal' } } : tooMany;
    case 'M':
    case 'L':
      return n === 1 ? { field: { k: 'month', w: 1 } }
        : n === 2 ? { field: { k: 'month', w: 2 } }
        : n === 3 ? { field: { k: 'monthName', full: false, c: 'title', pad: false } }
        : n === 4 ? { field: { k: 'monthName', full: true, c: 'title', pad: false } }
        : n === 5 ? { field: other('month-narrow', 'Month, narrow (first letter)', 'M') } : tooMany;
    case 'd':
      return n === 1 ? { field: { k: 'day', w: 1 } } : n === 2 ? { field: { k: 'day', w: 2 } } : tooMany;
    case 'Q':
    case 'q':
      return n === 1 ? { field: { k: 'quarter' } }
        : n === 2 ? { field: other('quarter2', 'Quarter, 2 digits', '01') }
        : n === 3 ? { field: other('quarter-short', 'Quarter, short text', 'Q1') }
        : n === 4 ? { field: other('quarter-full', 'Quarter, full text', '1st quarter') }
        : n === 5 ? { field: other('quarter-narrow', 'Quarter, narrow', '1') } : tooMany;
    case 'w':
      return n <= 2 ? { field: { k: 'week', basis: 'loc', w: n === 2 ? 2 : 1 } } : tooMany;
    case 'W':
      return n === 1 ? { field: other('week-of-month-loc', 'Week of month (locale week rules)', String(SAMPLE.weekOfMonthLocale)) } : tooMany;
    case 'E':
      return n <= 3 ? { field: { k: 'weekdayName', full: false, c: 'title', pad: false } }
        : n === 4 ? { field: { k: 'weekdayName', full: true, c: 'title', pad: false } }
        : n === 5 ? { field: other('weekday-narrow', 'Weekday, narrow (first letter)', 'T') } : tooMany;
    case 'e':
    case 'c':
      return n === 1 ? { field: { k: 'weekdayNum', basis: 'loc' } }
        : n === 2 && letter === 'e' ? { field: other('weekday-num2', 'Localized weekday number, 2 digits', '05') }
        : n === 3 ? { field: { k: 'weekdayName', full: false, c: 'title', pad: false } }
        : n === 4 ? { field: { k: 'weekdayName', full: true, c: 'title', pad: false } }
        : n === 5 ? { field: other('weekday-narrow', 'Weekday, narrow (first letter)', 'T') } : tooMany;
    case 'F':
      return n === 1 ? { field: other('aligned-dow-in-month', 'Aligned day of week in month (not day of month)', String(((SAMPLE.day - 1) % 7) + 1)) } : tooMany;
    case 'a':
      return n === 1 ? { field: { k: 'ampm', c: 'upper', dots: false } } : tooMany;
    case 'h':
    case 'K':
    case 'k':
    case 'H': {
      const clock = ({ h: '12', K: '0-11', k: '1-24', H: '24' } as const)[letter];
      return n <= 2 ? { field: { k: 'hour', clock, w: n === 2 ? 2 : 1 } } : tooMany;
    }
    case 'm':
      return n <= 2 ? { field: { k: 'minute', w: n === 2 ? 2 : 1 } } : tooMany;
    case 's':
      return n <= 2 ? { field: { k: 'second', w: n === 2 ? 2 : 1 } } : tooMany;
    case 'S':
      return n <= 9 ? { field: { k: 'fraction', n } } : tooMany;
    case 'A':
      return { field: other('milli-of-day', 'Milliseconds of day', String(SECONDS_OF_DAY * 1000 + 123)) };
    case 'n':
      return { field: other('nano-of-second', 'Nanosecond of second, no padding', String(Number(SAMPLE.nanos))) };
    case 'N':
      return { field: other('nano-of-day', 'Nanoseconds of day', `${SECONDS_OF_DAY}${SAMPLE.nanos}`) };
    case 'V':
      return n === 2 ? { field: { k: 'zone', style: 'id', c: 'title' } } : { error: 'Zone ID must be exactly VV.' };
    case 'v':
      return n === 1 ? { field: other('zone-generic-short', 'Generic time zone name, short', 'ET') }
        : n === 4 ? { field: other('zone-generic-full', 'Generic time zone name, full', 'Eastern Time') } : tooMany;
    case 'z':
      return n <= 3 ? { field: { k: 'zone', style: 'abbr', c: 'upper' } } : n === 4 ? { field: { k: 'zone', style: 'name', c: 'title' } } : tooMany;
    case 'O':
      return n === 1 ? { field: { k: 'gmt', full: false } } : n === 4 ? { field: { k: 'gmt', full: true } } : { error: 'Localized offset must be O or OOOO.' };
    case 'X':
    case 'x': {
      const z = letter === 'X';
      return n === 1 ? { field: { k: 'offset', style: 'hourMin', z } }
        : n === 2 ? { field: { k: 'offset', style: 'nocolon', z } }
        : n === 3 ? { field: { k: 'offset', style: 'colon', z } }
        : n === 4 ? { field: other(`offset-${letter}4`, `UTC offset ±HHMM, plus SS when non-zero${z ? ', Z for UTC' : ''}`, '-0500') }
        : n === 5 ? { field: other(`offset-${letter}5`, `UTC offset ±HH:MM, plus :SS when non-zero${z ? ', Z for UTC' : ''}`, '-05:00') } : tooMany;
    }
    case 'Z':
      return n <= 3 ? { field: { k: 'offset', style: 'nocolon', z: false } }
        : n === 4 ? { field: { k: 'gmt', full: true } }
        : n === 5 ? { field: { k: 'offset', style: 'colon', z: true } } : tooMany;
    case 'g':
      return { field: other('modified-julian-day', 'Modified Julian day', String(JULIAN_DAY - 2_400_001)) };
    case 'B':
      return { field: other('day-period', 'Day period', 'in the afternoon') };
  }
  return { error: `Unknown pattern letter ${letter}.` };
}

function tokenizeJava(p: string, spark: boolean): TokenizeResult {
  const tokens: SrcToken[] = [];
  const diagnostics: Diagnostic[] = [];
  const name = spark ? 'Spark' : 'Java';
  let i = 0;
  let optionalWarned = false;
  while (i < p.length) {
    const ch = p[i]!;
    if (ch === "'") {
      if (p[i + 1] === "'") {
        tokens.push({ raw: "''", literal: "'" });
        i += 2;
        continue;
      }
      let j = i + 1;
      let text = '';
      let closed = false;
      while (j < p.length) {
        if (p[j] === "'") {
          if (p[j + 1] === "'") { text += "'"; j += 2; continue; }
          closed = true;
          break;
        }
        text += p[j];
        j++;
      }
      if (!closed)
        return { tokens, diagnostics, fatal: diag('error', 'UNTERMINATED_QUOTE', `The single quote at position ${i + 1} is never closed. ${name} quotes literal text as 'text' and writes a quote as ''.`) };
      tokens.push({ raw: p.slice(i, j + 1), literal: text });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z]/.test(ch)) {
      let j = i;
      while (p[j] === ch) j++;
      const n = j - i;
      const raw = p.slice(i, j);
      if (ch === 'p' && !spark) {
        // Pad modifier: p…p followed by a field pads it with spaces to the number of p's.
        let k = j;
        const next = p[k];
        while (next && p[k] === next) k++;
        const inner = p.slice(j, k);
        const padRaw = raw + inner;
        if (next && n === 2 && inner.length === 1 && 'dHh'.includes(next)) {
          const field: Field = next === 'd' ? { k: 'day', w: 'space' } : { k: 'hour', clock: next === 'H' ? '24' : '12', w: 'space' };
          tokens.push({ raw: padRaw, field });
        } else {
          tokens.push({ raw: padRaw || raw, field: other(`pad-${padRaw}`, 'Pad modifier: pads the next field with spaces', '') , note: 'Only pp before d, H or h is translated.' });
        }
        i = k;
        continue;
      }
      if (spark && SPARK_WEEK_LETTERS.has(ch)) {
        tokens.push({ raw, unknown: true, note: 'Not in Spark’s datetime pattern table: Spark 3 does not support week-based letters (Y, w, W, u, e, c).' });
        diagnostics.push(diag('error', 'SPARK_UNSUPPORTED', `${raw}: week-based letters (Y, w, W, u, e, c) are not in Spark’s datetime pattern table, and Spark 3 fails on them unless spark.sql.legacy.timeParserPolicy is LEGACY. Use yyyy for the calendar year, or weekofyear()/EXTRACT for weeks.`));
        i = j;
        continue;
      }
      if ((spark && !SPARK_LETTERS.has(ch)) || (!spark && !JAVA_LETTERS.has(ch))) {
        tokens.push({ raw, unknown: true });
        diagnostics.push(diag('warning', 'UNKNOWN_TOKEN', `${raw} is not a ${name} pattern letter; ${name} would reject this pattern. Quote literal text: '${raw}'.`));
        i = j;
        continue;
      }
      const m = mapJava(ch, n, spark);
      if ('error' in m) {
        tokens.push({ raw, unknown: true, note: m.error });
        diagnostics.push(diag('warning', 'UNKNOWN_TOKEN', `${raw}: ${m.error}`));
      } else {
        const notes = [m.note];
        if (spark && 'EFqQ'.includes(ch)) notes.push('Formatting only: Spark rejects it in to_timestamp and other parsers.');
        if (spark && ch === 'S' && n > 6) notes.push('Spark timestamps hold microseconds; digits 7–9 print as 0.');
        tokens.push({ raw, field: m.field, note: notes.filter(Boolean).join(' ') || undefined });
      }
      i = j;
      continue;
    }
    if (ch === '[' || ch === ']') {
      tokens.push({ raw: ch, literal: '', note: 'Optional section marker; not translated.' });
      if (!optionalWarned) diagnostics.push(diag('warning', 'OPTIONAL_SECTION', `[ ] optional sections only change parsing. They are dropped from the translation; formatting prints their contents.`));
      optionalWarned = true;
      i++;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '#') {
      tokens.push({ raw: ch, unknown: true, note: 'Reserved character.' });
      diagnostics.push(diag('warning', 'UNKNOWN_TOKEN', `${ch} is reserved in ${name} patterns; quote it as '${ch}'.`));
      i++;
      continue;
    }
    pushLiteral(tokens, ch);
    i++;
  }
  return { tokens, diagnostics };
}

// --- Python strftime and BigQuery ------------------------------------------------------------

type PctSpec = { field?: Field; literal?: string; expand?: string; note?: string; nonPortable?: boolean; other?: [string, string, string] };

const PY: Record<string, PctSpec> = {
  a: { field: { k: 'weekdayName', full: false, c: 'title', pad: false } },
  A: { field: { k: 'weekdayName', full: true, c: 'title', pad: false } },
  w: { field: { k: 'weekdayNum', basis: 'sun0' } },
  d: { field: { k: 'day', w: 2 } },
  b: { field: { k: 'monthName', full: false, c: 'title', pad: false } },
  B: { field: { k: 'monthName', full: true, c: 'title', pad: false } },
  m: { field: { k: 'month', w: 2 } },
  y: { field: { k: 'year', w: 2, basis: 'cal' } },
  Y: { field: { k: 'year', w: 4, basis: 'cal' } },
  H: { field: { k: 'hour', clock: '24', w: 2 } },
  I: { field: { k: 'hour', clock: '12', w: 2 } },
  p: { field: { k: 'ampm', c: 'upper', dots: false }, note: 'Locale-dependent; AM/PM in the C and en_US locales.' },
  M: { field: { k: 'minute', w: 2 } },
  S: { field: { k: 'second', w: 2 } },
  f: { field: { k: 'fraction', n: 6 }, note: 'Always 6 digits (microseconds).' },
  z: { field: { k: 'offset', style: 'nocolon', z: false }, note: 'Empty for a naive datetime.' },
  Z: { field: { k: 'zone', style: 'abbr', c: 'upper' }, note: 'tzname(); empty for a naive datetime.' },
  j: { field: { k: 'doy', w: 3, basis: 'cal' } },
  U: { field: { k: 'week', basis: 'sun', w: 2 } },
  W: { field: { k: 'week', basis: 'mon', w: 2 } },
  c: { other: ['py-c', "Locale's date and time", 'Thu Mar  7 15:04:05 2024'] },
  x: { other: ['py-x', "Locale's date", '03/07/24'] },
  X: { other: ['py-X', "Locale's time", '15:04:05'] },
  '%': { literal: '%' },
  G: { field: { k: 'year', w: 4, basis: 'iso' } },
  u: { field: { k: 'weekdayNum', basis: 'iso' } },
  V: { field: { k: 'week', basis: 'iso', w: 2 } },
  // Not in the Python documentation; passed to the platform C library.
  e: { field: { k: 'day', w: 'space' }, nonPortable: true },
  k: { field: { k: 'hour', clock: '24', w: 'space' }, nonPortable: true },
  l: { field: { k: 'hour', clock: '12', w: 'space' }, nonPortable: true },
  s: { field: { k: 'epoch' }, nonPortable: true },
  C: { field: { k: 'century' }, nonPortable: true },
  P: { field: { k: 'ampm', c: 'lower', dots: false }, nonPortable: true },
  h: { field: { k: 'monthName', full: false, c: 'title', pad: false }, nonPortable: true },
  D: { expand: '%m/%d/%y', nonPortable: true },
  F: { expand: '%Y-%m-%d', nonPortable: true },
  T: { expand: '%H:%M:%S', nonPortable: true },
  R: { expand: '%H:%M', nonPortable: true },
  n: { literal: '\n', nonPortable: true },
  t: { literal: '\t', nonPortable: true },
};
const PY_NOPAD: Record<string, Field> = {
  d: { k: 'day', w: 1 },
  m: { k: 'month', w: 1 },
  H: { k: 'hour', clock: '24', w: 1 },
  I: { k: 'hour', clock: '12', w: 1 },
  M: { k: 'minute', w: 1 },
  S: { k: 'second', w: 1 },
  j: { k: 'doy', w: 'min', basis: 'cal' },
  y: { k: 'year', w: '2min', basis: 'cal' },
};

const BQ: Record<string, PctSpec> = {
  A: { field: { k: 'weekdayName', full: true, c: 'title', pad: false } },
  a: { field: { k: 'weekdayName', full: false, c: 'title', pad: false } },
  B: { field: { k: 'monthName', full: true, c: 'title', pad: false } },
  b: { field: { k: 'monthName', full: false, c: 'title', pad: false } },
  h: { field: { k: 'monthName', full: false, c: 'title', pad: false } },
  C: { field: { k: 'century' } },
  c: { expand: '%a %b %e %H:%M:%S %Y' },
  D: { expand: '%m/%d/%y' },
  d: { field: { k: 'day', w: 2 } },
  e: { field: { k: 'day', w: 'space' } },
  F: { expand: '%Y-%m-%d' },
  G: { field: { k: 'year', w: 4, basis: 'iso' } },
  g: { field: { k: 'year', w: 2, basis: 'iso' } },
  H: { field: { k: 'hour', clock: '24', w: 2 } },
  I: { field: { k: 'hour', clock: '12', w: 2 } },
  J: { field: { k: 'doy', w: 3, basis: 'iso' } },
  j: { field: { k: 'doy', w: 3, basis: 'cal' } },
  k: { field: { k: 'hour', clock: '24', w: 'space' } },
  l: { field: { k: 'hour', clock: '12', w: 'space' } },
  M: { field: { k: 'minute', w: 2 } },
  m: { field: { k: 'month', w: 2 } },
  n: { literal: '\n' },
  P: { field: { k: 'ampm', c: 'lower', dots: false }, note: 'Formatting only; parsing uses %p.' },
  p: { field: { k: 'ampm', c: 'upper', dots: false } },
  Q: { field: { k: 'quarter' } },
  R: { expand: '%H:%M' },
  S: { field: { k: 'second', w: 2 } },
  s: { field: { k: 'epoch' }, note: 'Overrides every other element when parsing.' },
  T: { expand: '%H:%M:%S' },
  t: { literal: '\t' },
  U: { field: { k: 'week', basis: 'sun', w: 2 } },
  u: { field: { k: 'weekdayNum', basis: 'iso' } },
  V: { field: { k: 'week', basis: 'iso', w: 2 } },
  W: { field: { k: 'week', basis: 'mon', w: 2 } },
  w: { field: { k: 'weekdayNum', basis: 'sun0' } },
  X: { expand: '%H:%M:%S' },
  x: { expand: '%m/%d/%y' },
  Y: { field: { k: 'year', w: 'min', basis: 'cal' }, note: 'No zero padding for years before 1000; %E4Y pads to 4 digits.' },
  y: { field: { k: 'year', w: 2, basis: 'cal' } },
  Z: { other: ['bq-zone', 'Time zone name as BigQuery prints it (docs example: UTC-5)', 'UTC-5'] },
  z: { field: { k: 'offset', style: 'nocolon', z: false } },
  '%': { literal: '%' },
};

function tokenizePercent(p: string, dialect: 'python' | 'bigquery'): TokenizeResult {
  const tokens: SrcToken[] = [];
  const diagnostics: Diagnostic[] = [];
  const table = dialect === 'python' ? PY : BQ;
  const name = dialect === 'python' ? 'Python' : 'BigQuery';
  const nonPortable = new Set<string>();
  const pushSpec = (raw: string, spec: PctSpec, group?: string, prefix = '') => {
    if (spec.expand) {
      const inner = tokenizePercent(spec.expand, dialect).tokens;
      for (const t of inner)
        tokens.push({ ...t, raw, group: raw, note: `Part of ${raw} (= ${spec.expand}).` });
      return;
    }
    const t: SrcToken = { raw };
    if (group) t.group = group;
    if (spec.literal !== undefined) t.literal = spec.literal;
    if (spec.field) t.field = spec.field;
    if (spec.other) t.field = other(...spec.other);
    if (spec.note) t.note = prefix + spec.note;
    tokens.push(t);
  };
  let i = 0;
  while (i < p.length) {
    const ch = p[i]!;
    if (ch !== '%') {
      pushLiteral(tokens, ch);
      i++;
      continue;
    }
    if (dialect === 'bigquery' && p[i + 1] === 'E') {
      // At most two digits: a crafted %E99999999S would otherwise ask for a
      // 99,999,999-digit fraction and exhaust memory (#179). Longer counts are
      // reported below as an unknown element.
      const m = /^%E(\d{1,2}|\*)S/.exec(p.slice(i, i + 6));
      if (m) {
        const raw = m[0];
        const star = m[1] === '*';
        const n = star ? 6 : Number(m[1]);
        tokens.push({ raw, field: { k: 'second', w: 2 }, group: raw, note: `Part of ${raw}: seconds.` });
        if (n > 0) {
          tokens.push({ raw, literal: '.', group: raw, note: `Part of ${raw}: decimal point.` });
          tokens.push({ raw, field: { k: 'fraction', n }, group: raw, note: star ? 'Part of %E*S: full fractional precision (up to 6 digits for TIMESTAMP; trailing-zero handling unverified).' : `Part of ${raw}: ${n} fraction digits.${n > 6 ? ' BigQuery timestamps hold microseconds; extra digits print as 0.' : ''}` });
        }
        i += raw.length;
        continue;
      }
      if (p.startsWith('%E4Y', i)) {
        tokens.push({ raw: '%E4Y', field: { k: 'year', w: 4, basis: 'cal' } });
        i += 4;
        continue;
      }
      if (p.startsWith('%Ez', i)) {
        tokens.push({ raw: '%Ez', field: { k: 'offset', style: 'colon', z: false } });
        i += 3;
        continue;
      }
    }
    if (dialect === 'python' && p.startsWith('%:z', i)) {
      tokens.push({ raw: '%:z', field: { k: 'offset', style: 'colon', z: false }, note: 'Python 3.12 and later.' });
      i += 3;
      continue;
    }
    if (dialect === 'python' && (p[i + 1] === '-' || p[i + 1] === '#') && p[i + 2] && PY_NOPAD[p[i + 2]!]) {
      const raw = p.slice(i, i + 3);
      tokens.push({ raw, field: PY_NOPAD[p[i + 2]!]!, note: `${p[i + 1] === '-' ? 'glibc and macOS' : 'Windows'} only; not portable.` });
      nonPortable.add(raw);
      i += 3;
      continue;
    }
    const d = p[i + 1];
    const spec = d !== undefined ? table[d] : undefined;
    if (!spec) {
      const raw = d === undefined ? '%' : `%${d}`;
      tokens.push({ raw, unknown: true });
      diagnostics.push(diag('warning', 'UNKNOWN_TOKEN', d === undefined ? `A trailing % is not a ${name} directive. Write %% for a literal percent sign.` : `${raw} is not a documented ${name} format element. Write %% for a literal percent sign.`));
      i += d === undefined ? 1 : 2;
      continue;
    }
    const raw = `%${d}`;
    if (spec.nonPortable) nonPortable.add(raw);
    pushSpec(raw, spec, undefined, spec.nonPortable ? 'Platform C library only; not portable. ' : '');
    if (spec.nonPortable && !spec.note && !spec.expand) tokens[tokens.length - 1]!.note = 'Not in the Python documentation; depends on the platform C library.';
    i += 2;
  }
  if (dialect === 'python' && nonPortable.size)
    diagnostics.push(diag('warning', 'NON_PORTABLE', `${[...nonPortable].join(', ')}: not documented by Python; they come from the platform C library and fail or differ on Windows.`));
  return { tokens, diagnostics };
}

// --- Snowflake -------------------------------------------------------------------------------

const SF: Array<[string, Field, string?]> = [
  ['TZH:TZM', { k: 'offset', style: 'colon', z: false }],
  ['TZHTZM', { k: 'offset', style: 'nocolon', z: false }],
  ['HH24', { k: 'hour', clock: '24', w: 2 }],
  ['HH12', { k: 'hour', clock: '12', w: 2 }],
  ['YYYY', { k: 'year', w: 4, basis: 'cal' }],
  ['UUUU', { k: 'year', w: 4, basis: 'cal' }, 'Proleptic year, negative for BCE; same as YYYY for AD years.'],
  ['MMMM', { k: 'monthName', full: true, c: 'title', pad: false }],
  ['TZH', { k: 'offset', style: 'hour', z: false }],
  ['MON', { k: 'monthName', full: false, c: 'title', pad: false }],
  ['H24', { k: 'hour', clock: '24', w: 1 }],
  ['H12', { k: 'hour', clock: '12', w: 1 }],
  ...Array.from({ length: 9 }, (_, i): [string, Field] => [`FF${i + 1}`, { k: 'fraction', n: i + 1 }]),
  ['FF0', other('ff0', 'Fraction of a second, 0 digits', '')],
  ['YY', { k: 'year', w: 2, basis: 'cal' }],
  ['MM', { k: 'month', w: 2 }],
  ['MO', { k: 'month', w: 1 }],
  ['MI', { k: 'minute', w: 2 }],
  ['ME', { k: 'minute', w: 1 }],
  ['DD', { k: 'day', w: 2 }],
  ['DY', { k: 'weekdayName', full: false, c: 'title', pad: false }],
  ['HH', { k: 'hour', clock: '24', w: 2 }, 'In Snowflake HH is the 24-hour clock (same as HH24). In PostgreSQL HH is 12-hour.'],
  ['AM', { k: 'ampm', c: 'upper', dots: false }, 'Prints AM or PM.'],
  ['PM', { k: 'ampm', c: 'upper', dots: false }, 'Prints AM or PM.'],
  ['SS', { k: 'second', w: 2 }],
  ['FF', { k: 'fraction', n: 9 }, 'FF without a digit means FF9 (nanoseconds).'],
  ['Y', { k: 'year', w: '2min', basis: 'cal' }],
  ['D', { k: 'day', w: 1 }],
  ['H', { k: 'hour', clock: '24', w: 1 }],
  ['S', { k: 'second', w: 1 }],
  // After AM and PM, so those match first. Documented with HH12 and H12 only (issue #146).
  ['A', { k: 'ampm', c: 'upper', dots: false, short: true }, 'Prints A or P (one letter). Use with HH12 or H12.'],
  ['P', { k: 'ampm', c: 'upper', dots: false, short: true }, 'Prints A or P (one letter). Use with HH12 or H12.'],
];

function tokenizeSnowflake(p: string): TokenizeResult {
  const tokens: SrcToken[] = [];
  const diagnostics: Diagnostic[] = [];
  // Upper-case one character at a time, keeping any that would change length
  // (ß → SS, ŉ → ʼN), so `upper` and `p` stay aligned and offsets match (#179).
  const upper = Array.from(p, (c) => {
    const u = c.toUpperCase();
    return u.length === c.length ? u : c;
  }).join('');
  let i = 0;
  while (i < p.length) {
    const ch = p[i]!;
    if (ch === '"') {
      const j = p.indexOf('"', i + 1);
      if (j < 0) return { tokens, diagnostics, fatal: diag('error', 'UNTERMINATED_QUOTE', `The double quote at position ${i + 1} is never closed. Snowflake quotes literal text as "text".`) };
      tokens.push({ raw: p.slice(i, j + 1), literal: p.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    const hit = SF.find(([el]) => upper.startsWith(el, i));
    if (hit) {
      const [el, field, note] = hit;
      tokens.push({ raw: p.slice(i, i + el.length), field, note });
      i += el.length;
      continue;
    }
    pushLiteral(tokens, ch);
    i++;
  }
  if (/MONTH|DAY/i.test(p.replace(/"[^"]*"/g, '')))
    diagnostics.push(diag('warning', 'NOT_A_SNOWFLAKE_ELEMENT', 'Snowflake has no MONTH or DAY element: MONTH reads as MON + T + H, and DAY as D + A (the A/P marker) + Y. Use MMMM for the full month name and DY for the weekday.'));
  return { tokens, diagnostics };
}

// --- PostgreSQL ------------------------------------------------------------------------------

type PgSpec = { field: (c: Case) => Field; names?: boolean; note?: string };
const PG: Array<[string, PgSpec]> = (
  [
    ['Y,YYY', { field: () => ({ k: 'year', w: 'comma', basis: 'cal' }) }],
    ['SSSSS', { field: () => other('pg-sssss', 'Seconds past midnight', String(SECONDS_OF_DAY)) }],
    ['MONTH', { field: (c) => ({ k: 'monthName', full: true, c, pad: true }), names: true, note: 'Blank-padded to 9 characters; FMMonth removes the padding.' }],
    ['HH24', { field: () => ({ k: 'hour', clock: '24', w: 2 }) }],
    ['HH12', { field: () => ({ k: 'hour', clock: '12', w: 2 }) }],
    ['IYYY', { field: () => ({ k: 'year', w: 4, basis: 'iso' }) }],
    ['IDDD', { field: () => ({ k: 'doy', w: 3, basis: 'iso' }) }],
    ['SSSS', { field: () => other('pg-sssss', 'Seconds past midnight', String(SECONDS_OF_DAY)) }],
    ['A.M.', { field: (c) => ({ k: 'ampm', c: c === 'lower' ? 'lower' : 'upper', dots: true }), names: true }],
    ['P.M.', { field: (c) => ({ k: 'ampm', c: c === 'lower' ? 'lower' : 'upper', dots: true }), names: true }],
    ['B.C.', { field: (c) => other(`pg-era-dots-${c}`, 'Era with periods', cased('A.D.', c)), names: true }],
    ['A.D.', { field: (c) => other(`pg-era-dots-${c}`, 'Era with periods', cased('A.D.', c)), names: true }],
    ['YYYY', { field: () => ({ k: 'year', w: 4, basis: 'cal' }) }],
    ['TZH', { field: () => ({ k: 'offset', style: 'hour', z: false }) }],
    ['TZM', { field: () => ({ k: 'offset', style: 'minute', z: false }) }],
    ['IYY', { field: () => ({ k: 'year', w: 3, basis: 'iso' }) }],
    ['DDD', { field: () => ({ k: 'doy', w: 3, basis: 'cal' }) }],
    ['DAY', { field: (c) => ({ k: 'weekdayName', full: true, c, pad: true }), names: true, note: 'Blank-padded to 9 characters; FMDay removes the padding.' }],
    ['MON', { field: (c) => ({ k: 'monthName', full: false, c, pad: false }), names: true }],
    ['YYY', { field: () => ({ k: 'year', w: 3, basis: 'cal' }) }],
    ...Array.from({ length: 6 }, (_, i): [string, PgSpec] => [`FF${i + 1}`, { field: () => ({ k: 'fraction', n: i + 1 }) }]),
    ['HH', { field: () => ({ k: 'hour', clock: '12', w: 2 }), note: 'In PostgreSQL HH is the 12-hour clock (same as HH12). Use HH24 for 00–23.' }],
    ['MI', { field: () => ({ k: 'minute', w: 2 }) }],
    ['SS', { field: () => ({ k: 'second', w: 2 }) }],
    ['MS', { field: () => ({ k: 'fraction', n: 3 }) }],
    ['US', { field: () => ({ k: 'fraction', n: 6 }) }],
    ['AM', { field: (c) => ({ k: 'ampm', c: c === 'lower' ? 'lower' : 'upper', dots: false }), names: true, note: 'Prints AM or PM.' }],
    ['PM', { field: (c) => ({ k: 'ampm', c: c === 'lower' ? 'lower' : 'upper', dots: false }), names: true, note: 'Prints AM or PM.' }],
    ['BC', { field: (c) => (c === 'upper' ? { k: 'era' } : other('pg-era-lower', 'Era, lower case', 'ad')), names: true }],
    ['AD', { field: (c) => (c === 'upper' ? { k: 'era' } : other('pg-era-lower', 'Era, lower case', 'ad')), names: true }],
    ['YY', { field: () => ({ k: 'year', w: 2, basis: 'cal' }) }],
    ['IY', { field: () => ({ k: 'year', w: 2, basis: 'iso' }) }],
    ['MM', { field: () => ({ k: 'month', w: 2 }) }],
    ['DD', { field: () => ({ k: 'day', w: 2 }) }],
    ['DY', { field: (c) => ({ k: 'weekdayName', full: false, c, pad: false }), names: true }],
    ['ID', { field: () => ({ k: 'weekdayNum', basis: 'iso' }) }],
    ['WW', { field: () => ({ k: 'week', basis: 'jan1', w: 2 }) }],
    ['IW', { field: () => ({ k: 'week', basis: 'iso', w: 2 }) }],
    ['CC', { field: () => other('pg-cc', 'Century, counted from 1 (2001–2100 is century 21)', '21') }],
    ['RM', { field: (c) => other(`pg-rm-${c}`, 'Month in Roman numerals', cased('III', c)), names: true }],
    ['TZ', { field: (c) => ({ k: 'zone', style: 'abbr', c }), names: true, note: 'Session time zone abbreviation; only meaningful for timestamp with time zone.' }],
    ['OF', { field: () => ({ k: 'offset', style: 'hourMinColon', z: false }) }],
    ['Y', { field: () => ({ k: 'year', w: 1, basis: 'cal' }) }],
    ['I', { field: () => ({ k: 'year', w: 1, basis: 'iso' }) }],
    ['D', { field: () => ({ k: 'weekdayNum', basis: 'sun1' }), note: 'D is the weekday number, not the day of month (DD).' }],
    ['W', { field: () => other('pg-w', 'Week of month, week 1 starts on the 1st', String(SAMPLE.weekOfMonth)) }],
    ['J', { field: () => other('pg-j', 'Julian day number', String(JULIAN_DAY)) }],
    ['Q', { field: () => ({ k: 'quarter' }) }],
  ] satisfies Array<[string, PgSpec]>
).sort((a, b) => b[0].length - a[0].length);

function caseOf(raw: string): Case | null {
  if (raw === raw.toUpperCase()) return 'upper';
  if (raw === raw.toLowerCase()) return 'lower';
  if (raw[0] === raw[0]!.toUpperCase() && raw.slice(1) === raw.slice(1).toLowerCase()) return 'title';
  return null;
}

function applyFm(f: Field): Field | null {
  switch (f.k) {
    case 'month':
    case 'minute':
    case 'second':
      return { ...f, w: 1 };
    case 'day':
      return f.w === 2 ? { ...f, w: 1 } : f;
    case 'hour':
      return f.w === 2 ? { ...f, w: 1 } : f;
    case 'week':
      return { ...f, w: 1 };
    case 'doy':
      return { ...f, w: 'min' };
    case 'year':
      return f.w === 4 ? { ...f, w: 'min' } : f.w === 2 ? { ...f, w: '2min' } : null;
    case 'monthName':
    case 'weekdayName':
      return { ...f, pad: false };
    case 'quarter':
    case 'weekdayNum':
      return f;
    default:
      return null;
  }
}

function tokenizePostgres(p: string): TokenizeResult {
  const tokens: SrcToken[] = [];
  const diagnostics: Diagnostic[] = [];
  let fm = false;
  let fmRaw = '';
  let i = 0;
  while (i < p.length) {
    const ch = p[i]!;
    if (ch === '"') {
      let j = i + 1;
      let text = '';
      let closed = false;
      while (j < p.length) {
        if (p[j] === '\\' && j + 1 < p.length) { text += p[j + 1]; j += 2; continue; }
        if (p[j] === '"') { closed = true; break; }
        text += p[j];
        j++;
      }
      if (!closed) return { tokens, diagnostics, fatal: diag('error', 'UNTERMINATED_QUOTE', `The double quote at position ${i + 1} is never closed. PostgreSQL quotes literal text as "text" and escapes a quote inside it as \\".`) };
      tokens.push({ raw: p.slice(i, j + 1), literal: text });
      i = j + 1;
      continue;
    }
    if (ch === '\\' && p[i + 1] === '"') {
      tokens.push({ raw: '\\"', literal: '"' });
      i += 2;
      continue;
    }
    const two = p.slice(i, i + 2);
    if (/^(FM|fm)$/.test(two) && !fm) {
      fm = true;
      fmRaw = two;
      i += 2;
      continue;
    }
    if (/^(FX|fx|TM|tm)$/.test(two)) {
      const up = two.toUpperCase();
      tokens.push({ raw: two, literal: '', note: up === 'FX' ? 'FX (fixed format) only affects parsing; not translated.' : 'TM (translation mode) prints localized names per lc_time; not translated.' });
      if (up === 'TM') diagnostics.push(diag('warning', 'LOCALE_NAMES', 'TM prints month and day names in the lc_time locale. Translations assume English names.'));
      i += 2;
      continue;
    }
    let matched: { raw: string; field: Field; note?: string } | null = null;
    for (const [el, spec] of PG) {
      const raw = p.slice(i, i + el.length);
      if (raw.toUpperCase() !== el) continue;
      const c = caseOf(raw.replace(/[^A-Za-z]/g, '') || raw);
      if (!c || (c === 'title' && !spec.names)) continue;
      matched = { raw, field: spec.field(c), note: spec.note };
      break;
    }
    if (matched) {
      let field: Field | null = matched.field;
      let raw = matched.raw;
      let note = matched.note;
      if (fm) {
        raw = fmRaw + raw;
        field = applyFm(matched.field);
        if (!field) {
          field = matched.field;
          note = [note, 'FM on this pattern is not modelled; translated without it.'].filter(Boolean).join(' ');
          diagnostics.push(diag('warning', 'FM_IGNORED', `${raw}: FM on ${matched.raw} is not modelled; translated as ${matched.raw}.`));
        }
        fm = false;
      }
      tokens.push({ raw, field, note });
      i += matched.raw.length;
      const suffix = p.slice(i, i + 2);
      if ((suffix === 'TH' || suffix === 'th') && field.k !== 'other') {
        tokens.push({ raw: suffix, field: { k: 'ordinal', c: suffix === 'TH' ? 'upper' : 'lower' } });
        i += 2;
      } else if (suffix.toUpperCase() === 'SP') {
        tokens.push({ raw: suffix, unknown: true, note: 'SP (spell mode) is not implemented in PostgreSQL.' });
        diagnostics.push(diag('warning', 'UNKNOWN_TOKEN', 'SP (spell mode) is documented as not implemented in PostgreSQL.'));
        i += 2;
      }
      continue;
    }
    if (fm) {
      tokens.push({ raw: fmRaw, literal: '', note: 'FM with no pattern after it.' });
      fm = false;
    }
    pushLiteral(tokens, ch);
    i++;
  }
  if (fm) tokens.push({ raw: fmRaw, literal: '', note: 'FM with no pattern after it.' });
  // TZH:TZM and TZHTZM read as one offset.
  for (let k = 0; k < tokens.length; k++) {
    const a = tokens[k]!;
    if (a.field?.k !== 'offset' || a.field.style !== 'hour') continue;
    const b = tokens[k + 1];
    const c = tokens[k + 2];
    if (b?.field?.k === 'offset' && b.field.style === 'minute') {
      tokens.splice(k, 2, { raw: a.raw + b.raw, field: { k: 'offset', style: 'nocolon', z: false } });
    } else if (b && b.literal === ':' && b.raw === ':' && c?.field?.k === 'offset' && c.field.style === 'minute') {
      tokens.splice(k, 3, { raw: a.raw + ':' + c.raw, field: { k: 'offset', style: 'colon', z: false } });
    }
  }
  return { tokens, diagnostics };
}

export function tokenize(dialect: Dialect, pattern: string): TokenizeResult {
  switch (dialect) {
    case 'java':
      return tokenizeJava(pattern, false);
    case 'spark':
      return tokenizeJava(pattern, true);
    case 'python':
      return tokenizePercent(pattern, 'python');
    case 'bigquery':
      return tokenizePercent(pattern, 'bigquery');
    case 'snowflake':
      return tokenizeSnowflake(pattern);
    case 'postgresql':
      return tokenizePostgres(pattern);
  }
}

// ---------------------------------------------------------------------------------------------
// Emitters
// ---------------------------------------------------------------------------------------------

type Note = { level: Diagnostic['level']; code: string; message: string };
type Emit = { code: string; as?: Field; note?: Note } | { none: string };

const warn = (code: string, message: string): Note => ({ level: 'warning', code, message });
const info = (code: string, message: string): Note => ({ level: 'info', code, message });
const none = (why: string): Emit => ({ none: why });

const zNote = (f: Field, what: string): Note | undefined =>
  f.k === 'offset' && f.z ? warn('OFFSET_Z', `${what} prints +00:00 style offsets for UTC, never Z.`) : undefined;

const YEAR_PADDING = (code: string): Note =>
  info('YEAR_PADDING', `The source year has no zero padding; ${code} pads years before 1000 to 4 digits. Same for years 1000–9999.`);

const WEEK_YEAR_LOCALE = warn('WEEK_YEAR_LOCALE', 'Java Y and w follow the formatter locale’s week rules (en-US: weeks start Sunday, week 1 contains 1 January). They match the ISO week-numbering year only with an ISO locale such as en-GB or WeekFields.ISO.');

function emitJava(f: Field, spark: boolean): Emit {
  const label = spark ? 'Spark' : 'Java';
  const weekNone = none('Spark 3 does not support week-based pattern letters (Y, w, W, u, e, c); use weekofyear(), EXTRACT or dayofweek() instead.');
  switch (f.k) {
    case 'year':
      if (f.basis === 'cal') return f.w === 4 ? { code: 'yyyy' } : f.w === 2 ? { code: 'yy' } : f.w === 'min' ? { code: 'yyyy', as: { ...f, w: 4 }, note: YEAR_PADDING('yyyy') } : none(`${label} has no pattern for ${describeField(f).toLowerCase()}.`);
      if (spark) return weekNone;
      if (f.w !== 4 && f.w !== 2 && f.w !== 'min') return none(`Java has no pattern for ${describeField(f).toLowerCase()}.`);
      return f.basis === 'loc' ? { code: f.w === 4 ? 'YYYY' : f.w === 2 ? 'YY' : 'Y' } : { code: f.w === 4 ? 'YYYY' : f.w === 2 ? 'YY' : 'Y', as: { ...f, basis: 'loc' }, note: WEEK_YEAR_LOCALE };
    case 'month':
      return { code: f.w === 2 ? 'MM' : 'M' };
    case 'monthName':
      return { code: f.full ? 'MMMM' : 'MMM', as: { ...f, c: 'title', pad: false } };
    case 'quarter':
      return { code: 'Q', note: spark ? info('FORMAT_ONLY', 'Spark accepts Q only for formatting, not in to_timestamp.') : undefined };
    case 'day':
      return f.w === 2 ? { code: 'dd' } : f.w === 1 ? { code: 'd' } : spark ? none('Spark has no space-padded day; Java uses ppd.') : { code: 'ppd' };
    case 'doy':
      return f.basis === 'iso' ? none(`${label} has no ISO day-of-year letter.`) : { code: f.w === 3 ? 'DDD' : 'D' };
    case 'week':
      if (spark) return weekNone;
      if (f.basis === 'loc') return { code: f.w === 2 ? 'ww' : 'w' };
      if (f.basis === 'iso') return { code: f.w === 2 ? 'ww' : 'w', as: { ...f, basis: 'loc' }, note: WEEK_YEAR_LOCALE };
      return none('Java has no pattern letter for this week numbering.');
    case 'weekdayName':
      return { code: f.full ? 'EEEE' : 'EEE', as: { ...f, c: 'title', pad: false }, note: spark ? info('FORMAT_ONLY', 'Spark accepts E only for formatting, not in to_timestamp.') : undefined };
    case 'weekdayNum':
      if (spark) return weekNone;
      if (f.basis === 'loc') return { code: 'e' };
      if (f.basis === 'sun1') return { code: 'e', as: { k: 'weekdayNum', basis: 'loc' }, note: warn('LOCALE_DEPENDENT', 'Java e is localized: Sunday = 1 in en-US, Monday = 1 in ISO locales.') };
      return none('Java has no fixed numeric weekday letter; use DayOfWeek.getValue() (Monday = 1).');
    case 'hour': {
      const letter = { '24': 'H', '12': 'h', '1-24': 'k', '0-11': 'K' }[f.clock];
      if (f.w === 'space') return spark || (f.clock !== '24' && f.clock !== '12') ? none(`${label} has no space-padded hour.`) : { code: 'pp' + letter };
      return { code: f.w === 2 ? letter + letter : letter };
    }
    case 'minute':
      return { code: f.w === 2 ? 'mm' : 'm' };
    case 'second':
      return { code: f.w === 2 ? 'ss' : 's' };
    case 'fraction':
      return f.n < 1 ? none('No fraction digits.') : { code: 'S'.repeat(f.n) };
    case 'ampm':
      return { code: 'a', as: { k: 'ampm', c: 'upper', dots: false } };
    case 'offset':
      switch (f.style) {
        case 'colon':
          return { code: f.z ? 'XXX' : 'xxx' };
        case 'nocolon':
          return { code: f.z ? 'XX' : 'xx' };
        case 'hourMin':
          return { code: f.z ? 'X' : 'x' };
        case 'hour':
          return { code: 'x', as: { k: 'offset', style: 'hourMin', z: false }, note: warn('OFFSET_MINUTES', `${label} x prints minutes too when the offset is not whole hours (+0530); there is no hours-only letter.`) };
        default:
          return none(`${label} has no letter for ${describeField(f).toLowerCase()}.`);
      }
    case 'gmt':
      return { code: f.full ? 'OOOO' : 'O' };
    case 'zone':
      return f.style === 'abbr' ? { code: 'z', as: { ...f, c: 'upper' } } : f.style === 'name' ? { code: 'zzzz' } : { code: 'VV' };
    case 'era':
      return { code: 'G' };
    case 'epoch':
      return none(`${label} has no epoch-seconds letter; use ${spark ? 'unix_timestamp()' : 'Instant.getEpochSecond()'}.`);
    case 'century':
      return none(`${label} has no century letter.`);
    case 'ordinal':
      return none(`${label} has no ordinal suffix.`);
    case 'other':
      return none(`No ${label} equivalent.`);
  }
}

function emitSnowflake(f: Field): Emit {
  switch (f.k) {
    case 'year':
      if (f.basis !== 'cal') return none('Snowflake has no week-based year element; use YEAROFWEEKISO().');
      return f.w === 4 ? { code: 'YYYY' } : f.w === 2 ? { code: 'YY' } : f.w === '2min' ? { code: 'Y' } : f.w === 'min' ? { code: 'YYYY', as: { ...f, w: 4 }, note: YEAR_PADDING('YYYY') } : none(`Snowflake has no element for ${describeField(f).toLowerCase()}.`);
    case 'month':
      return { code: f.w === 2 ? 'MM' : 'MO' };
    case 'monthName':
      return { code: f.full ? 'MMMM' : 'MON', as: { ...f, c: 'title', pad: false } };
    case 'day':
      return f.w === 2 ? { code: 'DD' } : f.w === 1 ? { code: 'D' } : none('Snowflake has no space-padded day.');
    case 'weekdayName':
      return f.full ? none('Snowflake has only the abbreviated weekday (DY); DAYNAME() is abbreviated too.') : { code: 'DY', as: { ...f, c: 'title' } };
    case 'hour':
      if (f.clock === '24' && f.w !== 'space') return { code: f.w === 2 ? 'HH24' : 'H24' };
      if (f.clock === '12' && f.w !== 'space') return { code: f.w === 2 ? 'HH12' : 'H12' };
      return none('Snowflake has no element for this hour style.');
    case 'minute':
      return { code: f.w === 2 ? 'MI' : 'ME' };
    case 'second':
      return { code: f.w === 2 ? 'SS' : 'S' };
    case 'fraction':
      return f.n < 1 ? none('No fraction digits.') : { code: `FF${f.n}` };
    case 'ampm':
      return { code: 'AM', as: { k: 'ampm', c: 'upper', dots: false } };
    case 'offset':
      if (f.style === 'colon') return { code: 'TZH:TZM', as: { ...f, z: false }, note: zNote(f, 'Snowflake') };
      if (f.style === 'nocolon') return { code: 'TZHTZM', as: { ...f, z: false }, note: zNote(f, 'Snowflake') };
      if (f.style === 'hour') return { code: 'TZH' };
      return none('Snowflake has no element for this offset style.');
    case 'quarter':
      return none('Snowflake TO_CHAR has no quarter element; use QUARTER().');
    case 'doy':
      return none('Snowflake TO_CHAR has no day-of-year element; use DAYOFYEAR().');
    case 'week':
      return none('Snowflake TO_CHAR has no week element; use WEEKISO() or WEEK().');
    case 'weekdayNum':
      return none('Snowflake TO_CHAR has no weekday-number element; use DAYOFWEEKISO().');
    case 'epoch':
      return none('Snowflake TO_CHAR has no epoch element; use DATE_PART(EPOCH_SECOND, …).');
    case 'zone':
    case 'gmt':
      return none('Snowflake TO_CHAR has no time zone name element.');
    default:
      return none('No Snowflake equivalent.');
  }
}

function emitPostgres(f: Field): Emit {
  const nameCase = (s: string, c: Case) => (c === 'upper' ? s : c === 'title' ? s[0] + s.slice(1).toLowerCase() : s.toLowerCase());
  switch (f.k) {
    case 'year': {
      if (f.basis === 'loc') {
        const r = emitPostgres({ ...f, basis: 'iso' });
        return 'none' in r ? r : { ...r, as: { ...f, basis: 'iso' }, note: warn('WEEK_YEAR_LOCALE', 'PostgreSQL IYYY/IW are ISO 8601 week numbering; Java Y/w follow the locale’s week rules (en-US differs).') };
      }
      const iso = f.basis === 'iso';
      const map: Record<string, string | undefined> = iso
        ? { 4: 'IYYY', 3: 'IYY', 2: 'IY', 1: 'I', min: 'FMIYYY' }
        : { 4: 'YYYY', 3: 'YYY', 2: 'YY', 1: 'Y', comma: 'Y,YYY', '2min': 'FMYY' };
      if (!iso && f.w === 'min') return { code: 'YYYY', as: { ...f, w: 4 }, note: YEAR_PADDING('YYYY') };
      const code = map[String(f.w)];
      return code ? { code } : none(`PostgreSQL has no pattern for ${describeField(f).toLowerCase()}.`);
    }
    case 'month':
      return { code: f.w === 2 ? 'MM' : 'FMMM' };
    case 'monthName':
      return { code: (f.full && !f.pad ? 'FM' : '') + nameCase(f.full ? 'MONTH' : 'MON', f.c) };
    case 'quarter':
      return { code: 'Q' };
    case 'day':
      return f.w === 2 ? { code: 'DD' } : f.w === 1 ? { code: 'FMDD' } : none('PostgreSQL has no space-padded day.');
    case 'doy':
      return f.basis === 'cal' ? { code: f.w === 3 ? 'DDD' : 'FMDDD' } : { code: f.w === 3 ? 'IDDD' : 'FMIDDD' };
    case 'week': {
      const code = f.basis === 'iso' || f.basis === 'loc' ? 'IW' : f.basis === 'jan1' ? 'WW' : null;
      if (!code) return none('PostgreSQL has no week number that starts on the first Sunday or Monday; use IW (ISO) or WW (from 1 January).');
      const out = f.w === 1 ? 'FM' + code : code;
      return f.basis === 'loc' ? { code: out, as: { ...f, basis: 'iso' }, note: warn('WEEK_YEAR_LOCALE', 'PostgreSQL IW is the ISO 8601 week; Java w follows the locale’s week rules (en-US differs).') } : { code: out };
    }
    case 'weekdayName':
      return { code: (f.full && !f.pad ? 'FM' : '') + nameCase(f.full ? 'DAY' : 'DY', f.c) };
    case 'weekdayNum':
      if (f.basis === 'iso') return { code: 'ID' };
      if (f.basis === 'sun1') return { code: 'D' };
      if (f.basis === 'loc') return { code: 'D', as: { k: 'weekdayNum', basis: 'sun1' }, note: warn('LOCALE_DEPENDENT', 'Java e is localized; PostgreSQL D is always Sunday = 1.') };
      return none('PostgreSQL has no Sunday = 0 weekday; D is Sunday = 1 and ID is Monday = 1.');
    case 'hour':
      if (f.w === 'space' || f.clock === '1-24' || f.clock === '0-11') return none('PostgreSQL has no pattern for this hour style.');
      return { code: (f.w === 1 ? 'FM' : '') + (f.clock === '24' ? 'HH24' : 'HH12') };
    case 'minute':
      return { code: f.w === 2 ? 'MI' : 'FMMI' };
    case 'second':
      return { code: f.w === 2 ? 'SS' : 'FMSS' };
    case 'fraction':
      if (f.n < 1) return none('No fraction digits.');
      if (f.n === 3) return { code: 'MS' };
      if (f.n === 6) return { code: 'US' };
      if (f.n > 6) return { code: 'US', as: { k: 'fraction', n: 6 }, note: warn('FRACTION_PRECISION', `PostgreSQL timestamps hold microseconds and have no FF7–FF9; US prints 6 digits, not ${f.n}.`) };
      return { code: `FF${f.n}`, note: info('PG_VERSION', 'FF1–FF6 need PostgreSQL 13 or later; MS and US work in every version.') };
    case 'ampm':
      return { code: f.c === 'lower' ? (f.dots ? 'a.m.' : 'am') : f.dots ? 'A.M.' : 'AM' };
    case 'offset':
      switch (f.style) {
        case 'colon':
          return { code: 'TZH:TZM', as: { ...f, z: false }, note: zNote(f, 'PostgreSQL') };
        case 'nocolon':
          return { code: 'TZHTZM', as: { ...f, z: false }, note: zNote(f, 'PostgreSQL') };
        case 'hour':
          return { code: 'TZH' };
        case 'minute':
          return { code: 'TZM' };
        case 'hourMinColon':
          return { code: 'OF' };
        default:
          return none('PostgreSQL has no pattern for this offset style; TZH:TZM always prints minutes.');
      }
    case 'zone':
      return f.style === 'abbr' ? { code: f.c === 'lower' ? 'tz' : 'TZ', as: { ...f, c: f.c === 'lower' ? 'lower' : 'upper' }, note: info('PG_TZ', 'TZ prints the session time zone abbreviation, for timestamp with time zone values.') } : none('PostgreSQL to_char has no full zone name or zone ID pattern.');
    case 'era':
      return { code: 'AD' };
    case 'ordinal':
      return { code: f.c === 'upper' ? 'TH' : 'th' };
    case 'epoch':
      return none('PostgreSQL to_char has no epoch pattern; use EXTRACT(EPOCH FROM …).');
    case 'century':
      return none('PostgreSQL CC counts from 1 (2024 is century 21), unlike year ÷ 100.');
    default:
      return none('No PostgreSQL equivalent.');
  }
}

const NP = (code: string, alt: string) => warn('NON_PORTABLE', `${code} is not in the Python documentation; it works with glibc and macOS strftime but not on Windows${alt ? ` (Windows: ${alt})` : ''}.`);

function emitPython(f: Field): Emit {
  switch (f.k) {
    case 'year':
      if (f.basis === 'cal') {
        if (f.w === 4) return { code: '%Y' };
        if (f.w === 2) return { code: '%y' };
        if (f.w === 'min') return { code: '%Y', as: { ...f, w: 4 }, note: info('YEAR_PADDING', '%Y zero-padding of years before 1000 depends on the platform.') };
        if (f.w === '2min') return { code: '%-y', note: NP('%-y', '%#y') };
        return none(`Python has no directive for ${describeField(f).toLowerCase()}.`);
      }
      if (f.w !== 4) return none('Python has only the 4-digit ISO year (%G).');
      return f.basis === 'iso' ? { code: '%G' } : { code: '%G', as: { ...f, basis: 'iso' }, note: WEEK_YEAR_LOCALE };
    case 'century':
      return { code: '%C', note: NP('%C', '') };
    case 'month':
      return f.w === 2 ? { code: '%m' } : { code: '%-m', note: NP('%-m', '%#m') };
    case 'monthName':
      return { code: f.full ? '%B' : '%b', as: { ...f, c: 'title', pad: false } };
    case 'day':
      return f.w === 2 ? { code: '%d' } : f.w === 1 ? { code: '%-d', note: NP('%-d', '%#d') } : { code: '%e', note: NP('%e', '') };
    case 'doy':
      if (f.basis === 'iso') return none('Python has no ISO day-of-year directive.');
      return f.w === 3 ? { code: '%j' } : { code: '%-j', note: NP('%-j', '%#j') };
    case 'week':
      return f.basis === 'iso' ? { code: '%V' } : f.basis === 'sun' ? { code: '%U' } : f.basis === 'mon' ? { code: '%W' } : f.basis === 'loc' ? { code: '%V', as: { ...f, basis: 'iso', w: 2 }, note: WEEK_YEAR_LOCALE } : none('Python has no week that starts on 1 January.');
    case 'weekdayName':
      return { code: f.full ? '%A' : '%a', as: { ...f, c: 'title', pad: false } };
    case 'weekdayNum':
      return f.basis === 'iso' ? { code: '%u' } : f.basis === 'sun0' ? { code: '%w' } : none('Python has %u (Monday = 1) and %w (Sunday = 0), not Sunday = 1.');
    case 'hour': {
      if (f.clock === '1-24' || f.clock === '0-11') return none('Python has no directive for this hour style.');
      const h24 = f.clock === '24';
      if (f.w === 2) return { code: h24 ? '%H' : '%I' };
      if (f.w === 1) return { code: h24 ? '%-H' : '%-I', note: NP(h24 ? '%-H' : '%-I', h24 ? '%#H' : '%#I') };
      return { code: h24 ? '%k' : '%l', note: NP(h24 ? '%k' : '%l', '') };
    }
    case 'minute':
      return f.w === 2 ? { code: '%M' } : { code: '%-M', note: NP('%-M', '%#M') };
    case 'second':
      return f.w === 2 ? { code: '%S' } : { code: '%-S', note: NP('%-S', '%#S') };
    case 'fraction':
      if (f.n === 6) return { code: '%f' };
      if (f.n < 1) return none('No fraction digits.');
      return { code: '%f', as: { k: 'fraction', n: 6 }, note: warn('FRACTION_PRECISION', `%f always prints 6 digits (microseconds), not ${f.n}.${f.n < 6 ? ` Trim the string in code, e.g. s[:-${6 - f.n}].` : ' Python datetime has no nanoseconds.'}`) };
    case 'ampm':
      return { code: '%p', as: { k: 'ampm', c: 'upper', dots: false } };
    case 'offset':
      if (f.style === 'nocolon') return { code: '%z', as: { ...f, z: false }, note: zNote(f, 'Python %z') };
      if (f.style === 'colon') return { code: '%:z', as: { ...f, z: false }, note: zNote(f, 'Python %:z') ?? info('PY_VERSION', '%:z needs Python 3.12 or later.') };
      return none('Python has no directive for this offset style.');
    case 'zone':
      return f.style === 'abbr' ? { code: '%Z', as: { ...f, c: 'upper' }, note: info('PY_TZNAME', '%Z prints tzinfo.tzname(); empty for naive datetimes.') } : none('Python strftime has no full zone name or zone ID directive.');
    case 'epoch':
      return { code: '%s', note: NP('%s', '') };
    default:
      return none('No Python strftime equivalent.');
  }
}

function emitBigQuery(f: Field): Emit {
  switch (f.k) {
    case 'year':
      if (f.basis === 'cal') {
        if (f.w === 4) return { code: '%Y', as: { ...f, w: 'min' }, note: info('YEAR_PADDING', 'BigQuery %Y drops leading zeros for years before 1000; %E4Y always prints 4 digits.') };
        if (f.w === 'min') return { code: '%Y' };
        if (f.w === 2) return { code: '%y' };
        return none(`BigQuery has no element for ${describeField(f).toLowerCase()}.`);
      }
      if (f.w !== 4 && f.w !== 2) return none('BigQuery has %G and %g only.');
      return f.basis === 'iso' ? { code: f.w === 4 ? '%G' : '%g' } : { code: f.w === 4 ? '%G' : '%g', as: { ...f, basis: 'iso' }, note: WEEK_YEAR_LOCALE };
    case 'century':
      return { code: '%C' };
    case 'month':
      return f.w === 2 ? { code: '%m' } : none('BigQuery documents no unpadded month element.');
    case 'monthName':
      return { code: f.full ? '%B' : '%b', as: { ...f, c: 'title', pad: false } };
    case 'quarter':
      return { code: '%Q' };
    case 'day':
      return f.w === 2 ? { code: '%d' } : f.w === 'space' ? { code: '%e' } : none('BigQuery documents no unpadded day; %e pads with a space.');
    case 'doy':
      return f.w !== 3 ? none('BigQuery documents no unpadded day of year.') : { code: f.basis === 'iso' ? '%J' : '%j' };
    case 'week':
      return f.basis === 'iso' ? { code: '%V' } : f.basis === 'sun' ? { code: '%U' } : f.basis === 'mon' ? { code: '%W' } : f.basis === 'loc' ? { code: '%V', as: { ...f, basis: 'iso', w: 2 }, note: WEEK_YEAR_LOCALE } : none('BigQuery has no week that starts on 1 January.');
    case 'weekdayName':
      return { code: f.full ? '%A' : '%a', as: { ...f, c: 'title', pad: false } };
    case 'weekdayNum':
      return f.basis === 'iso' ? { code: '%u' } : f.basis === 'sun0' ? { code: '%w' } : none('BigQuery has %u (Monday = 1) and %w (Sunday = 0), not Sunday = 1.');
    case 'hour':
      if (f.clock === '1-24' || f.clock === '0-11') return none('BigQuery has no element for this hour style.');
      if (f.w === 1) return none('BigQuery documents no unpadded hour; %k and %l pad with a space.');
      return { code: f.clock === '24' ? (f.w === 2 ? '%H' : '%k') : f.w === 2 ? '%I' : '%l' };
    case 'minute':
      return f.w === 2 ? { code: '%M' } : none('BigQuery documents no unpadded minute.');
    case 'second':
      return f.w === 2 ? { code: '%S' } : none('BigQuery documents no unpadded second.');
    case 'fraction':
      return none('BigQuery prints fractions only together with seconds, as %E<n>S (seconds, a point and n digits).');
    case 'ampm':
      return f.c === 'lower' ? { code: '%P', as: { ...f, dots: false }, note: info('FORMAT_ONLY', '%P only formats; PARSE_TIMESTAMP needs %p.') } : { code: '%p', as: { ...f, dots: false } };
    case 'offset':
      if (f.style === 'nocolon') return { code: '%z', as: { ...f, z: false }, note: zNote(f, 'BigQuery %z') };
      if (f.style === 'colon') return { code: '%Ez', as: { ...f, z: false }, note: zNote(f, 'BigQuery %Ez') };
      return none('BigQuery has no element for this offset style.');
    case 'zone':
      return none('BigQuery %Z prints the zone as BigQuery names it (docs example: UTC-5), not an abbreviation or region ID.');
    case 'epoch':
      return { code: '%s' };
    default:
      return none('No BigQuery equivalent.');
  }
}

function emitIso(f: Field): Emit {
  const no = none('Not part of ISO 8601 notation.');
  switch (f.k) {
    case 'year':
      return (f.w === 4 || (f.w === 'min' && f.basis === 'cal')) && f.basis !== 'loc' ? { code: 'YYYY', note: f.basis === 'iso' ? info('ISO_WEEK_DATE', 'In a week date (YYYY-Www-D) YYYY is the week-numbering year.') : undefined } : none('ISO 8601 uses 4-digit years (week-numbering years in week dates).');
    case 'month':
      return f.w === 2 ? { code: 'MM' } : no;
    case 'day':
      return f.w === 2 ? { code: 'DD' } : no;
    case 'doy':
      return f.w === 3 && f.basis === 'cal' ? { code: 'DDD' } : no;
    case 'week':
      return f.basis === 'iso' && f.w === 2 ? { code: 'ww' } : no;
    case 'weekdayNum':
      return f.basis === 'iso' ? { code: 'D' } : no;
    case 'hour':
      return f.clock === '24' && f.w === 2 ? { code: 'hh' } : none('ISO 8601 uses the 24-hour clock, 2 digits.');
    case 'minute':
      return f.w === 2 ? { code: 'mm' } : no;
    case 'second':
      return f.w === 2 ? { code: 'ss' } : no;
    case 'fraction':
      return f.n < 1 ? no : { code: 's'.repeat(f.n) };
    case 'offset':
      if (f.style === 'colon') return { code: '±hh:mm', note: f.z ? undefined : info('ISO_Z', 'ISO 8601 also allows Z for UTC.') };
      if (f.style === 'nocolon') return { code: '±hhmm' };
      if (f.style === 'hour') return { code: '±hh' };
      return no;
    default:
      return no;
  }
}

function emit(target: TargetDialect, f: Field): Emit {
  // Only Snowflake has a one-letter A/P marker: everywhere else it becomes the two-letter one, and
  // the sample comparison reports the difference.
  if (f.k === 'ampm' && f.short) {
    if (target === 'snowflake') return { code: 'A' };
    const e = emitTarget(target, { ...f, short: false });
    return 'none' in e ? e : { ...e, as: { ...((e.as ?? { ...f, short: false }) as Extract<Field, { k: 'ampm' }>), short: false } };
  }
  return emitTarget(target, f);
}

function emitTarget(target: TargetDialect, f: Field): Emit {
  switch (target) {
    case 'java':
      return emitJava(f, false);
    case 'spark':
      return emitJava(f, true);
    case 'snowflake':
      return emitSnowflake(f);
    case 'postgresql':
      return emitPostgres(f);
    case 'python':
      return emitPython(f);
    case 'bigquery':
      return emitBigQuery(f);
    case 'iso8601':
      return emitIso(f);
  }
}

// --- Literal quoting -------------------------------------------------------------------------

function quoteLiteral(target: TargetDialect, text: string): { code: string; dropped?: string } {
  if (!text) return { code: '' };
  switch (target) {
    case 'python':
    case 'bigquery':
      return { code: text.replace(/%/g, '%%') };
    case 'iso8601':
      return { code: text };
    case 'java':
    case 'spark': {
      // Letters and reserved characters go in quotes; a quote is written ''.
      let out = '';
      let run = '';
      const flush = () => {
        if (run) out += `'${run.replace(/'/g, "''")}'`;
        run = '';
      };
      for (const ch of text) {
        if (/[A-Za-z[\]{}#]/.test(ch)) run += ch;
        else if (ch === "'" && run) run += ch;
        else {
          flush();
          out += ch === "'" ? "''" : ch;
        }
      }
      flush();
      return { code: out };
    }
    case 'snowflake':
    case 'postgresql': {
      let out = '';
      let run = '';
      let dropped = '';
      const flush = () => {
        if (run) out += `"${run}"`;
        run = '';
      };
      for (const ch of text) {
        if (/[A-Za-z]/.test(ch)) run += ch;
        else if (ch === '"' || ch === '\\') {
          if (target === 'snowflake') {
            if (ch === '"') { dropped += ch; continue; }
            flush();
            out += ch;
          } else if (run) run += '\\' + ch;
          else out += ch === '"' ? '\\"' : '\\';
        } else {
          flush();
          out += ch;
        }
      }
      flush();
      return dropped ? { code: out, dropped } : { code: out };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------------------------

export type CellStatus = 'exact' | 'lossy' | 'none';
export interface Equivalent {
  code: string | null;
  status: CellStatus;
  /** Why there is no equivalent, or what differs. */
  reason?: string;
}
export interface TokenRow {
  raw: string;
  kind: 'field' | 'literal' | 'unknown' | 'marker';
  meaning: string;
  sample: string;
  equivalents: Partial<Record<TargetDialect, Equivalent>>;
}
export type TargetStatus = 'exact' | 'lossy' | 'incomplete';
export interface TargetResult {
  dialect: TargetDialect;
  label: string;
  pattern: string;
  sample: string;
  status: TargetStatus;
  diagnostics: Diagnostic[];
}
export interface TranslateOutput {
  from: Source;
  sampleLabel: string;
  sourceSample: string;
  tokens: TokenRow[];
  targets: TargetResult[];
  /**
   * An example date: every reading of it (#150). With one reading, `tokens` and `targets` are
   * that reading's; with several they are empty until the user chooses one.
   */
  readings?: ExampleReading[];
}

type Item = { field: Field } | { lit: string };

function renderSequence(items: Item[], precision: number, at: Instant = SAMPLE): string {
  let out = '';
  let lastNumber: number | null = null;
  for (const it of items) {
    if ('lit' in it) {
      out += it.lit;
      continue;
    }
    if (it.field.k === 'ordinal') {
      const suffix = lastNumber === null ? '' : ordinalSuffix(lastNumber);
      out += it.field.c === 'upper' ? suffix.toUpperCase() : suffix;
      continue;
    }
    const text = renderField(it.field, precision, at);
    out += text;
    lastNumber = /^\s*\d+$/.test(text) ? Number(text) : null;
  }
  return out;
}

function sequenceKey(items: Item[]): string {
  const parts: string[] = [];
  let lit = '';
  for (const it of items) {
    if ('lit' in it) lit += it.lit;
    else {
      if (lit) parts.push(`L:${lit}`);
      lit = '';
      parts.push(`F:${fieldKey(it.field)}`);
    }
  }
  if (lit) parts.push(`L:${lit}`);
  return parts.join('|');
}

function sourceItems(tokens: SrcToken[]): Item[] {
  return tokens.flatMap((t): Item[] => (t.field ? [{ field: t.field }] : t.literal ? [{ lit: t.literal }] : []));
}

function lints(dialect: Dialect, tokens: SrcToken[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const fields = tokens.filter((t) => t.field).map((t) => t.field!);
  const has = (pred: (f: Field) => boolean) => fields.some(pred);
  const raw = (pred: (f: Field) => boolean) => tokens.find((t) => t.field && pred(t.field))?.raw ?? '';
  const twelve = (f: Field) => f.k === 'hour' && (f.clock === '12' || f.clock === '0-11');
  const isAmPm = (f: Field) => f.k === 'ampm';
  if (has(twelve) && !has(isAmPm))
    out.push(diag('warning', 'HOUR12_NO_MERIDIEM', `${raw(twelve)} is a 12-hour clock but the pattern has no AM/PM marker, so 03:00 and 15:00 print the same. Use a 24-hour hour or add an AM/PM marker.`));
  if (has(isAmPm) && !has(twelve) && has((f) => f.k === 'hour'))
    out.push(diag('warning', 'MERIDIEM_WITH_24H', `${raw(isAmPm)} is combined with a 24-hour hour, so 15:00 prints as "15 PM".${dialect === 'snowflake' ? ' Snowflake rejects AM/PM with HH24.' : ''}`));
  const weekYear = (f: Field) => f.k === 'year' && f.basis !== 'cal';
  const calendar = (f: Field) => f.k === 'month' || f.k === 'monthName' || f.k === 'day';
  if (has(weekYear) && has(calendar))
    out.push(diag('warning', 'WEEK_YEAR', `${raw(weekYear)} is a week-based year, not the calendar year. Next to a month and day it is almost always a bug: on 2024-12-30 it prints 2025. Use ${{ java: 'yyyy', spark: 'yyyy', python: '%Y', bigquery: '%Y', postgresql: 'YYYY', snowflake: 'YYYY' }[dialect]} for the calendar year.`));
  if ((dialect === 'java' || dialect === 'spark') && tokens.some((t) => t.field && /^D{1,3}$/.test(t.raw)) && has((f) => f.k === 'month' || f.k === 'monthName'))
    out.push(diag('warning', 'DAY_OF_YEAR', `${tokens.find((t) => /^D{1,3}$/.test(t.raw))!.raw} is the day of year (67 on 7 March), not the day of month. Use dd for the day of month.`));
  const minute = (f: Field) => f.k === 'minute';
  if (has(minute) && !has((f) => f.k === 'hour') && has((f) => f.k === 'year' || f.k === 'day'))
    out.push(diag('warning', 'MINUTE_NOT_MONTH', `${raw(minute)} is minutes, but the pattern has no hour. For the month use ${{ java: 'MM', spark: 'MM', python: '%m', bigquery: '%m', postgresql: 'MM', snowflake: 'MM' }[dialect]}.`));
  for (let k = 2; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.field?.k === 'month' && tokens[k - 1]?.literal === ':' && tokens[k - 2]?.field?.k === 'hour')
      out.push(diag('warning', 'MONTH_NOT_MINUTE', `${t.raw} after ${tokens[k - 2]!.raw}: is the month, not minutes. Minutes are ${dialect === 'snowflake' || dialect === 'postgresql' ? 'MI' : dialect === 'python' || dialect === 'bigquery' ? '%M' : 'mm'}.`));
  }
  if (dialect === 'snowflake' || dialect === 'postgresql') {
    const letters = tokens.filter((t) => t.literal !== undefined && t.raw === t.literal && /[A-Za-z]/.test(t.raw));
    if (letters.length)
      out.push(diag('warning', 'UNQUOTED_LETTER', `${letters.map((t) => t.raw.trim()).join(', ')}: not ${dialect === 'snowflake' ? 'a Snowflake element' : 'a PostgreSQL pattern'}, so ${letters.length === 1 ? 'it is' : 'they are'} copied as text. Put literal text in double quotes ("T"); unquoted letters can turn into elements.`));
  }
  return out;
}

/** What the source tokens were read from: a dialect's pattern, or an example date (#150). */
interface SourceCtx {
  /** Names the source in notes: "Snowflake", or "the example". */
  label: string;
  precision: number;
  at: Instant;
}

function translateTo(target: TargetDialect, src: SourceCtx, tokens: SrcToken[], rows: TokenRow[]): TargetResult {
  const label = DIALECT_LABELS[target];
  const diagnostics: Diagnostic[] = [];
  const items: Item[] = [];
  let incomplete = false;
  let lossy = false;
  const srcPrec = src.precision;
  const tgtPrec = PRECISION[target];
  const at = src.at;
  const set = (idx: number, e: Equivalent) => {
    rows[idx]!.equivalents[target] = e;
  };
  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx]!;
    if (t.unknown) {
      incomplete = true;
      set(idx, { code: null, status: 'none', reason: 'Unknown in the source dialect.' });
      continue;
    }
    if (!t.field) {
      if (!t.literal) {
        set(idx, { code: '', status: 'exact' });
        continue;
      }
      const q = quoteLiteral(target, t.literal);
      if (q.dropped) {
        incomplete = true;
        diagnostics.push(diag('warning', 'LITERAL_UNSUPPORTED', `${label} documents no way to write ${q.dropped} inside a format; it was left out.`, target));
      }
      items.push({ lit: t.literal.replace(/"/g, target === 'snowflake' ? '' : '"') });
      set(idx, { code: q.code, status: q.dropped ? 'none' : 'exact' });
      continue;
    }
    // BigQuery prints a fraction only inside %E<n>S.
    if (target === 'bigquery' && t.field.k === 'second' && tokens[idx + 1]?.literal === '.' && tokens[idx + 1]?.raw !== undefined && tokens[idx + 2]?.field?.k === 'fraction') {
      const frac = tokens[idx + 2]!.field as Extract<Field, { k: 'fraction' }>;
      const code = `%E${frac.n}S`;
      const seq: Item[] = [{ field: { k: 'second', w: 2 } }, { lit: '.' }, { field: frac }];
      const notes: string[] = [];
      if (t.field.w !== 2) notes.push(`${t.raw} has no leading zero; ${code} pads seconds to 2 digits.`);
      const before = renderSequence([{ field: t.field }, { lit: '.' }, { field: frac }], srcPrec, at);
      const after = renderSequence(seq, tgtPrec, at);
      if (before !== after) notes.push(`Sample: ${JSON.stringify(before)} in ${src.label}, ${JSON.stringify(after)} in BigQuery${frac.n > 6 ? ' (microsecond precision)' : ''}.`);
      if (notes.length) {
        lossy = true;
        diagnostics.push(diag('warning', frac.n > 6 ? 'FRACTION_PRECISION' : 'OUTPUT_DIFFERS', `${t.raw}…${tokens[idx + 2]!.raw} → ${code}: ${notes.join(' ')}`, target));
      }
      items.push(...seq);
      const st: CellStatus = notes.length ? 'lossy' : 'exact';
      set(idx, { code, status: st });
      set(idx + 1, { code: `(in ${code})`, status: 'exact' });
      set(idx + 2, { code: `(in ${code})`, status: st });
      idx += 2;
      continue;
    }
    const e = emit(target, t.field);
    if ('none' in e) {
      incomplete = true;
      diagnostics.push(diag('warning', 'NO_EQUIVALENT', `${t.raw} (${describeField(t.field).toLowerCase()}): ${e.none}`, target));
      set(idx, { code: null, status: 'none', reason: e.none });
      continue;
    }
    const as = e.as ?? t.field;
    items.push({ field: as });
    let status: CellStatus = 'exact';
    let reason: string | undefined;
    if (e.note) {
      diagnostics.push(diag(e.note.level, e.note.code, `${t.raw} → ${e.code}: ${e.note.message}`, target));
      if (e.note.level !== 'info') { status = 'lossy'; reason = e.note.message; }
    }
    // A warning note already explains the difference. An info note explains a key difference
    // (e.g. year padding before 1000), but a different sample output is still reported.
    if (!e.note || e.note.level === 'info') {
      const a = renderField(t.field, srcPrec, at);
      const b = renderField(as, tgtPrec, at);
      const sameKey = fieldKey(as) === fieldKey(t.field);
      if (a !== b || (!sameKey && !e.note)) {
        status = 'lossy';
        const msg = a !== b
          ? `${t.raw} prints ${JSON.stringify(a)} in ${src.label}; ${e.code} prints ${JSON.stringify(b)} in ${label}.${t.field.k === 'fraction' ? ` ${label} holds ${tgtPrec} fraction digits.` : ''}`
          : `Not identical: ${describeField(t.field).toLowerCase()} becomes ${describeField(as).toLowerCase()}. Same on the sample, different on other dates.`;
        reason = msg;
        diagnostics.push(diag('warning', t.field.k === 'fraction' ? 'FRACTION_PRECISION' : 'OUTPUT_DIFFERS', `${t.raw} → ${e.code}: ${msg}`, target));
      }
    }
    if (status === 'lossy') lossy = true;
    set(idx, { code: e.code, status, ...(reason ? { reason } : {}) });
  }
  // Serialize: merge adjacent literals so quoting is applied once per run.
  let pattern = '';
  let pending = '';
  const emitted: Array<{ code: string } | { lit: string }> = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    const eq = rows[idx]!.equivalents[target];
    const t = tokens[idx]!;
    if (!eq || eq.code === null || eq.code.startsWith('(in ')) continue;
    if (!t.field && t.literal !== undefined) emitted.push({ lit: target === 'snowflake' ? t.literal.replace(/"/g, '') : t.literal });
    else emitted.push({ code: eq.code });
  }
  for (const part of emitted) {
    if ('lit' in part) pending += part.lit;
    else {
      pattern += quoteLiteral(target, pending).code + part.code;
      pending = '';
    }
  }
  pattern += quoteLiteral(target, pending).code;

  // Read the result back with the target tokenizer: adjacent tokens can merge (MM + M = MMM).
  if (target !== 'iso8601' && pattern) {
    const back = tokenize(target, pattern);
    const backItems = back.fatal ? null : sourceItems(back.tokens);
    if (!backItems || back.tokens.some((t) => t.unknown) || sequenceKey(backItems) !== sequenceKey(items)) {
      lossy = true;
      diagnostics.push(diag('warning', 'REREAD_MISMATCH', `${label} would read ${JSON.stringify(pattern)} differently than intended: adjacent elements merge or a literal is taken as an element. Add a separator between them.`, target));
    }
  }
  if (target === 'iso8601')
    diagnostics.push(diag('info', 'ISO_NOTATION', 'ISO 8601 is a reference notation, not a format string a function accepts.', target));
  return {
    dialect: target,
    label,
    pattern,
    sample: renderSequence(items, tgtPrec, at),
    status: incomplete ? 'incomplete' : lossy ? 'lossy' : 'exact',
    diagnostics,
  };
}

// ---------------------------------------------------------------------------------------------
// An example date (#150): read a pasted date or time into the same Field list a pattern gives,
// then translate it like any pattern. Every target is checked by formatting the date it was read
// as: the result must give back the pasted text exactly.
// ---------------------------------------------------------------------------------------------

/** The source choice that reads a pasted date or time instead of a format string. */
export const EXAMPLE = 'example' as const;
export type Source = Dialect | typeof EXAMPLE;
export const SOURCES: readonly Source[] = [...DIALECTS, EXAMPLE];
export const SOURCE_LABELS: Record<Source, string> = {
  snowflake: DIALECT_LABELS.snowflake,
  spark: DIALECT_LABELS.spark,
  java: DIALECT_LABELS.java,
  python: DIALECT_LABELS.python,
  bigquery: DIALECT_LABELS.bigquery,
  postgresql: DIALECT_LABELS.postgresql,
  example: 'An example date',
};
/** Where an epoch number is converted instead. */
export const EPOCH_TOOL_PATH = '/tools/unix-epoch-converter/';

/** One way to read an example: its fields, the moment they name and notes on what was assumed. */
export interface ExampleReading {
  /** The order of the date parts, such as "Day, month, year"; empty without a date. */
  order: string;
  /** The date as read, such as "Saturday 12 December 2026, 10:30:00 UTC". */
  date: string;
  tokens: TokenRow[];
  targets: TargetResult[];
  diagnostics: Diagnostic[];
}

type Piece = { kind: 'num' | 'word' | 'sep'; text: string; at: number };
type Tok = { raw: string; field?: Field; literal?: string };
type Fail = { fail: Diagnostic };
type NameMatch = { index: number; full: boolean; short: boolean; c: Case };

const AMPM_RE = /^(?:AM|PM|am|pm|A\.M\.|P\.M\.|a\.m\.|p\.m\.)$/;
const ROLE_NAMES = { Y: 'year', M: 'month', D: 'day' } as const;
type Role = keyof typeof ROLE_NAMES;

function lexExample(text: string): { pieces: Piece[] } | Fail {
  const pieces: Piece[] = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const m = /^\d+/.exec(rest) ?? /^[AaPp]\.[Mm]\./.exec(rest) ?? /^[A-Za-z]+/.exec(rest) ?? /^\s+/.exec(rest) ?? /^[-/.,:+]/.exec(rest);
    if (!m) {
      const ch = String.fromCodePoint(rest.codePointAt(0)!);
      return { fail: unreadable(ch, i, 'is not part of a date or time the tool reads') };
    }
    const t = m[0];
    pieces.push({ kind: /^\d/.test(t) ? 'num' : /^[A-Za-z]/.test(t) ? 'word' : 'sep', text: t, at: i });
    i += t.length;
  }
  return { pieces };
}

function unreadable(part: string, at: number, why: string): Diagnostic {
  return diag('error', 'UNREADABLE_PART', `Could not read ${JSON.stringify(part)} at character ${at + 1}: it ${why}. No format was produced.`);
}

function nameCase(w: string): Case | null {
  if (w.length > 1 && w === w.toUpperCase()) return 'upper';
  if (w === w.toLowerCase()) return 'lower';
  if (w[0] === w[0]!.toUpperCase() && w.slice(1) === w.slice(1).toLowerCase()) return 'title';
  return null;
}

/** A full or three-letter English month or weekday name, in upper, lower or title case. */
function matchName(w: string, names: readonly string[]): NameMatch | null {
  const c = nameCase(w);
  if (!c || w.length < 3) return null;
  const lw = w.toLowerCase();
  const index = names.findIndex((n) => n.toLowerCase() === lw || n.slice(0, 3).toLowerCase() === lw);
  if (index < 0) return null;
  return { index, full: names[index]!.toLowerCase() === lw, short: lw.length === 3, c };
}

/** A two-digit number of 10 or more can't show whether the format pads with zeros. */
const widthOf = (t: string): 1 | 2 => (t.length === 1 ? 1 : 2);
const padUnknown = (t: string) => t.length === 2 && t[0] !== '0';

interface TimeRead {
  toks: Tok[];
  hour: number;
  minute: number;
  second: number;
  nanos: string;
  offset: number | null;
  z: boolean;
  pads: string[];
}

/** Reads a time of day from `ps`, which must hold nothing else. */
function readTime(ps: Piece[], compact: boolean): TimeRead | Fail {
  const toks: Tok[] = [];
  const pads: string[] = [];
  const bad = (why: string): Fail => ({ fail: diag('error', 'NOT_A_DATE', `${why} No format was produced.`) });
  const first = ps[0]!;
  let k = 1;
  let hourText: string;
  let minute = 0;
  let second = 0;
  let nanos = '000000000';
  let hasSecond = false;
  let hasMinute = false;
  const hourTok: Tok = { raw: '' };
  if (compact) {
    const t = first.text;
    hourText = t.slice(0, 2);
    hourTok.raw = hourText;
    hourTok.field = { k: 'hour', clock: '24', w: 2 };
    toks.push(hourTok, { raw: t.slice(2, 4), field: { k: 'minute', w: 2 } });
    minute = Number(t.slice(2, 4));
    hasMinute = true;
    if (t.length === 6) {
      toks.push({ raw: t.slice(4, 6), field: { k: 'second', w: 2 } });
      second = Number(t.slice(4, 6));
      hasSecond = true;
    }
  } else {
    hourText = first.text;
    hourTok.raw = hourText;
    hourTok.field = { k: 'hour', clock: '24', w: widthOf(hourText) };
    toks.push(hourTok);
    if (ps[k]?.text === ':' && ps[k + 1]?.kind === 'num') {
      const m = ps[k + 1]!.text;
      if (m.length > 2) return { fail: unreadable(m, ps[k + 1]!.at, 'is too long for minutes') };
      toks.push({ raw: ':', literal: ':' }, { raw: m, field: { k: 'minute', w: widthOf(m) } });
      minute = Number(m);
      hasMinute = true;
      k += 2;
      if (ps[k]?.text === ':' && ps[k + 1]?.kind === 'num') {
        const s = ps[k + 1]!.text;
        if (s.length > 2) return { fail: unreadable(s, ps[k + 1]!.at, 'is too long for seconds') };
        toks.push({ raw: ':', literal: ':' }, { raw: s, field: { k: 'second', w: widthOf(s) } });
        second = Number(s);
        hasSecond = true;
        k += 2;
      }
    }
  }
  if (hasSecond && (ps[k]?.text === '.' || ps[k]?.text === ',') && ps[k + 1]?.kind === 'num') {
    const f = ps[k + 1]!.text;
    if (f.length > 9) return { fail: unreadable(f, ps[k + 1]!.at, 'has more than 9 fraction digits, the most any dialect prints') };
    toks.push({ raw: ps[k]!.text, literal: ps[k]!.text }, { raw: f, field: { k: 'fraction', n: f.length } });
    nanos = f.padEnd(9, '0');
    k += 2;
  }
  // AM/PM, with or without a space before it.
  let pm: boolean | null = null;
  let j = k;
  if (ps[j]?.kind === 'sep' && /^\s+$/.test(ps[j]!.text)) j++;
  if (!compact && ps[j]?.kind === 'word' && AMPM_RE.test(ps[j]!.text)) {
    const w = ps[j]!.text;
    if (j > k) toks.push({ raw: ps[k]!.text, literal: ps[k]!.text });
    toks.push({ raw: w, field: { k: 'ampm', c: w === w.toUpperCase() ? 'upper' : 'lower', dots: w.includes('.') } });
    pm = /^p/i.test(w);
    k = j + 1;
  }
  if (!hasMinute && pm === null) return { fail: unreadable(hourText, first.at, 'is a number without minutes or AM/PM') };
  // UTC offset: Z, ±HH:MM or ±HHMM, with or without a space before it.
  let offset: number | null = null;
  let z = false;
  j = k;
  if (ps[j]?.kind === 'sep' && /^\s+$/.test(ps[j]!.text) && ps[j + 1]) j++;
  const sign = ps[j]?.text;
  if (ps[j]?.kind === 'word' && sign === 'Z') {
    if (j > k) toks.push({ raw: ps[k]!.text, literal: ps[k]!.text });
    toks.push({ raw: 'Z', field: { k: 'offset', style: compact ? 'nocolon' : 'colon', z: true } });
    offset = 0;
    z = true;
    k = j + 1;
  } else if ((sign === '+' || sign === '-') && ps[j + 1]?.kind === 'num') {
    const a = ps[j + 1]!.text;
    let hh: string | undefined;
    let mm: string | undefined;
    let raw = '';
    let style: 'colon' | 'nocolon' = 'nocolon';
    if (a.length === 4) {
      hh = a.slice(0, 2);
      mm = a.slice(2);
      raw = sign + a;
    } else if (a.length === 2 && ps[j + 2]?.text === ':' && ps[j + 3]?.kind === 'num' && ps[j + 3]!.text.length === 2) {
      hh = a;
      mm = ps[j + 3]!.text;
      raw = `${sign}${a}:${mm}`;
      style = 'colon';
    }
    if (hh === undefined || mm === undefined) return { fail: unreadable(text(ps, j), ps[j]!.at, 'is not a UTC offset the tool reads (Z, ±HH:MM or ±HHMM)') };
    if (Number(hh) > 18 || Number(mm) > 59) return bad(`${JSON.stringify(raw)} is not a valid UTC offset (at most ±18:00).`);
    if (j > k) toks.push({ raw: ps[k]!.text, literal: ps[k]!.text });
    toks.push({ raw, field: { k: 'offset', style, z: false } });
    offset = (sign === '-' ? -1 : 1) * (Number(hh) * 60 + Number(mm));
    k = j + (style === 'colon' ? 4 : 2);
  }
  if (k < ps.length) k = firstVisible(ps, k);
  if (k < ps.length) return { fail: unreadable(text(ps, k), ps[k]!.at, 'comes after the time, and the tool reads only an AM/PM marker or a UTC offset there') };
  // Values.
  const h = Number(hourText);
  if (pm !== null) {
    if (h < 1 || h > 12) return bad(`${JSON.stringify(hourText)} is not an hour on a 12-hour clock (1–12).`);
    hourTok.field = { k: 'hour', clock: '12', w: compact ? 2 : widthOf(hourText) };
  } else if (h > 23) return bad(`${JSON.stringify(hourText)} is not an hour (0–23).`);
  if (minute > 59) return bad(`${JSON.stringify(pad(minute, 2))} is not a minute (0–59).`);
  if (second > 59) return bad(`${JSON.stringify(pad(second, 2))} is not a second (0–59).`);
  if (!compact && padUnknown(hourText)) pads.push('hour');
  const hour = pm === null ? h : (h % 12) + (pm ? 12 : 0);
  return { toks, hour, minute, second, nanos, offset, z, pads };
}

/** The text of `ps` from piece `k` on. */
const text = (ps: Piece[], k: number) => ps.slice(k).map((p) => p.text).join('');
/** The first piece from `k` that is not white space, so an error quotes what can't be read. */
const firstVisible = (ps: Piece[], k: number) => (ps[k]?.kind === 'sep' && /^\s+$/.test(ps[k]!.text) && ps[k + 1] ? k + 1 : k);

interface DateRead {
  roles: Role[];
  toks: Tok[];
  year?: number;
  yy?: number;
  month?: number;
  day?: number;
  weekday?: { iso: number; raw: string };
  pads: string[];
  notes: Diagnostic[];
  /** An ISO 8601 or compact date, whose time is zero-padded too. */
  iso?: boolean;
}
type Reason = { kind: 'shape' | 'value'; text: string };

/** Every order of a date part the tool reads, with the parts in each slot. */
function readDate(ps: Piece[]): { readings: DateRead[] } | Fail {
  const lead: Tok[] = [];
  let k = 0;
  let weekday: { iso: number; raw: string; field: Field } | undefined;
  const w0 = ps[0]?.kind === 'word' ? matchName(ps[0].text, WEEKDAYS) : null;
  if (w0) {
    weekday = { iso: w0.index + 1, raw: ps[0]!.text, field: { k: 'weekdayName', full: w0.full, c: w0.c, pad: false } };
    lead.push({ raw: ps[0]!.text, field: weekday.field });
    k = 1;
  }
  // Slots: literal separators and date parts in the order they were written.
  type Comp = { text: string; at: number; name?: NameMatch };
  const comps: Comp[] = [];
  type Slot = { lit: string } | { comp: number };
  const slots: Slot[] = [];
  for (; k < ps.length; k++) {
    const p = ps[k]!;
    if (p.kind === 'sep') slots.push({ lit: p.text });
    else if (p.kind === 'num') {
      comps.push({ text: p.text, at: p.at });
      slots.push({ comp: comps.length - 1 });
    } else {
      const name = matchName(p.text, MONTHS);
      if (!name) return { fail: unreadable(p.text, p.at, matchName(p.text, WEEKDAYS) ? 'is a weekday name, which the tool reads only at the start' : 'is not an English month or weekday name') };
      comps.push({ text: p.text, at: p.at, name });
      slots.push({ comp: comps.length - 1 });
    }
  }
  if (!comps.length) return { fail: diag('error', 'NOT_A_DATE', 'A weekday name alone is not a date. No format was produced.') };
  // A compact 20261212 splits into three parts with nothing between them.
  const kinds = comps.map((c) => (c.name ? 'N' : 'n')).join('');
  let layouts: Array<{ roles: Role[]; parts: Comp[]; slots: Slot[] }>;
  if (kinds === 'n' && comps[0]!.text.length === 8) {
    const t = comps[0]!.text;
    const at = comps[0]!.at;
    const split = (a: number, b: number): Comp[] => [
      { text: t.slice(0, a), at },
      { text: t.slice(a, b), at: at + a },
      { text: t.slice(b), at: at + b },
    ];
    const three = slots.flatMap((s): Slot[] => ('comp' in s ? [{ comp: 0 }, { comp: 1 }, { comp: 2 }] : [s]));
    layouts = [
      { roles: ['Y', 'M', 'D'], parts: split(4, 6), slots: three },
      { roles: ['D', 'M', 'Y'], parts: split(2, 4), slots: three },
      { roles: ['M', 'D', 'Y'], parts: split(2, 4), slots: three },
    ];
  } else {
    const orders: Record<string, string[]> = {
      nnn: ['YMD', 'DMY', 'MDY'],
      Nnn: ['MDY'],
      nNn: ['DMY', 'YMD'],
      nn: ['YM', 'MY'],
      Nn: ['MY', 'MD'],
      nN: ['DM', 'YM'],
      n: ['Y'],
    };
    const list = orders[kinds];
    if (!list) {
      const firstName = comps.filter((c) => c.name);
      const why = firstName.length > 1
        ? `it has ${firstName.length} month names`
        : `it has ${comps.length} parts in an order the tool does not read; it reads a day, month and year (or two of them) in a common order`;
      return { fail: diag('error', 'NOT_A_DATE', `Could not read the date ${JSON.stringify(text(ps, w0 ? 1 : 0).trim())}: ${why}. No format was produced.`) };
    }
    layouts = list.map((o) => ({ roles: o.split('') as Role[], parts: comps, slots }));
  }
  const readings: DateRead[] = [];
  const reasons: Reason[][] = [];
  for (const L of layouts) {
    const why: Reason[] = [];
    const r: DateRead = { roles: L.roles, toks: [...lead], pads: [], notes: [] };
    const fields: Field[] = [];
    L.roles.forEach((role, i) => {
      const c = L.parts[i]!;
      const q = JSON.stringify(c.text);
      if (role === 'Y') {
        if (c.name) why.push({ kind: 'shape', text: `${q} is not a year` });
        else if (c.text.length === 4) {
          r.year = Number(c.text);
          fields.push({ k: 'year', w: 4, basis: 'cal' });
        } else if (c.text.length === 2 && L.roles.length === 3) {
          r.yy = Number(c.text);
          fields.push({ k: 'year', w: 2, basis: 'cal' });
        } else if (kinds === 'n' && c.text.length !== 4)
          why.push({ kind: 'shape', text: `${q} is a run of ${c.text.length} digit${c.text.length === 1 ? '' : 's'}; the tool reads 4 (a year) or 8 (such as 20261212)` });
        else why.push({ kind: 'shape', text: `${q} is not a year (${L.roles.length === 3 ? '4 or 2 digits' : '4 digits'})` });
      } else if (role === 'M') {
        if (c.name) {
          r.month = c.name.index + 1;
          // "May" is both the full and the short name: follow the weekday, else assume short.
          const both = c.name.full && c.name.short;
          const full = both ? weekday?.field.k === 'weekdayName' && weekday.field.full : c.name.full;
          if (both)
            r.notes.push(diag('info', 'NAME_FORM_ASSUMED', `${q} is both the full and the short month name, so the tool assumes the ${full ? 'full' : 'short'} form${weekday ? ', like the weekday' : ''}. A date in another month would tell them apart.`));
          fields.push({ k: 'monthName', full, c: c.name.c, pad: false });
        } else if (c.text.length > 2) why.push({ kind: 'shape', text: `${q} is not a month (1–12)` });
        else if (Number(c.text) < 1 || Number(c.text) > 12) why.push({ kind: 'value', text: `${q} is not a month (1–12)` });
        else {
          r.month = Number(c.text);
          if (padUnknown(c.text)) r.pads.push('month');
          fields.push({ k: 'month', w: widthOf(c.text) });
        }
      } else {
        if (c.name || c.text.length > 2) why.push({ kind: 'shape', text: `${q} is not a day of the month (1–31)` });
        else if (Number(c.text) < 1 || Number(c.text) > 31) why.push({ kind: 'value', text: `${q} is not a day of the month (1–31)` });
        else {
          r.day = Number(c.text);
          if (padUnknown(c.text)) r.pads.push('day');
          fields.push({ k: 'day', w: widthOf(c.text) });
        }
      }
    });
    if (!why.length && r.day !== undefined && r.month !== undefined) {
      const y = r.year ?? (r.yy !== undefined ? 2000 + r.yy : 2024);
      const max = daysInMonth(y, r.month);
      if (r.day > max) {
        const when = r.year !== undefined ? `${MONTHS[r.month - 1]} ${r.year}` : r.yy !== undefined ? `${MONTHS[r.month - 1]} ’${pad(r.yy, 2)}` : MONTHS[r.month - 1];
        why.push({ kind: 'value', text: `${when} has ${max} days, so ${JSON.stringify(L.parts[L.roles.indexOf('D')]!.text)} is not a day of it` });
      }
    }
    if (weekday && (r.day === undefined || (r.year === undefined && r.yy === undefined)))
      why.push({ kind: 'shape', text: `a weekday name needs a day, month and year to check it against` });
    if (why.length) {
      reasons.push(why);
      continue;
    }
    let fi = 0;
    for (const s of L.slots) {
      if ('lit' in s) r.toks.push({ raw: s.lit, literal: s.lit });
      else r.toks.push({ raw: L.parts[s.comp]!.text, field: fields[fi++]! });
    }
    if (weekday) r.weekday = { iso: weekday.iso, raw: weekday.raw };
    // A compact date is fixed-width, and ISO 8601 (2026-12-12) always pads: nothing is assumed.
    const iso = ['YMD', 'YM'].includes(L.roles.join('')) && r.year !== undefined && L.slots.every((x) => !('lit' in x) || x.lit === '-');
    if (L.parts !== comps || iso) r.pads = [];
    r.iso = iso || L.parts !== comps;
    readings.push(r);
  }
  if (!readings.length) {
    // Report why the closest orders failed: wrong values beat parts of the wrong length.
    const valueOnly = reasons.filter((rs) => rs.every((x) => x.kind === 'value'));
    const pick = (valueOnly.length ? valueOnly : reasons).flat().map((x) => x.text);
    const unique = [...new Set(pick)];
    return { fail: diag('error', 'NOT_A_DATE', `No reading of the date is valid: ${unique.join('; ')}. No format was produced.`) };
  }
  return { readings };
}

interface RawReading {
  order: string;
  date: string;
  tokens: SrcToken[];
  at: Instant;
  notes: Diagnostic[];
}

function mergeLiterals(toks: Tok[]): SrcToken[] {
  const out: SrcToken[] = [];
  for (const t of toks) {
    if (t.field) out.push({ raw: t.raw, field: t.field });
    else if (t.literal) pushLiteral(out, t.literal);
  }
  return out;
}

/** Reads an example date or time into every valid reading, or says which part it could not read. */
export function readExample(input: string): { readings: RawReading[] } | (Fail & { epoch?: boolean }) {
  const t = input.trim();
  if (/^\d{10}$/.test(t) || /^\d{13}$/.test(t))
    return {
      epoch: true,
      fail: diag('error', 'EPOCH_NUMBER', `${t} looks like a Unix epoch number in ${t.length === 10 ? 'seconds' : 'milliseconds'}, not a date written as text, so it has no format string. Convert it with the Unix Epoch Converter.`),
    };
  const lexed = lexExample(t);
  if ('fail' in lexed) return lexed;
  const ps = lexed.pieces;
  // The time starts at the first hour: a number before ":" or AM/PM, or after a compact date's T.
  let ts = -1;
  let compact = false;
  for (let k = 0; k < ps.length; k++) {
    const p = ps[k]!;
    if (p.kind === 'word' && p.text === 'T' && ps[k - 1]?.kind === 'num' && ps[k - 1]!.text.length === 8 && ps[k + 1]?.kind === 'num' && [4, 6].includes(ps[k + 1]!.text.length)) {
      ts = k + 1;
      compact = true;
      break;
    }
    if (p.kind !== 'num' || p.text.length > 2 || ps[k - 1]?.text === ':') continue;
    const next = ps[k + 1];
    const after = next?.kind === 'sep' && /^\s+$/.test(next.text) ? ps[k + 2] : next;
    if (next?.text === ':' || (after?.kind === 'word' && AMPM_RE.test(after.text))) {
      ts = k;
      break;
    }
  }
  const dateEnd = ts < 0 ? ps.length : ts;
  // Separators and one T between the date and the time are literal text.
  let cut = dateEnd;
  if (ts >= 0) {
    while (cut > 0 && ps[cut - 1]!.kind === 'sep') cut--;
    if (cut > 0 && ps[cut - 1]!.text === 'T') {
      cut--;
      while (cut > 0 && ps[cut - 1]!.kind === 'sep') cut--;
    }
  }
  const between: Tok[] = ps.slice(cut, dateEnd).map((p) => ({ raw: p.text, literal: p.text }));
  let dates: DateRead[] = [{ roles: [], toks: [], pads: [], notes: [] }];
  if (cut > 0) {
    const d = readDate(ps.slice(0, cut));
    if ('fail' in d) return d;
    dates = d.readings;
  } else if (ts < 0) return { fail: diag('error', 'NOT_A_DATE', 'No date or time found. No format was produced.') };
  let time: TimeRead | null = null;
  if (ts >= 0) {
    const r = readTime(ps.slice(ts), compact);
    if ('fail' in r) return r;
    time = r;
  }
  const readings: RawReading[] = [];
  const weekdayReasons: string[] = [];
  const seen = new Set<string>();
  for (const d of dates) {
    const toks = [...d.toks, ...between, ...(time?.toks ?? [])];
    const tokens = mergeLiterals(toks);
    // Century of a two-digit year: 20xx, or 19xx when only that matches the weekday.
    let year = d.year ?? (d.yy !== undefined ? 2000 + d.yy : SAMPLE.year);
    const month = d.month ?? (d.day !== undefined || d.year !== undefined || d.yy !== undefined ? 1 : SAMPLE.month);
    const day = d.day ?? (d.month !== undefined || d.year !== undefined ? 1 : SAMPLE.day);
    const build = (y: number) =>
      makeInstant({
        year: y,
        month,
        day,
        hour: time?.hour ?? 0,
        minute: time?.minute ?? 0,
        second: time?.second ?? 0,
        nanos: time?.nanos ?? '000000000',
        offsetMinutes: time?.offset ?? 0,
      });
    let at = build(year);
    if (d.weekday && at.isoWeekday !== d.weekday.iso) {
      const alt = d.yy !== undefined ? build(1900 + d.yy) : null;
      if (alt && alt.isoWeekday === d.weekday.iso) {
        year = alt.year;
        at = alt;
      } else {
        weekdayReasons.push(`${JSON.stringify(d.weekday.raw)} does not match ${day} ${MONTHS[month - 1]} ${d.yy !== undefined ? `’${pad(d.yy, 2)}` : year}, which is a ${WEEKDAYS[at.isoWeekday - 1]}`);
        continue;
      }
    }
    // A reading must print the example back exactly; anything else is a bug in this reader.
    if (renderSequence(sourceItems(tokens), 9, at) !== t) continue;
    const key = sequenceKey(sourceItems(tokens));
    if (seen.has(key)) continue;
    seen.add(key);
    const notes: Diagnostic[] = [...d.notes];
    if (d.yy !== undefined)
      notes.push(diag('info', 'TWO_DIGIT_YEAR', `${JSON.stringify(pad(d.yy, 2))} is a two-digit year. The formats write it back as ${pad(d.yy, 2)}, but when text like this is read into a date, each dialect picks the century in its own way. Prefer a four-digit year.`));
    const pads = [...d.pads, ...(d.iso ? [] : time?.pads ?? [])];
    if (pads.length)
      notes.push(diag('info', 'PADDING_ASSUMED', `The ${pads.join(' and ')} ${pads.length === 1 ? 'is' : 'are'} 10 or more, so the example can't show whether the format pads with a zero (03 or 3). The tool assumes it does. An example such as 2026-03-04 03:04 would tell.`));
    if (!d.roles.length) notes.push(diag('info', 'TIME_ONLY', 'No date: the formats cover the time of day only.'));
    readings.push({ order: describeOrder(d.roles), date: describeInstant(d, at, time), tokens, at, notes });
  }
  if (!readings.length)
    return { fail: diag('error', 'NOT_A_DATE', `No reading of the date is valid: ${[...new Set(weekdayReasons)].join('; ')}. No format was produced.`) };
  return { readings };
}

function describeOrder(roles: Role[]): string {
  if (!roles.length) return '';
  const s = roles.map((r) => ROLE_NAMES[r]).join(', ');
  return s[0]!.toUpperCase() + s.slice(1);
}

function describeInstant(d: DateRead, at: Instant, time: TimeRead | null): string {
  const parts: string[] = [];
  const year = d.yy !== undefined ? `’${pad(d.yy, 2)}` : d.year !== undefined ? String(at.year) : '';
  if (d.roles.length) {
    const words = [
      d.weekday ? WEEKDAYS[at.isoWeekday - 1] : '',
      d.day !== undefined ? String(at.day) : '',
      d.month !== undefined ? MONTHS[at.month - 1] : '',
      year,
    ].filter(Boolean);
    parts.push(words.join(' '));
  }
  if (time) {
    const frac = time.toks.find((x) => x.field?.k === 'fraction');
    const hasSecond = time.toks.some((x) => x.field?.k === 'second');
    let s = `${pad(at.hour, 2)}:${pad(at.minute, 2)}${hasSecond ? `:${pad(at.second, 2)}` : ''}${frac ? `.${frac.raw}` : ''}`;
    if (time.offset !== null) {
      const o = time.offset;
      s += o === 0 ? ' UTC' : ` UTC${o < 0 ? '−' : '+'}${pad(Math.floor(Math.abs(o) / 60), 2)}:${pad(Math.abs(o) % 60, 2)}`;
    }
    parts.push(s);
  }
  return parts.join(', ');
}

function tokenRows(tokens: SrcToken[], src: SourceCtx, unknownLabel: string): TokenRow[] {
  const rows: TokenRow[] = tokens.map((t) => ({
    raw: t.raw,
    kind: t.unknown ? 'unknown' : t.field ? 'field' : t.literal ? 'literal' : 'marker',
    meaning: t.unknown
      ? `Not a ${unknownLabel} element${t.note ? `. ${t.note}` : ''}`
      : t.field
        ? describeField(t.field) + (t.note ? `. ${t.note}` : '')
        : t.literal
          ? `Literal text${t.note ? `. ${t.note}` : ''}`
          : t.note ?? 'Marker',
    sample: t.field ? (t.field.k === 'ordinal' ? '' : renderField(t.field, src.precision, src.at)) : t.literal ?? '',
    equivalents: {},
  }));
  // Ordinal suffixes depend on the preceding number.
  for (let k = 0; k < tokens.length; k++)
    if (tokens[k]!.field?.k === 'ordinal')
      rows[k]!.sample = renderSequence(sourceItems(tokens.slice(0, k + 1)), src.precision, src.at).slice(renderSequence(sourceItems(tokens.slice(0, k)), src.precision, src.at).length);
  return rows;
}

/** Translates one reading of an example, then checks each target prints the example back. */
function translateReading(r: RawReading, text: string): ExampleReading {
  const src: SourceCtx = { label: 'the example', precision: 9, at: r.at };
  const rows = tokenRows(r.tokens, src, 'date');
  const hasZ = r.tokens.some((t) => t.field?.k === 'offset' && t.field.z);
  const targets = TARGETS.map((target) => {
    const res = translateTo(target, src, r.tokens, rows);
    if (res.sample !== text) {
      const hint = hasZ && !res.sample.includes('Z') && target !== 'iso8601' ? ' If the values are always UTC, write Z as quoted literal text instead.' : '';
      res.diagnostics.unshift(diag('warning', 'ROUND_TRIP', `Formatting ${r.date} with ${res.pattern ? JSON.stringify(res.pattern) : 'this'} gives ${JSON.stringify(res.sample)}, not the example ${JSON.stringify(text)}.${hint}`, target));
      if (res.status === 'exact') res.status = 'lossy';
    }
    return res;
  });
  return { order: r.order, date: r.date, tokens: rows, targets, diagnostics: r.notes };
}

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}

export function translateFormat(input: TranslateInput, options: TranslateOptions): ToolResult<TranslateOutput> {
  const fail = (code: string, message: string): ToolResult<TranslateOutput> => ({ ok: false, diagnostics: [diag('error', code, message)] });
  if (!SOURCES.includes(options.from)) return fail('INVALID_OPTIONS', 'Choose a source dialect.');
  const pattern = input.pattern;
  if (pattern.length > MAX_INPUT_BYTES || utf8Length(pattern) > MAX_INPUT_BYTES)
    return fail('INPUT_LIMIT', `The ${options.from === EXAMPLE ? 'example' : 'format string'} exceeds 2 KiB of UTF-8 text.`);
  const from = options.from;
  if (from === EXAMPLE) {
    if (!pattern.trim()) return fail('EMPTY_INPUT', 'Enter an example date or time, such as 2026-12-12 10:30:00.');
    const ex = readExample(pattern);
    if ('fail' in ex) return { ok: false, diagnostics: [ex.fail] };
    const text = pattern.trim();
    const readings = ex.readings.map((r) => translateReading(r, text));
    const one = readings.length === 1 ? readings[0]! : null;
    return {
      ok: true,
      diagnostics: one ? one.diagnostics : [],
      output: {
        from,
        sampleLabel: one ? one.date : `${readings.length} readings`,
        sourceSample: text,
        tokens: one ? one.tokens : [],
        targets: one ? one.targets : [],
        readings,
      },
    };
  }
  if (!pattern.trim()) return fail('EMPTY_INPUT', 'Enter a date format string, such as YYYY-MM-DD HH24:MI:SS.');
  // A pasted date is not a format string: say so rather than translating its letters (#150).
  if (/\d/.test(pattern)) {
    const ex = readExample(pattern);
    if ('readings' in ex)
      return fail('LOOKS_LIKE_A_DATE', `This looks like a date or time, not a ${DIALECT_LABELS[from]} format string. Choose ${SOURCE_LABELS.example} as the source to work out its format.`);
    if (ex.epoch) return { ok: false, diagnostics: [ex.fail] };
  }
  const read = tokenize(from, pattern);
  if (read.fatal) return { ok: false, diagnostics: [read.fatal] };
  const tokens = read.tokens;
  if (!tokens.some((t) => t.field || t.unknown))
    return fail('NO_FIELDS', `No ${DIALECT_LABELS[from]} date or time elements found. Check the source dialect.`);
  const src: SourceCtx = { label: DIALECT_LABELS[from], precision: PRECISION[from], at: SAMPLE };
  const rows = tokenRows(tokens, src, DIALECT_LABELS[from]);
  const targets = TARGETS.filter((t) => t !== from).map((t) => translateTo(t, src, tokens, rows));
  return {
    ok: true,
    diagnostics: [...read.diagnostics, ...lints(from, tokens)],
    output: {
      from,
      sampleLabel: SAMPLE_LABEL,
      sourceSample: renderSequence(sourceItems(tokens), PRECISION[from]),
      tokens: rows,
      targets,
    },
  };
}
