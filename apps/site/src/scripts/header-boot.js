// Loaded from <head> as a classic, parser-blocking script (the CSP forbids inline scripts), so it
// runs before any of the page is laid out. It records the header's first state on <html>, and CSS
// draws the server-rendered header to match, so nothing changes when chrome.ts runs a moment later:
// - data-theme: the saved theme, or the system one.
// - data-offline-hint="ready": a service worker controls this page and this browser last verified
//   an offline copy, so the offline control's dot shows Ready from the first paint.
// - data-full-width="on": the user chose the full-width layout (issue #8). Only tool pages whose
//   <main> has .main-wide use it (styles/full-width.css), so a wide workbench never jumps on load.
// - data-offline-hint="unsupported": no service worker or Cache Storage here (an insecure context,
//   some private modes), so the offline control is hidden from the first paint.
// It reads only the theme and layout preferences and whether an offline copy was saved, never user input, and
// sends nothing.
(function () {
  var root = document.documentElement;
  try {
    var saved = window.localStorage.getItem('dataopskit:theme');
    root.dataset.theme =
      saved === 'light' || saved === 'dark'
        ? saved
        : window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
  } catch (e) {
    // chrome.ts applies the theme a moment later.
  }

  try {
    // Keep in step with FULL_WIDTH_KEY and FULL_WIDTH_ON in src/lib/full-width.ts.
    if (window.localStorage.getItem('dataopskit:full-width') === 'on') root.dataset.fullWidth = 'on';
  } catch (e) {
    // The normal width; scripts/full-width.ts keeps the toggle in step.
  }

  try {
    if (!('serviceWorker' in navigator) || !('caches' in window)) {
      root.dataset.offlineHint = 'unsupported';
      return;
    }
    if (!navigator.serviceWorker.controller) return;
    // Keep in step with readReleaseHint in src/scripts/offline-control.ts.
    var hint = JSON.parse(window.localStorage.getItem('dataopskit:offline-release') || 'null');
    if (
      !hint ||
      typeof hint.version !== 'string' ||
      typeof hint.totalTransferBytes !== 'number' ||
      typeof hint.totalDecodedBytes !== 'number'
    ) {
      return;
    }
    root.dataset.offlineHint = 'ready';
  } catch (e) {
    // offline-control.ts renders the real state a moment later.
  }
})();
