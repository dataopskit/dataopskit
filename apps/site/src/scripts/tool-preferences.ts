import {
  MAX_PREFERENCES_BYTES, TOOL_PREFERENCES_CHANGED, TOOL_PREFERENCES_KEY, orderedToolIds, parseToolPreferences,
  readToolPreferences, resetToolPreferencesSnapshot, saveToolPreferences, serializeToolPreferences, toggleFavorite,
} from '../lib/tool-preferences.ts';
import { LOCAL_DATA_CLEARED_EVENT } from './offline-control.ts';

export function onPreferencesChanged(update: () => void): void {
  window.addEventListener(TOOL_PREFERENCES_CHANGED, update);
  window.addEventListener(LOCAL_DATA_CLEARED_EVENT, () => {
    resetToolPreferencesSnapshot();
    update();
  });
  window.addEventListener('pageshow', update);
  window.addEventListener('storage', (event) => {
    if (event.key === TOOL_PREFERENCES_KEY || event.key === null) {
      resetToolPreferencesSnapshot();
      update();
    }
  });
  update();
}

export function initToolStars(): void {
  const stars = [...document.querySelectorAll<HTMLButtonElement>('button[data-favorite-tool]')];
  for (const star of stars) {
    star.hidden = false;
    star.addEventListener('click', () => toggleFavorite(star.dataset.favoriteTool ?? ''));
  }
  onPreferencesChanged(() => {
    const selected = new Set(readToolPreferences().favorites);
    for (const star of stars) star.setAttribute('aria-pressed', String(selected.has(star.dataset.favoriteTool ?? '')));
  });
}

export function initHomePreferences(grid: HTMLElement): void {
  const controls = document.getElementById('tool-preferences');
  if (!controls) return;
  const input = controls.querySelector<HTMLInputElement>('input[type="file"]');
  const status = controls.querySelector<HTMLElement>('[role="status"]');
  if (!input || !status) return;
  const fileInput = input;
  const message = status;
  const cards = new Map([...grid.querySelectorAll<HTMLElement>('[data-tool-id]')].map((card) => [card.dataset.toolId!, card]));
  const ids = [...cards.keys()];

  onPreferencesChanged(() => {
    const focused = document.activeElement;
    orderedToolIds(readToolPreferences(), ids).forEach((id, index) => {
      const card = cards.get(id)!;
      const before = grid.children.item(index);
      if (card !== before) grid.insertBefore(card, before);
    });
    if (focused instanceof HTMLElement && grid.contains(focused) && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  });

  controls.querySelector('[data-import-preferences]')?.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const imported = file.size <= MAX_PREFERENCES_BYTES ? parseToolPreferences(await file.text()) : null;
      if (!imported) {
        message.textContent = 'Choose a valid DataOpsKit tool preferences file.';
        return;
      }
      const saved = saveToolPreferences({
        favorites: imported.favorites.filter((id) => cards.has(id)),
        recent: imported.recent.filter((id) => cards.has(id)),
      });
      message.textContent = saved ? 'Tool preferences imported.' : 'Tool preferences imported for this tab only.';
    } catch {
      message.textContent = 'The preferences file could not be read.';
    }
  });
  controls.querySelector('[data-export-preferences]')?.addEventListener('click', () => {
    const data = serializeToolPreferences(readToolPreferences());
    const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    const download = document.createElement('a');
    download.href = url;
    download.download = 'dataopskit-tool-preferences.json';
    document.body.append(download);
    download.click();
    download.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    message.textContent = 'Tool preferences exported.';
  });
  controls.hidden = false;
}
