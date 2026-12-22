// Pull request CI: runs the browser tests of the tools a change touches (#198), after the @smoke run.
// Usage: node scripts/test-changed-tools.mjs <base commit>. scripts/tool-tests.mjs picks the tests.
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { MAX_OWN_SPECS, testsForChanges } from './tool-tests.mjs';

const root = new URL('../', import.meta.url);
const base = process.argv[2];
if (!base) throw Error('Usage: node scripts/test-changed-tools.mjs <base commit>');

// --no-renames lists a moved file at its old and new path. A failed diff throws, so the step fails.
const paths = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base + '...HEAD'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(Boolean);
const plan = testsForChanges(paths);

if (!plan) {
  console.log('No tool changed (' + paths.length + ' files). The smoke and security checks cover this change.');
} else {
  console.log('Tools to test: ' + plan.ids.join(', '));
  if (!plan.dedicated.length) {
    console.log('::notice::' + plan.ids.length + ' tools are affected, more than ' + MAX_OWN_SPECS
      + ', so only the shared checks ran for them. Their own specs run nightly.');
  }
  const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli');
  // The step before this one already ran the @smoke tests of every tool.
  const result = spawnSync(process.execPath, [playwright, 'test', ...plan.playwrightArgs, '--grep-invert', '@smoke'], {
    cwd: root, stdio: 'inherit', env: { ...process.env, ...plan.env },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
