import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const ORC03_MAX_INPUT_BYTES = 1024;

export interface TimezoneInput {
  instant: string;
}

export type Occurrence = 'earlier' | 'later';

export interface TimezoneOptions {
  /** Destination IANA timezone. */
  timezone: string;
  /** IANA timezone a wall time without an offset was recorded in (#4). Ignored for an explicit instant. */
  sourceTimezone?: string;
  /** Which of two instants a repeated wall time (a DST fall-back) means. Defaults to the earlier one. */
  occurrence?: Occurrence;
}

/** How a wall time without an offset was read (#4). */
export interface WallTimeSource {
  timezone: string;
  /** The wall time as entered, normalized: YYYY-MM-DDTHH:mm:ss[.fff]. */
  wallTime: string;
  /** The source zone's offset at the chosen instant. */
  offset: string;
  /** Every UTC instant this wall time maps to: one, or two at a fall-back. */
  occurrences: string[];
  /** 'only', or which of two occurrences was used. */
  chosen: 'only' | Occurrence;
}

export interface TimezoneOutput {
  utc: string;
  timezone: string;
  localTime: string;
  localIso: string | null;
  offset: string;
  unixSeconds: number;
  unixMilliseconds: number;
  /** Set when the input was a wall time read in a source timezone; null for an explicit instant. */
  source: WallTimeSource | null;
  note: string;
}

const ISO_INSTANT_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
/** A wall time with no offset: date, then T or a space, then HH:mm with optional seconds and fractional seconds. */
const WALL_TIME_REGEX = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
const DAY_MS = 86_400_000;

/**
 * Abbreviations that are not IANA zone names, with the zones people usually mean (#127). Browsers
 * accept some of them from an old alias list and pick a zone that may be the wrong one: BST is
 * Bangladesh there, AST is Alaska. The others are refused by the browser with no hint. Official
 * short names (UTC, GMT, CET, EET, WET, HST) are not listed, so they still work.
 */
const ABBREVIATIONS: Readonly<Record<string, readonly string[]>> = {
  ACT: ['Australia/Darwin', 'America/Rio_Branco'],
  ADT: ['America/Halifax'],
  AEDT: ['Australia/Sydney'],
  AEST: ['Australia/Sydney', 'Australia/Brisbane'],
  AET: ['Australia/Sydney', 'Australia/Brisbane'],
  AGT: ['America/Argentina/Buenos_Aires'],
  AKDT: ['America/Anchorage'],
  AKST: ['America/Anchorage'],
  ART: ['America/Argentina/Buenos_Aires', 'Africa/Cairo'],
  AST: ['America/Halifax', 'Asia/Riyadh'],
  AWST: ['Australia/Perth'],
  BET: ['America/Sao_Paulo'],
  BRT: ['America/Sao_Paulo'],
  BST: ['Europe/London', 'Asia/Dhaka'],
  CAT: ['Africa/Maputo'],
  CDT: ['America/Chicago'],
  CEST: ['Europe/Paris', 'Europe/Berlin'],
  CNT: ['America/St_Johns'],
  CST: ['America/Chicago', 'Asia/Shanghai'],
  CTT: ['Asia/Shanghai'],
  EAT: ['Africa/Nairobi'],
  ECT: ['America/Guayaquil', 'Europe/Paris'],
  EDT: ['America/New_York'],
  EEST: ['Europe/Athens', 'Europe/Helsinki'],
  HKT: ['Asia/Hong_Kong'],
  IET: ['America/Indiana/Indianapolis'],
  IST: ['Asia/Kolkata', 'Europe/Dublin', 'Asia/Jerusalem'],
  JST: ['Asia/Tokyo'],
  KST: ['Asia/Seoul'],
  MDT: ['America/Denver'],
  MIT: ['Pacific/Apia', 'Pacific/Marquesas'],
  MSK: ['Europe/Moscow'],
  NET: ['Asia/Yerevan'],
  NST: ['America/St_Johns', 'Pacific/Auckland'],
  NZDT: ['Pacific/Auckland'],
  NZST: ['Pacific/Auckland'],
  PDT: ['America/Los_Angeles'],
  PKT: ['Asia/Karachi'],
  PLT: ['Asia/Karachi'],
  PNT: ['America/Phoenix'],
  PRT: ['America/Puerto_Rico'],
  PST: ['America/Los_Angeles', 'Asia/Manila'],
  SGT: ['Asia/Singapore'],
  SST: ['Pacific/Pago_Pago', 'Pacific/Guadalcanal'],
  VST: ['Asia/Ho_Chi_Minh'],
  WEST: ['Europe/Lisbon'],
};

