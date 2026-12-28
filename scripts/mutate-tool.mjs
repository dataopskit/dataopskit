// npm run mutate -- <ID> [--survivors] [--against <run folder>] [--concurrency <n>]
// Makes small deliberate bugs in a tool's logic and counts how many its unit tests catch.
// Works on a temporary copy of the last commit, never on this checkout. Not part of CI. See CONTRIBUTING.md.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cannotRerun, countFiles, mergeRerun, survivorList, survivorRanges, TARGETS } from './mutation/results.mjs';
import { testsForTool } from './tool-tests.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const stryker = join(root, 'scripts/mutation/node_modules/@stryker-mutator');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 2 ** 30 }).trim();
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** The last commit's files, with this checkout's packages. */
function copyCommit(commit, dir) {
  const tar = execFileSync('git', ['archive', '--format=tar', commit], { cwd: root, maxBuffer: 2 ** 30 });
  execFileSync('tar', ['-x', '-C', dir], { input: tar });
  const link = (from, to) => symlinkSync(from, to, 'junction');
  // @dataopskit packages must come from the copy. Linking node_modules as a whole would lead back to this
  // checkout's files, where nothing is changed, and every such change would look like one that no test catches.
  const modules = join(dir, 'node_modules');
  mkdirSync(join(modules, '@dataopskit'), { recursive: true });
  for (const name of readdirSync(join(root, 'node_modules'))) {
    if (name !== '@dataopskit' && !name.startsWith('.')) link(join(root, 'node_modules', name), join(modules, name));
  }
  const checkout = realpathSync(root);
  for (const name of readdirSync(join(root, 'node_modules/@dataopskit'))) {
    link(join(dir, realpathSync(join(root, 'node_modules/@dataopskit', name)).slice(checkout.length)), join(modules, '@dataopskit', name));
  }
  const vendor = 'packages/engines/vendor'; // The pinned DuckDB files, which Git doesn't hold.
  if (existsSync(join(root, vendor))) link(join(root, vendor), join(dir, vendor));
}

