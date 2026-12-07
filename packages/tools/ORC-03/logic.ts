import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const ORC03_MAX_INPUT_BYTES = 1024;

export interface TimezoneInput {
  instant: string;
}

export interface TimezoneOptions {
  timezone: string;
}

export interface TimezoneOutput {
  utc: string;
  timezone: string;
  localTime: string;
  localIso: string | null;
  offset: string;
  unixSeconds: number;
  unixMilliseconds: number;
  note: string;
}

const ISO_INSTANT_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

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
 * Pure UTC and IANA timezone converter ported from the original single-file prototype.
 * Requires an explicit instant (ISO 8601 with seconds and Z or ±HH:mm) to avoid DST ambiguity.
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
          message: 'Enter an ISO 8601 instant with seconds and an explicit offset, for example 2026-12-02T18:30:00Z.',
        },
      ],
    };
  }

  const match = ISO_INSTANT_REGEX.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INVALID_ISO_FORMAT',
          path: 'instant',
          message:
            'Use ISO 8601 with seconds and an explicit offset: 2026-12-02T18:30:00Z or 2026-12-02T10:30:00-08:00. Ambiguous local-time input without an offset is rejected.',
        },
      ],
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHours = match[10] !== undefined ? Number(match[10]) : null;
  const offsetMinutes = match[11] !== undefined ? Number(match[11]) : null;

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

  const date = new Date(trimmed);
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

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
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

  const diagnostics: Diagnostic[] = hasSecondResolutionOffset
    ? [
        {
          level: 'info',
          code: 'SECOND_RESOLUTION_OFFSET',
          path: 'timezone',
          message: `Historical second-resolution offset (${offset}) cannot be expressed with a minute-precision ISO 8601 offset without altering the instant; see the formatted local time.`,
        },
      ]
    : [];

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
      note: 'One explicit instant, rendered using the runtime’s IANA timezone database. Offset and DST depend on that date. Ambiguous local-time input is intentionally not accepted.',
    },
    diagnostics,
  };
}
