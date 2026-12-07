import { describe, expect, it } from 'vitest';
import { autoChart, axisChoices, cellNumber, cellTime, chartData, chartNote, chartTitle, columnKind, fitSpec, MAX_BARS, MAX_CHART_ROWS } from './chart.ts';
import type { QueryOutput } from './logic.ts';

const out = (schema: Array<[string, string]>, rows: unknown[][]): QueryOutput => ({ schema, rows });

describe('columnKind', () => {
  it('classifies DuckDB type names', () => {
    for (const t of ['INTEGER', 'BIGINT', 'HUGEINT', 'UBIGINT', 'DOUBLE', 'FLOAT', 'DECIMAL(10,2)', 'decimal(38, 0)', 'TINYINT']) expect(columnKind(t), t).toBe('numeric');
    for (const t of ['DATE', 'TIMESTAMP', 'TIMESTAMP WITH TIME ZONE', 'TIMESTAMP_NS', 'TIMESTAMPTZ']) expect(columnKind(t), t).toBe('temporal');
    for (const t of ['VARCHAR', 'BOOLEAN', 'TIME', 'INTERVAL', 'UUID', 'BLOB']) expect(columnKind(t), t).toBe('categorical');
    for (const t of ['INTEGER[]', 'VARCHAR[3]', 'STRUCT(a INTEGER)', 'MAP(VARCHAR, INTEGER)']) expect(columnKind(t), t).toBe('nested');
  });
});

describe('cell conversion', () => {
  it('reads numbers and exact decimal strings, and refuses the rest', () => {
    expect(cellNumber(3)).toBe(3);
    expect(cellNumber('12.50')).toBe(12.5);
    expect(cellNumber('9007199254740993')).toBe(9007199254740992);
    expect(cellNumber(5n)).toBe(5);
    for (const v of [null, undefined, NaN, Infinity, -Infinity, 'NaN', 'inf', '', 'abc', '1e999', true, {}]) expect(cellNumber(v), String(v)).toBeNull();
  });
  it('reads DATE and TIMESTAMP strings as UTC milliseconds', () => {
    expect(cellTime('2024-02-29')).toBe(Date.UTC(2024, 1, 29));
    expect(cellTime('2024-02-29T12:30:00.123456')).toBe(Date.UTC(2024, 1, 29, 12, 30, 0, 123));
    expect(cellTime('2024-02-29T12:30:00Z')).toBe(Date.UTC(2024, 1, 29, 12, 30));
    expect(cellTime('0050-01-01')).toBe(new Date('0050-01-01T00:00:00Z').getTime());
    for (const v of ['infinity', '-infinity', null, 7, 'yesterday']) expect(cellTime(v), String(v)).toBeNull();
  });
});

describe('autoChart', () => {
  it('suggests bars for a category and a number (the SQL-04 sample)', () => {
    const r = autoChart(out([['region', 'VARCHAR'], ['orders', 'BIGINT'], ['units', 'HUGEINT']], [['EU', '4', '9'], ['US', '3', '5']]));
    expect(r).toEqual({ ok: true, spec: { type: 'bar', x: 0, y: [1] } });
  });
  it('turns bars on their side for many or long categories', () => {
    const many = Array.from({ length: 11 }, (_, i) => [`r${i}`, i]);
    expect(autoChart(out([['k', 'VARCHAR'], ['n', 'INTEGER']], many))).toMatchObject({ ok: true, spec: { type: 'hbar' } });
    expect(autoChart(out([['k', 'VARCHAR'], ['n', 'INTEGER']], [['a very long region name', 1]]))).toMatchObject({ ok: true, spec: { type: 'hbar' } });
  });
  it('suggests a line for a date and up to three numbers', () => {
    const schema: Array<[string, string]> = [['n1', 'INTEGER'], ['day', 'DATE'], ['n2', 'DOUBLE'], ['n3', 'DOUBLE'], ['n4', 'DOUBLE'], ['name', 'VARCHAR']];
    expect(autoChart(out(schema, [[1, '2024-01-01', 1, 1, 1, 'a']]))).toEqual({ ok: true, spec: { type: 'line', x: 1, y: [0, 2, 3] } });
  });
  it('suggests a scatter for numbers only', () => {
    expect(autoChart(out([['a', 'DOUBLE'], ['b', 'INTEGER']], [[1, 2]]))).toEqual({ ok: true, spec: { type: 'scatter', x: 0, y: [1] } });
  });
  it('explains results it cannot chart', () => {
    expect(autoChart(out([['a', 'INTEGER'], ['b', 'VARCHAR']], []))).toMatchObject({ ok: false, reason: expect.stringContaining('no rows') });
    expect(autoChart(out([['a', 'VARCHAR'], ['s', 'STRUCT(x INTEGER)']], [['x', { x: 1 }]]))).toMatchObject({ ok: false, reason: expect.stringContaining('numeric column') });
    expect(autoChart(out([['count_star()', 'BIGINT']], [['5']]))).toMatchObject({ ok: false, reason: expect.stringContaining('second column') });
  });
});

