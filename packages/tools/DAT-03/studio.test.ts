import { describe, expect, it } from 'vitest';
import type { QueryEngine } from '@dataopskit/core';
import type { ImportedTable } from './logic.ts';
import { ImportComputation } from './studio.tsx';

const engine = {} as QueryEngine;
const table = (n: number) => ({ rowCount: n }) as ImportedTable;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('ImportComputation (useOncePerImport)', () => {
  it('keeps a result that finishes while the panel is hidden, and does not start it twice', async () => {
    let renders = 0;
    let calls = 0;
    const pending = deferred<string>();
    const c = new ImportComputation<string>(() => void (renders += 1));
    const compute = () => {
      calls += 1;
      return pending.promise;
    };
    const t = table(1);

    c.request(engine, t, 1, true, compute); // shown: starts
    expect(c.view(1, t, true)).toEqual({ value: null, error: null, loading: true });
    c.request(engine, t, 1, false, compute); // another tab: keeps running
    pending.resolve('profile');
    await flush();
    c.request(engine, t, 1, true, compute); // back again
    expect(calls).toBe(1);
    expect(c.view(1, t, true)).toEqual({ value: 'profile', error: null, loading: false });
    expect(renders).toBe(2);
  });

  it('keeps an error the same way', async () => {
    const pending = deferred<string>();
    const c = new ImportComputation<string>(() => undefined);
    const t = table(1);
    c.request(engine, t, 1, true, () => pending.promise);
    c.request(engine, t, 1, false, () => pending.promise);
    pending.reject(new Error('boom'));
    await flush();
    const state = c.view(1, t, true);
    expect(state.loading).toBe(false);
    expect((state.error as Error).message).toBe('boom');
  });

  it('discards a late result from an earlier import', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const c = new ImportComputation<string>(() => undefined);
    c.request(engine, table(1), 1, true, () => first.promise);
    c.request(engine, table(2), 2, true, () => second.promise);
    first.resolve('stale');
    await flush();
    expect(c.view(2, table(2), true)).toEqual({ value: null, error: null, loading: true });
    second.resolve('fresh');
    await flush();
    expect(c.view(2, table(2), true).value).toBe('fresh');
  });

  it('starts only when shown, with an engine and a table', () => {
    let calls = 0;
    const c = new ImportComputation<string>(() => undefined);
    const compute = () => {
      calls += 1;
      return new Promise<string>(() => undefined);
    };
    c.request(engine, table(1), 1, false, compute);
    c.request(null, table(1), 1, true, compute);
    c.request(engine, null, 1, true, compute);
    expect(calls).toBe(0);
    expect(c.view(1, null, false)).toEqual({ value: null, error: null, loading: false });
  });
});
