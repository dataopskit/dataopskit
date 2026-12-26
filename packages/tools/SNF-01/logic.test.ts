import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  analyze,
  dailyTrend,
  estimateIdleCost,
  MAX_BYTES,
  MAX_COLUMNS,
  MAX_ROWS,
  parseCreditRate,
  reportTables,
  warehouseCredits,
  type Report,
} from './logic.ts';

const dir = new URL('./fixtures/', import.meta.url);
const HEADER =
  'START_TIME,END_TIME,WAREHOUSE_ID,WAREHOUSE_NAME,CREDITS_USED,CREDITS_USED_COMPUTE,CREDITS_USED_CLOUD_SERVICES,CREDITS_ATTRIBUTED_COMPUTE_QUERIES';

describe('SNF-01 fixture oracles', () => {
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.csv'))) {
    it(file, () => {
      const expected = JSON.parse(
        readFileSync(
          new URL('expected/' + file.replace('.csv', '.json'), dir),
          'utf8',
        ),
      );
      const res = analyze(readFileSync(new URL(file, dir), 'utf8'));
      expect(res.diagnostics.map((d) => d.code)).toEqual(expected.diagnostics);
      expect(res.ok).toBe(expected.coverage !== null);
      if (res.ok) {
        const { rows, total, excluded } = res.output;
        expect([total.eligible, total.observed]).toEqual(expected.coverage);
        expect(total.idle).toBe(
          expected.totalIdleCredits === null
            ? null
            : String(expected.totalIdleCredits),
        );
        expect(excluded).toBe(expected.excludedWarehouseRows ?? 0);
        const idle = expected.rowIdleCredits;
        const values: (number | null)[] = Array.isArray(idle)
          ? idle
          : Array(idle.repeat).fill(idle.value);
        expect(rows.map((r) => r.idle)).toEqual(
          values.map((v) => (v === null ? null : String(v))),
        );
      }
    });
  }
});

describe('SNF-01 arithmetic and aggregation', () => {
  it('retains exact decimals across warehouse and UTC day totals above 2^53', () => {
    const sample = readFileSync(new URL('partial.csv', dir), 'utf8').replace(
      '10,10,0,7',
      '10,9007199254740993.001,0,0.002',
    );
    const r = analyze(sample);
    expect(
      r.ok && [
        r.output.total,
        r.output.warehouses[0]?.summary,
        r.output.days[0]?.summary,
      ],
    ).toEqual(
      Array(3).fill({ idle: '9007199254740992.999', idleShare: '100.00%', eligible: 1, observed: 2 }),
    );
  });

  it('computes accurate subtotals across multiple warehouses and UTC days', () => {
    const csv = readFileSync(new URL('multiple-warehouses.csv', dir), 'utf8');
    const r = analyze(csv);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.output.total).toEqual({ idle: '7.25', idleShare: '44.62%', eligible: 3, observed: 3 });
    expect(r.output.warehouses).toEqual([
      {
        id: '1',
        name: 'SYNTH_1',
        summary: { idle: '3', idleShare: '30.00%', eligible: 2, observed: 2 },
      },
      {
        id: '2',
        name: 'SYNTH_2',
        summary: { idle: '4.25', idleShare: '68.00%', eligible: 1, observed: 1 },
      },
    ]);
    expect(r.output.days).toEqual([
      { day: '2026-11-01', summary: { idle: '3', idleShare: '30.00%', eligible: 1, observed: 1 } },
      {
        day: '2026-11-02',
        summary: { idle: '4.25', idleShare: '68.00%', eligible: 2, observed: 2 },
      },
    ]);
  });

  it('omits idle share when the eligible compute is zero', () => {
    const csv = HEADER + '\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,0,0,0,0';
    const result = analyze(csv);
    expect(result.ok && result.output.total).toMatchObject({ idle: '0', idleShare: null });
  });

  it('rounds money only after multiplying exact decimals and accepts a zero rate', () => {
    const rate = parseCreditRate('2.50')!;
    expect(estimateIdleCost('9007199254740993.002', rate)).toBe('22517998136852482.51');
    expect(estimateIdleCost(null, rate)).toBeNull();
    expect(estimateIdleCost('3', parseCreditRate('0')!)).toBe('0.00');
    expect(parseCreditRate('')).toBeNull();
    expect(parseCreditRate('-1')).toBeNull();
    expect(parseCreditRate('2e3')).toBeNull();
  });

  it('treats NULL compute with present attribution as unavailable idle credits', () => {
    const csv = [
      HEADER,
      '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,5,NULL,0,2',
    ].join('\n');
    const r = analyze(csv);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.output.total).toEqual({ idle: null, idleShare: null, eligible: 0, observed: 1 });
    expect(r.output.rows[0]?.idle).toBeNull();
    expect(r.diagnostics.map((d) => d.code)).toEqual(['INCOMPLETE_CREDITS']);
    expect(r.diagnostics[0]?.message).toContain('0 of 1');
  });
});