/** Official names that keep one offset all year, though people often use them for a zone with DST. */
const FIXED_OFFSET_NAMES: Readonly<Record<string, { offset: string; zone: string }>> = {
  EST: { offset: '-05:00', zone: 'America/New_York' },
  MST: { offset: '-07:00', zone: 'America/Denver' },
};

function abbreviationError(zone: string, path: 'timezone' | 'sourceTimezone'): Diagnostic | null {
  const name = zone.toUpperCase();
  if (!Object.hasOwn(ABBREVIATIONS, name)) return null;
  return {
    level: 'error',
    code: 'TIMEZONE_ABBREVIATION',
    path,
    message: `"${zone}" is an abbreviation, not an IANA timezone name, and abbreviations can mean different places. Use a full name, such as ${ABBREVIATIONS[name]!.join(' or ')}.`,
  };
}

function fixedOffsetWarning(zone: string, path: 'timezone' | 'sourceTimezone'): Diagnostic | null {
  const name = zone.toUpperCase();
  if (!Object.hasOwn(FIXED_OFFSET_NAMES, name)) return null;
  const { offset, zone: full } = FIXED_OFFSET_NAMES[name]!;
  return {
    level: 'warning',
    code: 'FIXED_OFFSET_TIMEZONE',
    path,
    message: `${name} stays at ${offset} all year, with no daylight saving time. For local time that changes in summer, use ${full}.`,
  };
}

function zoneFormatter(zone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  });
}

