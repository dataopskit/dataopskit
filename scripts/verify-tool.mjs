import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { testsForTool } from './tool-tests.mjs';

const root = new URL('../', import.meta.url);
const require = createRequire(import.meta.url);

function verify(args) {
  if (args.length !== 1) throw Error('Usage: npm run verify:tool -- <ID> (for example, DAT-21)');
  const plan = testsForTool(args[0]);
  const id = plan.ids[0];
  const npm = process.env.npm_execpath;
  if (!npm) throw Error('Run via npm run verify:tool -- ' + id);
  const playwright = require.resolve('@playwright/test/cli');
  const stages = [
    ['typecheck', [npm, 'run', 'typecheck']],
    ['unit and contracts', [npm, 'test', '--', ...plan.unit, 'apps/site/src/lib/tool-contract.test.ts',
      'tests/source-rules.test.ts', 'tests/tool-tests.test.ts']],
    ['build', [npm, 'run', 'build']],
    ['tool and registration', [playwright, 'test', ...plan.playwrightArgs], plan.env],
    ['security and privacy', [playwright, 'test', 'tests/e2e/foundation.spec.ts', 'tests/e2e/trusted-types.spec.ts']],
  ];

  for (const [label, argv, extra] of stages) {
    console.log('\n[' + id + '] ' + label);
    const result = spawnSync(process.execPath, argv, {
      cwd: root, stdio: 'inherit', env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', ...extra },
    });
    if (result.status !== 0) {
      const reason = result.error?.message ?? result.signal ?? 'exit ' + result.status;
      throw Error(id + ' failed at ' + label + ' (' + reason + '). Remaining checks were skipped.');
    }
  }
  console.log('\nPASS ' + id + ' — ' + stages.map(([label]) => label).join(', '));
}

try {
  verify(process.argv.slice(2));
} catch (error) {
  console.error('\nFAIL ' + error.message);
  process.exitCode = 1;
}
