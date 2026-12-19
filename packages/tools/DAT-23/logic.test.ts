import { expect, it } from 'vitest';
import { check, parse } from './logic.ts';
import { defaults, sample } from './tool.ts';
it('checks Hive days', () =>
  expect(check(sample, defaults).findings.map((f) => f.issue)).toEqual([
    'Empty file',
    'Unexpected path',
    'Missing partition',
  ]));
it('checks hourly plain paths and offsets', () => {
  const data = '2 2026-01-01T03:00:00+02:00 gs://bucket/2026/01/01/00/a.csv';
  expect(
    check(data, {
      ...defaults,
      pattern: 'YYYY/MM/DD/HH/*.csv',
      start: '2026-01-01T00',
      end: '2026-01-01T01',
    }).findings.map((f) => f.issue),
  ).toEqual(['Small file', 'Missing partition']);
});
it('reads quoted names', () => expect(parse('path,size\n"a,b",1', 'Z')[0]?.path).toBe('a,b'));
it('flags repeated and late paths', () => {
  const data = sample + '\n2026-01-06 10:00:00 123 orders/dt=2026-01-01/part-a.parquet';
  expect(check(data, defaults).findings.map((f) => f.issue)).toEqual(
    expect.arrayContaining(['Late', 'Duplicate path', 'Out of order']),
  );
});
it('refuses bad rows', () => expect(() => check('bad', defaults)).toThrow());
it('does not impose order on equal timestamps', () => {
  const files = [3, 2, 1].map((day) => ({
    path: 'orders/dt=2026-01-0' + day + '/part-a.parquet',
    size: 500,
    modified: Date.UTC(2026, 0, 1),
  }));
  expect(check(files, defaults).findings.map((f) => f.issue)).toEqual(['Missing partition']);
});
it('requires an explicit offset for unzoned timestamps', () => expect(() => parse(sample, '')).toThrow());
