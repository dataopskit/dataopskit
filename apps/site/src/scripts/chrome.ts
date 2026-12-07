import {
  initOfflineControl,
  LOCAL_DATA_CLEARED_EVENT,
  LOCAL_DATA_CLEAR_FAILED_EVENT,
  LOCAL_DATA_CLEARING_EVENT,
  removeOfflineCopy,
} from './offline-control.ts';
import { initQuickOpen } from './quick-open.ts';

const THEME_KEY = 'dataopskit:theme';

// BaseLayout renders both theme labels (and icons); CSS shows the one that matches data-theme, so
// the button keeps its accessible name and its size with no text swap here.
function applyTheme(theme: 'light' | 'dark') {
  document.documentElement.dataset.theme = theme;
  document.getElementById('theme-toggle')?.setAttribute('aria-pressed', String(theme === 'dark'));
}

function initTheme() {
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(THEME_KEY);
  } catch {
    // Storage may be unavailable; fall back to the system theme.
  }
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const initial: 'light' | 'dark' =
    saved === 'light' || saved === 'dark' ? saved : prefersDark ? 'dark' : 'light';
  applyTheme(initial);

  const btn = document.getElementById('theme-toggle');
  btn?.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch {
      // The theme still changes for this page.
    }
    applyTheme(next);
  });
}

function initClearLocalData() {
  const btn = document.getElementById('clear-local-data');
  const status = document.getElementById('clear-local-status');
  if (!(btn instanceof HTMLButtonElement)) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    if (status) status.textContent = '';
    window.dispatchEvent(new CustomEvent(LOCAL_DATA_CLEARING_EVENT));
    try {
      await removeOfflineCopy();
      for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
        const key = window.localStorage.key(i);
        if (key?.startsWith('dataopskit:')) window.localStorage.removeItem(key);
      }
      window.dispatchEvent(new CustomEvent(LOCAL_DATA_CLEARED_EVENT));
      if (status) status.textContent = 'Cleared local preferences and offline cache.';
    } catch {
      window.dispatchEvent(new CustomEvent(LOCAL_DATA_CLEAR_FAILED_EVENT));
      if (status) status.textContent = 'Could not clear preferences and offline copy.';
    } finally {
      btn.disabled = false;
    }
  });
}

initTheme();
initClearLocalData();
initOfflineControl();
initQuickOpen();
