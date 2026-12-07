export interface ToolPreferences {
  favorites: string[];
  recent: string[];
}

export const TOOL_PREFERENCES_KEY = 'dataopskit:tool-preferences';
export const TOOL_PREFERENCES_CHANGED = 'dataopskit:tool-preferences-changed';
export const MAX_PREFERENCES_BYTES = 8 * 1024;
const TOOL_ID = /^[A-Z]{3}-[0-9]{2}$/;
const MAX_FAVORITES = 256;
const MAX_RECENT = 12;
const EMPTY: ToolPreferences = { favorites: [], recent: [] };
let inMemory: ToolPreferences = EMPTY;
let useInMemory = false;

export function parseToolPreferences(text: string): ToolPreferences | null {
  if (text.length > MAX_PREFERENCES_BYTES) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 ||
        !('favorites' in value) || !('recent' in value)) return null;
    const ids = (list: unknown, limit: number): string[] | null =>
      Array.isArray(list) && list.every((id) => typeof id === 'string' && TOOL_ID.test(id))
        ? [...new Set<string>(list)].slice(0, limit)
        : null;
    const favorites = ids(value.favorites, MAX_FAVORITES);
    const recent = ids(value.recent, MAX_RECENT);
    return favorites && recent ? { favorites, recent } : null;
  } catch {
    return null;
  }
}

export function serializeToolPreferences({ favorites, recent }: ToolPreferences): string {
  return JSON.stringify({ version: 1, favorites, recent }, null, 2) + '\n';
}

export function readToolPreferences(): ToolPreferences {
  if (useInMemory) return inMemory;
  try {
    const stored = localStorage.getItem(TOOL_PREFERENCES_KEY);
    inMemory = stored ? (parseToolPreferences(stored) ?? EMPTY) : EMPTY;
  } catch {
    // Keep this tab usable when the browser disables storage.
  }
  return inMemory;
}

export function saveToolPreferences(value: ToolPreferences): boolean {
  inMemory = value;
  let saved = true;
  try {
    localStorage.setItem(TOOL_PREFERENCES_KEY, serializeToolPreferences(value));
  } catch {
    saved = false;
  }
  useInMemory = !saved;
  window.dispatchEvent(new Event(TOOL_PREFERENCES_CHANGED));
  return saved;
}

export function resetToolPreferencesSnapshot(): void {
  inMemory = EMPTY;
  useInMemory = false;
}

export function rememberTool(id: string): void {
  if (!TOOL_ID.test(id)) return;
  const current = readToolPreferences();
  if (current.recent[0] === id) return;
  saveToolPreferences({ ...current, recent: [id, ...current.recent.filter((item) => item !== id)].slice(0, MAX_RECENT) });
}

export function toggleFavorite(id: string): void {
  if (!TOOL_ID.test(id)) return;
  const current = readToolPreferences();
  const favorites = current.favorites.includes(id)
    ? current.favorites.filter((item) => item !== id)
    : [...current.favorites, id].slice(0, MAX_FAVORITES);
  saveToolPreferences({ ...current, favorites });
}

export function orderedToolIds({ favorites, recent }: ToolPreferences, ids: readonly string[]): string[] {
  const available = new Set(ids);
  return [...new Set([...favorites, ...recent, ...ids])].filter((id) => available.has(id));
}
