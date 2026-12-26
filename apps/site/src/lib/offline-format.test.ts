import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  isProgressMessage,
  parseManifestSummary,
  peakSaveBytes,
  progressFraction,
  progressText,
  sizeSummary,
  updateSummary,
  storageShortfall,
} from './offline-format.ts';

describe('formatBytes', () => {
  it('uses decimal KB and MB', () => {
    expect(formatBytes(0)).toBe('0 KB');
    expect(formatBytes(1)).toBe('1 KB');
    expect(formatBytes(1_499)).toBe('1 KB');
    expect(formatBytes(999_499)).toBe('999 KB');
    expect(formatBytes(999_600)).toBe('1.0 MB');
    expect(formatBytes(1_000_000)).toBe('1.0 MB');
    expect(formatBytes(6_553_600)).toBe('6.6 MB');
    expect(formatBytes(41_262_000)).toBe('41.3 MB');
    expect(formatBytes(123_456_789)).toBe('123 MB');
  });

  it('never prints NaN or a negative size', () => {
    expect(formatBytes(Number.NaN)).toBe('0 KB');
    expect(formatBytes(-5)).toBe('0 KB');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 KB');
  });
});

describe('sizeSummary', () => {
  const sizes = { totalTransferBytes: 6_553_600, totalDecodedBytes: 41_262_000 };
  it('names the download and the disk space', () => {
    expect(sizeSummary(sizes)).toBe('6.6 MB download · 41.3 MB on disk');
    expect(sizeSummary(sizes, true)).toBe('About 6.6 MB download · 41.3 MB on disk');
  });
  it('gives an update its largest download, because unchanged files are not loaded again', () => {
    expect(updateSummary(sizes)).toBe('Update: up to 6.6 MB download · about 41.3 MB on disk');
  });
});

describe('progress', () => {
  it('measures by estimated download, falling back to file count', () => {
    expect(progressFraction({ done: 1, total: 4, transferBytes: 50, totalTransferBytes: 200 })).toBe(0.25);
    expect(progressFraction({ done: 1, total: 4, transferBytes: 0, totalTransferBytes: 0 })).toBe(0.25);
    expect(progressFraction({ done: 0, total: 0, transferBytes: 0, totalTransferBytes: 0 })).toBe(0);
    expect(progressFraction({ done: 9, total: 4, transferBytes: 900, totalTransferBytes: 200 })).toBe(1);
  });

  it('shows files and bytes, dropping a repeated unit', () => {
    expect(progressText({ done: 12, total: 65, transferBytes: 2_100_000, totalTransferBytes: 6_600_000 })).toBe(
      '12 of 65 files · 2.1 of 6.6 MB',
    );
    expect(progressText({ done: 3, total: 65, transferBytes: 800_000, totalTransferBytes: 6_600_000 })).toBe(
      '3 of 65 files · 800 KB of 6.6 MB',
    );
    expect(progressText({ done: 3, total: 65, transferBytes: 0, totalTransferBytes: 0 })).toBe('3 of 65 files');
  });

  it('tells progress updates from final answers', () => {
    expect(isProgressMessage({ type: 'PROGRESS', done: 1, total: 2, transferBytes: 3, totalTransferBytes: 4 })).toBe(
      true,
    );
    expect(isProgressMessage({ ok: true, release: {} })).toBe(false);
    expect(isProgressMessage({ type: 'PROGRESS', done: '1' })).toBe(false);
    expect(isProgressMessage(null)).toBe(false);
  });
});

describe('parseManifestSummary', () => {
  it('reads the version, sizes and file count', () => {
    expect(
      parseManifestSummary({
        version: 'abc',
        cacheName: 'dataopskit-offline-abc',
        totalTransferBytes: 10,
        totalDecodedBytes: 20,
        assets: [{ url: '/' }, { url: '/a.js' }],
      }),
    ).toEqual({ version: 'abc', totalTransferBytes: 10, totalDecodedBytes: 20, count: 2 });
  });

  it('rejects a malformed manifest', () => {
    expect(parseManifestSummary(null)).toBeNull();
    expect(parseManifestSummary({ version: 'abc' })).toBeNull();
    expect(parseManifestSummary({ version: 1, totalTransferBytes: 1, totalDecodedBytes: 1, assets: [] })).toBeNull();
  });
});

describe('storageShortfall (#172)', () => {
  const needed = peakSaveBytes({ totalDecodedBytes: 41_500_000 });

  it('needs room for the staging copy and the published copy', () => {
    expect(needed).toBe(83_000_000);
    expect(peakSaveBytes({ totalDecodedBytes: -1 })).toBe(0);
  });

  it('allows a save that fits, and says nothing when the browser gives no estimate', () => {
    expect(storageShortfall({ quota: 2e9, usage: 1e9 }, needed)).toBeNull();
    expect(storageShortfall({ quota: 83_000_000, usage: 0 }, needed)).toBeNull();
    expect(storageShortfall(null, needed)).toBeNull();
    expect(storageShortfall(undefined, needed)).toBeNull();
    expect(storageShortfall({}, needed)).toBeNull();
    expect(storageShortfall({ quota: 0, usage: 0 }, needed)).toBeNull();
    expect(storageShortfall({ quota: Number.NaN }, needed)).toBeNull();
  });

  it('refuses a save that would run out of room, with both sizes', () => {
    const text = storageShortfall({ quota: 100_000_000, usage: 60_000_000 }, needed);
    expect(text).toContain('about 40.0 MB');
    expect(text).toContain('about 83.0 MB');
    expect(storageShortfall({ quota: 50_000_000, usage: 90_000_000 }, needed)).toContain('about 0 KB');
  });

  it('treats a missing usage as zero', () => {
    expect(storageShortfall({ quota: 50_000_000 }, needed)).toContain('about 50.0 MB');
  });
});
