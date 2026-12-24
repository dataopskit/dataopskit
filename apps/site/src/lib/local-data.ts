/**
 * What "Clear preferences and offline copy" removes besides the offline copy, and what it says
 * afterwards. Only keys this site writes are touched; anything else on the origin stays.
 */
import { HANDOFF_KEY } from '@dataopskit/core/handoff';

/** Sent once the saved preferences are gone, so the controls that show them go back to their defaults. */
export const PREFERENCES_CLEARED_EVENT = 'dataopskit:preferences-cleared';

/** Every localStorage key the site writes starts with this. */
export const PREFERENCE_PREFIX = 'dataopskit:';

export type LocalDataPart = 'offline' | 'preferences' | 'handoff';

const PART_NAMES: Readonly<Record<LocalDataPart, string>> = {
  offline: 'the offline copy',
  preferences: 'your preferences',
  handoff: 'a value waiting to open in another tool',
};

type Store = Pick<Storage, 'length' | 'key' | 'removeItem'>;

/**
 * Removes the site's keys from both storages and returns the parts that could not be cleared. Each
 * storage is passed as a function, because a browser that blocks storage throws on reading it. One
 * failure never stops the rest.
 */
export function clearSiteStorage(local: () => Store, session: () => Pick<Storage, 'removeItem'>): LocalDataPart[] {
  const failed: LocalDataPart[] = [];
  try {
    const store = local();
    const keys = Array.from({ length: store.length }, (_, i) => store.key(i)).filter((key) => key?.startsWith(PREFERENCE_PREFIX));
    let kept = 0;
    for (const key of keys) {
      try {
        store.removeItem(key!);
      } catch {
        kept += 1;
      }
    }
    if (kept > 0) failed.push('preferences');
  } catch {
    failed.push('preferences');
  }
  try {
    session().removeItem(HANDOFF_KEY);
  } catch {
    failed.push('handoff');
  }
  return failed;
}

/** The footer's message: names exactly what is left, and says when the rest was cleared. */
export function clearedMessage(failed: readonly LocalDataPart[]): string {
  if (failed.length === 0) return 'Cleared local preferences and offline cache.';
  const names = failed.map((part) => PART_NAMES[part]);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
  const rest = failed.length < Object.keys(PART_NAMES).length ? ' Everything else was cleared.' : '';
  return `Could not clear ${list}.${rest} Try again, or clear this site’s data in your browser’s settings.`;
}
