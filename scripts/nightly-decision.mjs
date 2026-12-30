// Nightly CI decision helper (.github/workflows/ci.yml, `changed` job).
// Decides whether a scheduled main run should run `verify`, run one bounded `cross-browser`
// recovery attempt on an unchanged commit whose `verify` already passed, or skip all work.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DOCS_ONLY_RE = /^([^/]+\.md|docs\/.*|LICENSE)$/;
export const FAILED_JOB_CONCLUSIONS = new Set(['failure', 'timed_out']);
export const NON_ATTEMPT_CONCLUSIONS = new Set(['skipped', 'neutral']);
export const MAX_CROSS_BROWSER_ATTEMPTS = 2;
export const MAX_JOB_LOOKUPS = 25;

/**
 * @typedef {{ id: number; headSha: string; conclusion: string | null }} WorkflowRunSummary
 * @typedef {{ name: string; conclusion: string | null }} JobSummary
 * @typedef {{
 *   runVerify: boolean;
 *   runCrossBrowser: boolean;
 *   reason:
 *     | 'runs-fetch-failed'
 *     | 'jobs-fetch-failed'
 *     | 'history-truncated'
 *     | 'already-passed'
 *     | 'cross-browser-recovery'
 *     | 'cross-browser-exhausted'
 *     | 'verify-passed-no-browser-failure'
 *     | 'no-passing-run'
 *     | 'compare-failed'
 *     | 'code-changed'
 *     | 'docs-only';
 *   log: string;
 *   annotation?: { level: 'notice' | 'warning'; message: string };
 * }} NightlyPlan
 */

/** @param {readonly string[]} files */
export function isDocsOnlyFiles(files) {
  return files.every((file) => DOCS_ONLY_RE.test(file));
}

/**
 * Computes the nightly CI plan for `sha` on `main`.
 *
 * Rules:
 * - Fully green unchanged commit (`verify` passed + `cross-browser` passed on `sha`): skip both.
 * - Unchanged commit where a same-SHA jobs lookup fails: surface a warning and defer without
 *   authorizing browser-only recovery on partial history.
 * - Unchanged commit where `verify` passed on `sha`, `cross-browser` failed once, and total
 *   `cross-browser` attempts (including cancelled runs after start) are 1: allow one
 *   `cross-browser`-only recovery attempt (`runVerify: false, runCrossBrowser: true`).
 * - Unchanged commit where `cross-browser` was already attempted >= 2 times (failed, timed out,
 *   or cancelled after start): surface a warning and stop automatic retries.
 * - Unchanged commit whose same-SHA history exceeds the page or lookup cap (`MAX_JOB_LOOKUPS`):
 *   surface a warning and skip rather than silently resetting the retry budget or rerunning Chrome.
 * - Changed `main` (outside root `*.md`, `docs/**`, `LICENSE`), failed `verify`, no prior passing
 *   `verify`, or runs/compare API failure: run normal `verify` (`runVerify: true, runCrossBrowser: false`).
 *
 * @param {{
 *   sha: string;
 *   runs: readonly WorkflowRunSummary[] | null;
 *   getJobs: (runId: number) => readonly JobSummary[] | null;
 *   compareFiles: (baseSha: string, headSha: string) => readonly string[] | null;
 *   sameShaHistoryTruncated?: boolean;
 *   maxJobLookups?: number;
 * }} opts
 * @returns {NightlyPlan}
 */
