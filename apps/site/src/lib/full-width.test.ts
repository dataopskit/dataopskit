import { describe, expect, it } from 'vitest';
import { FULL_WIDTH_KEY, isFullWidth, readFullWidth, writeFullWidth } from './full-width.ts';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => { data.delete(key); },
    setItem: (key, value) => { data.set(key, String(value)); },
  };
}

describe('full-width preference', () => {
  it('is on only for the exact stored value', () => {
    expect(isFullWidth('on')).toBe(true);
    for (const value of [null, '', 'ON', 'true', '1', 'on ', '{"on":true}']) expect(isFullWidth(value)).toBe(false);
  });

  it('round-trips through storage under a dataopskit: key, and removes the key when off', () => {
    const storage = memoryStorage();
    expect(FULL_WIDTH_KEY.startsWith('dataopskit:')).toBe(true);
    expect(readFullWidth(storage)).toBe(false);
    expect(writeFullWidth(storage, true)).toBe(true);
    expect(storage.getItem(FULL_WIDTH_KEY)).toBe('on');
    expect(readFullWidth(storage)).toBe(true);
    expect(writeFullWidth(storage, false)).toBe(true);
    expect(storage.length).toBe(0);
    expect(readFullWidth(storage)).toBe(false);
  });

  it('falls back to off when storage is missing or throws', () => {
    const throwing = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
      removeItem: () => { throw new Error('denied'); },
    };
    expect(readFullWidth(null)).toBe(false);
    expect(readFullWidth(throwing)).toBe(false);
    expect(writeFullWidth(null, true)).toBe(false);
    expect(writeFullWidth(throwing, true)).toBe(false);
  });
});
