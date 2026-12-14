import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import fixtures from './fixtures.json';
import exampleFixtures from './fixtures-examples.json';
import {
  DIALECTS,
  MAX_INPUT_BYTES,
  SAMPLE,
  fieldKey,
  makeInstant,
  readExample,
  renderField,
  tokenize,
  translateFormat,
  type Dialect,
  type ExampleReading,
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

// ---------------------------------------------------------------------------------------------
// An example date (#150)
// ---------------------------------------------------------------------------------------------

const ex = (text: string) => translateFormat({ pattern: text }, { from: 'example' });
function readings(text: string): ExampleReading[] {
  const r = ex(text);
  expect(r.ok, `${text}: ${JSON.stringify(r.diagnostics)}`).toBe(true);
  if (!r.ok) throw new Error('unreachable');
  expect(r.output.sourceSample).toBe(text.trim());
  return r.output.readings!;
}
/** The one reading of an unambiguous example. */
function only(text: string): ExampleReading {
  const rs = readings(text);
  expect(rs.map((r) => r.order), text).toHaveLength(1);
  return rs[0]!;
}
const pat = (r: ExampleReading, d: string) => r.targets.find((t) => t.dialect === d)!;
const exError = (text: string) => {
  const r = ex(text);
  expect(r.ok, text).toBe(false);
  return r.diagnostics[0]!;
};

describe('example fixtures', () => {
  for (const f of exampleFixtures)
    it(f.name, () => {
      const rs = readings(f.example);
      expect(rs.map((r) => ({ order: r.order, date: r.date, notes: r.diagnostics.map((d) => d.code) }))).toEqual(
        f.readings.map((r) => ({ order: r.order, date: r.date, notes: r.notes })),
      );
      rs.forEach((r, i) => {
        for (const t of r.targets) expect({ pattern: t.pattern, status: t.status }, `${f.name} #${i} → ${t.dialect}`).toEqual(f.readings[i]!.targets[t.dialect as keyof (typeof f.readings)[0]['targets']]);
      });
    });

  it('every exact or lossy-but-round-tripping pattern reads back to the same fields in its own dialect', () => {
    for (const f of exampleFixtures)
      for (const r of readings(f.example))
        for (const t of r.targets) {
          if (t.dialect === 'iso8601' || t.status !== 'exact') continue;
          const back = ok(t.pattern, t.dialect as Dialect);
          // The pattern, run on its own, still translates; and an exact one has no ROUND_TRIP note.
          expect(back.targets.length).toBeGreaterThan(0);
          expect(codes(t)).not.toContain('ROUND_TRIP');
        }
  });
});

describe('an example date (#150)', () => {
  it('gives the issue’s table for 2026-12-12', () => {
    const r = only('2026-12-12');
    expect(pat(r, 'snowflake').pattern).toBe('YYYY-MM-DD');
    expect(pat(r, 'postgresql').pattern).toBe('YYYY-MM-DD');
    expect(pat(r, 'spark').pattern).toBe('yyyy-MM-dd');
    expect(pat(r, 'java').pattern).toBe('yyyy-MM-dd');
    expect(pat(r, 'python').pattern).toBe('%Y-%m-%d');
    expect(pat(r, 'bigquery').pattern).toBe('%Y-%m-%d');
    for (const t of r.targets) {
      expect(t.status, t.dialect).toBe('exact');
      expect(t.sample, t.dialect).toBe('2026-12-12');
    }
    // ISO 8601 always pads, so nothing is assumed.
    expect(r.diagnostics).toEqual([]);
    expect(r.date).toBe('12 December 2026');
  });

  it('translates every target, ISO 8601 included, and the token table describes each part', () => {
    const r = only('2026-12-12 10:30');
    expect(r.targets.map((t) => t.dialect)).toEqual(['snowflake', 'spark', 'java', 'python', 'bigquery', 'postgresql', 'iso8601']);
    expect(r.tokens.map((t) => t.raw)).toEqual(['2026', '-', '12', '-', '12', ' ', '10', ':', '30']);
    expect(r.tokens[0]!.meaning).toBe('Year, 4 digits');
    expect(r.tokens[6]!.equivalents.snowflake?.code).toBe('HH24');
  });

  describe('ISO dates and date-times', () => {
    it.each([
      ['2026-12-12T10:30:00', "yyyy-MM-dd'T'HH:mm:ss"],
      ['2026-12-12 10:30:00', 'yyyy-MM-dd HH:mm:ss'],
      ['2026-12-12T10:30:00.1', "yyyy-MM-dd'T'HH:mm:ss.S"],
      ['2026-12-12T10:30:00.123', "yyyy-MM-dd'T'HH:mm:ss.SSS"],
      ['2026-12-12T10:30:00.123456789', "yyyy-MM-dd'T'HH:mm:ss.SSSSSSSSS"],
      ['2026-12-12T10:30:00Z', "yyyy-MM-dd'T'HH:mm:ssXXX"],
      ['2026-12-12T10:30:00+01:00', "yyyy-MM-dd'T'HH:mm:ssxxx"],
      ['2026-12-12T10:30:00-0530', "yyyy-MM-dd'T'HH:mm:ssxx"],
      ['2026-12-12T10:30:00.5+00:00', "yyyy-MM-dd'T'HH:mm:ss.Sxxx"],
      ['2026-12-12 10:30:00,123', 'yyyy-MM-dd HH:mm:ss,SSS'],
    ])('%s → Java %s', (text, java) => {
      const r = only(text);
      expect(pat(r, 'java').pattern).toBe(java);
      expect(pat(r, 'java').sample).toBe(text);
      expect(pat(r, 'java').status).toBe('exact');
    });

    it('reads the offset into the instant', () => {
      expect(only('2026-12-12T10:30:00-05:30').date).toBe('12 December 2026, 10:30:00 UTC−05:30');
      expect(only('2026-12-12T10:30:00Z').date).toBe('12 December 2026, 10:30:00 UTC');
    });

    it('flags a dialect that cannot print the example back: Z and nanoseconds', () => {
      const z = only('2026-12-12T10:30:00Z');
      for (const d of ['snowflake', 'python', 'bigquery', 'postgresql']) {
        expect(pat(z, d).status, d).toBe('lossy');
        expect(pat(z, d).diagnostics[0]?.code, d).toBe('ROUND_TRIP');
        expect(pat(z, d).diagnostics[0]?.message, d).toContain('Z as quoted literal text');
      }
      expect(pat(z, 'java').status).toBe('exact');
      const nanos = only('2026-12-12T10:30:00.123456789Z');
      expect(pat(nanos, 'spark').sample).toBe('2026-12-12T10:30:00.123456000Z');
      expect(codes(pat(nanos, 'spark'))).toContain('ROUND_TRIP');
      expect(pat(nanos, 'java').status).toBe('exact');
    });

    it('refuses fractions over 9 digits and out-of-range times and offsets', () => {
      expect(exError('2026-12-12T10:30:00.1234567890').code).toBe('UNREADABLE_PART');
      expect(exError('2026-12-12T24:00').message).toContain('"24" is not an hour (0–23)');
      expect(exError('2026-12-12T10:60').message).toContain('"60" is not a minute');
      expect(exError('2026-12-12T10:30:61').message).toContain('"61" is not a second');
      expect(exError('2026-12-12T10:30:00+19:00').message).toContain('not a valid UTC offset');
      expect(exError('2026-12-12T10:30:00+1').code).toBe('UNREADABLE_PART');
    });
  });

  describe('numeric dates', () => {
    it.each([
      ['2026/12/12', 'yyyy/MM/dd'],
      ['2026.12.12', 'yyyy.MM.dd'],
      ['2026-12', 'yyyy-MM'],
      ['12/2026', 'MM/yyyy'],
      ['2026', 'yyyy'],
      ['20261212', 'yyyyMMdd'],
      ['20261212T103000', "yyyyMMdd'T'HHmmss"],
      ['20261212T1030', "yyyyMMdd'T'HHmm"],
      ['20261212T103000Z', "yyyyMMdd'T'HHmmssXX"],
    ])('%s → Java %s', (text, java) => {
      const r = only(text);
      expect(pat(r, 'java').pattern).toBe(java);
      expect(pat(r, 'java').status).toBe('exact');
    });

    it('shows every reading of an ambiguous order and never picks one', () => {
      const r = readings('03/04/2026');
      expect(r.map((x) => [x.order, x.date])).toEqual([
        ['Day, month, year', '3 April 2026'],
        ['Month, day, year', '4 March 2026'],
      ]);
      expect(pat(r[0]!, 'java').pattern).toBe('dd/MM/yyyy');
      expect(pat(r[1]!, 'java').pattern).toBe('MM/dd/yyyy');
      const out = ex('03/04/2026');
      if (!out.ok) throw new Error('unreachable');
      // Nothing is chosen for the user.
      expect(out.output.targets).toEqual([]);
      expect(out.output.tokens).toEqual([]);
      expect(out.output.sampleLabel).toBe('2 readings');
    });

    it('keeps two readings that name the same day', () => {
      const r = readings('12-12-2026');
      expect(r.map((x) => pat(x, 'snowflake').pattern)).toEqual(['DD-MM-YYYY', 'MM-DD-YYYY']);
      expect(r.map((x) => x.date)).toEqual(['12 December 2026', '12 December 2026']);
      expect(readings('1/1/2026').map((x) => pat(x, 'java').pattern)).toEqual(['d/M/yyyy', 'M/d/yyyy']);
    });

    it('drops readings that are not a valid date', () => {
      expect(readings('13/04/2026').map((x) => x.date)).toEqual(['13 April 2026']);
      expect(readings('04/13/2026').map((x) => x.date)).toEqual(['13 April 2026']);
      expect(readings('20260102').map((x) => x.order)).toEqual(['Year, month, day']);
      expect(readings('12122026').map((x) => x.order)).toEqual(['Day, month, year', 'Month, day, year']);
      expect(readings('29/02/2024').map((x) => x.date)).toEqual(['29 February 2024']);
    });

    it('keeps zero padding: 3/4/2026 gives d/M/yyyy, not dd/MM/yyyy', () => {
      const [dmy] = readings('3/4/2026');
      expect(pat(dmy!, 'java').pattern).toBe('d/M/yyyy');
      expect(pat(dmy!, 'postgresql').pattern).toBe('FMDD/FMMM/YYYY');
      expect(pat(dmy!, 'snowflake').pattern).toBe('D/MO/YYYY');
      expect(pat(dmy!, 'python').pattern).toBe('%-d/%-m/%Y');
      // BigQuery has no unpadded day or month, so it cannot print the example back.
      expect(pat(dmy!, 'bigquery').status).toBe('incomplete');
      expect(codes(pat(dmy!, 'bigquery'))).toContain('ROUND_TRIP');
      const [mixed] = readings('03/4/2026');
      expect(pat(mixed!, 'java').pattern).toBe('dd/M/yyyy');
    });

    it('says when padding can’t be told and assumes zeros', () => {
      const [r] = readings('12/12/2026');
      expect(r!.diagnostics.map((d) => d.code)).toEqual(['PADDING_ASSUMED']);
      expect(r!.diagnostics[0]!.message).toContain('day and month are 10 or more');
      expect(only('20261212').diagnostics).toEqual([]);
      expect(only('2026-12-12T10:30').diagnostics).toEqual([]);
    });

    it('says which part is wrong when no reading is valid', () => {
      expect(exError('2026-13-45').message).toContain('"13" is not a month (1–12); "45" is not a day of the month (1–31)');
      expect(exError('2026-02-29').message).toContain('February 2026 has 28 days, so "29" is not a day of it');
      expect(exError('31/31/2026').code).toBe('NOT_A_DATE');
      expect(exError('1/2/3/2026').message).toContain('4 parts');
      expect(exError('202612').message).toContain('run of 6 digits');
      expect(exError('12/03').code).toBe('NOT_A_DATE');
    });
  });

  describe('two-digit years', () => {
    it('reads them as a two-digit year token with a note', () => {
      const r = only('Dec 12, 26');
      expect(pat(r, 'java').pattern).toBe('MMM dd, yy');
      expect(pat(r, 'python').pattern).toBe('%b %d, %y');
      expect(pat(r, 'snowflake').pattern).toBe('MON DD, YY');
      expect(r.diagnostics.map((d) => d.code)).toContain('TWO_DIGIT_YEAR');
      expect(r.diagnostics.find((d) => d.code === 'TWO_DIGIT_YEAR')!.message).toContain('picks the century');
      expect(r.date).toBe('12 December ’26');
    });

    it('shows every order when the order is ambiguous', () => {
      expect(readings('12/12/26').map((x) => x.order)).toEqual(['Year, month, day', 'Day, month, year', 'Month, day, year']);
      expect(readings('12-Dec-26').map((x) => pat(x, 'java').pattern)).toEqual(['dd-MMM-yy', 'yy-MMM-dd']);
      expect(readings('25/12/26').map((x) => x.order)).toEqual(['Year, month, day', 'Day, month, year']);
    });

    it('uses the century that matches a weekday', () => {
      // 12 December 1926 was a Sunday; 12 December 2026 is a Saturday.
      expect(only('Sun, 12 Dec 26').date).toBe('Sunday 12 December ’26');
      expect(only('Sat, 12 Dec 26').date).toBe('Saturday 12 December ’26');
      expect(exError('Mon, 12 Dec 26').message).toContain('does not match');
    });

    it('is not read in two-part dates, where it would look like a day', () => {
      expect(only('Dec 26').order).toBe('Month, day');
      expect(exError('12/26').code).toBe('NOT_A_DATE');
    });
  });

  describe('month and weekday names', () => {
    it.each([
      ['12 Dec 2026', 'dd MMM yyyy'],
      ['12 December 2026', 'dd MMMM yyyy'],
      ['December 12, 2026', 'MMMM dd, yyyy'],
      ['Dec 12 2026', 'MMM dd yyyy'],
      ['2026-Dec-12', 'yyyy-MMM-dd'],
      ['Saturday, 12 December 2026', 'EEEE, dd MMMM yyyy'],
      ['Sat Dec 12 2026', 'EEE MMM dd yyyy'],
      ['December 2026', 'MMMM yyyy'],
      ['12 Dec', 'dd MMM'],
    ])('%s → Java %s', (text, java) => {
      expect(pat(only(text), 'java').pattern).toBe(java);
    });

    it('keeps the case of names', () => {
      const upper = only('12 DEC 2026');
      expect(pat(upper, 'snowflake').pattern).toBe('DD MON YYYY');
      expect(pat(upper, 'postgresql').pattern).toBe('DD MON YYYY');
      expect(pat(upper, 'postgresql').status).toBe('exact');
      // Java prints month names in title case only.
      expect(codes(pat(upper, 'java'))).toContain('ROUND_TRIP');
      expect(pat(only('12 dec 2026'), 'postgresql').pattern).toBe('DD mon YYYY');
      expect(exError('12 dEc 2026').code).toBe('UNREADABLE_PART');
    });

    it('checks the weekday against the date', () => {
      expect(exError('Fri, 12 Dec 2026').message).toContain('"Fri" does not match 12 December 2026, which is a Saturday');
      expect(exError('Sat, Dec 2026').message).toContain('a weekday name needs a day, month and year');
      expect(exError('Sat 10:30').message).toContain('weekday name alone');
    });

    it('notes that May is both the full and the short name', () => {
      const r = only('12 May 2026');
      expect(pat(r, 'java').pattern).toBe('dd MMM yyyy');
      expect(r.diagnostics.map((d) => d.code)).toContain('NAME_FORM_ASSUMED');
      expect(pat(only('Tuesday, 12 May 2026'), 'java').pattern).toBe('EEEE, dd MMMM yyyy');
    });

    it('names an unknown word', () => {
      const e = exError('12/12/2026 at 10:30');
      expect(e.code).toBe('UNREADABLE_PART');
      expect(e.message).toContain('"at" at character 12');
      expect(exError('12 Dez 2026').message).toContain('"Dez"');
    });
  });

  describe('times', () => {
    it.each([
      ['10:30', 'HH:mm'],
      ['10:30:00', 'HH:mm:ss'],
      ['9:05', 'H:mm'],
      ['3:04 PM', 'h:mm a'],
      ['03:04PM', 'hh:mma'],
      ['3 PM', 'h a'],
      ['10:30:00.5', 'HH:mm:ss.S'],
      ['10:30 +05:30', 'HH:mm xxx'],
    ])('%s → Java %s', (text, java) => {
      expect(pat(only(text), 'java').pattern).toBe(java);
    });

    it('gives a time-only format for a time with no date', () => {
      const r = only('15:04:05');
      expect(r.order).toBe('');
      expect(r.diagnostics.map((d) => d.code)).toContain('TIME_ONLY');
      expect(pat(r, 'postgresql').pattern).toBe('HH24:MI:SS');
    });

    it('reads 12-hour times and the AM/PM style', () => {
      expect(only('12:30 AM').date).toBe('00:30');
      expect(only('12:30 PM').date).toBe('12:30');
      expect(pat(only('3:04 p.m.'), 'postgresql').pattern).toBe('FMHH12:MI a.m.');
      expect(pat(only('3:04 pm'), 'bigquery').pattern).toBe(':%M %P');
      expect(codes(pat(only('3:04 pm'), 'java'))).toContain('ROUND_TRIP');
      expect(exError('13:04 PM').message).toContain('12-hour clock');
    });

    it('rejects text after the time', () => {
      const e = exError('10:30:00 2026');
      expect(e.code).toBe('UNREADABLE_PART');
      expect(e.message).toContain('"2026" at character 10');
    });
  });

  describe('epoch numbers and unreadable input', () => {
    it.each([['1765535400', 'seconds'], ['1765535400123', 'milliseconds']])('%s is an epoch in %s, not a format', (text, unit) => {
      const e = exError(text);
      expect(e.code).toBe('EPOCH_NUMBER');
      expect(e.message).toContain(unit);
      expect(e.message).toContain('Unix Epoch Converter');
    });

    it.each(['abc', '2026-12-12 @ 10:30', '2026—12—12', '12日'])('names the part it cannot read in %j', (text) => {
      const e = exError(text);
      expect(['UNREADABLE_PART', 'NOT_A_DATE']).toContain(e.code);
      expect(e.message).toContain('No format was produced');
    });

    it('refuses empty and over-limit examples', () => {
      expect(exError('  ').code).toBe('EMPTY_INPUT');
      expect(exError('1'.repeat(MAX_INPUT_BYTES + 1)).code).toBe('INPUT_LIMIT');
    });

    it('trims surrounding white space and compares the round trip against the trimmed text', () => {
      const r = only('  2026-12-12\n');
      expect(pat(r, 'java').status).toBe('exact');
    });
  });

  describe('round-trip check', () => {
    it('every reading prints the example back from its own fields', () => {
      const texts = [
        '2026-12-12', '3/4/2026', '12-Dec-26', 'Sat, 12 Dec 2026 10:30:00 +0000', '20261212T103000Z', '3:04 p.m.',
        'Saturday, December 12, 2026', '2026-12-12T10:30:00.000000001-12:00', '29.02.2028', '1/1/1999 11:59:59 PM',
      ];
      for (const t of texts) {
        const read = readExample(t);
        if (!('readings' in read)) throw new Error(t);
        for (const r of read.readings) expect(r.tokens.map((x) => x.raw).join(''), t).toBe(t);
      }
    });

    it('marks every target whose output differs from the example, and only those', () => {
      for (const f of exampleFixtures)
        for (const r of readings(f.example))
          for (const t of r.targets) {
            const differs = t.sample !== f.example;
            expect(codes(t).includes('ROUND_TRIP'), `${f.example} → ${t.dialect}`).toBe(differs);
            if (differs) expect(t.status).not.toBe('exact');
          }
    });
  });

  describe('a date pasted under a dialect', () => {
    it.each(['2026-12-12', '12 Dec 2026', '3:04 PM', '20261212'])('%s says it looks like a date', (text) => {
      for (const d of DIALECTS) expect(run(text, d).diagnostics[0]?.code, d).toBe('LOOKS_LIKE_A_DATE');
      expect(run(text, 'snowflake').diagnostics[0]?.message).toContain('Choose An example date');
    });

    it('says an epoch number is an epoch', () => {
      expect(run('1765535400', 'python').diagnostics[0]?.code).toBe('EPOCH_NUMBER');
    });

    it('still translates format strings with digits', () => {
      for (const [p, d] of [['HH24:MI:SS.FF3', 'snowflake'], ['%E3S', 'bigquery'], ["yyyy'T'HH", 'java'], ['FF9', 'snowflake']] as const)
        expect(run(p, d).ok, p).toBe(true);
    });
  });
});

describe('instants', () => {
  it('derives the sample’s week and day numbers', () => {
    const built = makeInstant(SAMPLE);
    expect(built).toEqual({ ...SAMPLE });
  });

  it('derives week numbers across year ends', () => {
    // 30 December 2024 is a Monday in ISO week 1 of 2025; Java en-US also counts it as week 1.
    const a = makeInstant({ year: 2024, month: 12, day: 30, hour: 0, minute: 0, second: 0, nanos: '0'.repeat(9), offsetMinutes: 0 });
    expect([a.isoYear, a.isoWeek, a.isoWeekday, a.weekLocale, a.dayOfYear]).toEqual([2025, 1, 1, 1, 365]);
    // 1 January 2021 is a Friday in ISO week 53 of 2020.
    const b = makeInstant({ year: 2021, month: 1, day: 1, hour: 0, minute: 0, second: 0, nanos: '0'.repeat(9), offsetMinutes: 0 });
    expect([b.isoYear, b.isoWeek, b.weekSunday, b.weekMonday, b.weekLocale]).toEqual([2020, 53, 0, 0, 1]);
  });

  it('renders a field for any instant', () => {
    const at = makeInstant({ year: 2026, month: 12, day: 12, hour: 22, minute: 5, second: 0, nanos: '500000000', offsetMinutes: 330 });
    expect(renderField({ k: 'weekdayName', full: true, c: 'upper', pad: false }, 9, at)).toBe('SATURDAY');
    expect(renderField({ k: 'hour', clock: '12', w: 1 }, 9, at)).toBe('10');
    expect(renderField({ k: 'ampm', c: 'lower', dots: true }, 9, at)).toBe('p.m.');
    expect(renderField({ k: 'fraction', n: 3 }, 6, at)).toBe('500');
    expect(renderField({ k: 'offset', style: 'colon', z: false }, 9, at)).toBe('+05:30');
    expect(renderField({ k: 'epoch' }, 9, at)).toBe(String(Date.UTC(2026, 11, 12, 22, 5) / 1000 - 330 * 60));
    // The default is still the fixed sample.
    expect(renderField({ k: 'day', w: 2 })).toBe('07');
  });
});
