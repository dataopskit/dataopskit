// Generates dist/offline-manifest.json with every asset needed for offline use,
// along with measured brotli transfer size and decoded on-disk size (Q-009 rule 6), and the
// SHA-256 of the decoded file, which public/sw.js checks every saved file against.
// Also verifies that every emitted file is under Cloudflare's 25 MiB per-file cap.
//
// Pre-compressed engine files (X.wasm.br + X.wasm.gz, see packages/engines/scripts/duckdb-assets.mjs)
// are listed once, at the path the page requests (X.wasm): the transfer size is the .br size,
// the on-disk size is the decoded size. "Ready" therefore waits for the DuckDB engine too.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const DIST_DIR = new URL('../dist', import.meta.url).pathname;
const FILE_LIMIT_BYTES = 25 * 1024 * 1024;

// Never precached: the service worker itself, sitemaps, the manifest, Cloudflare config files,
// robots.txt, security.txt and the link-preview image (for crawlers and researchers only), and the 404
// page (the server sends it for unknown paths; the service worker never serves it, so caching it only
// costs space).
const EXCLUDED = new Set(['sw.js', 'offline-manifest.json', '_headers', '_redirects', 'robots.txt', '404.html']);
const EXCLUDED_DIRS = ['og/', '.well-known/'];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** Hex SHA-256 of the bytes a browser receives after decoding. */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function toUrlPath(rel) {
  if (rel === 'index.html') return '/';
  if (rel.endsWith('/index.html')) return '/' + rel.slice(0, -'index.html'.length);
  return '/' + posix.normalize(rel);
}

const files = walk(DIST_DIR).sort();
const tooBig = [];
const assets = [];
const hash = createHash('sha256');

for (const fullPath of files) {
  const rel = relative(DIST_DIR, fullPath).split('\\').join('/');
  if (EXCLUDED.has(rel) || rel.startsWith('sitemap') || EXCLUDED_DIRS.some((dir) => rel.startsWith(dir))) {
    continue;
  }

  const stat = statSync(fullPath);
  if (stat.size > FILE_LIMIT_BYTES) {
    tooBig.push(`${rel} (${(stat.size / 1048576).toFixed(2)} MiB)`);
  }

  // Pre-compressed pair: list X.wasm once (from the .br), skip the .gz twin.
  if (rel.endsWith('.wasm.gz')) {
    if (!existsSync(fullPath.slice(0, -'.gz'.length) + '.br')) {
      console.error(`Pre-compressed ${rel} has no .br twin.`);
      process.exit(1);
    }
    continue;
  }
  const content = readFileSync(fullPath);
  if (rel.endsWith('.wasm.br')) {
    const decoded = brotliDecompressSync(content);
    const urlPath = toUrlPath(rel.slice(0, -'.br'.length));
    hash.update(urlPath);
    hash.update(content);
    assets.push({ url: urlPath, decodedBytes: decoded.byteLength, transferBytes: content.byteLength, sha256: sha256(decoded) });
    continue;
  }

  const compressed = brotliCompressSync(content, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
  });

  const urlPath = toUrlPath(rel);
  hash.update(urlPath);
  hash.update(content);

  assets.push({
    url: urlPath,
    decodedBytes: content.byteLength,
    transferBytes: compressed.byteLength,
    sha256: sha256(content),
  });
}

// public/sw.js serves this page for an uncached page while offline, so it must be in every release.
if (!assets.some((a) => a.url === '/offline/')) {
  console.error('The offline page (/offline/, src/pages/offline.astro) is missing from the offline manifest.');
  process.exit(1);
}

if (tooBig.length > 0) {
  console.error('Assets exceed Cloudflare 25 MiB per-file limit:\n' + tooBig.join('\n'));
  process.exit(1);
}

assets.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));

const version = hash.digest('hex').slice(0, 12);
const totalDecodedBytes = assets.reduce((sum, a) => sum + a.decodedBytes, 0);
const totalTransferBytes = assets.reduce((sum, a) => sum + a.transferBytes, 0);

const manifest = {
  version,
  cacheName: `dataopskit-offline-${version}`,
  totalDecodedBytes,
  totalTransferBytes,
  assets,
};

writeFileSync(join(DIST_DIR, 'offline-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  `[offline-manifest] ${assets.length} assets · ${(totalTransferBytes / 1048576).toFixed(2)} MiB est. download · ${(totalDecodedBytes / 1048576).toFixed(2)} MiB on disk · cache ${manifest.cacheName}`,
);
