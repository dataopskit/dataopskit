import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile } from '@dataopskit/tool-dat-03/logic';
import { binEdges, binPlan, columnHistograms, completeness, formatShapeValue, HISTOGRAM_BINS, type ColumnHistogram } from './logic.ts';

// #142: histograms binned in DuckDB, over finite values only.
const enc = new TextEncoder();
let engine: NodeDuckDBEngine;

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterAll(async () => {
  await engine.close();
});

async function shapes(name: string, text: string): Promise<Record<string, ColumnHistogram>> {
  const imported = await importFile(engine, { name, bytes: enc.encode(text) }, { delimiter: 'auto' });
  if (!imported.ok) throw new Error(JSON.stringify(imported.diagnostics));
  return columnHistograms(engine, imported.table);
}

const total = (h: ColumnHistogram | undefined) => (h?.kind === 'bins' ? h.bins.reduce((s, b) => s + b.count, 0) : h?.values);

describe('binPlan', () => {
  it('gives a small integer range one bin per value', () => {
    const p = binPlan(-3, 2, true);
    expect(p.bins).toBe(6);
    expect(binEdges(p, 0)).toEqual({ x0: -3, x1: -2 });
    expect(binEdges(p, 5)).toEqual({ x0: 2, x1: 3 });
  });
  it('cuts anything else into equal bins, even across the whole DOUBLE range', () => {
    const p = binPlan(0, 160, false);
    expect(p.bins).toBe(HISTOGRAM_BINS);
    expect(binEdges(p, 1)).toEqual({ x0: 10, x1: 20 });
    const wide = binPlan(-Number.MAX_VALUE, Number.MAX_VALUE, false);
    expect(Number.isFinite(wide.step)).toBe(true);
    expect(binEdges(wide, 8).x0).toBe(0);
  });
});

describe('columnHistograms', () => {
  it('bins integers, decimals, dates and timestamps; skips text, all-NULL and constant columns', async () => {
    const rows = ['i,d,day,ts,tz,t,empty,same'];
    for (let k = 0; k < 40; k++) {
      rows.push(`${(k % 5) - 2},${(k * 2.5).toFixed(2)},2026-01-${String((k % 28) + 1).padStart(2, '0')},2026-01-01 ${String(k % 24).padStart(2, '0')}:00:00,2026-02-01 ${String(k % 24).padStart(2, '0')}:30:00+00,x${k},,7`);
    }
    const h = await shapes('mixed.csv', rows.join('\n'));
    expect(Object.keys(h).sort()).toEqual(['d', 'day', 'i', 'same', 'ts', 'tz']);

    const i = h.i!;
    expect(i.kind === 'bins' && i.bins.map((b) => [b.x0, b.count])).toEqual([[-2, 8], [-1, 8], [0, 8], [1, 8], [2, 8]]);
    expect(h.d?.kind === 'bins' && h.d.bins).toHaveLength(HISTOGRAM_BINS);
    expect(total(h.d)).toBe(40);
    expect(h.day).toMatchObject({ kind: 'bins', unit: 'date', values: 40 });
    expect(h.day?.kind === 'bins' && formatShapeValue(h.day.bins[0]!.x0, 'date')).toBe('2026-01-01');
    expect(h.ts).toMatchObject({ kind: 'bins', unit: 'time' });
    // TIMESTAMPTZ is read through its text form (the browser's DuckDB has no ICU for epoch()).
    expect(h.tz).toMatchObject({ kind: 'bins', unit: 'time', values: 40 });
    expect(h.same).toEqual({ kind: 'constant', unit: 'number', value: 7, values: 40 });
  });

  it('covers BIGINT extremes and skewed values without losing a row', async () => {
    const h = await shapes('big.csv', ['b,s', '-9223372036854775808,1', '9223372036854775807,1', '0,1', '1,1', '2,1000000'].join('\n'));
    expect(h.b?.kind).toBe('bins');
    expect(total(h.b)).toBe(5);
    if (h.s?.kind !== 'bins') throw new Error('bins');
    expect(h.s.bins[0]!.count).toBe(4);
    expect(h.s.bins.at(-1)!.count).toBe(1);
  });

  it('leaves NaN, Infinity and NULL out of the bins', async () => {
    // CSV reads "nan" as text: import DOUBLEs, then seed the odd values directly (as logic.test.ts does).
    const seeded = async (values: string[]) => {
      const lines = ['f,label', ...values.map((_, i) => `${i + 1}.5e0,row${i}`)];
      const imported = await importFile(engine, { name: 'f.csv', bytes: enc.encode(lines.join('\n')) });
      if (!imported.ok) throw new Error('import failed');
      for (const [i, v] of values.entries()) {
        await engine.query(`UPDATE "__dok_rows" SET f = ${v === '' ? 'NULL' : `'${v}'::DOUBLE`} WHERE label = 'row${i}'`);
      }
      return columnHistograms(engine, imported.table);
    };
    const h = await seeded(['1.5', 'nan', 'inf', '-inf', '', '2.5', '3.5']);
    expect(h.f).toMatchObject({ kind: 'bins', values: 3 });
    expect(total(h.f)).toBe(3);
    expect((await seeded(['nan', 'inf'])).f).toBeUndefined();
  });
});

it('completeness splits present, NULL and empty text', () => {
  expect(completeness(10, { missing: 2, empty: 3 }).map((s) => s.value)).toEqual([5, 2, 3]);
});

it('formats bin edges', () => {
  expect(formatShapeValue(1234.5678, 'number')).toBe('1,235');
  expect(formatShapeValue(0.012345, 'number')).toBe('0.01235');
  expect(formatShapeValue(-3, 'number')).toBe('-3');
  expect(formatShapeValue(86_400 * 3 + 3600, 'time')).toBe('1970-01-04 01:00');
});
