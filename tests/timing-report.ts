import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { stripVTControlCharacters } from 'node:util';
import type { FullConfig, FullResult, Reporter, Suite } from '@playwright/test/reporter';
import type { TestModule } from 'vitest/node';

export interface Timing {
  file: string;
  name: string;
  ms: number;
  retries: number;
  outcome: string;
  firstError?: string;
}

// Test names and errors can include user-controlled Markdown, terminal colours and line breaks.
function cell(text: string) {
  const clean = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim();
  return '`' + clean.replace(/[`|\\]/g, c => c === '|' ? '¦' : c === '`' ? '′' : '/') + '`';
}

const seconds = (ms: number) => (ms / 1000).toFixed(3) + 's';

export function summary(label: string, elapsed: number, tests: Timing[]) {
  const files = new Map<string, number>();
  for (const t of tests) files.set(t.file, (files.get(t.file) ?? 0) + t.ms);
  const retries = tests.filter(t => t.retries);
  const rows = [
    '### ' + label + ' · ' + tests.length + ' tests · ' + seconds(elapsed) + ' elapsed',
    '', 'Times below sum attempts, including retries. Parallel tests overlap.', '',
    '#### Tests retried (' + retries.length + ')', '',
  ];
  if (retries.length) {
    rows.push('Test | Retries | Final result | First error', '---|---:|---|---');
    for (const t of retries) {
      const error = stripVTControlCharacters(t.firstError || 'No message recorded').trim();
      rows.push([cell(t.name), t.retries, cell(t.outcome), cell(error.length > 500 ? error.slice(0, 499) + '…' : error)].join(' | '));
    }
  }
  rows.push('', '#### Slowest tests', '', 'Time | Test', '---:|---');
  for (const t of [...tests].sort((a, b) => b.ms - a.ms).slice(0, 10)) {
    rows.push(seconds(t.ms) + ' | ' + cell(t.name));
  }
  rows.push('', '<details><summary>Time by file (' + files.size + ')</summary>', '', 'Time | File', '---:|---');
  for (const [file, ms] of [...files].sort((a, b) => b[1] - a[1])) {
    rows.push(seconds(ms) + ' | ' + cell(file));
  }
  return rows.join('\n') + '\n\n</details>\n\n';
}

function write(label: string, elapsed: number, tests: Timing[]) {
  const path = process.env.GITHUB_STEP_SUMMARY || process.env.DOK_TEST_SUMMARY;
  if (path && tests.length) appendFileSync(path, summary(label, elapsed, tests));
}

export default class BrowserTimings implements Reporter {
  private suite!: Suite;
  printsToStdio() { return false; }
  onBegin(_config: FullConfig, suite: Suite) { this.suite = suite; }
  onEnd(result: FullResult) {
    const rows: Timing[] = [];
    for (const test of this.suite.allTests()) {
      const first = test.results[0];
      if (!first || (first.status === 'skipped' && test.results.length === 1)) continue;
      const file = relative(process.cwd(), test.location.file);
      const [, project, , ...title] = test.titlePath();
      rows.push({
        file, name: '[' + project + '] ' + file + ':' + test.location.line + ' › ' + title.join(' › '),
        ms: test.results.reduce((sum, r) => sum + r.duration, 0),
        retries: test.results.length - 1, outcome: test.results.at(-1)!.status,
        firstError: first.error?.message || first.error?.value || first.status,
      });
    }
    write('Playwright', result.duration, rows);
  }
}

export class UnitTimings {
  private start = 0;
  onTestRunStart() { this.start = performance.now(); }
  onTestRunEnd(modules: readonly TestModule[]) {
    const rows: Timing[] = [];
    for (const mod of modules) {
      for (const test of mod.children.allTests()) {
        const attempts = test.attempts();
        if (!attempts.length || test.result().state === 'skipped') continue;
        const file = mod.relativeModuleId;
        rows.push({
          file, name: file + ' › ' + test.fullName,
          ms: attempts.reduce((sum, a) => sum + a.duration, 0),
          retries: attempts.filter(a => a.retryIndex > 0).length, outcome: test.result().state,
          firstError: attempts.find(a => a.state === 'failed')?.errors?.[0]?.message,
        });
      }
    }
    write('Vitest', performance.now() - this.start, rows);
  }
}
