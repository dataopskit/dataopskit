import { describe, expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import {
  DIALECTS,
  MAX_INPUT_BYTES,
  MAX_ROWS,
  MAX_RUNS,
  SCENARIOS,
  simulate,
  stepRun,
  whereClause,
  type Simulation,
  type SimulatorOptions,
} from './logic.ts';
import { orc14Tool } from './tool.ts';

const base: SimulatorOptions = { runs: '10:00, 11:00, 12:00', cursor: 'updated_at', comparison: '>', lookbackMinutes: 0, lateMinutes: 0, dialect: 'postgres' };
function sim(rows: string | string[], options: Partial<SimulatorOptions> = {}): Simulation {
  const r = simulate({ rows: Array.isArray(rows) ? rows.join('\n') : rows }, { ...base, ...options });
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return r.output;
}
const problems = (rows: string, options: Partial<SimulatorOptions> = {}) => {
  const r = simulate({ rows }, { ...base, ...options });
  return r.ok ? [] : r.diagnostics.map((d) => [d.code, d.path]);
};
/** Each run as [new ids, again ids, missed ids]. */
const byRun = (s: Simulation) => s.runs.map((r) => [r.readNew, r.readAgain, r.missed].map((list) => list.map((i) => s.rows[i]!.id)));
const outcomes = (s: Simulation) => s.rows.map((r) => r.outcome);

describe('ORC-14 ties on the cursor value', () => {
  // Row 2 carries the saved value but becomes visible after run 1 read it.
  const tie = ['1, 10:00', '2, 10:00, 10:01'];

  it('> skips a tied row that arrives after the value was saved, for good', () => {
    const s = sim(tie);
    expect(byRun(s)).toEqual([[[1], [], []], [[], [], [2]], [[], [], []]]);
    expect(outcomes(s)).toEqual(['once', 'missed']);
    expect(s.rows[1]).toMatchObject({ missedBy: 2, readBy: [] });
    expect(s.rows[1]!.explanation).toContain('Tied with the saved value 10:00');
  });

  it('>= reads it, and re-reads every tied row on each later run', () => {
    const s = sim(tie, { comparison: '>=' });
    expect(byRun(s)).toEqual([[[1], [], []], [[2], [1], []], [[], [1, 2], []]]);
    expect(s.repeatReads).toBe(3);
    expect(s.rowsRead).toBe(5);
    expect(s.verdict).toContain('merge on id');
  });

  it('tied rows visible to the same run are all read once by either comparison', () => {
    expect(outcomes(sim('1, 09:00\n2, 09:00\n3, 09:00'))).toEqual(['once', 'once', 'once']);
  });
});

describe('ORC-14 composite cursor', () => {
  it('(updated_at, id) > reads a late tie with a higher id, without repeats', () => {
    const s = sim('1, 10:00\n2, 10:00, 10:01', { cursor: 'updated_at_id' });
    expect(byRun(s)).toEqual([[[1], [], []], [[2], [], []], [[], [], []]]);
    expect(s.runs[1]!.filter).toBe('(updated_at, id) > (10:00, 1)');
    expect(s.runs[1]!.markAfter).toMatchObject({ id: 2 });
  });

  it('still misses a late tie with a lower id', () => {
    const s = sim('5, 10:00\n2, 10:00, 10:01', { cursor: 'updated_at_id' });
    expect(outcomes(s)).toEqual(['once', 'missed']);
    expect(s.rows[1]!.explanation).toContain('below the saved id 5');
    expect(s.neededLookback).toBe(1);
  });

  it('compares ids as numbers, not text', () => {
    expect(outcomes(sim('9, 10:00\n10, 10:00, 10:01', { cursor: 'updated_at_id' }))).toEqual(['once', 'once']);
  });

  it('>= re-reads only the saved row, where a timestamp cursor re-reads the whole tie', () => {
    const rows = '1, 10:00\n2, 10:00\n3, 10:00';
    expect(byRun(sim(rows, { cursor: 'updated_at_id', comparison: '>=' }))[1]).toEqual([[], [3], []]);
    expect(byRun(sim(rows, { comparison: '>=' }))[1]).toEqual([[], [1, 2, 3], []]);
  });

  it('with a lookback behaves exactly like the timestamp cursor, and says the id is dropped', () => {
    const rows = '5, 10:00\n2, 10:00, 10:01\n6, 10:20';
    const composite = sim(rows, { cursor: 'updated_at_id', lookbackMinutes: 5 });
    expect(byRun(composite)).toEqual(byRun(sim(rows, { lookbackMinutes: 5 })));
    expect(composite.notes.join(' ')).toContain('drops the id');
    expect(composite.runs[1]!.filter).toBe('updated_at > 09:55');
  });
});

describe('ORC-14 late rows and the lookback', () => {
  // Run 2 saves 10:50. Row 2 (10:40) becomes visible at 11:25: the gap is 10 minutes.
  const late = '1, 10:50\n2, 10:40, late';

  it('misses a late row with no lookback, and names the window that would catch it', () => {
    const s = sim(late, { lateMinutes: 45 });
    expect(outcomes(s)).toEqual(['once', 'missed']);
    expect(s.neededLookback).toBe(11);
    expect(s.rows[1]!.explanation).toContain('Run 3 started from the saved value 10:50');
  });

  it('a row at the edge of the window is outside it with > and inside with >=', () => {
    expect(sim(late, { lateMinutes: 45, lookbackMinutes: 10 }).counts.missed).toBe(1);
    expect(sim(late, { lateMinutes: 45, lookbackMinutes: 11 }).counts.missed).toBe(0);
    expect(sim(late, { lateMinutes: 45, lookbackMinutes: 10, comparison: '>=' }).counts.missed).toBe(0);
    expect(sim(late, { lateMinutes: 45, lookbackMinutes: 9, comparison: '>=' }).counts.missed).toBe(1);
    expect(sim(late, { lateMinutes: 45, comparison: '>=' }).neededLookback).toBe(10);
  });

  it('a late row that still beats the next run is read normally', () => {
    expect(outcomes(sim(late, { lateMinutes: 15 }))).toEqual(['once', 'once']);
  });

  it('counts the saved value from the rows read, never moving it back', () => {
    const s = sim(late, { lateMinutes: 45, lookbackMinutes: 60 });
    expect(s.runs.map((r) => r.markAfter?.updatedAt.text ?? null)).toEqual([null, '10:50', '10:50']);
    expect(byRun(s)[2]).toEqual([[2], [1], []]);
  });

  it('the suggested lookback always misses nothing, and a minute less always misses something', () => {
    // A small deterministic generator, so a failure can be replayed.
    let state = 7;
    const next = (n: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    let checked = 0;
    for (let i = 0; i < 400; i++) {
      const rows = Array.from({ length: 12 }, () => {
        const at = 540 + next(170);
        return `${1 + next(8)}, ${clock(at)}:${next(2) ? '00' : '30'}, ${clock(Math.max(0, at - 5 + next(60)))}:${String(next(60)).padStart(2, '0')}`;
      }).join('\n');
      for (const comparison of ['>', '>='] as const) {
        for (const cursor of ['updated_at', 'updated_at_id'] as const) {
          const options = { ...base, comparison, cursor };
          const r = simulate({ rows }, options);
          if (!r.ok) continue;
          const total = Object.values(r.output.counts).reduce((a, b) => a + b, 0);
          expect(total).toBe(r.output.rows.length);
          const needed = r.output.neededLookback;
          if (needed === null) {
            expect(r.output.counts.missed).toBe(0);
            continue;
          }
          checked++;
          expect(sim(rows, { ...options, lookbackMinutes: needed }).counts.missed, rows).toBe(0);
          expect(sim(rows, { ...options, lookbackMinutes: needed - 1 }).counts.missed, rows).toBeGreaterThan(0);
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
  });
});

describe('ORC-14 runs', () => {
  it('the first run has no saved value and reads every visible row', () => {
    const s = sim('1, 01:00\n2, 09:59');
    expect(s.runs[0]).toMatchObject({ markBefore: null, from: null, filter: 'No saved value yet: reads every row' });
    expect(byRun(s)[0]![0]).toEqual([1, 2]);
  });

  it('an empty run keeps the saved value with >, and re-reads the last row with >=', () => {
    const s = sim('1, 09:30');
    expect(byRun(s)).toEqual([[[1], [], []], [[], [], []], [[], [], []]]);
    expect(s.runs.map((r) => r.markAfter?.updatedAt.text)).toEqual(['09:30', '09:30', '09:30']);
    expect(byRun(sim('1, 09:30', { comparison: '>=' }))[2]).toEqual([[], [1], []]);
  });

  it('runs before any row exists save nothing, so the next one is still a full load', () => {
    const s = sim('1, 10:30\n2, 10:10, 10:40');
    expect(s.runs[0]!.markAfter).toBeNull();
    expect(byRun(s)[1]![0]).toEqual([1, 2]);
  });

  it('a row visible exactly at the run time is read; one after the last run is waiting', () => {
    expect(outcomes(sim('1, 10:00\n2, 12:00\n3, 12:00:00.000001'))).toEqual(['once', 'once', 'waiting']);
  });
});

describe('ORC-14 updates, clocks and microseconds', () => {
  it('an update replaces the version before it, which is not a miss when no run could see it', () => {
    const s = sim('1, 10:10\n1, 10:20');
    expect(outcomes(s)).toEqual(['replaced', 'once']);
    expect(s.rows[0]!.explanation).toContain('Replaced by a later version at 10:20');
  });

  it('reads both versions when a run falls between them', () => {
    expect(outcomes(sim('1, 09:00\n1, 10:20'))).toEqual(['once', 'once']);
  });

  it('a change that leaves updated_at alone is missed', () => {
    expect(outcomes(sim('1, 09:00\n1, 09:00, 10:20\n2, 09:30'))).toEqual(['once', 'missed', 'once']);
  });

  it('says when a later version of a missed row was read', () => {
    const s = sim('1, 10:50\n2, 10:40, 11:10\n2, 12:30', { runs: '10:00, 11:00, 12:00, 13:00' });
    expect(outcomes(s)).toEqual(['once', 'missed', 'once']);
    expect(s.rows[1]!.explanation).toContain('Run 4 read a later version');
  });

  it('a fast clock pushes the saved value ahead of rows with the right time', () => {
    const s = sim('1, 11:40, 10:50\n2, 11:10\n3, 11:30');
    expect(outcomes(s)).toEqual(['once', 'missed', 'missed']);
    expect(s.neededLookback).toBe(31);
    expect(s.notes.join(' ')).toContain('clock runs fast');
  });

  it('compares to the microsecond', () => {
    expect(outcomes(sim('1, 09:00:00.123456\n2, 09:00:00.123457, 10:30'))).toEqual(['once', 'once']);
    expect(outcomes(sim('1, 09:00:00.123456\n2, 09:00:00.123455, 10:30'))).toEqual(['once', 'missed']);
    expect(sim('1, 09:00:00.1200').rows[0]!.updatedAt.text).toBe('09:00:00.12');
  });
});

describe('ORC-14 input', () => {
  it('reads a header, tabs, blank lines, CRLF, delays and dates', () => {
    const s = sim('ID, updated_at, visible_at\r\n\r\n1\t9:05\r\n2, 10:00, +90s\r\n3, 10:00, +1h\r\n');
    expect(s.rows.map((r) => [r.id, r.updatedAt.text, r.visibleAt.text])).toEqual([
      [1, '09:05', '09:05'],
      [2, '10:00', '10:01:30'],
      [3, '10:00', '11:00'],
    ]);
    const dated = sim('1, 2026-12-31T23:50:00Z, late', { runs: '2027-01-01 00:00, 2027-01-01 01:00', lateMinutes: 20 });
    expect(dated.rows[0]!.visibleAt.text).toBe('2027-01-01 00:10');
    expect(dated.rows[0]!.readBy).toEqual([2]);
  });

  it('marks a time that passes midnight when there are no dates', () => {
    const s = sim('1, 00:10\n2, 23:50, +20m', { lookbackMinutes: 30, runs: '00:30, 01:00' });
    expect(s.runs[1]!.from!.text).toBe('23:40 (−1 d)');
    expect(s.rows[1]!.visibleAt.text).toBe('00:10 (+1 d)');
  });

  it('refuses years whose microseconds a number cannot hold exactly, typed or reached by a delay', () => {
    const messages = (rows: string, options: Partial<SimulatorOptions> = {}) => {
      const r = simulate({ rows }, { ...base, runs: '2254-12-31 00:00', ...options });
      return r.ok ? [] : r.diagnostics.map((d) => `${d.code} ${d.message}`);
    };
    const range = 'Use a year from 1970 to 2254.';
    const delayed = 'INVALID_ROW Line 1: The delay makes the row visible after 2254.';
    expect(messages('1, 2255-01-01 00:00')).toEqual([`INVALID_ROW Line 1: ${range}`]);
    expect(messages('1, 1969-12-31 23:59')).toEqual([`INVALID_ROW Line 1: ${range}`]);
    expect(messages('1, 2254-01-01 00:00', { runs: '2300-01-01 00:00' })).toEqual([`INVALID_RUN_TIME "2300-01-01 00:00": ${range}`]);
    expect(messages('1, 2200-01-01 00:00, +999999h')).toEqual([delayed]);
    expect(messages('1, 2254-12-31 23:00, late', { lateMinutes: 60 })).toEqual([delayed]);
    // The last microsecond allowed is still exact.
    const last = sim('1, 2254-12-31 23:59:59.999999', { runs: '2254-12-31 00:00' }).rows[0]!.updatedAt;
    expect(last.text).toBe('2254-12-31 23:59:59.999999');
    expect(Number.isSafeInteger(last.us)).toBe(true);
  });

  it('names the line of a bad row, and stops listing after five', () => {
    const r = simulate({ rows: '1, 09:00\nx, 09:00' }, base);
    expect(r.ok ? [] : r.diagnostics.map((d) => d.message)).toEqual(['Line 2: "x" is not a whole-number id.']);
    const many = simulate({ rows: 'bad\n'.repeat(9) }, base);
    expect(many.ok ? [] : many.diagnostics).toHaveLength(6);
    expect(many.ok ? '' : many.diagnostics.at(-1)!.message).toContain('4 more lines');
  });

  it.each([
    ['1', 'INVALID_ROW'],
    ['1, 25:00', 'INVALID_ROW'],
    ['1, 10:61', 'INVALID_ROW'],
    ['-1, 10:00', 'INVALID_ROW'],
    ['9007199254740993, 10:00', 'INVALID_ROW'],
    ['1, 10:00, soon', 'INVALID_ROW'],
    ['1, 10:00, 10:05, 4', 'INVALID_ROW'],
    ['1, 2026-02-30 10:00', 'INVALID_ROW'],
    ['1, 2026-12-07T10:00:00+05:30', 'INVALID_ROW'],
    ['', 'NO_ROWS'],
    ['id, updated_at', 'NO_ROWS'],
    ['1, 10:00\n2, 2026-12-07 10:00', 'MIXED_DATES'],
    ['1, 10:00\n1, 09:00, 10:00', 'DUPLICATE_VERSION'],
    [Array.from({ length: MAX_ROWS + 1 }, (_, i) => `${i}, 10:00`).join('\n'), 'TOO_MANY_ROWS'],
    ['é'.repeat(MAX_INPUT_BYTES / 2 + 1), 'INPUT_TOO_LARGE'],
  ])('refuses rows %j with %s', (rows, code) => {
    expect(problems(rows)).toEqual([[code, 'rows']]);
  });

  it.each([
    ['', 'NO_RUNS'],
    [' , ', 'NO_RUNS'],
    ['10:00, noon', 'INVALID_RUN_TIME'],
    ['11:00, 10:00', 'RUNS_OUT_OF_ORDER'],
    ['10:00, 10:00', 'RUNS_OUT_OF_ORDER'],
    ['2026-12-07 10:00', 'MIXED_DATES'],
    ['10:00, 2026-12-07 11:00', 'MIXED_DATES'],
    [Array.from({ length: MAX_RUNS + 1 }, (_, i) => `${i}:00`).join(', '), 'TOO_MANY_RUNS'],
  ])('refuses run times %j with %s', (runs, code) => {
    expect(problems('1, 10:00', { runs })).toEqual([[code, 'runs']]);
  });
});

describe('ORC-14 WHERE clauses', () => {
  const options = { cursor: 'updated_at', comparison: '>=', lookbackMinutes: 0 } as const;

  it('filters on the saved value alone without a lookback', () => {
    expect(whereClause('postgres', options)).toBe('WHERE updated_at >= :last_updated_at');
    expect(whereClause('sqlserver', options)).toBe('WHERE updated_at >= @last_updated_at');
  });

  it('subtracts the lookback in each dialect', () => {
    expect(DIALECTS.map((d) => whereClause(d, { ...options, comparison: '>', lookbackMinutes: 15 }))).toEqual([
      "WHERE updated_at > :last_updated_at - INTERVAL '15 minutes'",
      'WHERE updated_at > DATEADD(minute, -15, :last_updated_at)',
      'WHERE updated_at > TIMESTAMP_SUB(@last_updated_at, INTERVAL 15 MINUTE)',
      "WHERE updated_at > :last_updated_at - INTERVAL '15' MINUTE",
      'WHERE updated_at > DATEADD(minute, -15, @last_updated_at)',
    ]);
  });

  it('uses a row comparison in PostgreSQL and the expanded form elsewhere', () => {
    const composite = { cursor: 'updated_at_id', comparison: '>', lookbackMinutes: 0 } as const;
    expect(whereClause('postgres', composite)).toBe('WHERE (updated_at, id) > (:last_updated_at, :last_id)');
    expect(whereClause('bigquery', composite)).toBe(
      'WHERE updated_at >= @last_updated_at\n  AND (updated_at > @last_updated_at\n    OR id > @last_id)',
    );
    expect(whereClause('snowflake', { ...composite, comparison: '>=' })).toContain('OR id >= :last_id)');
    expect(whereClause('postgres', { ...composite, lookbackMinutes: 5 })).not.toContain('id');
  });
});

describe('ORC-14 scenarios and tool contract', () => {
  const counts = (id: string) => {
    const s = SCENARIOS.find((x) => x.id === id)!;
    const out = sim(s.input.rows, s.options);
    return { missed: out.rows.filter((r) => r.outcome === 'missed').map((r) => r.id), repeats: out.repeatReads, needed: out.neededLookback };
  };

  // guide.md quotes these numbers.
  it('the scenarios show what their labels say', () => {
    expect(counts('strict')).toEqual({ missed: [4, 7], repeats: 0, needed: 11 });
    expect(counts('inclusive')).toEqual({ missed: [7], repeats: 3, needed: 10 });
    expect(counts('composite')).toEqual({ missed: [7], repeats: 0, needed: 11 });
    expect(counts('lookback')).toEqual({ missed: [], repeats: 4, needed: null });
    expect(counts('skew')).toEqual({ missed: [4, 5], repeats: 0, needed: 31 });
  });

  it('the sample runs through the schemas', async () => {
    const r = await executeTool(orc14Tool, orc14Tool.sample.input, orc14Tool.sample.options);
    expect(r.ok && r.output.verdict).toBe('These runs miss 2 rows. A lookback of at least 11 minutes would catch them. No row was read twice.');
  });

  it.each([NaN, 1.5, -1, 43_201])('refuses a lookback of %s with a readable message', async (lookbackMinutes) => {
    const r = await executeTool(orc14Tool, orc14Tool.sample.input, { ...orc14Tool.sample.options, lookbackMinutes });
    expect(r.ok ? [] : r.diagnostics).toEqual([
      { level: 'error', code: 'INVALID_OPTIONS', message: 'The lookback must be a whole number of minutes from 0 to 43,200.', path: 'lookbackMinutes' },
    ]);
  });

  it('shares rows only when asked', () => {
    const state = { input: orc14Tool.sample.input, options: orc14Tool.sample.options };
    const plain = encodeToolHash(orc14Tool, state);
    expect(plain.ok && decodeToolHash(orc14Tool, plain.hash)).toEqual({ ok: true, options: state.options, input: undefined });
    const full = encodeToolHash(orc14Tool, state, { includeInput: true });
    expect(full.ok && decodeToolHash(orc14Tool, full.hash)).toEqual({ ok: true, ...state });
  });
});

describe('ORC-14 stepRun', () => {
  it('moves with the arrows, Home and End, and stays in range', () => {
    expect(['ArrowRight', 'ArrowLeft', 'Home', 'End', 'Tab'].map((k) => stepRun(k, 1, 4))).toEqual([2, 0, 0, 3, null]);
    expect(stepRun('ArrowRight', 3, 4)).toBe(3);
    expect(stepRun('ArrowLeft', 0, 4)).toBe(0);
    expect(stepRun('End', 0, 0)).toBeNull();
  });
});
