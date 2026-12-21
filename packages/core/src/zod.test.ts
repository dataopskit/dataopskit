import { readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { z } from './zod.ts';

function withFunctionProbe<T>(fn: () => Promise<T> | T): Promise<{ result: T; calls: number }> {
  const OriginalFunction = globalThis.Function;
  let calls = 0;
  const TrackedFunction = new Proxy(OriginalFunction, {
    construct(target, args, newTarget) {
      calls += 1;
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      calls += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });

  globalThis.Function = TrackedFunction;
  return Promise.resolve()
    .then(fn)
    .then((result) => ({ result, calls }))
    .finally(() => {
      globalThis.Function = OriginalFunction;
    });
}

describe('@dataopskit/core/zod', () => {
  it('enables jitless mode on import so strict CSP never sees a new Function probe', () => {
    expect(z.config().jitless).toBe(true);
  });

  it('negative control: a later unconfigured z.object() trips the Function probe after reset', async () => {
    vi.resetModules();
    const freshZod = await import('zod');
    freshZod.z.config({ jitless: false });
    try {
      const { calls } = await withFunctionProbe(() => freshZod.z.object({ id: freshZod.z.string() }));
      expect(calls).toBeGreaterThan(0);
    } finally {
      freshZod.z.config({ jitless: true });
      z.config({ jitless: true });
    }
  });

  it('imports every tool.ts independently without invoking Function() for Zod JIT', async () => {
    const toolsRoot = new URL('../../tools/', import.meta.url);
    const toolDirs = readdirSync(toolsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(toolDirs.length).toBeGreaterThanOrEqual(38);

    try {
      for (const dir of toolDirs) {
        vi.resetModules();
        const freshZod = await import('zod');
        freshZod.z.config({ jitless: false });

        const { result: mod, calls } = await withFunctionProbe(
          () => import(`../../tools/${dir}/tool.ts`),
        );
        expect(mod, dir).toBeDefined();
        expect(calls, `${dir}/tool.ts triggered a Function() probe`).toBe(0);
        expect(freshZod.z.config().jitless, `${dir}/tool.ts did not enable jitless mode`).toBe(true);
      }
    } finally {
      z.config({ jitless: true });
    }
  });
});