export function decideNightlyPlan({
  sha,
  runs,
  getJobs,
  compareFiles,
  sameShaHistoryTruncated = false,
  maxJobLookups = MAX_JOB_LOOKUPS,
}) {
  if (!runs) {
    return {
      runVerify: true,
      runCrossBrowser: false,
      reason: 'runs-fetch-failed',
      log: 'Could not list workflow runs; running verify.',
    };
  }

  let verifyPassedOnSha = false;
  let crossBrowserPassedOnSha = false;
  let crossBrowserFailedCountOnSha = 0;
  let crossBrowserAttemptCountOnSha = 0;
  let sameShaJobsUnavailable = false;
  let sameShaWindowExhausted = false;
  let sameShaLookups = 0;

  for (const run of runs) {
    if (run.headSha !== sha) continue;
    if (sameShaLookups >= maxJobLookups) {
      sameShaWindowExhausted = true;
      break;
    }
    sameShaLookups += 1;
    const jobs = getJobs(run.id);
    if (!jobs) {
      sameShaJobsUnavailable = true;
      continue;
    }
    if (jobs.some((j) => j.name === 'verify' && j.conclusion === 'success')) {
      verifyPassedOnSha = true;
    }
    if (jobs.some((j) => j.name === 'cross-browser' && j.conclusion === 'success')) {
      crossBrowserPassedOnSha = true;
    }
    if (jobs.some((j) => j.name === 'cross-browser' && j.conclusion !== null && !NON_ATTEMPT_CONCLUSIONS.has(j.conclusion))) {
      crossBrowserAttemptCountOnSha += 1;
    }
    if (jobs.some((j) => j.name === 'cross-browser' && j.conclusion !== null && FAILED_JOB_CONCLUSIONS.has(j.conclusion))) {
      crossBrowserFailedCountOnSha += 1;
    }
    if (verifyPassedOnSha && crossBrowserPassedOnSha) break;
  }

  if (verifyPassedOnSha && crossBrowserPassedOnSha) {
    const message = `main (${sha}) already passed verify and cross-browser; skipping.`;
    return {
      runVerify: false,
      runCrossBrowser: false,
      reason: 'already-passed',
      log: message,
      annotation: { level: 'notice', message },
    };
  }

  if (sameShaJobsUnavailable) {
    const message = `Could not inspect all prior runs for main (${sha}); skipping automatic recovery until job history is readable.`;
    return {
      runVerify: false,
      runCrossBrowser: false,
      reason: 'jobs-fetch-failed',
      log: message,
      annotation: { level: 'warning', message },
    };
  }

  if (verifyPassedOnSha) {
    if (crossBrowserAttemptCountOnSha >= MAX_CROSS_BROWSER_ATTEMPTS) {
      const message = `main (${sha}) already ran cross-browser ${crossBrowserAttemptCountOnSha} times after verify passed; stopping automatic retries for this commit.`;
      return {
        runVerify: false,
        runCrossBrowser: false,
        reason: 'cross-browser-exhausted',
        log: message,
        annotation: { level: 'warning', message },
      };
    }
    if (sameShaHistoryTruncated || sameShaWindowExhausted) {
      const message = `main (${sha}) has more completed runs than the inspection window; skipping automatic recovery to preserve the retry budget.`;
      return {
        runVerify: false,
        runCrossBrowser: false,
        reason: 'history-truncated',
        log: message,
        annotation: { level: 'warning', message },
      };
    }
    if (crossBrowserFailedCountOnSha === 1 && crossBrowserAttemptCountOnSha === 1) {
      const message = `main (${sha}) passed verify, but cross-browser failed once; running one cross-browser recovery attempt.`;
      return {
        runVerify: false,
        runCrossBrowser: true,
        reason: 'cross-browser-recovery',
        log: message,
        annotation: { level: 'notice', message },
      };
    }
    const message = `main (${sha}) already passed verify with no failed cross-browser job; skipping.`;
    return {
      runVerify: false,
      runCrossBrowser: false,
      reason: 'verify-passed-no-browser-failure',
      log: message,
      annotation: { level: 'notice', message },
    };
  }

  if (sameShaHistoryTruncated || sameShaWindowExhausted) {
    const message = `main (${sha}) has more completed runs than the inspection window; skipping automatic rerun to preserve the retry budget. Use "Run workflow" to re-verify manually.`;
    return {
      runVerify: false,
      runCrossBrowser: false,
      reason: 'history-truncated',
      log: message,
      annotation: { level: 'warning', message },
    };
  }

  let lastPassingSha = '';
  let earlierLookups = 0;
  for (const run of runs) {
    if (run.headSha === sha) continue;
    if (earlierLookups >= maxJobLookups) break;
    earlierLookups += 1;
    const jobs = getJobs(run.id);
    if (!jobs) continue;
    if (jobs.some((j) => j.name === 'verify' && j.conclusion === 'success')) {
      lastPassingSha = run.headSha;
      break;
    }
  }

  if (!lastPassingSha) {
    return {
      runVerify: true,
      runCrossBrowser: false,
      reason: 'no-passing-run',
      log: 'No passing verify run on main found; running.',
    };
  }

  const files = compareFiles(lastPassingSha, sha);
  if (!files) {
    return {
      runVerify: true,
      runCrossBrowser: false,
      reason: 'compare-failed',
      log: 'Compare failed or truncated; running.',
    };
  }

  if (!isDocsOnlyFiles(files)) {
    return {
      runVerify: true,
      runCrossBrowser: false,
      reason: 'code-changed',
      log: `main changed since ${lastPassingSha}; running.`,
    };
  }

  const message = `Only docs changed since ${lastPassingSha}; skipping.`;
  return {
    runVerify: false,
    runCrossBrowser: false,
    reason: 'docs-only',
    log: message,
    annotation: { level: 'notice', message },
  };
}

