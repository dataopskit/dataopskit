import { clearedMessage, clearSiteStorage, PREFERENCES_CLEARED_EVENT, type LocalDataPart } from '../lib/local-data.ts';
import {
  initOfflineControl,
  OFFLINE_CLEARED_EVENT,
  OFFLINE_CLEAR_FAILED_EVENT,
  OFFLINE_CLEARING_EVENT,
  removeOfflineCopy,
} from './offline-control.ts';
import { initQuickOpen } from './quick-open.ts';

const THEME_KEY = 'dataopskit:theme';

// BaseLayout renders both theme labels (and icons); CSS shows the one that matches data-theme, so
// the button keeps its accessible name and its size with no text swap here.
function applyTheme(theme: 'light' | 'dark') {
  document.documentElement.dataset.theme = theme;
}

function systemTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function initTheme() {
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(THEME_KEY);
  } catch {
    // Storage may be unavailable; fall back to the system theme.
  }
  const initial: 'light' | 'dark' = saved === 'light' || saved === 'dark' ? saved : systemTheme();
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

  window.addEventListener(PREFERENCES_CLEARED_EVENT, () => {
    applyTheme(systemTheme());
  });
}

function initClearLocalData() {
  const btn = document.getElementById('clear-local-data');
  const status = document.getElementById('clear-local-status');
  if (!(btn instanceof HTMLButtonElement)) return;
  let clearing = false;
  btn.addEventListener('click', async () => {
    if (clearing) return;
    clearing = true;
    btn.setAttribute('aria-disabled', 'true');
    try {
      if (status) status.textContent = '';
      window.dispatchEvent(new CustomEvent(OFFLINE_CLEARING_EVENT));
      // The offline copy and the saved settings are cleared apart, so one that fails leaves the other cleared.
      const failed: LocalDataPart[] = [];
      try {
        await removeOfflineCopy();
      } catch {
        failed.push('offline');
      }
      const kept = clearSiteStorage(() => window.localStorage, () => window.sessionStorage);
      window.dispatchEvent(new CustomEvent(failed.length === 0 ? OFFLINE_CLEARED_EVENT : OFFLINE_CLEAR_FAILED_EVENT));
      if (!kept.includes('preferences')) window.dispatchEvent(new CustomEvent(PREFERENCES_CLEARED_EVENT));
      if (status) status.textContent = clearedMessage([...failed, ...kept]);
    } finally {
      clearing = false;
      btn.removeAttribute('aria-disabled');
    }
  });
}

initTheme();
initClearLocalData();
initOfflineControl();
initQuickOpen();
