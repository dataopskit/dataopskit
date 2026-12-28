// Reading and combining Stryker reports for scripts/mutate-tool.mjs. No processes or files here.

/** The files to change for each tool, and the tools whose unit tests must notice. */
export const TARGETS = {
  // Join Checker matches keys with Data Diff's keys.ts, so its tests count for that file too.
  'DAT-07': { files: ['packages/tools/DAT-07/logic.ts', 'packages/tools/DAT-07/keys.ts'], testsOf: ['DAT-07', 'DAT-18'] },
  'DAT-18': { files: ['packages/tools/DAT-18/logic.ts'], testsOf: ['DAT-18'] },
  'DBX-07': { files: ['packages/tools/DBX-07/logic.ts'], testsOf: ['DBX-07'] },
};

const alive = (mutant) => mutant.status === 'Survived' || mutant.status === 'NoCoverage';
const key = ({ location, mutatorName, replacement }) => JSON.stringify([location, mutatorName, replacement]);

/** Where the mutants that no test caught are, as Stryker's `mutate` ranges (its columns count from 0 there, from 1 in reports). */
export function survivorRanges(report) {
  const ranges = Object.entries(report.files).flatMap(([file, { mutants }]) => mutants.filter(alive).map(({ location: { start, end } }) =>
    `${file}:${start.line}:${start.column - 1}-${end.line}:${end.column - 1}`));
  return [...new Set(ranges)];
}

/** Why a report's survivors can't be rerun on these sources, or '' if they can: its positions only fit the same text. */
export function cannotRerun(report, sources) {
  const files = Object.keys(sources);
  if (Object.keys(report.files).sort().join() !== [...files].sort().join()) return 'it covers other files';
  const changed = files.filter((file) => report.files[file].source !== sources[file]);
  return changed.length ? changed.join(' and ') + ' changed since' : '';
}

/** The earlier report with the new results in place of the old ones. Mutants that weren't rerun keep their status. */
export function mergeRerun(earlier, rerun) {
  const files = {};
  for (const [file, before] of Object.entries(earlier.files)) {
    const now = new Map((rerun.files[file]?.mutants ?? []).map((mutant) => [key(mutant), mutant]));
    const missing = before.mutants.filter((mutant) => alive(mutant) && !now.has(key(mutant)));
    if (missing.length) throw Error(`${missing.length} survivors in ${file} were not rerun`);
    files[file] = { ...before, mutants: before.mutants.map((mutant) => now.get(key(mutant)) ?? mutant) };
  }
  return { ...rerun, files };
}

/** Counts for some mutants. A test that hangs has noticed the change, so timeouts count as caught, as in Stryker's score. */
export function count(mutants) {
  const of = (...statuses) => mutants.filter(({ status }) => statuses.includes(status)).length;
  const counts = { killed: of('Killed'), timedOut: of('Timeout'), survived: of('Survived'), uncovered: of('NoCoverage') };
  const total = counts.killed + counts.timedOut + counts.survived + counts.uncovered;
  // Such as a change that stops the file loading. It says nothing about the tests, so it isn't in the score.
  const notCounted = mutants.length - total;
  return { total, ...counts, notCounted, score: total ? Math.round((1000 * (counts.killed + counts.timedOut)) / total) / 10 : null };
}

export const countFiles = (report) => ({
  ...Object.fromEntries(Object.entries(report.files).map(([file, { mutants }]) => [file, count(mutants)])),
  all: count(Object.values(report.files).flatMap(({ mutants }) => mutants)),
});

/** One line for each mutant that no test caught. */
export function survivorList(report) {
  const short = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 100);
  return Object.entries(report.files).map(([file, { source, mutants }]) => {
    const lines = source.split('\n');
    const rows = mutants.filter(alive).sort((a, b) => a.location.start.line - b.location.start.line || a.location.start.column - b.location.start.column)
      .map(({ location: { start, end }, mutatorName, replacement, status }) => {
        const was = start.line === end.line ? lines[start.line - 1].slice(start.column - 1, end.column - 1) : lines[start.line - 1].slice(start.column - 1) + ' …';
        return `${start.line}:${start.column} ${mutatorName}${status === 'NoCoverage' ? ' (no test runs it)' : ''}: ${short(was)}  =>  ${short(replacement ?? '')}`;
      });
    return [`# ${file}: ${rows.length}`, ...rows, ''].join('\n');
  }).join('\n');
}