/** The zone's UTC offset at instant t, in milliseconds (local = UTC + offset), to the second. */
function offsetAt(formatter: Intl.DateTimeFormat, t: number): number {
  const get = (parts: Intl.DateTimeFormatPart[], type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const parts = formatter.formatToParts(new Date(t));
  const local = Date.UTC(get(parts, 'year'), get(parts, 'month') - 1, get(parts, 'day'), get(parts, 'hour'), get(parts, 'minute'), get(parts, 'second'));
  return local - Math.floor(t / 1000) * 1000;
}

/** The options for a run or a link. The source fields are left out when unused, so old links stay short. */
export function conversionOptions(timezone: string, sourceTimezone: string, occurrence: Occurrence): TimezoneOptions {
  return {
    timezone,
    ...(sourceTimezone.trim() ? { sourceTimezone } : {}),
    ...(occurrence === 'later' ? { occurrence } : {}),
  };
}

/**
 * Names the inputs a result was computed from. The page shows a result only while the form still
 * holds the same inputs, so an edit never leaves an old answer next to new values (#5).
 */
export function conversionKey(instant: string, options: TimezoneOptions): string {
  return JSON.stringify([instant, options.timezone, options.sourceTimezone ?? '', options.occurrence ?? 'earlier']);
}

/** -18000000 → "-05:00"; 37800000 → "+10:30"; a second-resolution offset keeps its seconds. */
export function formatOffset(ms: number): string {
  const sign = ms < 0 ? '-' : '+';
  const abs = Math.abs(ms);
  const pad = (v: number) => String(v).padStart(2, '0');
  const h = Math.floor(abs / 3_600_000);
  const m = Math.floor((abs % 3_600_000) / 60_000);
  const s = Math.floor((abs % 60_000) / 1000);
  return `${sign}${pad(h)}:${pad(m)}${s ? `:${pad(s)}` : ''}`;
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes % 60 === 0) return minutes === 60 ? '1 hour' : `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

/**
 * Every UTC instant at which `zone` shows the wall time `wallMs` (the wall time's fields read as if
 * they were UTC). Tries the offsets a day either side and keeps those that round-trip: none in a
 * spring-forward gap, two at a fall-back. Assumes at most one offset change within a day either side.
 */
function resolveWallTime(formatter: Intl.DateTimeFormat, wallMs: number): { instants: number[]; before: number; after: number } {
  const before = offsetAt(formatter, wallMs - DAY_MS);
  const after = offsetAt(formatter, wallMs + DAY_MS);
  const instants = [...new Set([wallMs - before, wallMs - after])]
    .filter((t) => offsetAt(formatter, t) === wallMs - t)
    .sort((a, b) => a - b);
  return { instants, before, after };
}

function parseOffset(rawTzName: string): { offset: string; hasSeconds: boolean } {
  if (rawTzName === 'GMT' || rawTzName === 'UTC') {
    return { offset: '+00:00', hasSeconds: false };
  }
  const minuteMatch = /^(?:GMT|UTC)([+-]\d{2}:\d{2})$/.exec(rawTzName);
  if (minuteMatch && minuteMatch[1]) {
    return { offset: minuteMatch[1], hasSeconds: false };
  }
  const secondMatch = /^(?:GMT|UTC)([+-]\d{2}:\d{2}:\d{2})$/.exec(rawTzName);
  if (secondMatch && secondMatch[1]) {
    return { offset: secondMatch[1], hasSeconds: true };
  }
  return { offset: rawTzName, hasSeconds: true };
}

function formatIsoYear(rawYear: string): string {
  const yearNum = Number(rawYear);
  if (!Number.isInteger(yearNum) || yearNum < 0) return rawYear;
  if (yearNum > 9999) {
    return `+${String(yearNum).padStart(6, '0')}`;
  }
  return String(yearNum).padStart(4, '0');
}

function buildLocalIso(
  parts: Intl.DateTimeFormatPart[],
  ms: number,
): { localIso: string | null; offset: string; hasSecondResolutionOffset: boolean } {
  const byType = new Map<string, string>();
  for (const p of parts) {
    byType.set(p.type, p.value);
  }
  const year = formatIsoYear(byType.get('year') ?? '0000');
  const month = (byType.get('month') ?? '00').padStart(2, '0');
  const day = (byType.get('day') ?? '00').padStart(2, '0');
  const hour = (byType.get('hour') ?? '00').padStart(2, '0');
  const minute = (byType.get('minute') ?? '00').padStart(2, '0');
  const second = (byType.get('second') ?? '00').padStart(2, '0');
  const { offset, hasSeconds } = parseOffset(byType.get('timeZoneName') ?? 'GMT+00:00');
  if (hasSeconds) {
    return { localIso: null, offset, hasSecondResolutionOffset: true };
  }
  const msSuffix = ms !== 0 ? `.${String(ms).padStart(3, '0')}` : '';
  return {
    localIso: `${year}-${month}-${day}T${hour}:${minute}:${second}${msSuffix}${offset}`,
    offset,
    hasSecondResolutionOffset: false,
  };
}

/**
 * Pure UTC and IANA timezone converter ported from the original single-file prototype. Takes an
 * explicit instant (ISO 8601 with seconds and Z or ±HH:mm), or a wall time without an offset plus the
 * source timezone it was recorded in (#4). A wall time in a DST gap is refused with WALL_TIME_IN_GAP;
 * one that happens twice is read as the chosen occurrence with an AMBIGUOUS_WALL_TIME warning.
 */
export function convertTimezone(
  input: TimezoneInput,
  options: TimezoneOptions,
): ToolResult<TimezoneOutput> {
  const byteLength = new TextEncoder().encode(input.instant).byteLength;
  if (byteLength > ORC03_MAX_INPUT_BYTES) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INPUT_TOO_LARGE',
          path: 'instant',
          message: `Input exceeds the ${ORC03_MAX_INPUT_BYTES}-byte limit.`,
        },
      ],
    };
  }

  const trimmed = input.instant.trim();
  if (!trimmed) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'EMPTY_INPUT',
          path: 'instant',
          message: 'Enter an ISO 8601 instant with an explicit offset, for example 2026-12-02T18:30:00Z, or a wall time such as 2026-11-01 01:30 with a source timezone.',
        },
      ],
    };
  }

  const instantMatch = ISO_INSTANT_REGEX.exec(trimmed);
  const wallMatch = instantMatch ? null : WALL_TIME_REGEX.exec(trimmed);
  const match = instantMatch ?? wallMatch;
  if (!match) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INVALID_ISO_FORMAT',
          path: 'instant',
          message:
            'Use ISO 8601 with seconds and an explicit offset (2026-12-02T18:30:00Z or 2026-12-02T10:30:00-08:00), or a wall time such as 2026-11-01 01:30 with a source timezone.',
        },
      ],
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');
  const fraction = match[7] ?? '';
  const offsetHours = instantMatch && instantMatch[10] !== undefined ? Number(instantMatch[10]) : null;
  const offsetMinutes = instantMatch && instantMatch[11] !== undefined ? Number(instantMatch[11]) : null;

  const daysInMonth = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0;
  const invalidOffset =
    offsetHours !== null &&
    offsetMinutes !== null &&
    (offsetHours > 14 || offsetMinutes > 59 || (offsetHours === 14 && offsetMinutes !== 0));

  if (
    year < 1000 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    invalidOffset
  ) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INVALID_DATE_OR_OFFSET',
          path: 'instant',
          message: 'Invalid calendar date, time, or offset (years 1000–9999; maximum offset ±14:00; leap seconds not supported).',
        },
      ],
    };
  }

  const diagnostics: Diagnostic[] = [];
  const ms = fraction ? Number(fraction.slice(0, 3).padEnd(3, '0')) : 0;
  if (fraction.length > 3) {
    diagnostics.push({
      level: 'warning',
      code: 'SUBMILLISECOND_TRUNCATED',
      path: 'instant',
      message: `Digits past milliseconds (.${fraction} → .${fraction.slice(0, 3)}) were truncated, not rounded.`,
    });
  }
  let date: Date;
  let source: WallTimeSource | null = null;
  if (instantMatch) {
    const offsetSign = instantMatch[9] === '-' ? -1 : 1;
    const offsetMs = ((offsetHours ?? 0) * 60 + (offsetMinutes ?? 0)) * 60_000 * offsetSign;
    date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs);
    if (!Number.isFinite(date.getTime())) {
      return {
        ok: false,
        diagnostics: [
          {
            level: 'error',
            code: 'INVALID_DATE_OR_OFFSET',
            path: 'instant',
            message: 'Invalid date instant.',
          },
        ],
      };
    }
  } else {
    const sourceZone = (options.sourceTimezone ?? '').trim();
    if (!sourceZone) {
      return {
        ok: false,
        diagnostics: [
          {
            level: 'error',
            code: 'WALL_TIME_NEEDS_ZONE',
            path: 'sourceTimezone',
            message: `${trimmed} has no offset, so it could be any instant. Choose the source timezone it was recorded in, or add Z or ±HH:mm.`,
          },
        ],
      };
    }
    const sourceAbbreviation = abbreviationError(sourceZone, 'sourceTimezone');
    if (sourceAbbreviation) return { ok: false, diagnostics: [sourceAbbreviation] };
    const sourceFixed = fixedOffsetWarning(sourceZone, 'sourceTimezone');
    if (sourceFixed) diagnostics.push(sourceFixed);
    let sourceFormatter: Intl.DateTimeFormat;
    try {
      sourceFormatter = zoneFormatter(sourceZone);
    } catch {
      return {
        ok: false,
        diagnostics: [
          {
            level: 'error',
            code: 'INVALID_SOURCE_TIMEZONE',
            path: 'sourceTimezone',
            message: `Source timezone "${sourceZone}" is not supported by this runtime. Try America/New_York, Europe/London, or Asia/Kolkata.`,
          },
        ],
      };
    }
    const wallMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    const pad = (v: number) => String(v).padStart(2, '0');
    const wallTime = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${pad(second)}${ms ? `.${String(ms).padStart(3, '0')}` : ''}`;
    const { instants, before, after } = resolveWallTime(sourceFormatter, wallMs);
    if (instants.length === 0) {
      return {
        ok: false,
        diagnostics: [
          {
            level: 'error',
            code: 'WALL_TIME_IN_GAP',
            path: 'instant',
            message: `${wallTime} never happened in ${sourceZone}: the clocks jumped forward ${duration(after - before)} there, from UTC offset ${formatOffset(before)} to ${formatOffset(after)}. Enter a time outside the gap, or add an explicit offset (read at ${formatOffset(before)} it is ${new Date(wallMs - before).toISOString()}).`,
          },
        ],
      };
    }
    const occurrence: Occurrence = options.occurrence === 'later' ? 'later' : 'earlier';
    const chosen = instants.length === 1 ? instants[0]! : occurrence === 'later' ? instants[1]! : instants[0]!;
    if (instants.length > 1) {
      const [first, second_] = [instants[0]!, instants[1]!];
      diagnostics.push({
        level: 'warning',
        code: 'AMBIGUOUS_WALL_TIME',
        path: 'instant',
        message: `${wallTime} happened twice in ${sourceZone}: first at ${formatOffset(wallMs - first)} (${new Date(first).toISOString()}), then at ${formatOffset(wallMs - second_)} (${new Date(second_).toISOString()}). Showing the ${occurrence} one; change "If the time happens twice" for the other.`,
      });
    }
    date = new Date(chosen);
    source = {
      timezone: sourceZone,
      wallTime,
      offset: formatOffset(wallMs - chosen),
      occurrences: instants.map((i) => new Date(i).toISOString()),
      chosen: instants.length === 1 ? 'only' : occurrence,
    };
  }

  const zone = options.timezone.trim();
  if (!zone) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'EMPTY_TIMEZONE',
          path: 'timezone',
          message: 'Enter an IANA timezone, for example America/New_York or Asia/Kolkata.',
        },
      ],
    };
  }

  const abbreviation = abbreviationError(zone, 'timezone');
  if (abbreviation) return { ok: false, diagnostics: [abbreviation] };
  const fixed = fixedOffsetWarning(zone, 'timezone');
  if (fixed) diagnostics.push(fixed);

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = zoneFormatter(zone);
  } catch {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INVALID_TIMEZONE',
          path: 'timezone',
          message: `Timezone "${zone}" is not supported by this runtime. Try America/New_York, Europe/London, or Asia/Kolkata.`,
        },
      ],
    };
  }

  const localTime = formatter.format(date);
  const { localIso, offset, hasSecondResolutionOffset } = buildLocalIso(
    formatter.formatToParts(date),
    date.getUTCMilliseconds(),
  );

  if (hasSecondResolutionOffset) {
    diagnostics.push({
      level: 'info',
      code: 'SECOND_RESOLUTION_OFFSET',
      path: 'timezone',
      message: `Historical second-resolution offset (${offset}) cannot be expressed with a minute-precision ISO 8601 offset without altering the instant; see the formatted local time.`,
    });
  }

  return {
    ok: true,
    output: {
      utc: date.toISOString(),
      timezone: zone,
      localTime,
      localIso,
      offset,
      unixSeconds: date.getTime() / 1000,
      unixMilliseconds: date.getTime(),
      source,
      note: source
        ? `A wall time in ${source.timezone}, read with that zone's offset on that date (${source.offset}), then rendered in ${zone}, all from the runtime’s IANA timezone database.`
        : 'One explicit instant, rendered using the runtime’s IANA timezone database. Offset and DST depend on that date.',
    },
    diagnostics,
  };
}
