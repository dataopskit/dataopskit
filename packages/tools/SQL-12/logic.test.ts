import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import fixtures from './fixtures.json';
import {
  DIALECTS,
  MAX_INPUT_BYTES,
  SAMPLE,
  fieldKey,
  tokenize,
  translateFormat,
  type Dialect,
  type TargetResult,
  type TranslateOutput,
} from './logic.ts';
import { sql12Tool } from './tool.ts';

const run = (pattern: string, from: Dialect) => translateFormat({ pattern }, { from });
function ok(pattern: string, from: Dialect): TranslateOutput {
  const r = run(pattern, from);
  expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
  if (!r.ok) throw new Error('unreachable');
  return r.output;
}
const target = (out: TranslateOutput, d: string): TargetResult => out.targets.find((t) => t.dialect === d)!;
const codes = (t: { diagnostics: { code: string }[] }) => t.diagnostics.map((d) => d.code);
// A 4-digit year and an unpadded year agree for 1000–9999; translations between them carry an
// info note (YEAR_PADDING), so round trips compare them as one field.
const keysOf = (d: Dialect, p: string) =>
  tokenize(d, p).tokens.filter((t) => t.field).map((t) => fieldKey(t.field!).replace('k=year;w=min', 'k=year;w=4'));
const srcCodes = (pattern: string, from: Dialect) => {
  const r = run(pattern, from);
  return r.diagnostics.map((d) => d.code);
};

describe('fixtures', () => {
  for (const f of fixtures)
    it(f.name, () => {
      const out = ok(f.pattern, f.from as Dialect);
      expect(out.sourceSample).toBe(f.sample);
      for (const [d, exp] of Object.entries(f.targets)) {
        const t = target(out, d);
        expect({ pattern: t.pattern, status: t.status, sample: t.sample }, `${f.name} → ${d}`).toEqual(exp);
      }
    });
});

