import { readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { z } from './zod.ts';

describe('@dataopskit/core/zod', () => {
  it('enables jitless mode on import so strict CSP never sees a new Function probe', () => {
    expect(z.config().jitless).toBe(true);
  });

  it('imports every tool.ts standalone without invoking Function() for Zod JIT', async () => {
    const toolsRoot = new URL('../../tools/', import.meta.url);
    const toolDirs = readdirSync(toolsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(toolDirs.length).toBeGreaterThanOrEqual(38);

    const OriginalFunction = globalThis.Function;
    let functionCalls = 0;
    const TrackedFunction = new Proxy(OriginalFunction, {
      construct(target, args, newTarget) {
        functionCalls += 1;
        return Reflect.construct(target, args, newTarget);
      },
      apply(target, thisArg, args) {
        functionCalls += 1;
        return Reflect.apply(target, thisArg, args);
      },
    });

    vi.resetModules();
    // Reset jitless before re-importing tools from scratch to prove each tool.ts
    // enables jitless via @dataopskit/core/zod before building its schemas.
    z.config({ jitless: false });
    globalThis.Function = TrackedFunction;
    try {
      for (const dir of toolDirs) {
        const mod = await import(`../../tools/${dir}/tool.ts`);
        expect(mod).toBeDefined();
      }
      expect(functionCalls).toBe(0);
    } finally {
      globalThis.Function = OriginalFunction;
      z.config({ jitless: true });
    }
  });
});
