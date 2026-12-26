import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { convertEpoch } from '../ORC-04/logic.ts';
import fixtures from './fixtures/cases.json' with { type: 'json' };
import { conversionKey, conversionOptions, convertTimezone, formatOffset, ORC03_MAX_INPUT_BYTES, type TimezoneOptions } from './logic.ts';
import { orc03Tool } from './tool.ts';

describe('ORC-03 UTC and timezone converter', () => {
  for (const tc of fixtures.valid) {
    it(`converts valid case: ${tc.name}`, async () => {
      const res = await executeTool(orc03Tool, tc.input, tc.options);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.output).toMatchObject(tc.expected);
        expect(res.output.localTime.length).toBeGreaterThan(0);
        const expectedDiagnostics = 'diagnosticCodes' in tc ? tc.diagnosticCodes : [];
        expect(res.diagnostics.map((d) => d.code)).toEqual(expectedDiagnostics);
      }
    });
  }

  for (const tc of fixtures.invalid) {
    it(`rejects invalid case: ${tc.name}`, async () => {
      const res = await executeTool(orc03Tool, tc.input, tc.options);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe(tc.expectedCode);
      }
    });
  }

  it('rejects oversized input via schema validation', async () => {
    const huge = '2'.repeat(ORC03_MAX_INPUT_BYTES + 1);
    const res = await executeTool(orc03Tool, { instant: huge }, { timezone: 'UTC' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics[0]?.code).toBe('INVALID_INPUT');
    }
  });

  it('runs the built-in sample cleanly', async () => {
    const res = await executeTool(orc03Tool, orc03Tool.sample.input, orc03Tool.sample.options);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.output.utc).toBe('2026-12-02T18:30:00.000Z');
      expect(res.output.localIso).toBe('2026-12-03T00:00:00+05:30');
    }
  });
});

