import { expect, it } from 'vitest';
import { check, parse } from './logic.ts';
import { defaults, sample } from './tool.ts';
it('checks Hive days', () =>
  expect(check(sample, defaults).findings.map((f) => f.issue)).toEqual([
    'Missing partition',
    'Empty file',
    'Unexpected path',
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
  ).toEqual(['Missing partition', 'Small file']);
});
it('reads quoted names', () => expect(parse('path,size\n"a,b",1', 'Z')[0]?.path).toBe('a,b'));
it('refuses a misplaced quote instead of reading another path', () => {
  for (const path of ['a/part-a"b".parquet', 'a/part-ab.parquet"', '"a/part-a"b.parquet', '"a/part-ab.parquet" ', ' "a/part-ab.parquet"'])
    expect(() => parse('path,size\n' + path + ',512\na/part-ab.parquet,512', 'Z'), path).toThrow('Line 2 has a misplaced quote.');
  expect(() => parse('path,size\n\na,1\n"b,2', 'Z')).toThrow('Line 4 has a quote that is never closed.');
  expect(() => parse('path,size\na,1\na,b,2', 'Z')).toThrow('Line 3 has 3 columns, but the header has 2.');
});
it('reads doubled quotes as part of the path', () => {
  const data = 'path,size\n"orders/dt=2026-01-01/part-a""b"".parquet",512\norders/dt=2026-01-01/part-ab.parquet,512';
  expect(parse(data, 'Z').map((f) => f.path)).toEqual([
    'orders/dt=2026-01-01/part-a"b".parquet',
    'orders/dt=2026-01-01/part-ab.parquet',
  ]);
  expect(check(data, defaults).findings.map((f) => f.issue)).not.toContain('Duplicate path');
  expect(parse('"path","size","modified"\n"a","1",""', 'Z')).toEqual([{ path: 'a', size: 1 }]);
});
it('reads quotes in a cloud listing as part of the name', () => {
  expect(
    parse('gs://bucket/a"b"/:\n  5 2026-01-01T00:00:00Z gs://bucket/a"b"/c"d".csv', 'Z').map((f) => f.path),
  ).toEqual(['a"b"/c"d".csv']);
});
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
it('ignores CLI metadata and folder markers, keeping empty files', () => {
  expect(
    parse('2026-01-01 00:00:00 0 orders/\n2026-01-01 00:00:00 0 orders/a\nTotal Objects: 2\n   Total Size: 0', 'Z').map(
      (f) => f.path,
    ),
  ).toEqual(['orders/a']);
  expect(
    parse('gs://bucket/orders/:\n  5 2026-01-01T00:00:00Z gs://bucket/orders/a\nTOTAL: 1 object, 5 bytes', 'Z'),
  ).toHaveLength(1);
});
it('distinguishes paths and filenames within each partition', () => {
  const pattern = 'SUMMARY/COMMON/ADDRESSES/SHHH/YYYYMMDD/*/*.csv';
  const entries = ['01/a/x', '01/b/x', '01/b/x', '02/a/x'].map((s) => ({
    path: 'SUMMARY/COMMON/ADDRESSES/SHHH/202601' + s + '.csv',
    size: 500,
  }));
  expect(check(entries, { ...defaults, pattern, end: '2026-01-02' }).findings.map((f) => f.issue)).toEqual([
    'Duplicate filename',
    'Duplicate path',
  ]);
});
it('allows overnight delivery when grace covers it', () => {
  const data = '2026-01-02 02:00:00 500 orders/dt=2026-01-01/part-a.parquet';
  expect(check(data, { ...defaults, grace: 2, end: defaults.start }).findings).toEqual([]);
});
it('reports likely renamed siblings with matching metadata independent of order', () => {
  const data = [
    'path,size,modified',
    ...[' (1)', '-copy', '', '-copy2'].map(
      (s) => 's3://bucket/orders/dt=2026-01-01/part-a' + s + '.parquet,120,2026-01-01T12:00:00Z',
    ),
    'gs://bucket/orders/dt=2026-01-01/part-a (2).parquet,119,2026-01-01T12:00:00Z',
  ].join('\n');
  expect(check(data, { ...defaults, end: defaults.start }).findings.map((f) => f.issue)).toEqual([
    'Possible copy',
    'Possible copy',
  ]);
});

it.each([
  ['dt=YYYY-MM-DDTHH/*.csv', 'dt=2026-01-01T00/a.csv', true],
  ['YYYYMMDDTHH/*.csv', '20260101T00/a.csv', true],
  ['ordersYYYYMMDD.csv', 'orders20260101.csv', false],
  ['yYYYY/mMM/dDD/*.csv', 'y2026/m01/d01/a.csv', false],
  ['YYYYMMDDv1.csv', '20260101v1.csv', false],
] as const)('supports embedded date fields in %s', (pattern, path, hourly) => {
  const start = defaults.start + (hourly ? 'T00' : '');
  expect(check([{ path, size: 500 }], { ...defaults, pattern, start, end: start }).findings).toEqual([]);
});
it('scopes repeated names to matching partitions and ignores CSV folder markers', () => {
  const csv = [
    'path,size',
    'sales/region=us/dt=2026-01-01/,0',
    ...['us', 'eu', 'uk'].flatMap((region, i) => {
      const folder = 'sales/region=' + region + '/dt=2026-01-01/';
      return [folder + 'data.csv,' + (i === 1 ? 900 : 500), folder + '_SUCCESS,0'];
    }),
  ].join('\n');
  const report = check(csv, { ...defaults, pattern: 'sales/region=*/dt=YYYY-MM-DD/*.csv', end: defaults.start });
  expect(report.files).toBe(6);
  expect(report.findings.map((f) => f.issue)).toEqual(Array(3).fill(['Empty file', 'Unexpected path']).flat());
});
it('finds sibling copies with different or missing timestamps', () => {
  const csv = [
    'path,size,modified',
    'orders/dt=2026-01-01/part-a.parquet,500,2026-01-01T01:00:00Z',
    'orders/dt=2026-01-01/part-a (1).parquet,500,2026-01-01T02:00:00Z',
    'orders/dt=2026-01-01/part-a-copy.parquet,500,',
  ].join('\n');
  expect(check(csv, { ...defaults, end: defaults.start }).findings.map((f) => f.issue)).toEqual([
    'Possible copy',
    'Possible copy',
  ]);
});
