/**
 * The header's offline control: one "Offline" button that opens a small panel with the status, the
 * size, progress while caching, and Make available offline / Update offline copy / Remove offline
 * copy. Plain TypeScript on server-rendered markup (BaseLayout.astro), so pages with no React
 * island ship no React. It writes text with textContent only, and it sends nothing derived from
 * user input: its only requests are /offline-manifest.json and the site files sw.js caches.
 */
import {
  isProgressMessage,
  parseManifestSummary,
  peakSaveBytes,
  progressFraction,
  progressText,
  sizeSummary,
  storageShortfall,
  type CacheProgress,
  type ReleaseSizes,
} from '../lib/offline-format.ts';
import { registerTrustedServiceWorker } from '@dataopskit/core/trusted-types';

interface OfflineStatus {
  ok: boolean;
  ready?: boolean;
  release?: ActiveReleaseInfo | null;
}

interface ActiveReleaseInfo extends ReleaseSizes {
  version: string;
  cacheName: string;
  urls: string[];
}

type ReleaseHint = Pick<ActiveReleaseInfo, 'version' | 'totalTransferBytes' | 'totalDecodedBytes'>;
type ManifestSummary = ReleaseSizes & { version: string; count: number };

// 'checking': the first status check after load has not answered yet.
// 'update': an offline copy exists, but the live site has a newer release.
type OfflineState = 'checking' | 'idle' | 'caching' | 'ready' | 'update' | 'removing' | 'error';

// The offline half of "Clear preferences and offline copy" in the footer (chrome.ts). Clearing is sent
// before anything is deleted, so a status check still in flight is ignored instead of re-saving the
// hint mid-clear. Then one of the other two says how it went.
export const OFFLINE_CLEARING_EVENT = 'dataopskit:offline-clearing';
export const OFFLINE_CLEARED_EVENT = 'dataopskit:offline-cleared';
export const OFFLINE_CLEAR_FAILED_EVENT = 'dataopskit:offline-clear-failed';

// The last release this browser verified as available offline: only the version and sizes, never
// user input. On a refresh, src/scripts/header-boot.js uses it to show Ready from the first paint, and
// the control starts in Ready to match. The status check that follows still decides the real state.
const OFFLINE_HINT_KEY = 'dataopskit:offline-release';

// No answer from the worker for this long means it is stuck. Each progress message restarts it, so
// a slow connection caching the large engine file does not time out.
const SW_SILENCE_TIMEOUT_MS = 30_000;
// Once a worker is superseded by a newer one, wait only briefly for a final reply before following
// the update to the new worker.
const SW_HANDOVER_GRACE_MS = 3_000;
// Bound the pre-save /sw.js update check so a stalled network never blocks Update or Remove.
const SW_UPDATE_TIMEOUT_MS = 5_000;
const ACTIVATE_TIMEOUT_MS = 30_000;

const BADGE_TEXT: Record<OfflineState, string> = {
  checking: 'Checking…',
  idle: 'Not available offline',
  caching: 'Saving for offline use…',
  ready: 'Ready',
  update: 'Update available',
  removing: 'Removing…',
  error: 'Not available offline',
};

// The toggle's description for screen readers, so its name can stay "Offline".
const TOGGLE_DESCRIPTION: Record<OfflineState, string> = {
  checking: 'Checking whether this site is available offline',
  idle: 'Not available offline',
  caching: 'Saving for offline use',
  ready: 'Available offline',
  update: 'Available offline, update available',
  removing: 'Removing the offline copy',
  error: 'Not available offline',
};

function saveReleaseHint(release: ReleaseHint | null): void {
  try {
    if (release) {
      const hint: ReleaseHint = {
        version: release.version,
        totalTransferBytes: release.totalTransferBytes,
        totalDecodedBytes: release.totalDecodedBytes,
      };
      window.localStorage.setItem(OFFLINE_HINT_KEY, JSON.stringify(hint));
    } else {
      window.localStorage.removeItem(OFFLINE_HINT_KEY);
    }
  } catch {
    // Storage may be unavailable (private modes, quotas); the hint is only an optimisation.
  }
}

/** The saved hint, but only while a service worker controls this page: without one, the page did
 * not come from an offline copy and the control waits for the status check. Keep in step with
 * src/scripts/header-boot.js. */
