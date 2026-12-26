// @ts-check
// DataOpsKit Service Worker (same-origin GET only).
// Publishes one complete, verified offline release at a time:
// - Writes each file straight into a new release cache with a name of its own. fetch() never reads
//   it until the pointer below names it, so a partial cache is never exposed, and each file leaves
//   memory once it is written.
// - Checks every file against the SHA-256 the manifest lists for it, confirms
//   /offline-manifest.json version did not change during the download AND that
//   every cached HTML page's /_astro/* assets belong to the manifest.
// - Atomically flips the active release pointer only after full verification,
//   preserving any previously published offline release on interruption or deploy skew.
// - Serves pages network-first and hashed bundles cache-first, so a deploy still reaches people
//   with an offline copy; the header's offline control (src/scripts/offline-control.ts) offers to
//   update that copy when its version is behind.
// - Posts progress while caching over the request's MessageChannel.
// - Keeps the active release pointer in memory (re-read from Cache Storage only when this worker
//   starts, or when the page deleted the caches behind its back).
// - Falls back to the cached copy when a network-first request takes longer than
//   NETWORK_TIMEOUT_MS, and serves /offline/ for a page that is not cached while offline.
// - Serves the saved copy of a page when the server answers it with a 5xx error.
//
// Type-checked by tsconfig.workers.json (npm run typecheck), with the JSDoc types below and
// apps/site/service-worker.d.ts. They are comments: the browser runs this file as written.

/** @typedef {import('../src/lib/offline-format.ts').CacheProgress} CacheProgress The page's progress type */
/** @typedef {{ url: string, sha256: string, decodedBytes?: number, transferBytes?: number }} ManifestAsset */
/** @typedef {{ version: string, cacheName: string, assets: ManifestAsset[], totalTransferBytes?: number }} OfflineManifest */
/**
 * The published release fetch() serves from, as writeActiveRelease stores it.
 * @typedef {{ version: string, cacheName: string, urls: string[], totalTransferBytes?: number, totalDecodedBytes: number }} ActiveRelease
 */
/** @typedef {{ id: unknown, abort: AbortController, done: Promise<unknown> }} InstallJob */

const RELEASE_CACHE_PREFIX = 'dataopskit-offline-';
// Earlier versions staged into caches with this prefix; a publish still deletes any left behind.
const STAGING_CACHE_PREFIX = 'dataopskit-staging-';
const ACTIVE_META_CACHE = 'dataopskit-active-meta';
const ACTIVE_META_KEY = '/__active_release__';
// How many files a save downloads at once. Browsers allow 6 connections to a host over HTTP/1.1,
// so pages opened during a save still get through.
const DOWNLOAD_LANES = 4;
// No new byte of a file for this long ends the save, as the page's own 30 s silence timeout does.
const STALL_TIMEOUT_MS = 30_000;
// Progress while bytes arrive is posted at most this often.
const PROGRESS_INTERVAL_MS = 250;
// A network-first request that has not answered by then gets the cached copy instead, if there is
// one; without one it keeps waiting for the network.
const NETWORK_TIMEOUT_MS = 3000;
// Built from src/pages/offline.astro and listed in the offline manifest.
const OFFLINE_PAGE = '/offline/';

// The active release, kept in memory so fetch() does not read Cache Storage's meta entry on every
// request. undefined: not loaded since this worker started (workers are stopped and restarted
// freely, so it is re-read then). null: no active release.
/** @type {ActiveRelease | null | undefined} */
let activeReleaseMemo;
/** @type {InstallJob | null} */
let install = null;
/** @type {Promise<{ ok: true, unregistered: boolean }> | null} */
let clearing = null;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  activeReleaseMemo = undefined;
  event.waitUntil(self.clients.claim());
});

