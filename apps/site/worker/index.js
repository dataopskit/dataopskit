// @ts-check
// Cloudflare Worker in front of Workers Static Assets.
// Based on the verified Q-009 spike (docs/spikes/Q-009-duckdb-wasm.md).
//
// run_worker_first covers /duckdb/* only (Q-009 design rule 7, settled in #15). Other assets
// are served without the Worker and get the same headers from dist/_headers, generated from
// security-headers.js. The Worker also runs for any path that has no asset (404s).
//
// 1. Applies the security headers (SECURITY.md, privacy model) to every response it produces.
// 2. Serves /duckdb/**/*.wasm from the pre-compressed .br or .gz asset with Content-Encoding
//    and encodeBody: "manual", so the 32.66 MiB engine stays under the 25 MiB per-file limit.
//    Each copy has its own ETag, and a request that names it gets a 304 without the file.
// 3. Serves only canonical engine paths: the .br/.gz files themselves are not addressable,
//    also when part of the path is percent-encoded.
// 4. Answers every path that has no asset with the 404 page (dist/404.html), status 404 and
//    Cache-Control: no-store. wrangler.jsonc sets not_found_handling to "none" for this: with
//    "404-page" the assets layer answers misses without the Worker, under dist/_headers rules
//    such as /_astro/* immutable (#61).
//
// Type-checked through its JSDoc (tsconfig.workers.json and the root tsconfig, which tests use).
import { ERROR_CACHE_CONTROL, applySecurity, cacheControlFor } from './security-headers.js';

/**
 * The Workers Static Assets binding (wrangler.jsonc assets.binding).
 * @typedef {{ fetch(request: Request): Promise<Response> }} AssetsBinding
 */
/** @typedef {{ ASSETS: AssetsBinding }} Env */

/**
 * @param {number} status
 * @param {string} text
 * @param {Record<string, string>} [extra]
 */
