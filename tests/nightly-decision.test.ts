import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decideNightlyPlan, isDocsOnlyFiles } from '../scripts/nightly-decision.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const job = (name: string, conclusion: string | null) => ({ name, conclusion });

describe('nightly CI recovery decision (scripts/nightly-decision.mjs)', () => {
  it('skips both jobs when verify and cross-browser already passed on unchanged main', () => {
    let compareCalled = false;
    const plan = decideNightlyPlan({
      sha: SHA_A,
      runs: [
        // A prior skipped nightly run must not confuse the check.
        { id: 2, headSha: SHA_A, conclusion: 'success' },
        { id: 1, headSha: SHA_A, conclusion: 'success' },
      ],
      getJobs: (id) =>
        id === 2
          ? [job('changed', 'success'), job('verify', 'skipped'), job('cross-browser', 'skipped')]
          : [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'success')],
      compareFiles: () => {
        compareCalled = true;
        return null;
      },
    });
    expect(plan.runVerify).toBe(false);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('already-passed');
    expect(compareCalled).toBe(false);
  });

  it('allows one cross-browser recovery attempt on unchanged main after verify passed and cross-browser failed once', () => {
    for (const failConclusion of ['failure', 'timed_out'] as const) {
      const plan = decideNightlyPlan({
        sha: SHA_A,
        runs: [{ id: 10, headSha: SHA_A, conclusion: 'failure' }],
        getJobs: () => [job('changed', 'success'), job('verify', 'success'), job('cross-browser', failConclusion)],
        compareFiles: () => {
          throw new Error('compareFiles should not be called on unchanged commit');
        },
      });
      expect(plan.runVerify, failConclusion).toBe(false);
      expect(plan.runCrossBrowser, failConclusion).toBe(true);
      expect(plan.reason, failConclusion).toBe('cross-browser-recovery');
      expect(plan.annotation?.level).toBe('notice');
    }
  });

  it('skips all work once the cross-browser recovery attempt succeeds', () => {
    const plan = decideNightlyPlan({
      sha: SHA_A,
      runs: [
        { id: 12, headSha: SHA_A, conclusion: 'success' },
        { id: 11, headSha: SHA_A, conclusion: 'failure' },
      ],
      getJobs: (id) =>
        id === 12
          ? [job('changed', 'success'), job('verify', 'skipped'), job('cross-browser', 'success')]
          : [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'failure')],
      compareFiles: () => null,
    });
    expect(plan.runVerify).toBe(false);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('already-passed');
  });

  it('surfaces a warning and stops automatic retries after a second cross-browser failure on the same commit', () => {
    const plan = decideNightlyPlan({
      sha: SHA_A,
      runs: [
        { id: 22, headSha: SHA_A, conclusion: 'failure' },
        { id: 21, headSha: SHA_A, conclusion: 'failure' },
      ],
      getJobs: (id) =>
        id === 22
          ? [job('changed', 'success'), job('verify', 'skipped'), job('cross-browser', 'failure')]
          : [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'failure')],
      compareFiles: () => null,
    });
    expect(plan.runVerify).toBe(false);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('cross-browser-exhausted');
    expect(plan.annotation?.level).toBe('warning');
    expect(plan.annotation?.message).toContain('2 times');
  });

  it('retains normal verify coverage when main advances with code changes (even after exhausted retries on the old commit)', () => {
    const plan = decideNightlyPlan({
      sha: SHA_B,
      runs: [
        { id: 32, headSha: SHA_A, conclusion: 'failure' },
        { id: 31, headSha: SHA_A, conclusion: 'failure' },
      ],
      getJobs: (id) =>
        id === 32
          ? [job('changed', 'success'), job('verify', 'skipped'), job('cross-browser', 'failure')]
          : [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'failure')],
      compareFiles: (base, head) => {
        expect(base).toBe(SHA_A);
        expect(head).toBe(SHA_B);
        return ['packages/tools/DAT-07/logic.ts'];
      },
    });
    expect(plan.runVerify).toBe(true);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('code-changed');
  });

  it('runs verify again when verify failed on the current commit (never triggers browser-only recovery)', () => {
    const plan = decideNightlyPlan({
      sha: SHA_B,
      runs: [
        { id: 42, headSha: SHA_B, conclusion: 'failure' },
        { id: 41, headSha: SHA_A, conclusion: 'success' },
      ],
      getJobs: (id) =>
        id === 42
          ? [job('changed', 'success'), job('verify', 'failure'), job('cross-browser', 'skipped')]
          : [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'success')],
      compareFiles: () => ['apps/site/src/pages/index.astro'],
    });
    expect(plan.runVerify).toBe(true);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('code-changed');
  });

  it('skips when only root markdown, docs/, or LICENSE changed since the last passing verify', () => {
    expect(isDocsOnlyFiles(['README.md', 'docs/testing-guide.md', 'LICENSE'])).toBe(true);
    expect(isDocsOnlyFiles(['packages/tools/DAT-07/guide.md'])).toBe(false);
    expect(isDocsOnlyFiles(['docs/old.md', 'scripts/nightly-decision.mjs'])).toBe(false);

    const plan = decideNightlyPlan({
      sha: SHA_B,
      runs: [{ id: 51, headSha: SHA_A, conclusion: 'success' }],
      getJobs: () => [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'success')],
      compareFiles: () => ['README.md', 'docs/architecture.md'],
    });
    expect(plan.runVerify).toBe(false);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('docs-only');
  });

  it('fails safe to running verify when API calls or compare fail', () => {
    const noRuns = decideNightlyPlan({
      sha: SHA_A,
      runs: null,
      getJobs: () => null,
      compareFiles: () => null,
    });
    expect(noRuns.runVerify).toBe(true);
    expect(noRuns.runCrossBrowser).toBe(false);

    const noCompare = decideNightlyPlan({
      sha: SHA_B,
      runs: [{ id: 61, headSha: SHA_A, conclusion: 'success' }],
      getJobs: () => [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'success')],
      compareFiles: () => null,
    });
    expect(noCompare.runVerify).toBe(true);
    expect(noCompare.runCrossBrowser).toBe(false);
    expect(noCompare.reason).toBe('compare-failed');
  });

  it('refuses browser-only recovery when a same-SHA run fails its jobs lookup', () => {
    const plan = decideNightlyPlan({
      sha: SHA_A,
      runs: [
        // Latest recovery run fails jobs lookup; older run had verify=success, cross-browser=failure.
        { id: 72, headSha: SHA_A, conclusion: 'failure' },
        { id: 71, headSha: SHA_A, conclusion: 'failure' },
      ],
      getJobs: (id) =>
        id === 72 ? null : [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'failure')],
      compareFiles: () => null,
    });
    expect(plan.runVerify).toBe(false);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('jobs-fetch-failed');
    expect(plan.annotation?.level).toBe('warning');
  });

  it('counts a cancelled recovery attempt so it cannot retry indefinitely', () => {
    const plan = decideNightlyPlan({
      sha: SHA_A,
      runs: [
        { id: 82, headSha: SHA_A, conclusion: 'cancelled' },
        { id: 81, headSha: SHA_A, conclusion: 'failure' },
      ],
      getJobs: (id) =>
        id === 82
          ? [job('changed', 'success'), job('verify', 'skipped'), job('cross-browser', 'cancelled')]
          : [job('changed', 'success'), job('verify', 'success'), job('cross-browser', 'failure')],
      compareFiles: () => null,
    });
    expect(plan.runVerify).toBe(false);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('cross-browser-exhausted');
    expect(plan.annotation?.level).toBe('warning');
  });

  it('does not reset the retry budget or run full CI when old same-SHA history falls outside the lookup window', () => {
    // 99 newer skipped nightlies + 1 failed recovery (original verify pushed off the 100-run page).
    const runs = Array.from({ length: 100 }, (_, i) => ({
      id: 200 - i,
      headSha: SHA_A,
      conclusion: i === 99 ? 'failure' : 'success',
    }));
    let jobLookups = 0;
    const plan = decideNightlyPlan({
      sha: SHA_A,
      runs,
      sameShaHistoryTruncated: true,
      getJobs: (id) => {
        jobLookups += 1;
        return id === 101
          ? [job('changed', 'success'), job('verify', 'skipped'), job('cross-browser', 'failure')]
          : [job('changed', 'success'), job('verify', 'skipped'), job('cross-browser', 'skipped')];
      },
      compareFiles: () => null,
    });
    expect(plan.runVerify).toBe(false);
    expect(plan.runCrossBrowser).toBe(false);
    expect(plan.reason).toBe('history-truncated');
    expect(plan.annotation?.level).toBe('warning');
    expect(jobLookups).toBeLessThanOrEqual(25);
  });
});

