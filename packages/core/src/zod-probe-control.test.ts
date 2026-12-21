import { describe, expect, it, vi } from 'vitest';

// Kept in its own Vitest file so calling an unconfigured z.object() cannot prime
// Zod's cached allowsEval result inside zod.test.ts's worker.
describe('@dataopskit/core/zod probe negative control', () => {
  it('detects a Function() probe when an unconfigured z.object() runs with jitless off', async () => {
    vi.resetModules();
    const freshZod = await import('zod');
    freshZod.z.config({ jitless: false });

    const OriginalFunction = globalThis.Function;
    let calls = 0;
    globalThis.Function = new Proxy(OriginalFunction, {
      construct(target, args, newTarget) {
        calls += 1;
        return Reflect.construct(target, args, newTarget);
      },
      apply(target, thisArg, args) {
        calls += 1;
        return Reflect.apply(target, thisArg, args);
      },
    });

    try {
      freshZod.z.object({ id: freshZod.z.string() });
      expect(calls).toBeGreaterThan(0);
    } finally {
      globalThis.Function = OriginalFunction;
      freshZod.z.config({ jitless: true });
    }
  });
});
