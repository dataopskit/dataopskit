import { describe, expect, it } from 'vitest';
import { HANDOFF_KEY } from '@dataopskit/core/handoff';
import { clearedMessage, clearSiteStorage } from './local-data.ts';

/** A stand-in for localStorage or sessionStorage; `stuck` keys refuse to go. */
function fakeStorage(entries: Record<string, string>, stuck: readonly string[] = []) {
  const data = new Map(Object.entries(entries));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (key: string) => {
      if (stuck.includes(key)) throw new Error('refused');
      data.delete(key);
    },
  };
}

const blocked = () => {
  throw new DOMException('The operation is insecure.', 'SecurityError');
};

describe('clearSiteStorage', () => {
  it('removes every key the site wrote, from both storages, and nothing else', () => {
    const local = fakeStorage({ 'dataopskit:theme': 'dark', other: '1', 'dataopskit:tool-preferences': '{}', 'dataopskit:full-width': 'on', 'dok:handoff': 'not ours here' });
    const session = fakeStorage({ [HANDOFF_KEY]: '{}', 'other-session': '1' });
    expect(clearSiteStorage(() => local, () => session)).toEqual([]);
    expect([...local.data.keys()]).toEqual(['other', 'dok:handoff']);
    expect([...session.data.keys()]).toEqual(['other-session']);
  });

  it('reports a storage the browser blocks, and still clears the other one', () => {
    const local = fakeStorage({ 'dataopskit:theme': 'dark' });
    const session = fakeStorage({ [HANDOFF_KEY]: '{}' });
    expect(clearSiteStorage(blocked, () => session)).toEqual(['preferences']);
    expect(session.data.size).toBe(0);
    expect(clearSiteStorage(() => local, blocked)).toEqual(['handoff']);
    expect(local.data.size).toBe(0);
    expect(clearSiteStorage(blocked, blocked)).toEqual(['preferences', 'handoff']);
  });

  it('goes on past a key that will not go', () => {
    const local = fakeStorage({ 'dataopskit:theme': 'dark', 'dataopskit:full-width': 'on' }, ['dataopskit:theme']);
    expect(clearSiteStorage(() => local, () => fakeStorage({}))).toEqual(['preferences']);
    expect([...local.data.keys()]).toEqual(['dataopskit:theme']);
  });
});

describe('clearedMessage', () => {
  const next = 'Try again, or clear this site’s data in your browser’s settings.';

  it('names only what is left', () => {
    expect(clearedMessage([])).toBe('Cleared local preferences and offline cache.');
    expect(clearedMessage(['offline'])).toBe(`Could not clear the offline copy. Everything else was cleared. ${next}`);
    expect(clearedMessage(['preferences', 'handoff'])).toBe(
      `Could not clear your preferences or a value waiting to open in another tool. Everything else was cleared. ${next}`,
    );
    expect(clearedMessage(['offline', 'preferences', 'handoff'])).toBe(
      `Could not clear the offline copy, your preferences or a value waiting to open in another tool. ${next}`,
    );
  });
});
