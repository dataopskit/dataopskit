import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { cannotRerun, count, countFiles, mergeRerun, survivorList, survivorRanges, TARGETS } from '../scripts/mutation/results.mjs';
import { testsForTool } from '../scripts/tool-tests.mjs';

const source = 'const a = 1 < 2;\nconst b = "x";\n';
const mutant = (line: number, from: number, to: number, replacement: string, status: string) =>
  ({ location: { start: { line, column: from }, end: { line, column: to } }, mutatorName: 'M', replacement, status });
const report = (...mutants: ReturnType<typeof mutant>[]) => ({ files: { 'a.ts': { source, mutants } } });
const less = (status: string) => mutant(1, 11, 16, '1 <= 2', status);
const more = (status: string) => mutant(1, 11, 16, '1 >= 2', status);
const text = (status: string) => mutant(2, 11, 14, '""', status);

it('names files and unit tests that exist', () => {
  for (const [id, { files, testsOf }] of Object.entries(TARGETS)) {
    for (const file of files) expect(existsSync(file), file).toBe(true);
    expect(testsOf).toContain(id);
    for (const tool of testsOf) expect(testsForTool(tool)!.unit.length).toBeGreaterThan(0);
  }
});

it('counts each outcome apart, with timeouts as caught and broken mutants outside the score', () => {
  const mutants = [less('Killed'), less('Timeout'), less('Survived'), less('NoCoverage'), less('NoCoverage'), less('RuntimeError')];
  const counts = { total: 5, killed: 1, timedOut: 1, survived: 1, uncovered: 2, notCounted: 1, score: 40 };
  expect(count(mutants)).toEqual(counts);
  expect(countFiles(report(...mutants))).toEqual({ 'a.ts': counts, all: counts });
  expect(count([]).score).toBeNull();
});

it('lists survivors, and points Stryker at each place once', () => {
  const r = report(text('NoCoverage'), less('Survived'), more('Survived'), more('Killed'));
  expect(survivorRanges(r)).toEqual(['a.ts:2:10-2:13', 'a.ts:1:10-1:15']);
  expect(survivorList(r)).toBe('# a.ts: 3\n1:11 M: 1 < 2  =>  1 <= 2\n1:11 M: 1 < 2  =>  1 >= 2\n2:11 M (no test runs it): "x"  =>  ""\n');
});

it('puts new results in place of the old ones, and keeps the rest', () => {
  const merged = mergeRerun(report(less('Survived'), more('Killed'), text('Timeout')), report(less('Killed'), more('Survived')));
  expect(merged.files['a.ts']!.mutants.map((m: { status: string }) => m.status)).toEqual(['Killed', 'Survived', 'Timeout']);
  expect(() => mergeRerun(report(less('Survived'), text('NoCoverage')), report(less('Killed')))).toThrow('1 survivors in a.ts were not rerun');
});

it('refuses to rerun survivors when the code or the list of files changed', () => {
  const r = report(less('Survived'));
  expect(cannotRerun(r, { 'a.ts': source })).toBe('');
  expect(cannotRerun(r, { 'a.ts': source + ' ' })).toBe('a.ts changed since');
  expect(cannotRerun(r, { 'a.ts': source, 'b.ts': '' })).toBe('it covers other files');
});
