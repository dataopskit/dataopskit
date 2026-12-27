/**
 * Text for the header's offline control (scripts/offline-control.ts). Pure, so it is unit tested.
 * Sizes are decimal (1 MB = 1,000,000 bytes), as file managers and download dialogs show them.
 */

export interface ReleaseSizes {
  totalTransferBytes: number;
  totalDecodedBytes: number;
}

export interface CacheProgress {
  done: number;
  total: number;
  transferBytes: number;
  totalTransferBytes: number;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 100e6) return `${Math.round(bytes / 1e6)} MB`;
  // From 999.5 KB up, so rounding never prints "1000 KB".
  if (bytes >= 999_500) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** "6.6 MB download · 41.3 MB on disk"; `about` prefixes it before anything is saved. */
export function sizeSummary(sizes: ReleaseSizes, about = false): string {
  const text = `${formatBytes(sizes.totalTransferBytes)} download · ${formatBytes(sizes.totalDecodedBytes)} on disk`;
  return about ? `About ${text}` : text;
}

/**
 * An update loads only the files that changed. Which ones is known only while it saves (sw.js), so
 * this gives the most it can load.
 */
export function updateSummary(sizes: ReleaseSizes): string {
  return `Update: up to ${formatBytes(sizes.totalTransferBytes)} download · about ${formatBytes(sizes.totalDecodedBytes)} on disk`;
}

/** Fraction done for the <progress> bar, by estimated download size (one engine file dominates). */
export function progressFraction(p: CacheProgress): number {
  if (p.totalTransferBytes > 0) return clamp01(p.transferBytes / p.totalTransferBytes);
  if (p.total > 0) return clamp01(p.done / p.total);
  return 0;
}

/** "12 of 65 files · 2.1 of 6.6 MB" */
export function progressText(p: CacheProgress): string {
  const files = `${p.done} of ${p.total} files`;
  if (p.totalTransferBytes <= 0) return files;
  const done = formatBytes(p.transferBytes);
  const total = formatBytes(p.totalTransferBytes);
  // "2.1 of 6.6 MB", but "800 KB of 6.6 MB".
  const doneShort = unitOf(done) === unitOf(total) ? done.slice(0, -' MB'.length) : done;
  return `${files} · ${doneShort} of ${total}`;
}

function unitOf(formatted: string): string {
  return formatted.slice(-2);
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** Whether a message from the service worker is a progress update rather than a final answer. */
export function isProgressMessage(data: unknown): data is CacheProgress & { type: 'PROGRESS' } {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return (
    d.type === 'PROGRESS' &&
    typeof d.done === 'number' &&
    typeof d.total === 'number' &&
    typeof d.transferBytes === 'number' &&
    typeof d.totalTransferBytes === 'number'
  );
}

/** Reads the sizes and version from /offline-manifest.json's parsed body, or null if malformed. */
export function parseManifestSummary(data: unknown): (ReleaseSizes & { version: string; count: number }) | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (
    typeof d.version !== 'string' ||
    typeof d.totalTransferBytes !== 'number' ||
    typeof d.totalDecodedBytes !== 'number' ||
    !Array.isArray(d.assets)
  ) {
    return null;
  }
  return {
    version: d.version,
    totalTransferBytes: d.totalTransferBytes,
    totalDecodedBytes: d.totalDecodedBytes,
    count: d.assets.length,
  };
}

/** What navigator.storage.estimate() resolves to; either field may be missing. */
export interface StorageEstimateLike {
  quota?: number;
  usage?: number;
}

/**
 * Bytes saving a release can take at its peak: the service worker stages a full copy, then writes
 * the published copy, and deletes the staging copy only once the new release is verified (sw.js).
 */
export function peakSaveBytes(sizes: Pick<ReleaseSizes, 'totalDecodedBytes'>): number {
  return 2 * Math.max(0, sizes.totalDecodedBytes);
}

/**
 * Why saving would not fit in the space the browser offers this site, or null when it fits or the
 * browser does not say (#172). Browsers give an estimate, not a promise, so this only refuses a
 * save that would clearly run out of room part-way.
 */
export function storageShortfall(estimate: StorageEstimateLike | null | undefined, neededBytes: number): string | null {
  const quota = estimate?.quota;
  const usage = estimate?.usage ?? 0;
  if (typeof quota !== 'number' || !Number.isFinite(quota) || quota <= 0 || !Number.isFinite(usage)) return null;
  const free = Math.max(0, quota - usage);
  if (free >= neededBytes) return null;
  return (
    `Not enough storage: this browser offers this site about ${formatBytes(free)}, and saving the offline copy ` +
    `needs about ${formatBytes(neededBytes)} while it runs. Free up disk space or clear other sites' data, then try again.`
  );
}
