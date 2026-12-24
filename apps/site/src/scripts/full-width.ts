import { FULL_WIDTH_KEY, readFullWidth, writeFullWidth } from '../lib/full-width.ts';
import { PREFERENCES_CLEARED_EVENT } from '../lib/local-data.ts';

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function apply(on: boolean, toggles: readonly HTMLButtonElement[]): void {
  const root = document.documentElement;
  if (on) root.dataset.fullWidth = 'on';
  else delete root.dataset.fullWidth;
  for (const toggle of toggles) toggle.setAttribute('aria-pressed', String(on));
}

/** Wires the Full width button on tools that offer it. header-boot.js has already applied the saved
 *  choice before the first paint; this keeps the button, other tabs and "Clear preferences" in step. */
export function initFullWidthToggle(): void {
  const toggles = [...document.querySelectorAll<HTMLButtonElement>('button[data-full-width-toggle]')];
  if (toggles.length === 0) return;
  let on = document.documentElement.dataset.fullWidth === 'on' || readFullWidth(storage());
  apply(on, toggles);
  for (const toggle of toggles) {
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      on = !on;
      writeFullWidth(storage(), on);
      apply(on, toggles);
    });
  }
  window.addEventListener('storage', (event) => {
    if (event.key !== FULL_WIDTH_KEY && event.key !== null) return;
    on = readFullWidth(storage());
    apply(on, toggles);
  });
  window.addEventListener(PREFERENCES_CLEARED_EVENT, () => {
    on = false;
    apply(on, toggles);
  });
}