describe('SNF-01 CSV parser robustness and row numbering', () => {
  it('handles 10,000,000-character unclosed and closed quoted fields without stack overflow', () => {
    const unclosed = `${HEADER}\n"${'a'.repeat(10_000_000)}`;
    const r1 = analyze(unclosed);
    expect(r1.ok).toBe(false);
    expect(r1.diagnostics[0]?.code).toBe('INVALID_ROW');
    expect(r1.diagnostics[0]?.message).toContain('Record 1');
    expect(r1.diagnostics[0]?.message).toContain('unclosed quoted field');

    const closed = `${HEADER},EXTRA\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,10,10,0,7,"${'a'.repeat(10_000_000)}"`;
    const r2 = analyze(closed);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.output.total).toEqual({ idle: '3', idleShare: '30.00%', eligible: 1, observed: 1 });
    }
  });

  it('skips trailing and interior blank lines cleanly', () => {
    const csv = [
      HEADER,
      '',
      '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,10,10,0,7',
      '',
      '2026-11-01T01:00:00Z,2026-11-01T02:00:00Z,1,WH_A,8,8,0,3',
      '',
      '',
    ].join('\n');
    const r = analyze(csv);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.output.total).toEqual({ idle: '8', idleShare: '44.44%', eligible: 2, observed: 2 });
    }

    const headerOnly = `\uFEFF${HEADER}\r\n\r\n`;
    const rEmpty = analyze(headerOnly);
    expect(rEmpty.ok).toBe(true);
    expect(rEmpty.diagnostics.map((d) => d.code)).toEqual(['EMPTY_EXPORT']);
  });

  it('uses consistent 1-based data-row numbering across syntax and schema checks', () => {
    const row1 = '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,10,10,0,7';

    const unclosedRow2 = `${HEADER}\n${row1}\n"unclosed`;
    const rSyntax = analyze(unclosedRow2);
    expect(rSyntax.ok).toBe(false);
    expect(rSyntax.diagnostics[0]?.code).toBe('INVALID_ROW');
    expect(rSyntax.diagnostics[0]?.message).toContain('Record 2');

    const badCountRow2 = `${HEADER}\n${row1}\n2026-11-01T01:00:00Z,2026-11-01T02:00:00Z,1`;
    const rCount = analyze(badCountRow2);
    expect(rCount.ok).toBe(false);
    expect(rCount.diagnostics[0]?.code).toBe('INVALID_ROW');
    expect(rCount.diagnostics[0]?.message).toContain('Record 2');

    const badIdRow2 = `${HEADER}\n${row1}\n2026-11-01T01:00:00Z,2026-11-01T02:00:00Z,abc,WH_A,10,10,0,7`;
    const rId = analyze(badIdRow2);
    expect(rId.ok).toBe(false);
    expect(rId.diagnostics[0]?.code).toBe('INVALID_ROW');
    expect(rId.diagnostics[0]?.message).toContain('Record 2');
    expect(rId.diagnostics[0]?.message).toContain('WAREHOUSE_ID');

    const badQuote = `${HEADER}\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH"A,10,10,0,7`;
    expect(analyze(badQuote).diagnostics[0]?.code).toBe('INVALID_ROW');

    const trailingAfterQuote = `${HEADER}\n"2026-11-01T00:00:00Z"x,2026-11-01T01:00:00Z,1,WH_A,10,10,0,7`;
    expect(analyze(trailingAfterQuote).diagnostics[0]?.code).toBe('INVALID_ROW');
  });
});