/** @returns {Promise<ActiveRelease | null>} */
async function readActiveReleaseFromStorage() {
  const res = await caches.match(ACTIVE_META_KEY, { cacheName: ACTIVE_META_CACHE });
  if (!res) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Re-reads the active release pointer from Cache Storage and verifies its cache still exists,
 * so a worker never keeps looking in a cache that a superseded worker deleted during a handover.
 * @returns {Promise<ActiveRelease | null>}
 */
async function refreshActiveRelease() {
  const stored = await readActiveReleaseFromStorage();
  if (stored?.cacheName && (await caches.has(stored.cacheName))) {
    activeReleaseMemo = stored;
    return stored;
  }
  activeReleaseMemo = null;
  return null;
}

async function readActiveRelease() {
  if (activeReleaseMemo === undefined) {
    const stored = await readActiveReleaseFromStorage();
    const valid = stored?.cacheName && (await caches.has(stored.cacheName)) ? stored : null;
    if (activeReleaseMemo === undefined) activeReleaseMemo = valid;
  }
  return activeReleaseMemo;
}

/** @param {ActiveRelease} release */
async function writeActiveRelease(release) {
  const body = JSON.stringify(release);
  const makeResponse = () =>
    new Response(body, {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  const metaCache = await caches.open(ACTIVE_META_CACHE);
  await metaCache.put(ACTIVE_META_KEY, makeResponse());
  // WebKit can leave the meta cache empty when a new worker overwrites an entry from an older worker.
  if (!(await metaCache.match(ACTIVE_META_KEY))) {
    await metaCache.delete(ACTIVE_META_KEY);
    await metaCache.put(ACTIVE_META_KEY, makeResponse());
  }
  activeReleaseMemo = release;
}

/**
 * @param {AbortSignal} signal
 * @returns {Promise<{ text: string, manifest: OfflineManifest, headers: Headers }>}
 */
async function fetchManifestFresh(signal) {
  const res = await fetch(
    new Request('/offline-manifest.json', {
      method: 'GET',
      cache: 'reload',
      credentials: 'same-origin',
    }),
    { signal },
  );
  if (!res.ok) {
    throw new Error(`Could not fetch offline manifest (HTTP ${res.status})`);
  }
  const text = await res.text();
  const parsed = JSON.parse(text);
  if (
    !parsed ||
    typeof parsed.version !== 'string' ||
    !Array.isArray(parsed.assets) ||
    // Every file must name its hash: a file that can't be checked is never saved.
    !parsed.assets.every(
      (/** @type {Partial<ManifestAsset> | null} */ a) =>
        a && typeof a.url === 'string' && typeof a.sha256 === 'string' && /^[0-9a-f]{64}$/.test(a.sha256),
    )
  ) {
    throw new Error('Malformed offline manifest.');
  }
  return { text, manifest: parsed, headers: res.headers };
}

// The headers apps/site/worker/security-headers.js sets on every response (worker.test.ts keeps
// this list in step). A reused file keeps the headers it was saved with, so a file is reused only
// while these are the same as the live site's.
const SECURITY_HEADER_NAMES = ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy', 'permissions-policy', 'strict-transport-security'];

/**
 * The earlier copy's file at url, if it is exactly the file this release lists: the same SHA-256,
 * and saved with the security headers the live site sends now. null means download it.
 * @param {string} cacheName
 * @param {string} url
 * @param {string | undefined} expected
 * @param {Headers} liveHeaders
 * @returns {Promise<{ buf: ArrayBuffer, init: { status: number, statusText: string, headers: Headers } } | null>}
 */
async function reusableFile(cacheName, url, expected, liveHeaders) {
  try {
    const cached = await caches.match(url, { cacheName });
    if (!cached || !cached.ok) return null;
    if (SECURITY_HEADER_NAMES.some((name) => cached.headers.get(name) !== liveHeaders.get(name))) return null;
    const buf = await cached.arrayBuffer();
    if ((await sha256Hex(buf)) !== expected) return null;
    return { buf, init: { status: cached.status, statusText: cached.statusText, headers: new Headers(cached.headers) } };
  } catch {
    // The earlier copy went away (Remove in another worker): download instead.
    return null;
  }
}

/** @param {ArrayBuffer} buf */
async function sha256Hex(buf) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** @param {string} html */
function extractAstroAssetPaths(html) {
  const paths = [];
  const regex = /(?:src|href)="(\/_astro\/[^"]+)"/g;
  let match;
  while ((match = regex.exec(html)) !== null) {
    if (match[1]) paths.push(match[1]);
  }
  return paths;
}

/** Whether a newer service worker is installing, waiting, or has already taken over. */
function isSuperseded() {
  if (self.serviceWorker?.state === 'redundant') return true;
  const incoming = self.registration.waiting ?? self.registration.installing;
  return Boolean(incoming && incoming !== self.serviceWorker);
}

function throwIfSuperseded() {
  if (isSuperseded()) {
    throw Object.assign(
      new Error('A newer service worker took over while saving the offline copy.'),
      { code: 'WORKER_SUPERSEDED' },
    );
  }
}

/**
 * Reads a response body as it arrives, calling onBytes with the bytes so far. With the size the
 * manifest lists, it fills one buffer of that size, so the file is never held twice; a body of
 * another size can't match the manifest and is refused.
 * @param {Response} res
 * @param {number | undefined} expectedBytes
 * @param {(received: number) => void} onBytes
 * @returns {Promise<ArrayBuffer | null>} null when the size is not the one listed
 */
async function readBody(res, expectedBytes, onBytes) {
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const out = typeof expectedBytes === 'number' && Number.isInteger(expectedBytes) && expectedBytes >= 0 ? new Uint8Array(expectedBytes) : null;
  /** @type {Uint8Array[]} */
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (out && received + value.byteLength > out.byteLength) {
      await reader.cancel().catch(() => {});
      return null;
    }
    if (out) out.set(value, received);
    else chunks.push(value);
    received += value.byteLength;
    onBytes(received);
  }
  if (out) return received === out.byteLength ? out.buffer : null;
  const joined = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined.buffer;
}