/** Runs Stryker in the copy, and waits for it to end even when this command is told to stop. */
async function runStryker(dir, mutate, tests, concurrency) {
  writeFileSync(join(dir, 'vitest.mutation.mjs'), `export default ${JSON.stringify({ test: { include: tests, environment: 'node', maxWorkers: 1 } })};\n`);
  writeFileSync(join(dir, 'stryker.mutation.json'), JSON.stringify({
    testRunner: 'vitest', plugins: [join(stryker, 'vitest-runner/dist/src/index.js')], vitest: { configFile: 'vitest.mutation.mjs' },
    // In place: Stryker's own sandbox would link @dataopskit packages back to unchanged files.
    inPlace: true, mutate, coverageAnalysis: 'perTest', concurrency, timeoutMS: 20_000, timeoutFactor: 3,
    reporters: ['json', 'progress-append-only'], jsonReporter: { fileName: 'mutation.json' },
    logLevel: 'warn',
  }));
  const child = spawn(process.execPath, [join(stryker, 'core/bin/stryker.js'), 'run', 'stryker.mutation.json'], { cwd: dir, stdio: 'inherit' });
  let stopped = '';
  const stop = (signal) => { stopped = signal; child.kill(signal); };
  process.on('SIGINT', stop).on('SIGTERM', stop);
  const code = await new Promise((done, fail) => child.on('error', fail).on('exit', done));
  process.off('SIGINT', stop).off('SIGTERM', stop);
  if (stopped) throw Error('Stopped');
  if (code !== 0) throw Error('Stryker failed (exit ' + code + ')');
  return json(join(dir, 'mutation.json'));
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    survivors: { type: 'boolean' }, against: { type: 'string' }, concurrency: { type: 'string' },
  } });
  const id = positionals[0]?.toUpperCase();
  const target = Object.hasOwn(TARGETS, id ?? '') && TARGETS[id];
  if (!target || positionals.length !== 1) {
    throw Error('Usage: npm run mutate -- <ID> [--survivors] [--against <run folder>] [--concurrency <n>]\n'
      + 'Tools: ' + Object.keys(TARGETS).join(', ') + '. Add others in scripts/mutation/results.mjs.');
  }
  const concurrency = Number(values.concurrency ?? Math.max(1, availableParallelism() - 2));
  if (!Number.isInteger(concurrency) || concurrency < 1) throw Error('--concurrency needs a whole number above 0');
  if (!existsSync(stryker)) throw Error('Install Stryker first: npm ci --prefix scripts/mutation');

  const commit = git('rev-parse', 'HEAD');
  const uncommitted = git('status', '--porcelain', '--', 'packages');
  if (uncommitted) console.log('Not measured, because it is not committed:\n' + uncommitted + '\n');

  const runs = join(root, 'tmp/mutation', id);
  const newest = existsSync(runs) ? readdirSync(runs).filter((name) => existsSync(join(runs, name, 'summary.json'))).sort().at(-1) : undefined;
  const beforeDir = values.against ? resolve(values.against) : newest && join(runs, newest);
  const before = beforeDir && { folder: beforeDir, summary: json(join(beforeDir, 'summary.json')), report: json(join(beforeDir, 'mutation.json')) };
  let mutate = target.files;
  if (values.survivors) {
    if (!before) throw Error('--survivors needs an earlier run of ' + id + '. Run it once without that option.');
    const sources = Object.fromEntries(target.files.map((file) => [file, execFileSync('git', ['show', commit + ':' + file], { cwd: root, encoding: 'utf8' })]));
    const reason = cannotRerun(before.report, sources);
    if (reason) throw Error('Cannot rerun the survivors of ' + beforeDir + ': ' + reason + '. Run without --survivors.');
    mutate = survivorRanges(before.report);
    if (!mutate.length) throw Error('That run has no survivors.');
  }
  const tests = target.testsOf.flatMap((tool) => testsForTool(tool).unit);

  const started = new Date();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dataopskit-mutate-')));
  let report;
  try {
    console.log('Measuring ' + commit.slice(0, 8) + ' in a temporary copy: ' + dir);
    copyCommit(commit, dir);
    report = await runStryker(dir, mutate, tests, concurrency);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  if (values.survivors) report = mergeRerun(before.report, report);

  const version = (path) => json(join(path, 'package.json')).version;
  const summary = {
    tool: id, commit, startedAt: started.toISOString(), seconds: Math.round((Date.now() - started) / 1000),
    // Mutants caught in the earlier run aren't tried again, so this can't show that a test was lost.
    mode: values.survivors ? 'survivors of the earlier run' : 'full',
    files: target.files, tests, concurrency,
    versions: { stryker: version(join(stryker, 'core')), vitest: version(join(root, 'node_modules/vitest')), node: process.version },
    results: countFiles(report),
    ...(before && { before: { folder: before.folder, commit: before.summary.commit, mode: before.summary.mode, results: before.summary.results } }),
  };
  const out = join(runs, started.toISOString().replace(/[:.]/g, '-') + '-' + commit.slice(0, 8));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'mutation.json'), JSON.stringify(report));
  writeFileSync(join(out, 'survivors.txt'), survivorList(report));
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

  console.log(`\n${id} at ${commit.slice(0, 8)}, ${summary.mode}, ${summary.seconds} s`);
  console.table(Object.fromEntries(Object.entries(summary.results).map(([file, now]) => [file.split('/').pop(), {
    ...(before && { 'before %': before.summary.results[file]?.score }), 'score %': now.score, total: now.total, killed: now.killed,
    'timed out': now.timedOut, survived: now.survived, uncovered: now.uncovered, 'not counted': now.notCounted,
  }])));
  if (before) console.log('Before: ' + before.folder);
  console.log('Saved in ' + out);
}

main().catch((error) => {
  console.error('\nFAIL ' + error.message);
  process.exitCode = 1;
});
