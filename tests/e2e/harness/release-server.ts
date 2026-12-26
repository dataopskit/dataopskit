import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A local server for the built site (apps/site/dist) that can play two releases, for offline update
 * tests. Each release marks every page with `<body data-rel="N">`, and its offline manifest gives
 * those pages their own size and hash, as a real deploy's manifest does; the DuckDB engine files are
 * left out of the manifest to keep saves quick. Paths can be made to fail, hang, drop the connection,
 * arrive slowly, stop part-way or send other bytes than the manifest lists.
 */

const DIST = fileURLToPath(new URL('../../../apps/site/dist', import.meta.url));
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

export interface ManifestAsset {
  url: string;
  transferBytes?: number;
  decodedBytes?: number;
  sha256?: string;
}

/** What the next /offline-manifest.json read does: fail with a 500, or announce another version. */
export type ManifestAnswer = 'fail' | 'other-version' | null;

export interface ReleaseServer {
  origin: string;
  setRelease(n: number): void;
  setDelay(ms: number): void;
  /** Answer this path with the given status (500 by default). */
  failPath(pathname: string | null, status?: number): void;
  /** Never answer this path. */
  hangPath(pathname: string | null): void;
  /** Close the connection without an answer. */
  dropPath(pathname: string | null): void;
  /** Send this path in small pieces spread over ms. */
  slowPath(pathname: string | null, ms?: number): void;
  /** Send the first half of this path, then nothing more. */
  stallPath(pathname: string | null): void;
  /** Send other bytes than the manifest lists for this path. */
  corruptPath(pathname: string | null): void;
  /** Decide each manifest read: called with how many reads came before it. */
  onManifest(answer: ((readsBefore: number) => ManifestAnswer) | null): void;
  /** Paths requested since the last call, in order. */
  takeRequests(): string[];
  /** The manifest this release serves. */
  manifestAssets(): ManifestAsset[];
  close(): Promise<void>;
}

export async function startTwoReleaseServer(
  options: { changeSw?: boolean; stallTimeoutMs?: number } = {},
): Promise<ReleaseServer> {
  const changeSw = options.changeSw ?? true;
  // The worker's stall timeout, shortened so a test need not wait 30 s.
  const workerSource = () => {
    const source = readFileSync(join(DIST, 'sw.js'), 'utf8');
    if (options.stallTimeoutMs === undefined) return source;
    const line = 'const STALL_TIMEOUT_MS = 30_000;';
    if (!source.includes(line)) throw new Error('sw.js no longer has the stall timeout this test shortens.');
    return source.replace(line, `const STALL_TIMEOUT_MS = ${options.stallTimeoutMs};`);
  };
  const base = JSON.parse(readFileSync(join(DIST, 'offline-manifest.json'), 'utf8')) as {
    version: string;
    cacheName: string;
    assets: ManifestAsset[];
    totalTransferBytes: number;
    totalDecodedBytes: number;
  };
  const lightAssets = base.assets.filter((a) => !a.url.startsWith('/duckdb/'));
  let release = 1;
  let delayMs = 0;
  let failOn: { path: string; status: number } | null = null;
  let hangOn: string | null = null;
  let dropOn: string | null = null;
  let corruptOn: string | null = null;
  let slowOn: { path: string; ms: number } | null = null;
  let stallOn: string | null = null;
  let manifestAnswer: ((readsBefore: number) => ManifestAnswer) | null = null;
  let manifestReads = 0;
  let requests: string[] = [];

  const distFile = (pathname: string): string | null => {
    let file = join(DIST, pathname);
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    return existsSync(file) ? file : null;
  };
  // What the server sends for a path in the current release: pages are marked with it.
  const fileBody = (pathname: string): Buffer | null => {
    const file = distFile(pathname);
    if (!file) return null;
    const body = readFileSync(file);
    return file.endsWith('.html')
      ? Buffer.from(body.toString('utf8').replace('<body', `<body data-rel="${release}"`))
      : body;
  };
  const manifestAssets = (): ManifestAsset[] =>
    lightAssets.map((asset) => {
      const served = fileBody(asset.url);
      return served
        ? { ...asset, decodedBytes: served.length, sha256: createHash('sha256').update(served).digest('hex') }
        : asset;
    });

  const server = http.createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    requests.push(pathname);
    if (hangOn && pathname === hangOn) return;
    if (dropOn && pathname === dropOn) {
      req.socket.destroy();
      return;
    }
    if (failOn && pathname === failOn.path) {
      res.writeHead(failOn.status, { 'content-type': 'text/plain' });
      res.end(`simulated ${failOn.status}`);
      return;
    }
    if (pathname === '/sw.js') {
      const body = changeSw ? `${workerSource()}\n// release ${release}\n` : workerSource();
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(body);
      return;
    }
    if (pathname === '/offline-manifest.json') {
      const answer = manifestAnswer?.(manifestReads) ?? null;
      manifestReads += 1;
      if (answer === 'fail') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('simulated manifest failure');
        return;
      }
      const version = answer === 'other-version' ? `v${release}-other` : `v${release}`;
      const manifest = { ...base, version, cacheName: `dataopskit-offline-${version}`, assets: manifestAssets() };
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(manifest));
      return;
    }
    const file = distFile(pathname);
    let body = fileBody(pathname);
    if (!file || !body) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (corruptOn && pathname === corruptOn) body = Buffer.concat([body, Buffer.from('\n/* not the built file */\n')]);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': pathname.startsWith('/_astro/') ? 'max-age=31536000, immutable' : 'no-cache',
    });
    if (stallOn === pathname) {
      res.write(body.subarray(0, Math.floor(body.length / 2)));
      return;
    }
    const slow = slowOn?.path === pathname ? slowOn : null;
    if (slow) {
      const pieces = 40;
      const size = Math.ceil(body.length / pieces);
      for (let i = 0; i < body.length; i += size) {
        if (res.destroyed) return;
        res.write(body.subarray(i, i + size));
        await new Promise((r) => setTimeout(r, slow.ms / pieces));
      }
      res.end();
      return;
    }
    res.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not bind test server.');
  let closed: Promise<void> | null = null;

  return {
    origin: `http://127.0.0.1:${address.port}`,
    setRelease(n: number) { release = n; },
    setDelay(ms: number) { delayMs = ms; },
    failPath(p: string | null, status = 500) { failOn = p ? { path: p, status } : null; },
    hangPath(p: string | null) { hangOn = p; },
    dropPath(p: string | null) { dropOn = p; },
    corruptPath(p: string | null) { corruptOn = p; },
    slowPath(p: string | null, ms = 9_000) { slowOn = p ? { path: p, ms } : null; },
    stallPath(p: string | null) { stallOn = p; },
    onManifest(answer) {
      manifestAnswer = answer;
      manifestReads = 0;
    },
    takeRequests() {
      const out = requests;
      requests = [];
      return out;
    },
    manifestAssets,
    close() {
      closed ??= new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      return closed;
    },
  };
}