describe('round trips', () => {
  for (const f of fixtures)
    it(`${f.name}: every exact translation reads back to the same fields`, () => {
      const out = ok(f.pattern, f.from as Dialect);
      const original = keysOf(f.from as Dialect, f.pattern);
      for (const t of out.targets) {
        if (t.status !== 'exact' || t.dialect === 'iso8601') continue;
        const back = keysOf(t.dialect as Dialect, t.pattern);
        expect(back, `${f.name} via ${t.dialect}`).toEqual(original);
        const again = ok(t.pattern, t.dialect as Dialect);
        expect(again.sourceSample, `${t.dialect} sample`).toBe(f.sample);
        expect(target(again, f.from).sample).toBe(f.sample);
      }
    });

  // Every single element of every dialect: an exact translation must come back to the same field.
  const ELEMENTS: Record<Dialect, string[]> = {
    snowflake: ['YYYY', 'YY', 'Y', 'MM', 'MO', 'MON', 'MMMM', 'DD', 'D', 'DY', 'HH24', 'H24', 'HH12', 'H12', 'MI', 'ME', 'SS', 'S', 'FF1', 'FF3', 'FF6', 'FF9', 'AM', 'TZH:TZM', 'TZHTZM', 'TZH'],
    java: ['yyyy', 'yy', 'y', 'M', 'MM', 'MMM', 'MMMM', 'd', 'dd', 'ppd', 'D', 'DDD', 'Q', 'EEE', 'EEEE', 'H', 'HH', 'h', 'hh', 'k', 'K', 'm', 'mm', 's', 'ss', 'S', 'SSS', 'SSSSSSSSS', 'a', 'X', 'XX', 'XXX', 'x', 'xx', 'xxx', 'Z', 'ZZZZZ', 'O', 'OOOO', 'z', 'zzzz', 'VV', 'G', 'YYYY', 'ww', 'e'],
    spark: ['yyyy', 'yy', 'MM', 'MMM', 'MMMM', 'dd', 'DDD', 'Q', 'EEE', 'EEEE', 'HH', 'hh', 'mm', 'ss', 'SSSSSS', 'a', 'XXX', 'xx', 'z', 'VV', 'G'],
    python: ['%Y', '%y', '%-y', '%m', '%-m', '%b', '%B', '%d', '%-d', '%e', '%j', '%a', '%A', '%u', '%w', '%U', '%W', '%V', '%G', '%H', '%-H', '%I', '%M', '%S', '%f', '%p', '%z', '%:z', '%Z', '%s', '%C'],
    bigquery: ['%Y', '%E4Y', '%y', '%C', '%G', '%g', '%m', '%b', '%B', '%d', '%e', '%j', '%J', '%a', '%A', '%u', '%w', '%U', '%W', '%V', '%Q', '%H', '%k', '%I', '%l', '%M', '%S', '%E3S', '%E*S', '%p', '%P', '%z', '%Ez', '%s'],
    postgresql: ['YYYY', 'YYY', 'YY', 'Y', 'Y,YYY', 'FMYYYY', 'IYYY', 'IY', 'MM', 'FMMM', 'MON', 'Mon', 'mon', 'MONTH', 'FMMonth', 'DD', 'FMDD', 'DDD', 'IDDD', 'D', 'ID', 'DY', 'Day', 'FMDay', 'WW', 'IW', 'Q', 'HH24', 'HH12', 'FMHH24', 'MI', 'SS', 'MS', 'US', 'FF2', 'AM', 'am', 'A.M.', 'TZH:TZM', 'TZHTZM', 'TZH', 'TZM', 'OF', 'TZ', 'tz', 'AD'],
  };
  for (const from of DIALECTS)
    it(`${from}: each element survives a round trip through every exact target`, () => {
      for (const el of ELEMENTS[from]) {
        const read = tokenize(from, el);
        expect(read.tokens.every((t) => !t.unknown), `${from} ${el}`).toBe(true);
        const keys = keysOf(from, el);
        expect(keys.length, `${from} ${el} has fields`).toBeGreaterThan(0);
        const out = ok(el, from);
        for (const t of out.targets) {
          if (t.dialect === 'iso8601') continue;
          if (t.status === 'incomplete') {
            expect(codes(t), `${from} ${el} → ${t.dialect}`).toContain('NO_EQUIVALENT');
            continue;
          }
          if (t.status !== 'exact') continue;
          const back = ok(t.pattern, t.dialect as Dialect);
          const backTarget = target(back, from);
          const again = keysOf(from, backTarget.pattern);
          expect(again, `${from} ${el} → ${t.dialect} ${t.pattern} → ${backTarget.pattern}`).toEqual(keys);
        }
      }
    });
});