describe('.github/workflows/ci.yml nightly recovery wiring', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

  it('wires changed outputs into verify and cross-browser so one browser-only recovery can run without repeating verify', () => {
    expect(workflow).toContain('run_verify: ${{ steps.check.outputs.run_verify }}');
    expect(workflow).toContain('run_cross_browser: ${{ steps.check.outputs.run_cross_browser }}');
    expect(workflow).toContain('node scripts/nightly-decision.mjs');
    expect(workflow).toContain("needs.changed.outputs.run_verify == 'true'");
    expect(workflow).toMatch(/cross-browser:\s+needs:\s+\[changed,\s*verify\]/);
    expect(workflow).toContain("needs.changed.outputs.run_verify == 'false'");
    expect(workflow).toContain("needs.changed.outputs.run_cross_browser == 'true'");
  });

  it('preserves least-privilege permissions and keeps cross-browser off pull requests', () => {
    expect(workflow).toMatch(/^permissions:\n\s+contents: read$/m);
    expect(workflow).toContain("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
  });
});

describe('scripts/nightly-decision.mjs CLI entrypoint', () => {
  it('writes run_verify, run_cross_browser, and reason to GITHUB_OUTPUT using gh api responses', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dok-nightly-'));
    try {
      const fakeGh = join(dir, 'gh');
      const ghOutput = join(dir, 'github-output.txt');
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env node
const endpoint = process.argv[3] || '';
if (endpoint.includes('/actions/workflows/ci.yml/runs')) {
  console.log(JSON.stringify({ workflow_runs: [{ id: 101, head_sha: '${SHA_A}', conclusion: 'failure' }] }));
} else if (endpoint.includes('/actions/runs/101/jobs')) {
  console.log(JSON.stringify({ jobs: [{ name: 'changed', conclusion: 'success' }, { name: 'verify', conclusion: 'success' }, { name: 'cross-browser', conclusion: 'failure' }] }));
} else {
  process.exit(1);
}
`,
        'utf8',
      );
      chmodSync(fakeGh, 0o755);
      writeFileSync(ghOutput, '', 'utf8');

      const scriptPath = fileURLToPath(new URL('../scripts/nightly-decision.mjs', import.meta.url));
      const stdout = execFileSync(process.execPath, [scriptPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          REPO: 'dataopskit/dataopskit',
          SHA: SHA_A,
          GITHUB_OUTPUT: ghOutput,
        },
      });

      expect(stdout).toContain('::notice::');
      expect(readFileSync(ghOutput, 'utf8')).toBe(
        'run_verify=false\nrun_cross_browser=true\nreason=cross-browser-recovery\n',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defers with jobs-fetch-failed via CLI when a newer same-SHA recovery run errors on its jobs endpoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dok-nightly-jobs-err-'));
    try {
      const fakeGh = join(dir, 'gh');
      const ghOutput = join(dir, 'github-output.txt');
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env node
const endpoint = process.argv[3] || '';
if (endpoint.includes('/actions/workflows/ci.yml/runs')) {
  console.log(JSON.stringify({
    total_count: 2,
    workflow_runs: [
      { id: 202, head_sha: '${SHA_A}', conclusion: 'failure' },
      { id: 201, head_sha: '${SHA_A}', conclusion: 'failure' },
    ],
  }));
} else if (endpoint.includes('/actions/runs/201/jobs')) {
  console.log(JSON.stringify({
    jobs: [
      { name: 'changed', conclusion: 'success' },
      { name: 'verify', conclusion: 'success' },
      { name: 'cross-browser', conclusion: 'failure' },
    ],
  }));
} else {
  process.exit(1);
}
`,
        'utf8',
      );
      chmodSync(fakeGh, 0o755);
      writeFileSync(ghOutput, '', 'utf8');

      const scriptPath = fileURLToPath(new URL('../scripts/nightly-decision.mjs', import.meta.url));
      const stdout = execFileSync(process.execPath, [scriptPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          REPO: 'dataopskit/dataopskit',
          SHA: SHA_A,
          GITHUB_OUTPUT: ghOutput,
        },
      });

      expect(stdout).toContain('::warning::');
      expect(readFileSync(ghOutput, 'utf8')).toBe(
        'run_verify=false\nrun_cross_browser=false\nreason=jobs-fetch-failed\n',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
