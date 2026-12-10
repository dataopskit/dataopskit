// The full-width layout preference for wide workbenches (issue #8). A UI preference only: one fixed
// value under one key, never input. header-boot.js reads the same key before the first paint, so
// keep FULL_WIDTH_KEY and FULL_WIDTH_ON in step with it. "Clear preferences and offline copy"
// removes it with the other dataopskit: keys.
export const FULL_WIDTH_KEY = 'dataopskit:full-width';
export const FULL_WIDTH_ON = 'on';

/** The stored value means "on" only when it is exactly FULL_WIDTH_ON. Anything else is off. */
export function isFullWidth(stored: string | null): boolean {
  return stored === FULL_WIDTH_ON;
}

export function readFullWidth(storage: Pick<Storage, 'getItem'> | null): boolean {
  try {
    return isFullWidth(storage?.getItem(FULL_WIDTH_KEY) ?? null);
  } catch {
    return false;
  }
}

/** Saves the preference. Returns false when the browser refuses storage: the layout then changes
 *  for this page only. */
export function writeFullWidth(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, on: boolean): boolean {
  try {
    if (!storage) return false;
    if (on) storage.setItem(FULL_WIDTH_KEY, FULL_WIDTH_ON);
    else storage.removeItem(FULL_WIDTH_KEY);
    return true;
  } catch {
    return false;
  }
}
