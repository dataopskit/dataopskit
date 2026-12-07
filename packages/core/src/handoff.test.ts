import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { HANDOFF_KEY, HANDOFF_TTL_MS, MAX_HANDOFF_BYTES, sendHandoff, sessionStore, takeHandoff } from './handoff.ts';

class MemoryStorage {
  readonly data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

const target = {
  id: 'ORC-04',
  slug: 'unix-epoch-converter',
  shareInput: 'opt-in' as const,
  inputSchema: z.object({ value: z.string().max(32) }).strict(),
  optionsSchema: z.object({ unit: z.enum(['seconds', 'milliseconds']), direction: z.enum(['a', 'b']) }).strict(),
  sample: { input: { value: '0' }, options: { unit: 'milliseconds' as const, direction: 'a' as const } },
};
const NOW = 1_700_000_000_000;

describe('sendHandoff and takeHandoff', () => {
  it('passes the input and options once, merged onto the target sample, and deletes the key on read', () => {
    const storage = new MemoryStorage();
    const sent = sendHandoff(storage, 'IDN-01', target, { input: { value: '1700000000' }, options: { unit: 'seconds' }, what: 'the exp claim' }, NOW);
    expect(sent).toEqual({ ok: true, href: '/tools/unix-epoch-converter/' });
    expect(storage.data.has(HANDOFF_KEY)).toBe(true);

    expect(takeHandoff(storage, target, NOW + 500)).toEqual({
      ok: true,
      handoff: {
        from: 'IDN-01',
        what: 'the exp claim',
        input: { value: '1700000000' },
        options: { unit: 'seconds', direction: 'a' },
      },
    });
    expect(storage.data.has(HANDOFF_KEY)).toBe(false);
    expect(takeHandoff(storage, target, NOW + 600)).toEqual({ ok: true, handoff: null });
  });

  it('returns nothing when no hand-off is pending', () => {
    expect(takeHandoff(new MemoryStorage(), target, NOW)).toEqual({ ok: true, handoff: null });
  });

  it('drops, and still deletes, a hand-off meant for another tool', () => {
    const storage = new MemoryStorage();
    sendHandoff(storage, 'ORC-01', { id: 'ORC-02', slug: 'x' }, { input: { schedule: '@daily' } }, NOW);
    expect(takeHandoff(storage, target, NOW)).toEqual({ ok: true, handoff: null });
    expect(storage.data.size).toBe(0);
  });

  it('drops a hand-off older than the time limit, or dated in the future', () => {
    const storage = new MemoryStorage();
    sendHandoff(storage, 'IDN-01', target, { input: { value: '1' } }, NOW);
    expect(takeHandoff(storage, target, NOW + HANDOFF_TTL_MS + 1)).toEqual({ ok: true, handoff: null });
    expect(storage.data.size).toBe(0);
    sendHandoff(storage, 'IDN-01', target, { input: { value: '1' } }, NOW + 60_000);
    expect(takeHandoff(storage, target, NOW)).toEqual({ ok: true, handoff: null });
  });

  it('rejects values the target schemas refuse, and unknown fields of a strict schema', () => {
    const storage = new MemoryStorage();
    sendHandoff(storage, 'IDN-01', target, { input: { value: 'x'.repeat(40) } }, NOW);
    expect(takeHandoff(storage, target, NOW)).toMatchObject({ ok: false, code: 'INVALID_HANDOFF' });
    sendHandoff(storage, 'IDN-01', target, { input: { value: '1', token: 'secret' } }, NOW);
    expect(takeHandoff(storage, target, NOW)).toMatchObject({ ok: false, code: 'INVALID_HANDOFF' });
    sendHandoff(storage, 'IDN-01', target, { options: { unit: 'hours' } }, NOW);
    expect(takeHandoff(storage, target, NOW)).toMatchObject({ ok: false, code: 'INVALID_HANDOFF' });
    expect(storage.data.size).toBe(0);
  });

  it('rejects text that is not a hand-off record', () => {
    const storage = new MemoryStorage();
    for (const raw of ['{', '[]', '{"v":2,"to":"ORC-04","at":0}', JSON.stringify({ v: 1, to: 'ORC-04', at: NOW, input: 'x' })]) {
      storage.setItem(HANDOFF_KEY, raw);
      expect(takeHandoff(storage, target, NOW), raw).toMatchObject({ ok: false, code: 'INVALID_HANDOFF' });
      expect(storage.data.size).toBe(0);
    }
  });

  it('ignores sent input for a target whose shareInput is "never", keeping its options', () => {
    const storage = new MemoryStorage();
    const secretTool = { ...target, shareInput: 'never' as const };
    sendHandoff(storage, 'X', secretTool, { input: { value: '123' }, options: { unit: 'seconds' } }, NOW);
    expect(takeHandoff(storage, secretTool, NOW)).toMatchObject({
      ok: true,
      handoff: { input: { value: '0' }, options: { unit: 'seconds' } },
    });
  });

  it('refuses a payload over the size limit, and reports blocked storage', () => {
    const storage = new MemoryStorage();
    expect(sendHandoff(storage, 'X', target, { input: { value: 'x'.repeat(MAX_HANDOFF_BYTES) } }, NOW)).toMatchObject({
      ok: false,
      code: 'HANDOFF_TOO_LARGE',
    });
    expect(storage.data.size).toBe(0);
    const blocked = {
      setItem() {
        throw new Error('SecurityError');
      },
      getItem(): string | null {
        throw new Error('SecurityError');
      },
      removeItem() {},
    };
    expect(sendHandoff(blocked, 'X', target, { input: { value: '1' } }, NOW)).toMatchObject({ ok: false, code: 'HANDOFF_UNAVAILABLE' });
    expect(takeHandoff(blocked, target, NOW)).toEqual({ ok: true, handoff: null });
  });

  it('sessionStore falls back to an empty store when sessionStorage is missing or throws on access', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    try {
      for (const descriptor of [
        { value: undefined, configurable: true },
        {
          get() {
            throw new DOMException('Access is denied', 'SecurityError');
          },
          configurable: true,
        },
      ]) {
        Object.defineProperty(globalThis, 'sessionStorage', descriptor);
        const store = sessionStore();
        expect(store.getItem(HANDOFF_KEY)).toBeNull();
        expect(sendHandoff(store, 'X', target, { input: { value: '1' } }, NOW)).toMatchObject({
          ok: false,
          code: 'HANDOFF_UNAVAILABLE',
        });
        expect(takeHandoff(store, target, NOW)).toEqual({ ok: true, handoff: null });
      }
    } finally {
      if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
      else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    }
  });
});
