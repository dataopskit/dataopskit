import { describe, expect, it } from 'vitest';
import { isSampleHash, isSharedLinkHash, SAMPLE_HASH, watchSharedLinks, type HashChangeTarget } from './index.ts';

describe('isSampleHash (#104)', () => {
  it('matches only the exact sample fragment and keeps it separate from shared state', () => {
    expect(SAMPLE_HASH).toBe('#sample');
    expect(isSampleHash('#sample')).toBe(true);
    for (const other of ['', '#', '#samples', '#Sample', '#sample=1', '#state=e30', '#main-content']) expect(isSampleHash(other), other).toBe(false);
    expect(isSharedLinkHash(SAMPLE_HASH)).toBe(false);
  });
});

function fakeWindow(hash = '') {
  const listeners = new Set<() => void>();
  const target: HashChangeTarget & { navigate(next: string): void; listeners: Set<() => void> } = {
    location: { hash },
    listeners,
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
    navigate(next) {
      (this.location as { hash: string }).hash = next;
      for (const listener of listeners) listener();
    },
  };
  return target;
}

describe('watchSharedLinks (#172)', () => {
  it('recognizes only #state= fragments', () => {
    expect(isSharedLinkHash('#state=eyJ2IjoxfQ')).toBe(true);
    expect(isSharedLinkHash('#main-content')).toBe(false);
    expect(isSharedLinkHash('')).toBe(false);
  });

  it('reports each new #state= link and ignores other anchors', () => {
    const win = fakeWindow();
    const seen: string[] = [];
    watchSharedLinks((hash) => seen.push(hash), win);
    win.navigate('#state=one');
    win.navigate(SAMPLE_HASH);
    win.navigate('#main-content');
    win.navigate('');
    win.navigate('#state=two');
    expect(seen).toEqual(['#state=one', '#state=two']);
  });

  it('does not report the fragment the page opened with', () => {
    const win = fakeWindow('#state=initial');
    const seen: string[] = [];
    watchSharedLinks((hash) => seen.push(hash), win);
    expect(seen).toEqual([]);
  });

  it('stops when unsubscribed', () => {
    const win = fakeWindow();
    const seen: string[] = [];
    const stop = watchSharedLinks((hash) => seen.push(hash), win);
    stop();
    win.navigate('#state=late');
    expect(seen).toEqual([]);
    expect(win.listeners.size).toBe(0);
  });

  it('does nothing outside a browser', () => {
    const stop = watchSharedLinks(() => {}, undefined);
    expect(() => stop()).not.toThrow();
  });
});