/**
 * onProgress, if given, is called as files are saved and as their bytes arrive (at most every
 * PROGRESS_INTERVAL_MS), with { done, total, transferBytes, totalTransferBytes }: files saved so
 * far, and the manifest's estimated download size of what has arrived, so the page can show
 * progress. The page treats 30 s without a message as a stall, so a large file on a slow
 * connection keeps it informed.
 * @param {string | undefined} expectedVersion
 * @param {((progress: CacheProgress) => void) | null} onProgress
 * @param {AbortSignal} signal
 */
async function publishAtomicRelease(expectedVersion, onProgress, signal) {
  throwIfSuperseded();
  const { text: manifestText, manifest, headers: manifestHeaders } = await fetchManifestFresh(signal);
  if (expectedVersion && manifest.version !== expectedVersion) {
    return {
      ok: false,
      code: 'VERSION_CHANGED',
      error: 'A newer site version was deployed while preparing offline cache. Retry to cache it.',
    };
  }

  const urls = manifest.assets.map((a) => a.url);
  const urlSet = new Set(urls);
  // A name no other save uses, even one for the same version running in an older worker during a
  // handover: a failed save deletes its own cache, and must never delete another save's.
  const newCacheName = `${manifest.cacheName}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  let decodedBytes = 0;
  let stagedTransferBytes = 0;
  let doneCount = 0;
  const totalTransferBytes = typeof manifest.totalTransferBytes === 'number' ? manifest.totalTransferBytes : 0;
  /** @param {number} index */
  const listedTransfer = (index) => {
    const listed = manifest.assets[index]?.transferBytes;
    return typeof listed === 'number' && listed >= 0 ? listed : 0;
  };
  // Files downloading now: their index, and the share of their bytes that has arrived.
  /** @type {Map<number, number>} */
  const arriving = new Map();
  let lastReport = 0;
  const report = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    let partial = 0;
    for (const [index, share] of arriving) partial += listedTransfer(index) * share;
    onProgress({ done: doneCount, total: urls.length, transferBytes: Math.round(stagedTransferBytes + partial), totalTransferBytes });
  };

  // The published copy this save replaces, read with caches.match only, which never creates a cache.
  const earlier = await readActiveReleaseFromStorage();
  const earlierCacheName = earlier?.cacheName && (await caches.has(earlier.cacheName)) ? earlier.cacheName : null;
  let reusedCount = 0;

  // One file's failure, a cancel or a newer worker stops every download of this save.
  const job = new AbortController();
  const stopJob = () => job.abort();
  signal.addEventListener('abort', stopJob);

  // Set while the new cache exists but is not published, so a failure deletes it.
  /** @type {string | undefined} */
  let unpublishedCache;
  try {
    signal.throwIfAborted();
    unpublishedCache = newCacheName;
    const newCache = await caches.open(newCacheName);
    report(true);

    /** @param {number} index */
    const saveFile = async (index) => {
      const url = urls[index] ?? '';
      const expected = manifest.assets[index]?.sha256;
      const mismatch = () =>
        Object.assign(new Error(`${url} does not match the offline manifest of version ${manifest.version}.`), {
          code: 'HASH_MISMATCH',
        });
      // An unchanged file comes from the earlier copy, after the same hash check as a download.
      let file = earlierCacheName ? await reusableFile(earlierCacheName, url, expected, manifestHeaders) : null;
      if (file) {
        reusedCount += 1;
      } else {
        job.signal.throwIfAborted();
        // No byte for STALL_TIMEOUT_MS ends the save, also when no page is waiting for it.
        const stall = new AbortController();
        const onJobAbort = () => stall.abort();
        job.signal.addEventListener('abort', onJobAbort);
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => stall.abort(), STALL_TIMEOUT_MS);
        };
        try {
          arm();
          const req = new Request(url, {
            method: 'GET',
            cache: 'reload',
            credentials: 'same-origin',
          });
          const res = await fetch(req, { signal: stall.signal });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
          }
          const expectedBytes = manifest.assets[index]?.decodedBytes;
          arriving.set(index, 0);
          const buf = await readBody(res, expectedBytes, (received) => {
            arm();
            if (typeof expectedBytes === 'number' && expectedBytes > 0) arriving.set(index, Math.min(1, received / expectedBytes));
            report();
          });
          // The exact bytes this release built, or nothing is saved.
          if (!buf || (await sha256Hex(buf)) !== expected) throw mismatch();
          // buf is already decoded (e.g. the brotli-served DuckDB .wasm), so the stored copy must
          // not claim an encoding or the compressed length.
          const headers = new Headers(res.headers);
          headers.delete('content-encoding');
          headers.delete('content-length');
          file = { buf, init: { status: res.status, statusText: res.statusText, headers } };
        } catch (err) {
          if (stall.signal.aborted && !job.signal.aborted) {
            throw new Error(`Downloading ${url} stalled: nothing arrived for ${STALL_TIMEOUT_MS / 1000} s.`);
          }
          throw err;
        } finally {
          clearTimeout(timer);
          job.signal.removeEventListener('abort', onJobAbort);
          arriving.delete(index);
        }
      }
      const { buf, init } = file;
      decodedBytes += buf.byteLength;

      // Guard against mid-deploy skew: every /_astro/* asset referenced by cached HTML
      // must exist in this exact manifest release.
      if ((init.headers.get('content-type') || '').includes('text/html')) {
        const html = new TextDecoder('utf-8').decode(buf);
        const refs = extractAstroAssetPaths(html);
        for (const ref of refs) {
          if (!urlSet.has(ref)) {
            throw Object.assign(
              new Error(`Release version mismatch: ${url} references ${ref} not in manifest ${manifest.version}.`),
              { code: 'VERSION_CHANGED' },
            );
          }
        }
      }

      job.signal.throwIfAborted();
      throwIfSuperseded();
      // Written once and not kept: nothing holds the file in memory after this.
      await newCache.put(url, new Response(buf, init));
      stagedTransferBytes += listedTransfer(index) || buf.byteLength;
      doneCount += 1;
      report(true);
    };

    // A few files at a time, each lane taking the next file when it finishes one. Every lane has
    // stopped before this goes on, so nothing writes to the new cache after a failure deletes it.
    let nextIndex = 0;
    /** @type {{ err: unknown } | null} */
    let failure = null;
    const lane = async () => {
      while (nextIndex < urls.length) {
        job.signal.throwIfAborted();
        throwIfSuperseded();
        const index = nextIndex;
        nextIndex += 1;
        await saveFile(index);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(DOWNLOAD_LANES, urls.length) }, () =>
        lane().catch((err) => {
          failure ??= { err };
          job.abort();
        }),
      ),
    );
    signal.throwIfAborted();
    // Set by the lanes above, which TypeScript can't see.
    const failed = /** @type {{ err: unknown } | null} */ (failure);
    if (failed) throw failed.err;

    // Re-read the manifest after fetching all assets to confirm no deployment occurred mid-download.
    const { manifest: confirmManifest } = await fetchManifestFresh(signal);
    if (confirmManifest.version !== manifest.version) {
      throw Object.assign(
        new Error('Site version changed while caching offline assets. Previous offline version preserved.'),
        { code: 'VERSION_CHANGED' },
      );
    }

    signal.throwIfAborted();
    throwIfSuperseded();
    await newCache.put(
      '/offline-manifest.json',
      new Response(manifestText, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
    );

    // Verify every asset and the manifest are readable in the new cache before flipping the pointer.
    for (const url of [...urls, '/offline-manifest.json']) {
      const hit = await newCache.match(url);
      if (!hit) {
        throw new Error(`Cache verification failed for ${url}`);
      }
    }

    const releaseRecord = {
      version: manifest.version,
      cacheName: newCacheName,
      urls,
      totalTransferBytes: manifest.totalTransferBytes,
      totalDecodedBytes: decodedBytes,
    };

    // Atomic publish: fetch() only ever reads from ACTIVE_META_CACHE's pointer.
    signal.throwIfAborted();
    throwIfSuperseded();
    await writeActiveRelease(releaseRecord);
    unpublishedCache = undefined;

    // Clean up superseded release caches, and staging caches older versions left, after the
    // atomic publish succeeds.
    const allNames = await caches.keys();
    await Promise.all(
      allNames
        .filter(
          (name) =>
            (name.startsWith(RELEASE_CACHE_PREFIX) && name !== newCacheName) ||
            name.startsWith(STAGING_CACHE_PREFIX),
        )
        .map((name) => caches.delete(name)),
    );

    signal.removeEventListener('abort', stopJob);
    return {
      ok: true,
      release: releaseRecord,
      count: urls.length,
      reused: reusedCount,
      decodedBytes,
    };
  } catch (err) {
    job.abort();
    // Discard the incomplete new cache without disturbing the previously active release.
    if (unpublishedCache) await caches.delete(unpublishedCache);
    signal.removeEventListener('abort', stopJob);
    const code = signal.aborted ? 'CACHE_CANCELLED' : /** @type {{ code?: string } | undefined} */ (err)?.code ?? 'CACHE_FAILED';
    return {
      ok: false,
      code,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkActiveReleaseStatus() {
  const active = await readActiveReleaseFromStorage();
  if (!active?.cacheName || !Array.isArray(active.urls) || active.urls.length === 0) {
    activeReleaseMemo = null;
    return { ok: true, ready: false, release: null };
  }
  for (const url of [...active.urls, '/offline-manifest.json']) {
    if (!(await caches.match(url, { cacheName: active.cacheName }))) {
      activeReleaseMemo = null;
      return { ok: true, ready: false, release: null };
    }
  }
  activeReleaseMemo = active;
  return { ok: true, ready: true, release: active };
}

/** @param {InstallJob | null} job */
async function cancelInstall(job) {
  if (!job) return;
  job.abort.abort();
  await job.done;
}

/**
 * @param {boolean} unregister
 * @returns {Promise<{ ok: true, unregistered: boolean }>}
 */
async function clearAllCaches(unregister) {
  await cancelInstall(install);
  activeReleaseMemo = null;
  const names = await caches.keys();
  await Promise.all(names.filter((name) => name.startsWith('dataopskit-')).map((name) => caches.delete(name)));
  if (unregister) {
    // A hung browser /sw.js update check can queue unregister() behind it; start unregister() now
    // and bound the wait so Remove never hangs after all caches are already deleted.
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    await Promise.race([
      self.registration.unregister().catch(() => false),
      new Promise((resolve) => { timer = setTimeout(resolve, 2000); }),
    ]).finally(() => clearTimeout(timer));
  }
  return { ok: true, unregistered: unregister };
}

self.addEventListener('message', (event) => {
  const data = event.data;
  const port = event.ports && event.ports[0];
  if (!data || !port) return;

  // A hoisted declaration doesn't see the `!port` return above, so it names the type itself.
  /** @param {Promise<unknown>} operation */
  async function respond(operation) {
    try {
      /** @type {MessagePort} */ (port).postMessage(await operation);
    } catch (err) {
      /** @type {MessagePort} */ (port).postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (data.type === 'CACHE_ALL') {
    if (install || clearing) {
      port.postMessage({ ok: false, error: 'An offline operation is already in progress.' });
      return;
    }
    // Progress is opt-in so pages from older releases still receive only the final answer.
    const onProgress = data.progress === true ? (/** @type {CacheProgress} */ progress) => port.postMessage({ type: 'PROGRESS', ...progress }) : null;
    const abort = new AbortController();
    const done = publishAtomicRelease(data.expectedVersion, onProgress, abort.signal)
      .catch((err) => ({
        ok: false,
        code: abort.signal.aborted ? 'CACHE_CANCELLED' : /** @type {{ code?: string } | undefined} */ (err)?.code ?? 'CACHE_FAILED',
        error: err instanceof Error ? err.message : String(err),
      }))
      .finally(() => { install = null; });
    install = { id: data.id, abort, done };
    event.waitUntil(respond(done));
  } else if (data.type === 'CHECK_STATUS') {
    event.waitUntil(respond(Promise.resolve(clearing).then(checkActiveReleaseStatus)));
  } else if (data.type === 'CANCEL_CACHE') {
    const job = install?.id === data.id ? install : null;
    event.waitUntil(respond(cancelInstall(job).then(() => clearing).then(checkActiveReleaseStatus)));
  } else if (data.type === 'CLEAR_CACHE') {
    clearing ??= clearAllCaches(data.unregister === true).finally(() => { clearing = null; });
    // Set just above; only the finally() callback, which runs later, resets it.
    event.waitUntil(respond(/** @type {Promise<unknown>} */ (clearing)));
  }
});

/**
 * Matches against the memoized release cache first (zero extra Cache Storage reads on a hit). On a
 * miss, re-reads the active release pointer in case another worker published a new release and
 * deleted the previous cache during a handover.
 * @param {(cacheName: string) => Promise<Response | null | undefined>} tryMatch
 * @returns {Promise<Response | null>}
 */
async function matchWithRefresh(tryMatch) {
  const current = await readActiveRelease();
  if (current?.cacheName) {
    const hit = await tryMatch(current.cacheName);
    if (hit) return hit;
  }
  const fresh = await refreshActiveRelease();
  if (!fresh?.cacheName || fresh.cacheName === current?.cacheName) return null;
  return (await tryMatch(fresh.cacheName)) ?? null;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js') return;

  event.respondWith(
    (async () => {
      const lookupKey = url.pathname;
      const active = await readActiveRelease();
      const matchCached = () => matchWithRefresh((cacheName) => matchActiveRelease(cacheName, req, lookupKey));
      const matchManifest = () => matchWithRefresh((cacheName) => caches.match('/offline-manifest.json', { cacheName }));
      const matchOfflinePage = () => matchWithRefresh((cacheName) => caches.match(OFFLINE_PAGE, { cacheName }));

      // For /offline-manifest.json, prefer network when online, fall back ONLY to the active release cache.
      if (lookupKey === '/offline-manifest.json') {
        try {
          const fresh = await networkFirst(req, matchManifest);
          if (fresh && fresh.ok) return fresh;
        } catch {
          // Offline: fall back to active published release
        }
        const cachedManifest = await matchManifest();
        if (cachedManifest) return cachedManifest;
        return new Response('Offline manifest unavailable', { status: 503 });
      }

      // Only serve from the single last-completed active release cache (never a cache still being written).
      if (!active?.cacheName) {
        try {
          return await fetch(req);
        } catch (err) {
          // Another worker may have published the first offline release while our memo was null.
          const hit = await matchCached();
          if (hit) return hit;
          if (req.mode === 'navigate') {
            const offlinePage = await matchOfflinePage();
            if (offlinePage) return offlinePage;
          }
          throw err;
        }
      }

      // Content-addressed files never change at a given URL, so the cached copy is always current.
      if (isImmutablePath(lookupKey)) {
        const hit = await matchCached();
        return hit ?? fetch(req);
      }

      // Pages and other unversioned files: network first, so a deploy reaches people who made the
      // site available offline. The cached release answers when the network is unreachable or slow,
      // and when the server fails on a page (5xx) that the offline copy has. Not for any other
      // request, such as tool data, and not for 404 or 410: those say the page is gone.
      try {
        const res = await networkFirst(req, matchCached);
        if (req.mode === 'navigate' && res.status >= 500 && res.status <= 599) {
          const saved = await matchCached();
          if (saved) {
            res.body?.cancel().catch(() => {});
            return saved;
          }
        }
        return res;
      } catch (err) {
        const hit = await matchCached();
        if (hit) return hit;
        // A page that is not in the offline copy, while offline: the offline page, not the
        // browser's error page.
        if (req.mode === 'navigate') {
          const offlinePage = await matchOfflinePage();
          if (offlinePage) return offlinePage;
        }
        throw err;
      }
    })(),
  );
});

/** fetch(req), but if it has not answered within NETWORK_TIMEOUT_MS and fallback() finds a cached
 * copy, that copy instead. Without a cached copy it keeps waiting for the network. A network error
 * rejects, for the caller to handle. */
/**
 * @param {Request} req
 * @param {() => Promise<Response | null | undefined>} fallback
 * @returns {Promise<Response>}
 */
async function networkFirst(req, fallback) {
  const network = fetch(req);
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<typeof TIMED_OUT>} */
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), NETWORK_TIMEOUT_MS);
  });
  try {
    const first = await Promise.race([network, timedOut]);
    if (first !== TIMED_OUT) return first;
  } finally {
    clearTimeout(timer);
  }
  const hit = await fallback();
  if (hit) {
    // The slow request may still finish or fail; nobody is waiting for it.
    network.catch(() => {});
    return hit;
  }
  return network;
}

const TIMED_OUT = Symbol('timed out');

// Same rule as the immutable Cache-Control in worker/security-headers.js: hashed Astro bundles
// and the versioned DuckDB engine folder (/duckdb/1.32.0/).
/** @param {string} pathname */
function isImmutablePath(pathname) {
  return pathname.startsWith('/_astro/') || /^\/duckdb\/\d+\.\d+\.\d+\//.test(pathname);
}

/**
 * @param {string} cacheName
 * @param {Request} req
 * @param {string} lookupKey
 * @returns {Promise<Response | null>}
 */
async function matchActiveRelease(cacheName, req, lookupKey) {
  const directHit = await caches.match(lookupKey, { cacheName });
  if (directHit) return directHit;

  if (!lookupKey.endsWith('/') && !lookupKey.includes('.')) {
    const slashHit = await caches.match(`${lookupKey}/`, { cacheName });
    if (slashHit) return slashHit;
  }

  return (await caches.match(req, { cacheName })) ?? null;
}