describe('ORC-03 wall time in a source timezone (#4)', () => {
  const run = (instant: string, options: TimezoneOptions) => convertTimezone({ instant }, options);
  const ok = (instant: string, options: TimezoneOptions) => {
    const res = run(instant, options);
    if (!res.ok) throw new Error(res.diagnostics.map((d) => d.code).join());
    return res;
  };
  const codes = (instant: string, options: TimezoneOptions) => run(instant, options).diagnostics.map((d) => d.code);

  it('reads an ordinary wall time with that date\'s offset, in T or space form, with or without seconds', () => {
    for (const instant of ['2026-07-04 12:00', '2026-07-04T12:00', '2026-07-04 12:00:00', '2026-07-04T12:00:00.000']) {
      const res = ok(instant, { timezone: 'UTC', sourceTimezone: 'America/New_York' });
      expect(res.output.utc).toBe('2026-07-04T16:00:00.000Z');
      expect(res.output.source).toEqual({
        timezone: 'America/New_York',
        wallTime: '2026-07-04T12:00:00',
        offset: '-04:00',
        occurrences: ['2026-07-04T16:00:00.000Z'],
        chosen: 'only',
      });
      expect(res.diagnostics).toEqual([]);
    }
    expect(ok('2026-01-15 12:00', { timezone: 'Asia/Kolkata', sourceTimezone: 'America/New_York' }).output.localIso).toBe('2026-01-15T22:30:00+05:30');
  });

  it('keeps milliseconds of a wall time', () => {
    const res = ok('2026-07-04 12:00:00.5', { timezone: 'UTC', sourceTimezone: 'Europe/London' });
    expect(res.output.utc).toBe('2026-07-04T11:00:00.500Z');
    expect(res.output.source?.wallTime).toBe('2026-07-04T12:00:00.500');
  });

  it('refuses a wall time in the spring-forward gap and says why', () => {
    const res = run('2026-03-08 02:30', { timezone: 'UTC', sourceTimezone: 'America/New_York' });
    expect(res.ok).toBe(false);
    expect(res.diagnostics[0]?.code).toBe('WALL_TIME_IN_GAP');
    expect(res.diagnostics[0]?.message).toContain('jumped forward 1 hour');
    expect(res.diagnostics[0]?.message).toContain('-05:00 to -04:00');
    expect(res.diagnostics[0]?.message).toContain('2026-03-08T07:30:00.000Z');
    // The edges of the gap: 01:59 exists, 02:00 doesn't, 03:00 does.
    expect(ok('2026-03-08 01:59', { timezone: 'UTC', sourceTimezone: 'America/New_York' }).output.utc).toBe('2026-03-08T06:59:00.000Z');
    expect(codes('2026-03-08 02:00', { timezone: 'UTC', sourceTimezone: 'America/New_York' })).toEqual(['WALL_TIME_IN_GAP']);
    expect(ok('2026-03-08 03:00', { timezone: 'UTC', sourceTimezone: 'America/New_York' }).output.utc).toBe('2026-03-08T07:00:00.000Z');
  });

  it('lists both instants of a fall-back wall time and uses the one chosen', () => {
    const earlier = ok('2026-11-01 01:30', { timezone: 'UTC', sourceTimezone: 'America/New_York' });
    expect(earlier.output.utc).toBe('2026-11-01T05:30:00.000Z');
    expect(earlier.output.source).toMatchObject({ offset: '-04:00', occurrences: ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'], chosen: 'earlier' });
    expect(earlier.diagnostics.map((d) => [d.level, d.code])).toEqual([['warning', 'AMBIGUOUS_WALL_TIME']]);
    expect(earlier.diagnostics[0]?.message).toContain('first at -04:00 (2026-11-01T05:30:00.000Z), then at -05:00 (2026-11-01T06:30:00.000Z)');

    const later = ok('2026-11-01 01:30', { timezone: 'UTC', sourceTimezone: 'America/New_York', occurrence: 'later' });
    expect(later.output.utc).toBe('2026-11-01T06:30:00.000Z');
    expect(later.output.source).toMatchObject({ offset: '-05:00', chosen: 'later' });
    // Outside the repeated hour there is one instant and no warning.
    expect(codes('2026-11-01 02:00', { timezone: 'UTC', sourceTimezone: 'America/New_York', occurrence: 'later' })).toEqual([]);
  });

  it('handles a 30-minute DST shift (Australia/Lord_Howe)', () => {
    // Spring forward on 2026-10-04: 02:00 +10:30 becomes 02:30 +11:00.
    expect(codes('2026-10-04 02:15', { timezone: 'UTC', sourceTimezone: 'Australia/Lord_Howe' })).toEqual(['WALL_TIME_IN_GAP']);
    expect(run('2026-10-04 02:15', { timezone: 'UTC', sourceTimezone: 'Australia/Lord_Howe' }).diagnostics[0]?.message).toContain('jumped forward 30 minutes');
    expect(ok('2026-10-04 02:30', { timezone: 'UTC', sourceTimezone: 'Australia/Lord_Howe' }).output.utc).toBe('2026-10-03T15:30:00.000Z');
    // Fall back on 2026-04-05: 02:00 +11:00 becomes 01:30 +10:30, so 01:30 to 01:59 happen twice.
    const fold = ok('2026-04-05 01:45', { timezone: 'UTC', sourceTimezone: 'Australia/Lord_Howe' });
    expect(fold.output.source?.occurrences).toEqual(['2026-04-04T14:45:00.000Z', '2026-04-04T15:15:00.000Z']);
  });

  it('handles a zone with a non-hour offset and no DST (Asia/Kathmandu)', () => {
    expect(ok('2026-12-03 00:15', { timezone: 'UTC', sourceTimezone: 'Asia/Kathmandu' }).output.utc).toBe('2026-12-02T18:30:00.000Z');
  });

  it('needs a valid source timezone only for a wall time', () => {
    expect(codes('2026-07-04 12:00', { timezone: 'UTC' })).toEqual(['WALL_TIME_NEEDS_ZONE']);
    expect(codes('2026-07-04 12:00', { timezone: 'UTC', sourceTimezone: '  ' })).toEqual(['WALL_TIME_NEEDS_ZONE']);
    expect(codes('2026-07-04 12:00', { timezone: 'UTC', sourceTimezone: 'Mars/Olympus' })).toEqual(['INVALID_SOURCE_TIMEZONE']);
    // An explicit instant ignores the source timezone, even an invalid one.
    const res = ok('2026-07-04T12:00:00Z', { timezone: 'UTC', sourceTimezone: 'Mars/Olympus' });
    expect(res.output.source).toBeNull();
    expect(res.output.utc).toBe('2026-07-04T12:00:00.000Z');
  });

  it('refuses abbreviations in both zone fields and suggests full names (#127)', () => {
    const source = run('2026-07-01 09:00', { timezone: 'UTC', sourceTimezone: 'BST' });
    expect(source.ok).toBe(false);
    expect(source.diagnostics).toMatchObject([{ code: 'TIMEZONE_ABBREVIATION', path: 'sourceTimezone' }]);
    expect(source.diagnostics[0]?.message).toContain('Europe/London or Asia/Dhaka');
    const destination = run('2026-07-01T08:00:00Z', { timezone: ' bst ' });
    expect(destination.diagnostics).toMatchObject([{ code: 'TIMEZONE_ABBREVIATION', path: 'timezone' }]);
    // An explicit instant ignores the source timezone, so an abbreviation there does no harm.
    expect(codes('2026-07-01T08:00:00Z', { timezone: 'UTC', sourceTimezone: 'BST' })).toEqual([]);
  });

  it('refuses every three-letter alias the runtime accepts that is not an official IANA name', () => {
    // Official three-letter names in the IANA database (tzdata "backward" and "etcetera").
    const official = new Set(['CET', 'EET', 'EST', 'GMT', 'HST', 'MET', 'MST', 'PRC', 'ROC', 'ROK', 'UCT', 'UTC', 'WET']);
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    const accepted = letters.flatMap((a) => letters.flatMap((b) => letters.map((c) => a + b + c))).filter((zone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    });
    expect(accepted).toContain('UTC');
    for (const zone of accepted) {
      expect(run('2026-07-01T08:00:00Z', { timezone: zone }).ok, zone).toBe(official.has(zone));
    }
  });

  it('suggests only zones that work', () => {
    for (const zone of ['ACT', 'AEST', 'AST', 'CEST', 'CST', 'ECT', 'EDT', 'IST', 'MIT', 'PDT', 'PST', 'SST', 'VST']) {
      const message = run('2026-07-01T08:00:00Z', { timezone: zone }).diagnostics[0]?.message ?? '';
      const suggested = message.match(/[A-Z][A-Za-z]+(?:\/[A-Z][A-Za-z_]+)+/g) ?? [];
      expect(suggested.length, zone).toBeGreaterThan(0);
      for (const name of suggested) expect(ok('2026-07-01T08:00:00Z', { timezone: name }).output.timezone).toBe(name);
    }
  });

  it('keeps UTC and GMT, and warns that EST and MST have no daylight saving time', () => {
    for (const zone of ['UTC', 'GMT', 'CET']) expect(codes('2026-07-01T08:00:00Z', { timezone: zone })).toEqual([]);
    const est = ok('2026-07-01T08:00:00Z', { timezone: 'EST' });
    expect(est.output.offset).toBe('-05:00');
    expect(est.diagnostics).toMatchObject([{ level: 'warning', code: 'FIXED_OFFSET_TIMEZONE', path: 'timezone' }]);
    expect(est.diagnostics[0]?.message).toContain('America/New_York');
    expect(codes('2026-07-01 08:00', { timezone: 'UTC', sourceTimezone: 'MST' })).toEqual(['FIXED_OFFSET_TIMEZONE']);
  });

  it('validates the calendar of a wall time', () => {
    expect(codes('2026-02-30 12:00', { timezone: 'UTC', sourceTimezone: 'UTC' })).toEqual(['INVALID_DATE_OR_OFFSET']);
    expect(codes('2026-07-04 24:00', { timezone: 'UTC', sourceTimezone: 'UTC' })).toEqual(['INVALID_DATE_OR_OFFSET']);
    expect(codes('2026-07-04 12', { timezone: 'UTC', sourceTimezone: 'UTC' })).toEqual(['INVALID_ISO_FORMAT']);
  });

  it('formats offsets, including second-resolution ones', () => {
    expect(formatOffset(-18_000_000)).toBe('-05:00');
    expect(formatOffset(37_800_000)).toBe('+10:30');
    expect(formatOffset(0)).toBe('+00:00');
    expect(formatOffset(-17_762_000)).toBe('-04:56:02');
  });

  it('accepts old shared links that carry only the destination timezone', async () => {
    const res = await executeTool(orc03Tool, { instant: '2026-12-02T18:30:00Z' }, { timezone: 'Asia/Kolkata' });
    expect(res.ok).toBe(true);
    const wall = await executeTool(orc03Tool, { instant: '2026-11-01 01:30' }, { timezone: 'UTC', sourceTimezone: 'America/New_York', occurrence: 'later' });
    expect(wall.ok && wall.output.utc).toBe('2026-11-01T06:30:00.000Z');
    const bad = await executeTool(orc03Tool, { instant: '2026-11-01 01:30' }, { timezone: 'UTC', occurrence: 'middle' });
    expect(bad.ok).toBe(false);
  });
});

describe('stale results (#5)', () => {
  const key = (instant: string, zone: string, source = '', occurrence: 'earlier' | 'later' = 'earlier') =>
    conversionKey(instant, conversionOptions(zone, source, occurrence));
  const base = key('2026-11-01 01:30', 'UTC', 'America/New_York', 'earlier');

  it('changes when any input changes, so the page hides the old result', () => {
    expect(key('2026-11-01 01:31', 'UTC', 'America/New_York')).not.toBe(base);
    expect(key('2026-11-01 01:30', 'Europe/London', 'America/New_York')).not.toBe(base);
    expect(key('2026-11-01 01:30', 'UTC', 'America/Chicago')).not.toBe(base);
    expect(key('2026-11-01 01:30', 'UTC', 'America/New_York', 'later')).not.toBe(base);
    expect(key('2026-11-01 01:30', 'UTC')).not.toBe(base);
  });

  it('stays the same for the same inputs, and for a blank source and the default occurrence', () => {
    expect(key('2026-11-01 01:30', 'UTC', 'America/New_York', 'earlier')).toBe(base);
    expect(key('x', 'UTC', '   ')).toBe(key('x', 'UTC'));
    expect(conversionKey('x', { timezone: 'UTC', occurrence: 'earlier' })).toBe(conversionKey('x', { timezone: 'UTC' }));
    expect(conversionOptions('UTC', '  ', 'earlier')).toEqual({ timezone: 'UTC' });
    expect(conversionOptions('UTC', 'Asia/Tokyo', 'later')).toEqual({ timezone: 'UTC', sourceTimezone: 'Asia/Tokyo', occurrence: 'later' });
  });

  it('cannot be confused by separators inside a value', () => {
    expect(conversionKey('a","b', { timezone: 'c' })).not.toBe(conversionKey('a', { timezone: 'b","c' }));
  });
});

describe('ORC-03 space-separated instants and sub-millisecond fractions', () => {
  it('accepts space-separated instants and truncates digits past milliseconds with a warning', () => {
    const space = convertTimezone({ instant: '2026-12-02 18:30:00Z' }, { timezone: 'America/New_York' });
    const withT = convertTimezone({ instant: '2026-12-02T18:30:00Z' }, { timezone: 'America/New_York' });
    expect(space.ok).toBe(true);
    expect(withT.ok).toBe(true);
    if (space.ok && withT.ok) {
      expect(space.output.utc).toBe(withT.output.utc);
      expect(space.output.unixMilliseconds).toBe(withT.output.unixMilliseconds);
      expect(space.output.localIso).toBe(withT.output.localIso);
    }

    // .123999 must truncate to .123 (never round to .124) and emit a warning note.
    const subMs = convertTimezone({ instant: '2026-12-02 18:30:00.123999+05:30' }, { timezone: 'UTC' });
    expect(subMs.ok).toBe(true);
    if (subMs.ok) {
      expect(subMs.output.utc).toBe('2026-12-02T13:00:00.123Z');
      expect(subMs.diagnostics.some((d) => d.level === 'warning' && d.code === 'SUBMILLISECOND_TRUNCATED')).toBe(true);
    }

    // Wall time with >3 decimals also truncates without rounding and warns.
    const wallSubMs = convertTimezone(
      { instant: '2026-11-01 01:30:00.999999' },
      { timezone: 'UTC', sourceTimezone: 'America/New_York', occurrence: 'earlier' },
    );
    expect(wallSubMs.ok).toBe(true);
    if (wallSubMs.ok) {
      expect(wallSubMs.output.utc).toBe('2026-11-01T05:30:00.999Z');
      expect(wallSubMs.diagnostics.some((d) => d.level === 'warning' && d.code === 'SUBMILLISECOND_TRUNCATED')).toBe(true);
    }
  });

  it('agrees with ORC-04 on the same instants across offsets, DST changes, spaces, and sub-millisecond fractions', () => {
    for (const instant of [
      '2026-12-02 18:30:00Z',
      '2026-12-02T18:30:00.123456Z',
      '2026-11-01 01:30:00.999999-04:00',
      '2026-11-01 01:30:00.999999-05:00',
      '2026-03-08 01:59:59.5-05:00',
      '2026-03-08 03:00:00+05:30',
    ]) {
      const tz = convertTimezone({ instant }, { timezone: 'America/New_York' });
      const ep = convertEpoch({ value: instant }, { direction: 'iso-to-epoch', unit: 'auto' });
      expect(tz.ok, instant).toBe(true);
      expect(ep.ok, instant).toBe(true);
      if (tz.ok && ep.ok) {
        expect(String(tz.output.unixMilliseconds), instant).toBe(ep.output.milliseconds);
        expect(String(Math.floor(tz.output.unixSeconds)), instant).toBe(ep.output.seconds);
      }
    }
  });
});