function readReleaseHint(): ReleaseHint | null {
  try {
    if (!navigator.serviceWorker.controller) return null;
    const data: unknown = JSON.parse(window.localStorage.getItem(OFFLINE_HINT_KEY) ?? 'null');
    if (!data || typeof data !== 'object') return null;
    const d = data as Record<string, unknown>;
    if (
      typeof d.version === 'string' &&
      typeof d.totalTransferBytes === 'number' &&
      typeof d.totalDecodedBytes === 'number'
    ) {
      return { version: d.version, totalTransferBytes: d.totalTransferBytes, totalDecodedBytes: d.totalDecodedBytes };
    }
    return null;
  } catch {
    return null;
  }
}

let registering: Promise<ServiceWorker> | null = null;
let pendingUpdateAbort: AbortController | null = null;

export async function removeOfflineCopy(): Promise<void> {
  if ('serviceWorker' in navigator) {
    // Cancel any in-flight /sw.js update probe so Remove does not wait on a stalled network.
    pendingUpdateAbort?.abort();
    // A click during activation must wait for registration, or that worker could outlive Clear.
    await registering?.catch(() => {});
    const reg = await navigator.serviceWorker.getRegistration('/');
    if (reg?.scope === new URL('/', window.location.origin).href) {
      const worker = reg.active ?? await waitForActivatedWorker(reg);
      if (worker.scriptURL === new URL('/sw.js', window.location.origin).href) {
        const result = await sendSwMessage<{ ok: boolean; unregistered?: boolean; error?: string }>(
          worker, { type: 'CLEAR_CACHE', unregister: true },
        );
        if (!result.ok) throw new Error(result.error ?? 'Could not remove the offline copy.');
        if (result.unregistered) {
          saveReleaseHint(null);
          return;
        }
        await reg.unregister(); // Older worker.
      }
    }
  }
  if ('caches' in window) {
    // Also remove orphaned caches when the browser no longer has a registration.
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith('dataopskit-')).map((name) => caches.delete(name)));
  }
  saveReleaseHint(null);
}

class WorkerTimeout extends Error {}
class WorkerHandover extends Error {}

/** Posts one request to the worker and resolves with its final answer. Progress messages on the same
 * channel go to onProgress and restart the silence timer. */
function sendSwMessage<T>(
  worker: ServiceWorker,
  message: Record<string, unknown>,
  onProgress?: (progress: CacheProgress) => void,
): Promise<T> {
  if (worker.state === 'redundant') {
    return Promise.reject(new WorkerHandover('A newer service worker took over.'));
  }
  return new Promise<T>((resolve, reject) => {
    const channel = new MessageChannel();
    let timer = 0;
    let settled = false;
    let superseded = false;

    const cleanup = () => {
      window.clearTimeout(timer);
      channel.port1.close();
      worker.removeEventListener('statechange', onStateChange);
    };
    const arm = (ms = superseded ? SW_HANDOVER_GRACE_MS : SW_SILENCE_TIMEOUT_MS) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          superseded
            ? new WorkerHandover('A newer service worker took over while saving.')
            : new WorkerTimeout('Service worker timed out.'),
        );
      }, ms);
    };
    const onStateChange = () => {
      if (worker.state === 'redundant' && !superseded) {
        superseded = true;
        arm(SW_HANDOVER_GRACE_MS);
      }
    };

    channel.port1.onmessage = (event) => {
      if (settled) return;
      if (isProgressMessage(event.data)) {
        arm();
        onProgress?.(event.data);
        return;
      }
      settled = true;
      cleanup();
      resolve(event.data as T);
    };
    worker.addEventListener('statechange', onStateChange);
    arm();
    worker.postMessage(message, [channel.port2]);
  });
}

// The live manifest's version and sizes. Offline, the service worker answers with the cached
// manifest, whose version matches the cached release, so being offline never reads as an update.
async function fetchLiveManifest(): Promise<ManifestSummary | null> {
  try {
    const res = await fetch('/offline-manifest.json', { cache: 'no-store' });
    if (!res.ok) return null;
    return parseManifestSummary(await res.json());
  } catch {
    return null;
  }
}