describe('axis choices and fitSpec', () => {
  const schema: Array<[string, string]> = [['region', 'VARCHAR'], ['day', 'DATE'], ['orders', 'BIGINT'], ['revenue', 'DECIMAL(10,2)'], ['tags', 'VARCHAR[]']];
  it('lists the columns each type can use', () => {
    expect(axisChoices(schema, 'bar')).toEqual({ x: [0, 1, 2, 3], y: [2, 3] });
    expect(axisChoices(schema, 'line')).toEqual({ x: [1, 2, 3], y: [2, 3] });
    expect(axisChoices(schema, 'scatter')).toEqual({ x: [2, 3], y: [2, 3] });
  });
  it('repairs a spec after a type change', () => {
    // Bar on region → line: region cannot be X, so the date takes its place.
    expect(fitSpec(schema, { type: 'line', x: 0, y: [2] })).toEqual({ type: 'line', x: 1, y: [2] });
    // Line with two series → bar keeps the first.
    expect(fitSpec(schema, { type: 'bar', x: 1, y: [2, 3] })).toEqual({ type: 'bar', x: 1, y: [2] });
    // X equal to Y: Y moves to another column.
    expect(fitSpec(schema, { type: 'scatter', x: 2, y: [2] })).toEqual({ type: 'scatter', x: 2, y: [3] });
    expect(fitSpec([['a', 'DOUBLE']], { type: 'scatter', x: 0, y: [0] })).toBeNull();
  });
});

describe('chartData', () => {
  it('keeps exact DECIMAL and BIGINT text in bar readouts and skips NULL values', () => {
    const o = out([['region', 'VARCHAR'], ['revenue', 'DECIMAL(38,2)']], [['EU', '12345678901234567.89'], ['US', null], ['<b>x</b>', '1.10']]);
    const d = chartData(o, { type: 'bar', x: 0, y: [1] });
    expect(d.kind).toBe('bar');
    if (d.kind !== 'bar') return;
    expect(d.data.map((b) => b.label)).toEqual(['EU', '<b>x</b>']);
    expect(d.readouts['0']).toBe('EU: revenue 12345678901234567.89');
    expect(d.readouts['2']).toBe('<b>x</b>: revenue 1.10');
    expect(d.skipped).toBe(1);
    expect(chartNote(d, 3)).toBe('1 value was left out: NULL, NaN, infinite or not a number.');
  });
  it('labels NULL and duplicate categories, keyed by row', () => {
    const d = chartData(out([['k', 'VARCHAR'], ['n', 'INTEGER']], [[null, 1], ['a', 2], ['a', 3]]), { type: 'bar', x: 0, y: [1] });
    if (d.kind !== 'bar') throw new Error('bar');
    expect(d.data).toEqual([{ key: '0', label: 'NULL', value: 1 }, { key: '1', label: 'a', value: 2 }, { key: '2', label: 'a', value: 3 }]);
  });
  it('draws only the first bars and says so', () => {
    const rows = Array.from({ length: MAX_BARS + 5 }, (_, i) => [`c${i}`, i]);
    const d = chartData(out([['k', 'VARCHAR'], ['n', 'INTEGER']], rows), { type: 'hbar', x: 0, y: [1] });
    expect(d.kind === 'bar' && d.data.length).toBe(MAX_BARS);
    expect(chartNote(d, rows.length)).toMatch(/^The chart draws the first 40 of 45 rows as bars\./);
  });
  it('sorts a time line by date and skips NaN, infinity and bad dates', () => {
    const o = out(
      [['day', 'DATE'], ['a', 'DOUBLE'], ['b', 'BIGINT']],
      [['2024-01-03', 3, '30'], ['2024-01-01', 1, '10'], ['infinity', 2, '20'], ['2024-01-02', NaN, '9007199254740993']],
    );
    const d = chartData(o, { type: 'line', x: 0, y: [1, 2] });
    if (d.kind !== 'series') throw new Error('series');
    expect(d.time).toBe(true);
    expect(d.dateOnly).toBe(true);
    expect(d.series.map((s) => s.points.map((p) => p.y))).toEqual([[1, 3], [10, 9007199254740992, 30]]);
    expect(d.readouts[1]![1]).toBe('day 2024-01-02, b 9007199254740993');
    expect(d.skipped).toBe(3);
  });
  it('notices times of day', () => {
    const d = chartData(out([['t', 'TIMESTAMP'], ['n', 'INTEGER']], [['2024-01-01T06:00:00', 1]]), { type: 'line', x: 0, y: [1] });
    expect(d.kind === 'series' && d.dateOnly).toBe(false);
  });
  it('keeps a scatter in result order and caps it at 500 rows', () => {
    const rows = Array.from({ length: MAX_CHART_ROWS + 20 }, (_, i) => [MAX_CHART_ROWS - i, i]);
    const d = chartData(out([['x', 'INTEGER'], ['y', 'INTEGER']], rows), { type: 'scatter', x: 0, y: [1] });
    if (d.kind !== 'series') throw new Error('series');
    expect(d.series[0]!.points).toHaveLength(MAX_CHART_ROWS);
    expect(d.series[0]!.points[0]).toEqual({ x: MAX_CHART_ROWS, y: 0 });
    expect(d.rowsLeftOut).toBe(20);
    expect(chartNote(d, rows.length)).toBe('The chart draws the first 500 of 520 rows. Use GROUP BY or LIMIT to choose what it shows.');
  });
});

it('titles charts from column names', () => {
  const schema: Array<[string, string]> = [['region', 'VARCHAR'], ['orders', 'BIGINT'], ['units', 'BIGINT'], ['day', 'DATE']];
  expect(chartTitle(schema, { type: 'bar', x: 0, y: [1] })).toBe('orders by region');
  expect(chartTitle(schema, { type: 'line', x: 3, y: [1, 2] })).toBe('orders and units by day');
  expect(chartTitle(schema, { type: 'scatter', x: 1, y: [2] })).toBe('units against orders');
});