function plain(status, text, extra = {}) {
  return new Response(text, {
    status,
    headers: applySecurity(
      new Headers({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': ERROR_CACHE_CONTROL, ...extra }),
    ),
  });
}

/**
 * A path without its percent-encoding, or null if it can't be decoded. The file store decodes a
 * path before it looks for the file, so the rules here must read it that way too. Decoded once,
 * as the store does: what is still encoded after that names no file.
 * @param {string} pathname
 * @returns {string | null}
 */
function decodePath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/**
 * The copy to send for an Accept-Encoding value (RFC 9110, 12.5.3), or null if neither fits.
 * The higher weight wins, br on a tie. q=0 refuses a coding, and * covers those not named.
 *
 * Cloudflare replaces this header with "br, gzip" on incoming requests and converts the answer for
 * a visitor who can't take it, so there the br copy is always picked.
 * https://developers.cloudflare.com/fundamentals/reference/http-headers/#accept-encoding
 * @param {string} accept
 * @returns {'br' | 'gzip' | null}
 */
function pickEncoding(accept) {
  /** @type {Map<string, number>} */
  const weights = new Map();
  for (const item of accept.toLowerCase().split(',')) {
    const [coding = '', ...params] = item.split(';').map((part) => part.trim());
    const q = params.find((param) => param.startsWith('q='));
    // A weight that isn't a number is NaN, which counts as a refusal below.
    weights.set(coding === 'x-gzip' ? 'gzip' : coding, q === undefined ? 1 : Number(q.slice(2)));
  }
  const any = weights.get('*') ?? 0;
  const br = weights.get('br') ?? any;
  const gzip = weights.get('gzip') ?? any;
  if (br > 0 && !(gzip > br)) return 'br';
  return gzip > 0 ? 'gzip' : null;
}

/**
 * Whether an If-None-Match value names this ETag (RFC 9110, 13.1.2). W/ is ignored on both sides:
 * Cloudflare weakens the tag of an answer it converts for the visitor.
 * https://developers.cloudflare.com/cache/reference/etag-headers/
 * @param {string} ifNoneMatch
 * @param {string} etag
 */
function matchesEtag(ifNoneMatch, etag) {
  if (ifNoneMatch.trim() === '*') return true;
  const strong = etag.replace(/^W\//, '');
  return [...ifNoneMatch.matchAll(/"[^"]*"/g)].some(([tag]) => tag === strong);
}

/**
 * @param {Request} request
 * @param {Env} env
 * @param {URL} url
 */
async function serveWasm(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return plain(405, 'Method not allowed', { Allow: 'GET, HEAD' });
  }

  const encoding = pickEncoding(request.headers.get('Accept-Encoding') ?? '');
  if (!encoding) {
    return plain(406, 'This file is only available compressed (br or gzip).');
  }

  const suffix = encoding === 'br' ? '.br' : '.gz';
  // Forward HEAD as HEAD, so no body is opened that nobody reads.
  const asset = await env.ASSETS.fetch(new Request(new URL(url.pathname + suffix, url), { method: request.method }));
  if (!asset.ok) {
    await asset.body?.cancel();
    return plain(404, 'Not found');
  }

  const headers = applySecurity(new Headers());
  headers.set('Vary', 'Accept-Encoding');
  headers.set('Cache-Control', cacheControlFor(url.pathname) ?? 'public, max-age=0, must-revalidate');
  // The store's tag is a hash of the compressed file. The encoding is added so that the two copies
  // can never share a tag.
  const etag = asset.headers.get('ETag')?.replace(/"$/, `-${encoding}"`);
  if (etag) {
    headers.set('ETag', etag);
    if (matchesEtag(request.headers.get('If-None-Match') ?? '', etag)) {
      await asset.body?.cancel();
      return new Response(null, { status: 304, headers });
    }
  }
  headers.set('Content-Type', 'application/wasm');
  headers.set('Content-Encoding', encoding);
  // The body is already compressed: tell the runtime not to encode it again.
  // encodeBody is a Cloudflare Workers extension of ResponseInit.
  return new Response(asset.body, /** @type {ResponseInit & { encodeBody: 'manual' }} */ ({ status: 200, headers, encodeBody: 'manual' }));
}

// The built 404 page. Assets serve dist/404.html at /404 (html_handling redirects /404.html there).
const NOT_FOUND_PAGE = '/404';

/**
 * @param {Request} request
 * @param {Env} env
 * @param {URL} url
 */
async function notFoundPage(request, env, url) {
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const page = await env.ASSETS.fetch(new Request(new URL(NOT_FOUND_PAGE, url), { method }));
  if (!page.ok) {
    await page.body?.cancel();
    return plain(404, 'Not found');
  }
  const headers = applySecurity(new Headers(page.headers));
  headers.set('Cache-Control', ERROR_CACHE_CONTROL);
  // Validators belong to /404, not to the missing path.
  headers.delete('ETag');
  headers.delete('Last-Modified');
  return new Response(page.body, { status: 404, statusText: 'Not Found', headers });
}

export default {
  /**
   * @param {Request} request
   * @param {Env} env
   * @returns {Promise<Response>}
   */
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = decodePath(url.pathname);
    if (path === null) {
      if (url.pathname.startsWith('/duckdb/')) return plain(400, 'Bad request');
    } else if (path.startsWith('/duckdb/')) {
      if (/\.(br|gz)$/.test(path)) return plain(404, 'Not found');
      // Only at the plain path: the store would follow its own redirect from an encoded one.
      if (path.endsWith('.wasm')) return path === url.pathname ? serveWasm(request, env, url) : plain(404, 'Not found');
    }

    const res = await env.ASSETS.fetch(request);
    if (res.status === 404) {
      await res.body?.cancel();
      return notFoundPage(request, env, url);
    }
    const headers = applySecurity(new Headers(res.headers));
    if (res.status >= 400) {
      // A missing /_astro/* or /duckdb/<version>/* path must not get its rule's year-long
      // immutable caching: the 404 page would stick if a later deploy adds the file.
      headers.set('Cache-Control', ERROR_CACHE_CONTROL);
    } else if (res.ok || res.status === 304) {
      // 304 too: its headers refresh the cached copy, so they must match the 200's.
      const cache = cacheControlFor(url.pathname);
      if (cache) headers.set('Cache-Control', cache);
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