// Waits for this registration's own worker to reach 'activated'. Not `navigator.serviceWorker.ready`:
// after "Clear preferences and offline copy" unregisters everything, the page is still controlled by the old worker,
// and Firefox and WebKit resolve `ready` to that old, unregistered registration, whose worker never
// answers. sw.js calls skipWaiting(), so a new worker goes installing -> activated on its own.
function waitForActivatedWorker(reg: ServiceWorkerRegistration, preferLatest = false): Promise<ServiceWorker> {
  return new Promise<ServiceWorker>((resolve, reject) => {
    let tracked: ServiceWorker | null = null;
    let settled = false;

    const timer = window.setTimeout(
      () => finish(new Error('Offline service worker did not activate in time.')),
      ACTIVATE_TIMEOUT_MS,
    );

    function finish(result: ServiceWorker | Error) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      tracked?.removeEventListener('statechange', check);
      reg.removeEventListener('updatefound', check);
      if (result instanceof Error) reject(result);
      else resolve(result);
    }

    function check() {
      const incoming = preferLatest ? (reg.installing ?? reg.waiting) : null;
      if (!incoming && reg.active?.state === 'activated') {
        finish(reg.active);
        return;
      }
      // Follow the newest worker of this registration until it activates.
      const next = incoming ?? reg.installing ?? reg.waiting ?? reg.active;
      if (!next || next.state === 'redundant') {
        if (reg.active?.state === 'activated') {
          finish(reg.active);
          return;
        }
        finish(new Error('Offline service worker failed to install.'));
        return;
      }
      if (next !== tracked) {
        tracked?.removeEventListener('statechange', check);
        tracked = next;
        tracked.addEventListener('statechange', check);
      }
    }

    reg.addEventListener('updatefound', check);
    check();
  });
}