/** @param {string} endpoint */
function ghApiJson(endpoint) {
  try {
    const raw = execFileSync('gh', ['api', endpoint], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** @param {unknown} payload @returns {WorkflowRunSummary[] | null} */
function parseRuns(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(/** @type {{ workflow_runs?: unknown }} */ (payload).workflow_runs)) {
    return null;
  }
  const list = /** @type {Array<{ id: number; head_sha: string; conclusion: string | null }>} */ (
    /** @type {{ workflow_runs: unknown[] }} */ (payload).workflow_runs
  );
  return list.map((r) => ({
    id: r.id,
    headSha: r.head_sha,
    conclusion: r.conclusion ?? null,
  }));
}

function main() {
  const repo = process.env.REPO;
  const sha = process.env.SHA;
  if (!repo || !sha) {
    throw new Error('REPO and SHA environment variables are required.');
  }

  const sameShaPayload = ghApiJson(
    `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&head_sha=${sha}&status=completed&per_page=100`,
  );
  const sameShaRuns = parseRuns(sameShaPayload);
  const sameShaHistoryTruncated =
    sameShaRuns !== null &&
    typeof sameShaPayload?.total_count === 'number' &&
    sameShaPayload.total_count > sameShaRuns.length;

  /** @type {WorkflowRunSummary[] | null} */
  let runs = sameShaRuns;
  if (sameShaRuns !== null && !sameShaHistoryTruncated) {
    const mainPayload = ghApiJson(`repos/${repo}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=100`);
    const mainRuns = parseRuns(mainPayload);
    if (mainRuns !== null) {
      const seen = new Set(sameShaRuns.map((r) => r.id));
      runs = [...sameShaRuns, ...mainRuns.filter((r) => !seen.has(r.id))];
    } else if (sameShaRuns.length === 0) {
      runs = null;
    }
  }

  /** @type {Map<number, readonly JobSummary[] | null>} */
  const jobsCache = new Map();
  /** @param {number} runId */
  const getJobs = (runId) => {
    if (jobsCache.has(runId)) return jobsCache.get(runId) ?? null;
    const payload = ghApiJson(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`);
    const jobs = Array.isArray(payload?.jobs)
      ? payload.jobs.map((/** @type {{ name: string; conclusion: string | null }} */ j) => ({
          name: j.name,
          conclusion: j.conclusion ?? null,
        }))
      : null;
    jobsCache.set(runId, jobs);
    return jobs;
  };

  /**
   * @param {string} baseSha
   * @param {string} headSha
   */
  const compareFiles = (baseSha, headSha) => {
    const payload = ghApiJson(`repos/${repo}/compare/${baseSha}...${headSha}`);
    if (!Array.isArray(payload?.files) || payload.files.length >= 300) return null;
    /** @type {string[]} */
    const paths = [];
    for (const file of payload.files) {
      if (typeof file?.filename === 'string') paths.push(file.filename);
      if (typeof file?.previous_filename === 'string') paths.push(file.previous_filename);
    }
    return paths;
  };

  const plan = decideNightlyPlan({ sha, runs, getJobs, compareFiles, sameShaHistoryTruncated });

  if (plan.annotation) {
    console.log(`::${plan.annotation.level}::${plan.annotation.message}`);
  } else {
    console.log(plan.log);
  }

  const output = `run_verify=${plan.runVerify}\nrun_cross_browser=${plan.runCrossBrowser}\nreason=${plan.reason}\n`;
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, output, 'utf8');
  } else {
    process.stdout.write(output);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
