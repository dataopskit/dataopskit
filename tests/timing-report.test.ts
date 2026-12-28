import { expect, it } from 'vitest';
import { summary, type Timing } from './timing-report.ts';

const sample: Timing = { file: 'one.spec.ts', name: 'first', ms: 750, retries: 0, outcome: 'passed' };

it('separates elapsed time from accumulated file durations and limits only the slowest list', () => {
  const report = summary('Playwright', 900, [
    ...Array.from({ length: 10 }, (_, i) => ({ ...sample, name: 'case ' + i })),
    { ...sample, name: 'quick', file: 'two.spec.ts', ms: 1, retries: 1, firstError: 'timeout' },
  ]);
  expect(report).toContain('0.900s elapsed');
  expect(report).toContain('7.500s | `one.spec.ts`');
  expect(report).toContain('0.001s | `two.spec.ts`');
  expect(report.match(/0\.750s \|/g)).toHaveLength(10);
  expect(report).toContain('`quick` | 1 | `passed` | `timeout`');
});

it('keeps multiline errors and Markdown inside their cell, including exhausted retries', () => {
  const report = summary('Vitest', 1, [{
    ...sample, retries: 2, outcome: 'failed', firstError: '\x1b[31mwrong\x1b[0m\n\n`a|b`\n' + 'x'.repeat(900),
  }]);
  expect(report).toContain('2 | `failed` | `wrong ′a¦b′');
  expect(report).not.toContain('x'.repeat(501));
  expect(summary('Vitest', 1, [sample])).toContain('Tests retried (0)');
});