async function checkForWorkerUpdate(reg: ServiceWorkerRegistration): Promise<void> {
  // Probe /sw.js with an abortable fetch first: calling reg.update() directly when /sw.js hangs
  // queues an uncancellable browser Update job that also blocks reg.unregister() on Remove.
  const abort = new AbortController();
  pendingUpdateAbort = abort;
  let timer = window.setTimeout(() => abort.abort(), SW_UPDATE_TIMEOUT_MS);
  try {
    const res = await fetch('/sw.js', { cache: 'no-cache', credentials: 'same-origin', signal: abort.signal });
    if (!res.ok) return;
    await res.body?.cancel().catch(() => {});
  } catch {
    return;
  } finally {
    window.clearTimeout(timer);
    if (pendingUpdateAbort === abort) pendingUpdateAbort = null;
  }
  if (abort.signal.aborted) return;
  try {
    await Promise.race([
      reg.update().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, SW_UPDATE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

async function registerBounded(): Promise<ServiceWorkerRegistration> {
  let timer = 0;
  try {
    return await Promise.race([
      registerTrustedServiceWorker('/sw.js', { scope: '/' }),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Offline service worker did not register in time.')), ACTIVATE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

async function getActiveServiceWorker(): Promise<ServiceWorker> {
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (existing?.scope === new URL('/', window.location.origin).href) {
    // Check for a newer sw.js before starting a save so an existing worker from an older release
    // hands over first instead of caching during a mid-update worker swap. Bounded so a stalled
    // /sw.js fetch cannot hang Update or Remove.
    await checkForWorkerUpdate(existing);
    return waitForActivatedWorker(existing, true);
  }
  const reg = await registerBounded();
  return waitForActivatedWorker(reg, true);
}

async function currentActiveWorker(fallback: ServiceWorker): Promise<ServiceWorker> {
  const reg = await navigator.serviceWorker.getRegistration('/');
  if (reg?.active?.state === 'activated' && !reg.installing && !reg.waiting) return reg.active;
  if (reg) return waitForActivatedWorker(reg, true);
  return fallback;
}

/**
 * Asks the browser to keep this site's storage when space runs low, so the offline copy is not
 * evicted silently (#172). Firefox shows a permission prompt, and only during a click, so this is
 * called synchronously from the Make / Update click. A refusal changes nothing else: the copy is
 * still saved, as best-effort storage. Resolves false when refused or unsupported.
 */
function requestPersistentStorage(): Promise<boolean> {
  try {
    const persist = navigator.storage?.persist?.bind(navigator.storage);
    return persist ? persist().catch(() => false) : Promise.resolve(false);
  } catch {
    return Promise.resolve(false);
  }
}

/** The browser's storage estimate for this site, or null where it gives none. */
async function storageEstimate(): Promise<StorageEstimate | null> {
  try {
    return (await navigator.storage?.estimate?.()) ?? null;
  } catch {
    return null;
  }
}

function required<T extends Element>(root: Element, selector: string, type: { new (): T }): T {
  const el = root.querySelector(selector);
  if (!(el instanceof type)) throw new Error(`Offline control markup is missing ${selector}.`);
  return el;
}

export function initOfflineControl(): void {
  const found = document.getElementById('offline-control');
  if (!found) return;
  const root: HTMLElement = found;

  if (!('serviceWorker' in navigator) || !('caches' in window)) {
    // header-boot.js has already hidden it with CSS; this also takes it out of the tab order.
    root.hidden = true;
    return;
  }

  const toggle = required(root, '#offline-toggle', HTMLButtonElement);
  const toggleState = required(root, '#offline-toggle-state', HTMLElement);
  const panel = required(root, '#offline-panel', HTMLElement);
  const badge = required(root, '[data-offline-badge]', HTMLElement);
  const sizeLine = required(root, '[data-offline-size]', HTMLElement);
  const progressBox = required(root, '[data-offline-progress]', HTMLElement);
  const progressBar = required(progressBox, 'progress', HTMLProgressElement);
  const progressLabel = required(progressBox, '[data-offline-progress-text]', HTMLElement);
  const errorLine = required(root, '[data-offline-error]', HTMLElement);
  const announcer = required(root, '[data-offline-announce]', HTMLElement);
  const makeBtn = required(root, '[data-offline-action="make"]', HTMLButtonElement);
  const updateBtn = required(root, '[data-offline-action="update"]', HTMLButtonElement);
  const removeBtn = required(root, '[data-offline-action="remove"]', HTMLButtonElement);

  const initialHint = readReleaseHint();
  let state: OfflineState = initialHint ? 'ready' : 'checking';
  let release: ReleaseHint | null = initialHint;
  // The live manifest: fetched by the startup check when an offline copy exists, or when the panel
  // first opens without one, so the size shows before anyone opts in.
  let live: ManifestSummary | null = null;
  let liveRequest: Promise<void> | null = null;
  let progress: CacheProgress | null = null;
  let errorText = '';
  let failedAction: 'update' | 'remove' | null = null;
  // Bumped by every user action that changes the offline copy (make, remove, clear local data).
  // The startup check commits its result only if no such action started while it was waiting, so a
  // slow check cannot bring back Ready, or the saved hint, after the copy was removed.
  let generation = 0;

  function render() {
    const focusWasInPanel = !panel.hidden && panel.contains(document.activeElement);
    const hasExistingCopy = release !== null;
    root.dataset.offlineState = state;
    badge.dataset.state = state;
    badge.textContent =
      state === 'error' && hasExistingCopy
        ? (failedAction === 'remove' ? 'Remove failed' : 'Update failed')
        : BADGE_TEXT[state];
    toggleState.textContent =
      state === 'error' && hasExistingCopy
        ? (failedAction === 'remove' ? 'Available offline, removal failed' : 'Available offline, update failed')
        : TOGGLE_DESCRIPTION[state];

    let size: string | null = null;
    if ((state === 'ready' || state === 'removing' || (state === 'error' && hasExistingCopy)) && release) {
      size = sizeSummary(release);
    } else if (state === 'update' && live) {
      size = `Update: ${sizeSummary(live, true).replace(/^About/, 'about')}`;
    } else if ((state === 'idle' || state === 'error') && live) {
      size = sizeSummary(live, true);
    } else if ((state === 'idle' || state === 'error') && liveRequest) {
      size = 'Checking the size…';
    }
    sizeLine.hidden = size === null;
    sizeLine.textContent = size ?? '';

    progressBox.hidden = state !== 'caching';
    if (state === 'caching') {
      const p = progress ?? { done: 0, total: live?.count ?? 0, transferBytes: 0, totalTransferBytes: 0 };
      progressBar.value = progressFraction(p);
      progressLabel.textContent = p.total > 0 ? progressText(p) : 'Starting…';
    }

    errorLine.hidden = state !== 'error';
    errorLine.textContent = state === 'error' ? errorText : '';

    makeBtn.hidden = !(state === 'idle' || (state === 'error' && !hasExistingCopy) || state === 'caching' || state === 'checking');
    makeBtn.disabled = state === 'caching' || state === 'checking';
    makeBtn.textContent = state === 'caching' ? 'Saving…' : 'Make available offline';
    updateBtn.hidden = !(state === 'update' || (state === 'error' && hasExistingCopy && failedAction !== 'remove'));
    removeBtn.hidden = !(state === 'ready' || state === 'update' || state === 'removing' || state === 'caching' || (state === 'error' && hasExistingCopy));
    removeBtn.disabled = state === 'removing';
    removeBtn.textContent = state === 'removing' ? 'Removing…' : 'Remove offline copy';

    // A button that just hid itself (Make, once Ready) would drop focus to <body>; keep it in the panel.
    const focused = document.activeElement;
    if (focusWasInPanel && (!(focused instanceof HTMLElement) || !panel.contains(focused) || focused.hidden)) {
      panel.focus();
    }
  }

  function announce(text: string) {
    announcer.textContent = text;
  }

  function setState(next: OfflineState) {
    state = next;
    render();
  }

  function loadLiveManifest(): Promise<void> {
    liveRequest ??= fetchLiveManifest().then((summary) => {
      live = summary;
      liveRequest = null;
      render();
    });
    render();
    return liveRequest;
  }

  // ---- Disclosure: Escape and a click or focus outside close it ----
  function isOpen() {
    return !panel.hidden;
  }

  function openPanel() {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    // The size before anyone opts in: one request for the manifest, only when the panel opens.
    if ((state === 'idle' || state === 'error') && !live) void loadLiveManifest();
    render();
  }

  function closePanel(returnFocus: boolean) {
    if (!isOpen()) return;
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    if (returnFocus) toggle.focus();
  }

  toggle.addEventListener('click', () => {
    if (isOpen()) closePanel(false);
    else openPanel();
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen()) {
      event.preventDefault();
      closePanel(true);
    }
  });
  root.addEventListener('focusout', (event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && !root.contains(next)) closePanel(false);
  });
  document.addEventListener('click', (event) => {
    if (isOpen() && event.target instanceof Node && !root.contains(event.target)) closePanel(false);
  });

  async function verifyExistingCopy(fallbackWorker?: ServiceWorker): Promise<ReleaseHint | null> {
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const target = reg?.active?.state === 'activated' ? reg.active : fallbackWorker;
      if (!target || target.state === 'redundant') return null;
      const status = await sendSwMessage<OfflineStatus>(target, { type: 'CHECK_STATUS' });
      return status.ok && status.ready && status.release ? status.release : null;
    } catch {
      return null;
    }
  }

  // ---- Actions ----
  async function handleMake() {
    // Before any await: the request has to happen during the click (see requestPersistentStorage).
    void requestPersistentStorage();
    const startedAt = ++generation;
    const stale = () => generation !== startedAt;
    let activeId = crypto.randomUUID();
    let worker: ServiceWorker | undefined;
    errorText = '';
    failedAction = null;
    progress = null;
    setState('caching');
    announce('Saving the site for offline use.');

    function showVerified(status: OfflineStatus): boolean {
      if (!status.ok || !status.ready || !status.release) return false;
      saveReleaseHint(status.release);
      release = status.release;
      const updateAvailable = live !== null && live.version !== status.release.version;
      setState(updateAvailable ? 'update' : 'ready');
      announce(updateAvailable ? 'The previous offline copy is still available.' : 'Ready. This site now works offline.');
      return true;
    }

    try {
      // Refuse a save that clearly won't fit, before downloading anything. Without the size or an
      // estimate, go ahead: the worker keeps the previous copy if the save fails part-way.
      const shortfall = live ? storageShortfall(await storageEstimate(), peakSaveBytes(live)) : null;
      if (stale()) return;
      if (shortfall) throw new Error(shortfall);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) activeId = crypto.randomUUID();
        registering = getActiveServiceWorker().finally(() => { registering = null; });
        worker = await registering;
        if (stale()) return;
        let res: { ok: boolean; error?: string; code?: string };
        try {
          res = await sendSwMessage<{ ok: boolean; error?: string; code?: string }>(
            worker,
            { type: 'CACHE_ALL', id: activeId, progress: true },
            (p) => {
              if (stale()) return;
              progress = p;
              render();
            },
          );
        } catch (err) {
          if (!(err instanceof WorkerHandover)) throw err;
          res = { ok: false, code: 'WORKER_SUPERSEDED', error: err.message };
        }
        if (stale()) return;
        if (res.code === 'CACHE_CANCELLED') {
          await syncStatus();
          return;
        }
        if (res.code === 'WORKER_SUPERSEDED') {
          if (attempt === 0) {
            // A newer worker took over mid-save. Check whether the update already published;
            // otherwise retry once on the new active worker.
            const nextWorker = await currentActiveWorker(worker);
            if (stale()) return;
            const status = await sendSwMessage<OfflineStatus>(nextWorker, { type: 'CHECK_STATUS' }).catch(() => null);
            if (stale()) return;
            if (status?.ok && status.ready && status.release && (!live || status.release.version === live.version)) {
              live = null;
              if (showVerified(status)) return;
            }
            progress = null;
            render();
            continue;
          }
          throw new Error('A newer site version took over while saving the offline copy. Try again.');
        }
        if (!res.ok) throw new Error(res.error ?? 'Failed to cache offline assets.');

        const verifier = await currentActiveWorker(worker);
        if (stale()) return;
        const status = await sendSwMessage<OfflineStatus>(verifier, { type: 'CHECK_STATUS' });
        if (stale()) return;
        if (!status.ready && attempt === 0 && verifier !== worker) {
          progress = null;
          render();
          continue;
        }
        if (status.ready) live = null;
        if (!showVerified(status)) throw new Error('Offline verification failed: active release is incomplete.');
        return;
      }
    } catch (err) {
      if (stale()) return;
      if (worker && err instanceof WorkerTimeout) {
        // Wait for the worker to stop writing. A release already published before cancellation
        // remains valid, including when only the final reply was lost.
        const status =
          (await sendSwMessage<OfflineStatus>(worker, { type: 'CANCEL_CACHE', id: activeId }).catch(() => null)) ??
          (await sendSwMessage<OfflineStatus>(await currentActiveWorker(worker), { type: 'CHECK_STATUS' }).catch(() => null));
        if (stale() || (status && showVerified(status))) return;
      }
      const baseError = err instanceof Error ? err.message : 'Offline setup failed.';
      // Verify whether an earlier offline copy is actually intact before claiming it still works.
      const verified = release ? await verifyExistingCopy(worker) : null;
      if (stale()) return;
      if (verified) {
        release = verified;
        saveReleaseHint(verified);
        failedAction = 'update';
        const punctuated = /[.!?]$/.test(baseError) ? baseError : `${baseError}.`;
        errorText = /earlier offline copy|previous offline version preserved/i.test(baseError)
          ? baseError
          : `${punctuated} Your earlier offline copy still works.`;
      } else {
        release = null;
        saveReleaseHint(null);
        failedAction = null;
        errorText = baseError;
      }
      setState('error');
      announce(errorText);
    }
  }

  async function handleRemove() {
    const startedAt = ++generation;
    errorText = '';
    failedAction = null;
    setState('removing');
    try {
      await removeOfflineCopy();
      if (generation !== startedAt) return;
      release = null;
      setState('idle');
      announce('Offline copy removed.');
      if (isOpen() && !live) void loadLiveManifest();
    } catch (err) {
      if (generation !== startedAt) return;
      const verified = await verifyExistingCopy();
      if (generation !== startedAt) return;
      if (verified) {
        release = verified;
        saveReleaseHint(verified);
        failedAction = 'remove';
      } else {
        release = null;
        saveReleaseHint(null);
        failedAction = null;
      }
      errorText = err instanceof Error ? err.message : 'Could not remove the offline copy.';
      setState('error');
      announce(errorText);
    }
  }

  makeBtn.addEventListener('click', () => void handleMake());
  updateBtn.addEventListener('click', () => void handleMake());
  removeBtn.addEventListener('click', () => void handleRemove());

  window.addEventListener(OFFLINE_CLEARING_EVENT, () => {
    generation += 1;
    setState('removing');
  });
  window.addEventListener(OFFLINE_CLEARED_EVENT, () => {
    generation += 1;
    release = null;
    errorText = '';
    setState('idle');
  });

  // ---- Startup status check ----
  async function syncStatus() {
    const startedAt = generation;
    const stale = () => generation !== startedAt;
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      if (!reg?.active) {
        if (!stale()) {
          saveReleaseHint(null);
          release = null;
          setState('idle');
        }
        return;
      }
      const status = await sendSwMessage<OfflineStatus>(
        reg.active,
        { type: 'CHECK_STATUS' },
      );
      if (status.ok && status.ready && status.release) {
        const liveManifest = await fetchLiveManifest();
        if (!stale()) {
          saveReleaseHint(status.release);
          release = status.release;
          live = liveManifest;
          setState(liveManifest !== null && liveManifest.version !== status.release.version ? 'update' : 'ready');
        }
      } else if (!stale()) {
        saveReleaseHint(null);
        release = null;
        setState('idle');
      }
    } catch {
      // A failed check (a busy or restarting worker) is not proof the offline copy is gone,
      // so the hint stays; the next load checks again.
      if (!stale()) {
        release = null;
        setState('idle');
      }
    }
  }

  window.addEventListener(OFFLINE_CLEAR_FAILED_EVENT, () => void syncStatus());

  render();
  void syncStatus();
}