describe('SNF-01 headers, timestamps, credits, and limits', () => {
  it('lists every missing required column (including Information Schema shape)', () => {
    const infoSchema =
      'START_TIME,END_TIME,WAREHOUSE_NAME,CREDITS_USED,CREDITS_USED_COMPUTE,CREDITS_USED_CLOUD_SERVICES\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,WH_A,10,10,0';
    const r = analyze(infoSchema);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]?.code).toBe('MISSING_COLUMN');
    expect(r.diagnostics[0]?.message).toContain('WAREHOUSE_ID');
    // The section is above the message (#136).
    expect(r.diagnostics[0]?.message).toContain('Use the Snowflake export query at the top of this page.');
    expect(r.diagnostics[0]?.message).toContain(
      'CREDITS_ATTRIBUTED_COMPUTE_QUERIES',
    );
  });

  it('rejects repeated required columns regardless of case (AMBIGUOUS_COLUMN)', () => {
    const csv = `${HEADER},start_time\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,10,10,0,7,2026-11-01T00:00:00Z`;
    const r = analyze(csv);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]?.code).toBe('AMBIGUOUS_COLUMN');
    expect(r.diagnostics[0]?.message).toContain('START_TIME');
  });

  it('parses space separators and colonless offsets deterministically and catches equivalent duplicates', () => {
    const csv = [
      HEADER,
      '2026-11-01 06:30:00.000000+0530,2026-11-01 07:30:00+0530,005,WH_A,10,10,0,4',
    ].join('\n');
    const r = analyze(csv);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.output.rows[0]?.start).toBe('2026-11-01T01:00:00.000Z');
      expect(r.output.rows[0]?.warehouse).toBe('5');
      expect(r.output.total.idle).toBe('6');
    }

    const dup = [
      HEADER,
      '2026-11-01T01:00:00Z,2026-11-01T02:00:00Z,5,WH_A,10,10,0,4',
      '2026-11-01 06:30:00+0530,2026-11-01 07:30:00+0530,005,WH_A,10,10,0,4',
    ].join('\n');
    const rDup = analyze(dup);
    expect(rDup.ok).toBe(false);
    expect(rDup.diagnostics[0]?.code).toBe('DUPLICATE_HOUR');
  });

  it("reads Snowflake's own timestamp layouts: a space before the offset, up to 9 fraction digits (#179)", () => {
    const zulu = analyze(`${HEADER}\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,10,10,0,7`);
    expect(zulu.ok).toBe(true);
    for (const [start, end] of [
      ['2026-11-01 00:00:00.000000 +0000', '2026-11-01 01:00:00.000000 +0000'],
      ['2026-11-01 00:00:00.000000000 +00:00', '2026-11-01 01:00:00.000000000 +00:00'],
      ['2026-10-31 17:00:00.123000000 -0700', '2026-10-31 18:00:00.123000000 -0700'],
      ['2026-11-01T00:00:00.123Z', '2026-11-01T01:00:00.123Z'],
      ['2026-11-01 05:30:00 +0530', '2026-11-01 06:30:00 +0530'],
    ]) {
      const r = analyze(`${HEADER}\n${start},${end},1,WH_A,10,10,0,7`);
      expect(r.ok, `${start}: ${JSON.stringify(r.diagnostics)}`).toBe(true);
      if (r.ok && zulu.ok) expect(r.output.total).toEqual(zulu.output.total);
    }
    for (const bad of ['2026-11-01 00:00:00.123456789 +0000', '2026-11-01 00:00:00.0000000000 +0000', '2026-11-01 00:00:00  +0000', '2026-11-01 00:00:00.+0000']) {
      expect(analyze(`${HEADER}\n${bad},2026-11-01 01:00:00 +0000,1,WH_A,10,10,0,7`).diagnostics[0]?.code, bad).toBe('INVALID_ROW');
    }
  });

  it('rejects missing offsets, impossible dates, and non-one-hour intervals', () => {
    const noOffset = `${HEADER}\n2026-11-01T00:00:00,2026-11-01T01:00:00,1,WH_A,10,10,0,7`;
    const rNoOffset = analyze(noOffset);
    expect(rNoOffset.ok).toBe(false);
    expect(rNoOffset.diagnostics[0]?.code).toBe('INVALID_ROW');
    expect(rNoOffset.diagnostics[0]?.message).toContain('START_TIME');

    const feb29NonLeap = `${HEADER}\n2026-02-29T00:00:00Z,2026-02-29T01:00:00Z,1,WH_A,10,10,0,7`;
    expect(analyze(feb29NonLeap).diagnostics[0]?.code).toBe('INVALID_ROW');

    const leapDay = `${HEADER}\n2024-02-29T23:00:00Z,2024-03-01T00:00:00Z,1,WH_A,10,10,0,7`;
    expect(analyze(leapDay).ok).toBe(true);

    const twoHours = `${HEADER}\n2026-11-01T00:00:00Z,2026-11-01T02:00:00Z,1,WH_A,10,10,0,7`;
    const rTwoHours = analyze(twoHours);
    expect(rTwoHours.ok).toBe(false);
    expect(rTwoHours.diagnostics[0]?.code).toBe('INVALID_ROW');
    expect(rTwoHours.diagnostics[0]?.message).toContain('one-hour interval');

    const subMs = `${HEADER}\n2026-11-01T00:00:00.1234Z,2026-11-01T01:00:00.1234Z,1,WH_A,10,10,0,7`;
    expect(analyze(subMs).diagnostics[0]?.code).toBe('INVALID_ROW');
  });

  it('rejects attribution above compute and scientific notation in credits', () => {
    const overAttributed = `${HEADER}\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,10,7,0,7.0001`;
    const rOver = analyze(overAttributed);
    expect(rOver.ok).toBe(false);
    expect(rOver.diagnostics[0]?.code).toBe('INVALID_CREDITS');
    expect(rOver.diagnostics[0]?.message).toContain('Record 1');

    const scientific = `${HEADER}\n2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,10,1e-9,0,0`;
    expect(analyze(scientific).diagnostics[0]?.code).toBe('INVALID_CREDITS');
  });

  it('enforces file size, row count, and 256-column caps', () => {
    const tooLarge = 'a'.repeat(MAX_BYTES + 1);
    const rSize = analyze(tooLarge);
    expect(rSize.ok).toBe(false);
    expect(rSize.diagnostics[0]?.code).toBe('FILE_LIMIT');

    const extraCols = Array.from({ length: MAX_COLUMNS - 7 }, (_, i) => `X${i}`);
    const header257 = `${HEADER},${extraCols.join(',')}`;
    const rCols = analyze(header257);
    expect(rCols.ok).toBe(false);
    expect(rCols.diagnostics[0]?.code).toBe('INVALID_ROW');
    expect(rCols.diagnostics[0]?.message).toContain('Header');
    expect(rCols.diagnostics[0]?.message).toContain('256');

    // 100,001 pseudo-warehouse rows hit ROW_LIMIT cleanly without needing 100k unique timestamps
    const skippedRow = '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,0,CLOUD_SERVICES_ONLY,0,0,0,';
    const overRows = `${HEADER}\n${Array(MAX_ROWS + 1).fill(skippedRow).join('\n')}`;
    const rRows = analyze(overRows);
    expect(rRows.ok).toBe(false);
    expect(rRows.diagnostics[0]?.code).toBe('ROW_LIMIT');
  });
});