describe('sample instant', () => {
  it('has derived values consistent with the calendar', () => {
    const d = new Date(Date.UTC(SAMPLE.year, SAMPLE.month - 1, SAMPLE.day));
    expect((d.getTime() - Date.UTC(SAMPLE.year, 0, 1)) / 86_400_000 + 1).toBe(SAMPLE.dayOfYear);
    expect(d.getUTCDay()).toBe(SAMPLE.isoWeekday % 7);
    // ISO week: the Thursday of this week decides the year; week = ceil(day-of-year of that Thursday / 7).
    const thursday = new Date(d.getTime() + (4 - SAMPLE.isoWeekday) * 86_400_000);
    const thursdayDoy = (thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000 + 1;
    expect(thursday.getUTCFullYear()).toBe(SAMPLE.isoYear);
    expect(Math.ceil(thursdayDoy / 7)).toBe(SAMPLE.isoWeek);
  });

  it('never reads the clock', () => {
    const src = readFileSync(new URL('./logic.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/Date\.now|new Date\(\)|performance\.now|Math\.random/);
  });

  it('is deterministic', () => {
    expect(run('YYYY-MM-DD HH24:MI:SS', 'snowflake')).toEqual(run('YYYY-MM-DD HH24:MI:SS', 'snowflake'));
  });

  it('renders epoch, Julian day and ordinal values for the fixed instant', () => {
    expect(ok('%s', 'bigquery').sourceSample).toBe(String(Date.UTC(2024, 2, 7, 20, 4, 5) / 1000));
    expect(ok('J', 'postgresql').sourceSample).toBe('2460377');
    expect(ok('DDth "of" FMMonth', 'postgresql').sourceSample).toBe('07th of March');
    expect(ok('FMDDTH', 'postgresql').sourceSample).toBe('7TH');
  });
});

describe('empty, invalid and long input', () => {
  it.each(['', '   ', '\n'])('refuses empty input %j', (p) => {
    expect(run(p, 'snowflake').diagnostics[0]?.code).toBe('EMPTY_INPUT');
  });

  it('refuses input over 2 KiB, counting UTF-8 bytes', () => {
    expect(run('y'.repeat(MAX_INPUT_BYTES + 1), 'java').diagnostics[0]?.code).toBe('INPUT_LIMIT');
    expect(run('é'.repeat(MAX_INPUT_BYTES / 2 + 1), 'java').diagnostics[0]?.code).toBe('INPUT_LIMIT');
  });

  it('translates a very long pattern at the limit', () => {
    const unit = 'YYYY-MM-DD ';
    const p = unit.repeat(Math.floor(MAX_INPUT_BYTES / unit.length));
    const out = ok(p, 'snowflake');
    expect(out.tokens.length).toBeGreaterThan(500);
    expect(target(out, 'python').pattern).toBe('%Y-%m-%d '.repeat(Math.floor(MAX_INPUT_BYTES / unit.length)));
    expect(target(out, 'java').status).toBe('exact');
  });

  it('refuses invalid options and text without elements', () => {
    expect(translateFormat({ pattern: 'YYYY' }, { from: 'oracle' as Dialect }).diagnostics[0]?.code).toBe('INVALID_OPTIONS');
    expect(run('"hello"', 'snowflake').diagnostics[0]?.code).toBe('NO_FIELDS');
    expect(run("'literal only'", 'java').diagnostics[0]?.code).toBe('NO_FIELDS');
  });

  it.each([
    ["yyyy-MM-dd'T", 'java'],
    ["yyyy 'open", 'spark'],
    ['YYYY"T', 'snowflake'],
    ['YYYY "a\\"', 'postgresql'],
  ] as const)('reports an unterminated quote in %s', (p, from) => {
    expect(run(p, from).diagnostics[0]?.code).toBe('UNTERMINATED_QUOTE');
  });
});

describe('unknown tokens', () => {
  it('marks undocumented Python and BigQuery directives and leaves targets incomplete', () => {
    const out = ok('%Y %Q', 'python');
    expect(srcCodes('%Y %Q', 'python')).toContain('UNKNOWN_TOKEN');
    expect(out.tokens.find((t) => t.raw === '%Q')?.kind).toBe('unknown');
    expect(out.targets.every((t) => t.status === 'incomplete')).toBe(true);
    expect(srcCodes('%Y %r', 'bigquery')).toContain('UNKNOWN_TOKEN');
    expect(srcCodes('%Y %', 'bigquery')).toContain('UNKNOWN_TOKEN');
  });

  it('flags an unquoted letter Java would reject', () => {
    const out = ok('yyyy-MM-ddTHH:mm', 'java');
    expect(out.tokens.find((t) => t.raw === 'T')?.kind).toBe('unknown');
    expect(srcCodes('yyyy-MM-ddTHH:mm', 'java')).toContain('UNKNOWN_TOKEN');
    expect(srcCodes('yyyy-MM-dd {x}', 'java')).toContain('UNKNOWN_TOKEN');
    expect(srcCodes('MMMMMM', 'java')).toContain('UNKNOWN_TOKEN');
  });

  it('flags Spark 3 week-based letters as unsupported', () => {
    for (const p of ['YYYY-MM-dd', 'yyyy ww', 'u', 'e'])
      expect(srcCodes(p, 'spark'), p).toContain('SPARK_UNSUPPORTED');
    const java = ok('YYYY-ww', 'java');
    expect(target(java, 'spark').status).toBe('incomplete');
    expect(target(java, 'spark').diagnostics.map((d) => d.message).join(' ')).toMatch(/Spark 3 does not support week-based/);
  });
});

describe('crafted and non-ASCII input (#179)', () => {
  it('reads %E0S to %E99S, and refuses longer counts without allocating them', () => {
    expect(keysOf('bigquery', '%E3S')).toEqual(keysOf('bigquery', '%S%E3S').slice(1));
    const twelve = ok('%H:%M:%E12S', 'bigquery');
    expect(twelve.tokens.some((t) => t.raw === '%E12S')).toBe(true);
    expect(twelve.sourceSample).toMatch(/^\d\d:\d\d:\d\d\.\d{12}$/);
    const started = performance.now();
    const huge = run('%E99999999S', 'bigquery');
    expect(performance.now() - started).toBeLessThan(500);
    expect(huge.diagnostics.map((d) => d.code)).toContain('UNKNOWN_TOKEN');
    expect(huge.ok ? huge.output.sourceSample.length : 0).toBeLessThan(100);
  });

  it('keeps Snowflake offsets aligned after characters that change length when upper-cased', () => {
    expect(ok('"ß" YYYY-MM', 'snowflake').sourceSample).toBe('ß 2024-03');
    expect(ok('"Straße" DD.MM.YYYY', 'snowflake').sourceSample).toBe('Straße 07.03.2024');
    expect(ok('YYYY"ﬃ"MM', 'snowflake').sourceSample).toBe('2024ﬃ03');
    expect(keysOf('snowflake', 'ßYYYY')).toEqual(keysOf('snowflake', 'YYYY'));
  });
});

describe('literals and quoting', () => {
  it('reads each dialect’s quoting', () => {
    expect(ok("hh 'o''clock' a", 'java').sourceSample).toBe("03 o'clock PM");
    expect(ok("yyyy''MM", 'java').sourceSample).toBe("2024'03");
    expect(ok('YYYY "Q" MM', 'snowflake').sourceSample).toBe('2024 Q 03');
    expect(ok('"Year "YYYY', 'postgresql').sourceSample).toBe('Year 2024');
    expect(ok('"say \\"hi\\"" YYYY', 'postgresql').sourceSample).toBe('say "hi" 2024');
    expect(ok('\\"YYYY', 'postgresql').sourceSample).toBe('"2024');
    expect(ok('100%% %Y', 'python').sourceSample).toBe('100% 2024');
    expect(ok('%Y%n%d', 'bigquery').sourceSample).toBe('2024\n07');
  });

  it('writes each dialect’s quoting', () => {
    const out = ok("yyyy-MM-dd'T'HH 'at' h 'o''clock' 100%", 'java');
    expect(target(out, 'snowflake').pattern).toBe('YYYY-MM-DD"T"HH24 "at" H12 "o"\'"clock" 100%');
    expect(target(out, 'postgresql').pattern).toBe('YYYY-MM-DD"T"HH24 "at" FMHH12 "o"\'"clock" 100%');
    expect(target(out, 'python').pattern).toBe("%Y-%m-%dT%H at %-I o'clock 100%%");
    expect(target(out, 'bigquery').status).toBe('incomplete');
    const pg = ok('"say \\"hi\\"" YYYY', 'postgresql');
    expect(target(pg, 'java').pattern).toBe(`'say' "'hi'" yyyy`);
    expect(target(pg, 'python').pattern).toBe('say "hi" %Y');
    expect(target(pg, 'snowflake').status).toBe('incomplete');
    expect(codes(target(pg, 'snowflake'))).toContain('LITERAL_UNSUPPORTED');
    const reserved = target(ok("yyyy '[x]' #", 'java'), 'spark');
    expect(reserved.pattern).toBe("yyyy '[x]' ");
    expect(reserved.status).toBe('incomplete');
  });

  it('merges adjacent literals before quoting so quotes never touch', () => {
    const out = ok('%Y T%%Z', 'python');
    expect(target(out, 'java').pattern).toBe("yyyy 'T'%'Z'");
    expect(target(out, 'java').status).toBe('exact');
  });

  it('drops Java optional section markers with a warning', () => {
    expect(srcCodes('yyyy-MM-dd[ HH:mm]', 'java')).toContain('OPTIONAL_SECTION');
    expect(target(ok('yyyy-MM-dd[ HH:mm]', 'java'), 'python').pattern).toBe('%Y-%m-%d %H:%M');
  });

  it('warns about unquoted letters in Snowflake and PostgreSQL', () => {
    expect(srcCodes('YYYY-MM-DDTHH24', 'postgresql')).toContain('UNQUOTED_LETTER');
    expect(srcCodes('YYYY Month', 'snowflake')).toContain('NOT_A_SNOWFLAKE_ELEMENT');
  });
});

describe('lossy and ambiguous tokens', () => {
  it('flags week-based year next to month and day', () => {
    expect(srcCodes('YYYY-MM-dd', 'java')).toContain('WEEK_YEAR');
    expect(srcCodes('%G-%m-%d', 'python')).toContain('WEEK_YEAR');
    expect(srcCodes('IYYY-MM-DD', 'postgresql')).toContain('WEEK_YEAR');
    expect(srcCodes('yyyy-MM-dd', 'java')).not.toContain('WEEK_YEAR');
    const out = ok('YYYY-MM-dd', 'java');
    expect(target(out, 'python').pattern).toBe('%G-%m-%d');
    expect(codes(target(out, 'python'))).toContain('WEEK_YEAR_LOCALE');
    expect(target(out, 'python').status).toBe('lossy');
    expect(target(out, 'snowflake').status).toBe('incomplete');
  });

  it('flags the common month, minute and day-of-year mix-ups', () => {
    expect(srcCodes('yyyy-mm-dd', 'java')).toContain('MINUTE_NOT_MONTH');
    expect(srcCodes('%Y-%M-%d', 'python')).toContain('MINUTE_NOT_MONTH');
    expect(srcCodes('yyyy-MM-DD', 'java')).toContain('DAY_OF_YEAR');
    expect(srcCodes('HH24:MM:SS', 'snowflake')).toContain('MONTH_NOT_MINUTE');
  });

  it('flags 12-hour clocks without a marker and markers on a 24-hour clock', () => {
    expect(srcCodes('yyyy-MM-dd hh:mm', 'java')).toContain('HOUR12_NO_MERIDIEM');
    expect(srcCodes('HH:MI', 'postgresql')).toContain('HOUR12_NO_MERIDIEM');
    expect(srcCodes('hh:mm a', 'java')).not.toContain('HOUR12_NO_MERIDIEM');
    expect(srcCodes('HH24:MI AM', 'snowflake')).toContain('MERIDIEM_WITH_24H');
  });

  it('reads Snowflake A and P as the one-letter AM/PM marker, not literal text (#146)', () => {
    for (const el of ['P', 'A', 'p']) {
      const out = ok(`HH12:MI ${el}`, 'snowflake');
      expect(out.tokens.find((t) => t.raw === el)?.meaning, el).toMatch(/AM\/PM marker, one letter/);
      expect(out.sourceSample, el).toBe('03:04 P');
      for (const d of ['spark', 'python', 'postgresql', 'java', 'bigquery']) {
        const t = target(out, d);
        expect(t.pattern, d).not.toMatch(/'P'|"P"|\bP$/);
        expect(t.sample, d).toBe('03:04 PM');
        expect(t.status, d).toBe('lossy');
      }
    }
    expect(target(ok('HH12:MI P', 'snowflake'), 'spark').pattern).toBe('hh:mm a');
    expect(target(ok('HH12:MI P', 'snowflake'), 'python').pattern).toBe('%I:%M %p');
    // AM and PM still match first, and the 24-hour warning covers the one-letter form too.
    expect(ok('HH12:MI AM', 'snowflake').sourceSample).toBe('03:04 PM');
    expect(srcCodes('HH24:MI P', 'snowflake')).toContain('MERIDIEM_WITH_24H');
    expect(srcCodes('HH12:MI P', 'snowflake')).not.toContain('HOUR12_NO_MERIDIEM');
  });

  it('explains HH: 24-hour in Snowflake, 12-hour in PostgreSQL', () => {
    const sf = ok('HH:MI', 'snowflake');
    expect(sf.tokens[0]?.meaning).toMatch(/24-hour/);
    expect(target(sf, 'postgresql').pattern).toBe('HH24:MI');
    const pg = ok('HH:MI AM', 'postgresql');
    expect(pg.tokens[0]?.meaning).toMatch(/12-hour/);
    expect(target(pg, 'snowflake').pattern).toBe('HH12:MI AM');
  });

  it('reports fraction precision differences', () => {
    const out = ok('HH24:MI:SS.FF9', 'snowflake');
    expect(target(out, 'spark').sample).toBe('15:04:05.123456000');
    expect(codes(target(out, 'spark'))).toContain('FRACTION_PRECISION');
    expect(target(out, 'java').status).toBe('exact');
    expect(target(out, 'postgresql').pattern).toBe('HH24:MI:SS.US');
    expect(target(out, 'postgresql').status).toBe('lossy');
    expect(target(out, 'python').pattern).toBe('%H:%M:%S.%f');
    expect(target(out, 'bigquery').pattern).toBe('%H:%M:%E9S');
    expect(codes(target(out, 'bigquery'))).toContain('FRACTION_PRECISION');
    const ms = ok('HH:mm:ss.SSS', 'java');
    expect(target(ms, 'python').diagnostics.map((d) => d.message).join(' ')).toMatch(/s\[:-3\]/);
    expect(target(ok('%H %f', 'python'), 'bigquery').status).toBe('incomplete');
  });

  it('flags Z for UTC, padding and case changes', () => {
    expect(codes(target(ok("yyyy-MM-dd'T'HH:mm:ssXXX", 'java'), 'postgresql'))).toContain('OFFSET_Z');
    const pad = ok('Month', 'postgresql');
    expect(target(pad, 'snowflake').status).toBe('lossy');
    expect(target(pad, 'snowflake').diagnostics[0]?.message).toContain('"March    "');
    expect(target(ok('MON', 'postgresql'), 'java').status).toBe('lossy');
    expect(target(ok('Mon', 'postgresql'), 'java').status).toBe('exact');
  });

  it('flags non-portable Python directives', () => {
    expect(srcCodes('%-d/%-m/%Y', 'python')).toContain('NON_PORTABLE');
    expect(codes(target(ok('d/M/yyyy', 'java'), 'python'))).toContain('NON_PORTABLE');
  });

  it('flags translations that would read back differently', () => {
    const out = ok('%m%-m', 'python');
    expect(target(out, 'java').pattern).toBe('MMM');
    expect(codes(target(out, 'java'))).toContain('REREAD_MISMATCH');
    expect(target(out, 'java').status).toBe('lossy');
  });

  it('lists every target and an equivalent for every token', () => {
    const out = ok('YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM', 'snowflake');
    expect(out.targets.map((t) => t.dialect)).toEqual(['spark', 'java', 'python', 'bigquery', 'postgresql', 'iso8601']);
    for (const row of out.tokens) expect(Object.keys(row.equivalents).sort()).toEqual(['bigquery', 'iso8601', 'java', 'postgresql', 'python', 'spark']);
    expect(out.tokens.find((t) => t.raw === 'FF3')?.equivalents.bigquery?.code).toBe('(in %E3S)');
  });
});

describe('tool definition', () => {
  it('runs the sample through executeTool', async () => {
    const r = await executeTool(sql12Tool, sql12Tool.sample.input, sql12Tool.sample.options);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.output.targets.find((t) => t.dialect === 'spark')?.pattern).toBe("yyyy-MM-dd'T'HH:mm:ss.SSSxxx");
    expect(sql12Tool.shareInput).toBe('opt-in');
    expect(sql12Tool.network).toBe('assets-only');
  });
});
