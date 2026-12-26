import { describe, expect, it } from 'vitest';
import { MAX_RUNS, SCENARIOS } from './logic.ts';
import { answerExplain } from './worker-protocol.ts';

const sample = SCENARIOS[0]!;

describe('ORC-02 worker messages (#146)', () => {
  it('answers a request with its id and the same result explainSchedule gives', () => {
    const reply = answerExplain({ id: 7, input: sample.input, options: sample.options });
    expect(reply.id).toBe(7);
    expect(reply.result.ok).toBe(true);
    if (reply.result.ok) expect(reply.result.output.runs.length).toBe(sample.options.runs);
  });

  it('passes input errors through as diagnostics', () => {
    const reply = answerExplain({ id: 2, input: { ...sample.input, schedule: 'not a cron' }, options: sample.options });
    expect(reply.id).toBe(2);
    expect(reply.result.ok).toBe(false);
    expect(reply.result.diagnostics[0]?.level).toBe('error');
  });

  it.each([null, 'explain', 42, { id: 'x', input: {}, options: {} }, { id: 1, input: null, options: {} }, { id: 1, input: {} }])(
    'never throws on a malformed message (%j)',
    (data) => {
      const reply = answerExplain(data);
      expect(reply.id).toBe(-1);
      expect(reply.result).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPLAIN_FAILED' }] });
    },
  );

  it('turns an unexpected failure inside explainSchedule into a diagnostic for that id', () => {
    const reply = answerExplain({ id: 3, input: { get schedule(): string { throw new Error('boom'); } }, options: sample.options });
    expect(reply).toMatchObject({ id: 3, result: { ok: false, diagnostics: [{ code: 'EXPLAIN_FAILED' }] } });
  });

  it('explains the dense case the worker exists for: every minute in America/New_York', () => {
    const reply = answerExplain({
      id: 9,
      input: { ...sample.input, schedule: '* * * * *' },
      options: { ...sample.options, timezone: 'America/New_York', runs: MAX_RUNS },
    });
    expect(reply.id).toBe(9);
    expect(reply.result.ok).toBe(true);
    // About a second on a laptop, but over Vitest's 5 seconds on a slow CI machine.
  }, 20_000);
});
