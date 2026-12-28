import { describe, expect, it } from 'vitest';
import { columnDrift, diffComposition, percent, type DiffSummary } from './logic.ts';

// #142: the composition strip and the column drift chart.
const summary = (over: Partial<DiffSummary>): DiffSummary => ({
  leftRows: 0,
  rightRows: 0,
  removed: 0,
  added: 0,
  changed: 0,
  unchanged: 0,
  columns: [],
  ...over,
});
const col = (name: string, changed: number) => ({ name, comparison: 'exact' as const, changed });

describe('diffComposition', () => {
  it('lists every distinct key once, in a fixed order', () => {
    const s = summary({ unchanged: 5, changed: 2, removed: 1, added: 3 });
    expect(diffComposition(s).map((p) => [p.key, p.label, p.value])).toEqual([
      ['unchanged', 'Unchanged', 5], ['changed', 'Changed', 2], ['removed', 'Removed', 1], ['added', 'Added', 3],
    ]);
  });
  it('handles no difference and no rows', () => {
    expect(diffComposition(summary({ unchanged: 4 })).map((p) => p.value)).toEqual([4, 0, 0, 0]);
    expect(diffComposition(summary({})).every((p) => p.value === 0)).toBe(true);
  });
});

describe('columnDrift', () => {
  it('ranks changed columns by share of matched rows', () => {
    const s = summary({ changed: 4, unchanged: 6, columns: [col('a', 1), col('b', 0), col('c', 4), col('d', 1)] });
    expect(columnDrift(s)).toEqual([
      { name: 'c', changed: 4, share: 0.4 },
      { name: 'a', changed: 1, share: 0.1 },
      { name: 'd', changed: 1, share: 0.1 },
    ]);
  });
  it('is empty when nothing matched or nothing changed', () => {
    expect(columnDrift(summary({ added: 3, columns: [col('a', 0)] }))).toEqual([]);
    expect(columnDrift(summary({ unchanged: 3, columns: [col('a', 0)] }))).toEqual([]);
  });
  it('reaches 100% when every matched row differs', () => {
    expect(columnDrift(summary({ changed: 7, columns: [col('a', 7)] }))).toEqual([{ name: 'a', changed: 7, share: 1 }]);
  });
});

it('formats shares without rounding to 0% or 100%', () => {
  expect([0, 1, 0.5, 0.1234, 0.00001, 0.99999].map(percent)).toEqual(['0%', '100%', '50%', '12.3%', '<0.1%', '>99.9%']);
});