describe('generator.sql time window (#146)', () => {
  const sql = readFileSync(new URL('./generator.sql', import.meta.url), 'utf8');
  const code = sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');

  it('cuts the window on UTC hours and compares TIMESTAMP_TZ values, never TIMESTAMP_NTZ', () => {
    // 2-argument CONVERT_TIMEZONE returns TIMESTAMP_TZ; the 3-argument form returns NTZ, which
    // Snowflake would read in the session time zone.
    expect(code).toContain("DATE_TRUNC('hour', CONVERT_TIMEZONE('UTC', CURRENT_TIMESTAMP()))::TIMESTAMP_TZ AS end_utc");
    expect(code).not.toMatch(/CONVERT_TIMEZONE\(\s*'[^']*'\s*,\s*'[^']*'\s*,/);
    expect(code).not.toMatch(/TIMESTAMP_NTZ/);
    expect(code).toContain('m.start_time::TIMESTAMP_TZ >= DATEADD(day, -p.lookback_days, p.end_utc)');
    expect(code).toContain('m.end_time::TIMESTAMP_TZ <= p.end_utc');
  });
});

describe('warehouseCredits (#140)', () => {
  const report = (csv: string) => {
    const r = analyze(csv);
    if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
    return r.output;
  };

  it('splits each warehouse into active and idle, largest total first', () => {
    const { rows, omitted } = warehouseCredits(report(readFileSync(new URL('multiple-warehouses.csv', dir), 'utf8')));
    expect(omitted).toBe(0);
    expect(rows).toEqual([
      { id: '1', name: 'SYNTH_1', active: 7, idle: 3, total: 10 },
      { id: '2', name: 'SYNTH_2', active: 2, idle: 4.25, total: 6.25 },
    ]);
  });

  it('a zero-idle warehouse is all active; hours without attribution are left out', () => {
    const csv = [
      HEADER,
      '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_BUSY,5,5,0,5',
      '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,2,WH_UNKNOWN,4,4,0,',
    ].join('\n');
    expect(warehouseCredits(report(csv)).rows).toEqual([{ id: '1', name: 'WH_BUSY', active: 5, idle: 0, total: 5 }]);
  });

  it('keeps the top N and counts the rest', () => {
    const csv = [HEADER, ...Array.from({ length: 12 }, (_, i) => `2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,${i + 1},WH_${i + 1},${i + 1},${i + 1},0,0`)].join('\n');
    const { rows, omitted } = warehouseCredits(report(csv), 10);
    expect(rows).toHaveLength(10);
    expect(rows[0]!.name).toBe('WH_12');
    expect(omitted).toBe(2);
  });

  it('finds the most idle warehouse across all warehouses, not only the top N by total', () => {
    const csv = [
      HEADER,
      ...Array.from({ length: 10 }, (_, i) => `2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,${i + 1},BIG_WH_${i + 1},100,100,0,95`),
      '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,11,IDLE_WH_11,50,50,0,0',
    ].join('\n');
    const res = warehouseCredits(report(csv), 10);
    expect(res.rows).toHaveLength(10);
    expect(res.omitted).toBe(1);
    expect(res.rows.some((r) => r.name === 'IDLE_WH_11')).toBe(false);
    expect(res.mostIdle).toEqual({ id: '11', name: 'IDLE_WH_11', active: 0, idle: 50, total: 50 });

    const zeroIdle = [HEADER, '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_BUSY,10,10,0,10'].join('\n');
    expect(warehouseCredits(report(zeroIdle), 10).mostIdle).toBeNull();
  });
});

describe('derivations are computed once per report (#5)', () => {
  const report = (csv: string) => {
    const r = analyze(csv);
    if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
    return r.output;
  };
  const csv = [
    HEADER,
    '2026-11-01T00:00:00Z,2026-11-01T01:00:00Z,1,WH_A,4,4,0,1',
    '2026-11-01T01:00:00Z,2026-11-01T02:00:00Z,1,WH_A,2,2,0,',
    '2026-11-02T00:00:00Z,2026-11-02T01:00:00Z,2,WH_B,3,3,0,3',
    '2026-11-03T00:00:00Z,2026-11-03T01:00:00Z,2,WH_B,5,5,0,',
  ].join('\n');

  it('returns the same object for the same report, so re-renders do no O(rows) work', () => {
    const data = report(csv);
    expect(warehouseCredits(data, 10)).toBe(warehouseCredits(data, 10));
    expect(warehouseCredits(data, 1)).not.toBe(warehouseCredits(data, 10));
    expect(warehouseCredits(data, 1).rows).toHaveLength(1);
    expect(reportTables(data)).toBe(reportTables(data));
    expect(dailyTrend(data.days)).toBe(dailyTrend(data.days));
    // A new report (a new file) is summed afresh.
    const other = report(csv);
    expect(warehouseCredits(other, 10)).not.toBe(warehouseCredits(data, 10));
    expect(warehouseCredits(other, 10)).toEqual(warehouseCredits(data, 10));
  });

  it('reads the rows once however many times the page asks', () => {
    const data = report(csv);
    let reads = 0;
    const counted: Report = {
      ...data,
      rows: new Proxy(data.rows, {
        get(target, key, receiver) {
          if (key === Symbol.iterator || key === 'map') reads++;
          return Reflect.get(target, key, receiver);
        },
      }),
    };
    for (let i = 0; i < 50; i++) {
      warehouseCredits(counted, 10);
      reportTables(counted);
    }
    expect(reads).toBe(2);
  });

  it('builds the tables and chart points with gaps marked, not plotted as zero', () => {
    const data = report(csv);
    const tables = reportTables(data);
    expect(tables.hourly).toHaveLength(4);
    expect(tables.hourly[1]).toEqual(['2026-11-01T01:00:00.000Z', '1', '2', 'Unavailable', 'Unavailable']);
    expect(tables.daily.map((row) => row[0])).toEqual(['2026-11-01', '2026-11-02', '2026-11-03']);
    expect(tables.daily[2]).toEqual(['2026-11-03', 'Unavailable', '0 of 1']);
    expect(tables.idleById.get('1')).toBe(data.warehouses.find((w) => w.id === '1')!.summary.idle);
    const trend = dailyTrend(data.days);
    expect(trend.unavailableDays).toBe(1);
    expect(trend.overflowDays).toBe(0);
    expect(trend.points.map((p) => [p.day, p.complete, p.coverageLabel])).toEqual([
      ['2026-11-01', false, '1 of 2 hours'],
      ['2026-11-02', true, '1 of 1 hours'],
    ]);
  });

  it('counts a day too large for a chart number as overflow, keeping its exact text', () => {
    const huge = '9'.repeat(400);
    const days: Report['days'] = [
      { day: '2026-11-01', summary: { ...report(csv).total, idle: huge, eligible: 1, observed: 1 } },
    ];
    expect(dailyTrend(days)).toEqual({ points: [], unavailableDays: 0, overflowDays: 1 });
  });
});
