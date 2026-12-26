import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import worker from './index.js';
import {
  CSP,
  DENIED_FEATURES,
  SECURITY_HEADERS,
  TRUSTED_TYPES_POLICY,
  WORKER_FIRST_PATTERNS,
  cacheControlFor,
  headersFileText,
} from './security-headers.js';
import { SCRIPT_URL_POLICY_NAME } from '../../../packages/core/src/trusted-types.ts';

/** How Wrangler's file store reads a path: one part at a time, and a part it can't decode as it is. */
const decodeStorePath = (pathname: string) =>
  pathname
    .split('/')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    })
    .join('/')
    .replace(/\/+/g, '/');

// A stand-in for the Workers Static Assets binding. As the real one does, it gives each file an
// ETag and knows only the file's own, so a tag the Worker made is no match here. It redirects an
// encoded path to the plain one.
function assets(files: Record<string, string>) {
  const seen: Array<{ method: string; path: string }> = [];
  const cancelled: string[] = [];
  const binding = {
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      seen.push({ method: request.method, path: pathname });
      const plainPath = decodeStorePath(pathname);
      const content = files[plainPath];
      if (content === undefined) return new Response('missing', { status: 404 });
      if (plainPath !== pathname) return new Response(null, { status: 307, headers: { Location: plainPath } });
      const etag = `"hash of ${content}"`;
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'public, max-age=0, must-revalidate',
        ETag: etag,
      };
      if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
      const body = new ReadableStream({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(content));
          controller.close();
        },
        cancel() {
          cancelled.push(pathname);
        },
      }, { highWaterMark: 0 });
      return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
    },
  };
  return { env: { ASSETS: binding }, seen, cancelled };
}

const WASM = '/duckdb/1.32.0/duckdb-eh.wasm';
const EXT = '/duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm';
const files = {
  [`${WASM}.br`]: 'BR-BYTES',
  [`${WASM}.gz`]: 'GZ-BYTES',
  [`${EXT}.br`]: 'EXT-BR',
  [`${EXT}.gz`]: 'EXT-GZ',
  '/duckdb/1.32.0/duckdb-browser-eh.worker.js': 'worker js',
};

const get = (path: string, init: RequestInit = {}) => new Request(`https://dataopskit.com${path}`, init);

function expectSecurityHeaders(res: Response) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(name)).toBe(value);
}

describe('site Worker: pre-compressed engine files', () => {
  it('serves the brotli copy with Content-Encoding and the headers', async () => {
    const { env, seen } = assets(files);
    const res = await worker.fetch(get(WASM, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } }), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('BR-BYTES');
    expect(res.headers.get('Content-Type')).toBe('application/wasm');
    expect(res.headers.get('Content-Encoding')).toBe('br');
    expect(res.headers.get('Vary')).toBe('Accept-Encoding');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expectSecurityHeaders(res);
    expect(seen).toEqual([{ method: 'GET', path: `${WASM}.br` }]);
  });

  it('falls back to gzip, forwards HEAD as HEAD, and caches extensions for a day', async () => {
    const { env, seen } = assets(files);
    const gz = await worker.fetch(get(WASM, { headers: { 'Accept-Encoding': 'gzip' } }), env);
    expect(gz.headers.get('Content-Encoding')).toBe('gzip');
    expect(await gz.text()).toBe('GZ-BYTES');
    await worker.fetch(get(WASM, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } }), env);
    expect(seen.at(-1)).toEqual({ method: 'HEAD', path: `${WASM}.br` });
    const ext = await worker.fetch(get(EXT, { headers: { 'Accept-Encoding': 'br' } }), env);
    expect(ext.headers.get('Cache-Control')).toBe('public, max-age=86400');
  });

  it.each([
    // [Accept-Encoding, what is sent; null is a 406]
    ['br;q=0', null],
    ['br;q=0, gzip;q=0', null],
    ['br; q=0.000, identity', null],
    ['*;q=0', null],
    ['gzip;q=0, *;q=0', null],
    ['identity', null],
    ['', null],
    ['abrupt, gzipped', null],
    ['br;q=0, gzip', 'gzip'],
    ['gzip, *;q=0', 'gzip'],
    ['br;q=0, *', 'gzip'],
    ['gzip;q=1, br;q=0.5', 'gzip'],
    ['*;q=0.5, gzip', 'gzip'],
    ['x-gzip', 'gzip'],
    ['*', 'br'],
    ['gzip;q=0, *;q=0.1', 'br'],
    ['gzip;q=0.8, br;q=0.8', 'br'],
    ['gzip, deflate, br, zstd', 'br'],
    ['GZIP;Q=0.2 , BR ; Q=0.9', 'br'],
  ])('reads the weights in Accept-Encoding: "%s" gets %s', async (accept, encoding) => {
    const { env, seen } = assets(files);
    const res = await worker.fetch(get(WASM, { headers: { 'Accept-Encoding': accept } }), env);
    expect(res.status).toBe(encoding ? 200 : 406);
    expect(res.headers.get('Content-Encoding')).toBe(encoding);
    expectSecurityHeaders(res);
    if (encoding) {
      expect(await res.text()).toBe(encoding === 'br' ? 'BR-BYTES' : 'GZ-BYTES');
    } else {
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(seen).toEqual([]);
    }
  });

  it('refuses other methods, uncompressed requests, direct .br paths and missing files', async () => {
    const { env } = assets(files);
    const post = await worker.fetch(get(WASM, { method: 'POST', body: 'x', headers: { 'Accept-Encoding': 'br' } }), env);
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET, HEAD');
    expectSecurityHeaders(post);
    const identity = await worker.fetch(get(WASM, { headers: { 'Accept-Encoding': 'identity' } }), env);
    expect(identity.status).toBe(406);
    expectSecurityHeaders(identity);
    const direct = await worker.fetch(get(`${WASM}.br`, { headers: { 'Accept-Encoding': 'br' } }), env);
    expect(direct.status).toBe(404);
    const tampered = await worker.fetch(
      get('/duckdb/ext-tampered/v1.4.3/wasm_eh/json.duckdb_extension.wasm', { headers: { 'Accept-Encoding': 'br' } }),
      env,
    );
    expect(tampered.status).toBe(404);
    expectSecurityHeaders(tampered);
    expect(tampered.headers.get('Cache-Control')).toBe('no-store');
    const missingWasm = await worker.fetch(get('/duckdb/1.32.0/nope.wasm', { headers: { 'Accept-Encoding': 'br' } }), env);
    expect(missingWasm.status).toBe(404);
    expect(missingWasm.headers.get('Cache-Control')).toBe('no-store');
  });

  it('passes other /duckdb/ files and 404s through with the headers', async () => {
    const { env } = assets(files);
    const js = await worker.fetch(get('/duckdb/1.32.0/duckdb-browser-eh.worker.js'), env);
    expect(await js.text()).toBe('worker js');
    expect(js.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expectSecurityHeaders(js);
    const missing = await worker.fetch(get('/no-such-page/'), env);
    expect(missing.status).toBe(404);
    expectSecurityHeaders(missing);
  });

  it('answers a missing path with the /404 page, status 404, no-store and the headers', async () => {
    const seen: string[] = [];
    const binding = {
      async fetch(request: Request) {
        const { pathname } = new URL(request.url);
        seen.push(`${request.method} ${pathname}`);
        if (pathname !== '/404') return new Response(null, { status: 404 });
        return new Response(request.method === 'HEAD' ? null : '<!doctype html><title>Page not found · DataOpsKit</title>', {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=0, must-revalidate',
            ETag: '"page-404"',
          },
        });
      },
    };
    for (const path of ['/tools/no-such-tool/', '/_astro/missing.abc123.js', '/duckdb/1.32.0/missing.worker.js']) {
      const res = await worker.fetch(get(path), { ASSETS: binding });
      expect(res.status).toBe(404);
      expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('ETag')).toBeNull();
      expect(await res.text()).toContain('Page not found');
      expectSecurityHeaders(res);
    }
    const head = await worker.fetch(get('/nope/', { method: 'HEAD' }), { ASSETS: binding });
    expect(head.status).toBe(404);
    expect(seen.at(-1)).toBe('HEAD /404');
  });

  it('falls back to a plain 404 if the 404 page itself is missing', async () => {
    const res = await worker.fetch(get('/nope/'), { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } });
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expectSecurityHeaders(res);
  });
});

describe('site Worker: ETag and 304 for the engine files', () => {
  const ask = (path: string, accept: string, init: { method?: string; match?: string; files?: Record<string, string> } = {}) => {
    const { env, seen, cancelled } = assets(init.files ?? files);
    const headers: Record<string, string> = { 'Accept-Encoding': accept };
    if (init.match !== undefined) headers['If-None-Match'] = init.match;
    return worker.fetch(get(path, { method: init.method ?? 'GET', headers }), env).then((res) => ({ res, seen, cancelled }));
  };
  const etagOf = async (path: string, accept: string) => {
    const etag = (await ask(path, accept)).res.headers.get('ETag');
    expect(etag).toMatch(/^"[^"]+"$/);
    return etag ?? '';
  };

  it('sends a different ETag for each encoding, the same one every time', async () => {
    for (const path of [WASM, EXT]) {
      const br = await etagOf(path, 'br');
      const gzip = await etagOf(path, 'gzip');
      expect(br).not.toBe(gzip);
      expect(await etagOf(path, 'br')).toBe(br);
    }
    // Also if the file store gave both copies the same tag.
    const same = { [`${EXT}.br`]: 'SAME', [`${EXT}.gz`]: 'SAME' };
    const tags = await Promise.all(['br', 'gzip'].map(async (accept) => (await ask(EXT, accept, { files: same })).res.headers.get('ETag')));
    expect(new Set(tags).size).toBe(2);
  });

  it.each([
    ['GET', 'br'],
    ['GET', 'gzip'],
    ['HEAD', 'br'],
    ['HEAD', 'gzip'],
  ])('answers 304 to a %s for an unchanged %s copy, with its headers and no body', async (method, accept) => {
    for (const [path, cache] of [[EXT, 'public, max-age=86400'], [WASM, 'public, max-age=31536000, immutable']] as const) {
      const etag = await etagOf(path, accept);
      const { res, seen, cancelled } = await ask(path, accept, { method, match: etag });
      expect(res.status).toBe(304);
      expect(res.body).toBeNull();
      expect(res.headers.get('ETag')).toBe(etag);
      expect(res.headers.get('Vary')).toBe('Accept-Encoding');
      expect(res.headers.get('Cache-Control')).toBe(cache);
      expectSecurityHeaders(res);
      // The file is not read, and HEAD opens none.
      const file = path + (accept === 'br' ? '.br' : '.gz');
      expect(seen).toEqual([{ method, path: file }]);
      expect(cancelled).toEqual(method === 'GET' ? [file] : []);
    }
  });

  it('matches a weak tag, a tag in a list and *', async () => {
    const etag = await etagOf(EXT, 'br');
    // Cloudflare weakens the tag of an answer it converts for the visitor.
    for (const match of [`W/${etag}`, `"other", ${etag}`, `"other",W/${etag} , "more"`, '*', ' * ']) {
      expect((await ask(EXT, 'br', { match })).res.status, match).toBe(304);
    }
  });

  it('sends the file for a changed one, the other encoding or a tag it does not know', async () => {
    const etag = await etagOf(EXT, 'br');
    const changed = await ask(EXT, 'br', { match: etag, files: { [`${EXT}.br`]: 'NEW-BYTES' } });
    expect(changed.res.status).toBe(200);
    expect(await changed.res.text()).toBe('NEW-BYTES');
    expect(changed.res.headers.get('ETag')).not.toBe(etag);

    const other = await ask(EXT, 'gzip', { match: etag });
    expect(other.res.status).toBe(200);
    expect(await other.res.text()).toBe('EXT-GZ');
    expect(other.res.headers.get('Vary')).toBe('Accept-Encoding');

    for (const match of ['"other"', '', etag.replaceAll('"', ''), '"*"', `"${etag.slice(1, -1)} more"`]) {
      expect((await ask(EXT, 'br', { match })).res.status, match).toBe(200);
    }
  });

  it('answers HEAD with the headers of the GET', async () => {
    const got = (await ask(EXT, 'br')).res;
    const head = (await ask(EXT, 'br', { method: 'HEAD' })).res;
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(got.headers));
  });

  it('keeps 404, 405 and 406 ahead of a match, without an ETag', async () => {
    for (const [path, accept, method, status] of [
      ['/duckdb/1.32.0/nope.wasm', 'br', 'GET', 404],
      [WASM, 'br', 'DELETE', 405],
      [WASM, 'identity', 'GET', 406],
    ] as const) {
      const { res } = await ask(path, accept, { method, match: '*' });
      expect(res.status).toBe(status);
      expect(res.headers.get('ETag')).toBeNull();
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expectSecurityHeaders(res);
    }
  });

  it('sends the file without an ETag if the file store gives none', async () => {
    const bare = { ASSETS: { fetch: async () => new Response('EXT-BR') } };
    const res = await worker.fetch(get(EXT, { headers: { 'Accept-Encoding': 'br', 'If-None-Match': '"x"' } }), bare);
    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).toBeNull();
    expect(await res.text()).toBe('EXT-BR');
  });
});

describe('site Worker: percent-encoded engine paths', () => {
  const ask = async (path: string, method = 'GET') => {
    const { env, seen } = assets(files);
    const res = await worker.fetch(get(path, { method, headers: { 'Accept-Encoding': 'br' } }), env);
    return { res, seen };
  };

  it.each([
    `${EXT}.br`,
    `${EXT}.%62r`,
    `${EXT}.b%72`,
    `${EXT}.%62%72`,
    `${EXT}%2Ebr`,
    `${EXT}%2e%67%7A`,
    `${EXT}.g%7a?x=1`,
    `/duckdb%2F${EXT.slice('/duckdb/'.length)}.br`,
    `/%64uckdb${EXT.slice('/duckdb'.length)}.%62r`,
    `/x/%2e%2e${EXT}.%62r`,
    // The file itself has one address too: the plain path.
    EXT.replace('.wasm', '.%77asm'),
  ])('hides the compressed file at %s', async (path) => {
    for (const method of ['GET', 'HEAD']) {
      const { res, seen } = await ask(path, method);
      expect(res.status).toBe(404);
      expect(res.headers.get('Location')).toBeNull();
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expectSecurityHeaders(res);
      expect(seen).toEqual([]);
    }
  });

  it.each([`${EXT}.%ZZr`, `${EXT}.%E0%A4`, `${EXT}.%`, '/duckdb/%FF/x.wasm', `/duckdb/%/..%2f${EXT}.%62r`])(
    'refuses %s, which cannot be decoded',
    async (path) => {
      const { res, seen } = await ask(path);
      expect(res.status).toBe(400);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expectSecurityHeaders(res);
      expect(seen).toEqual([]);
    },
  );

  it.each([`${EXT}.%2562r`, `${EXT}.%252562r`, `${EXT}.br%2F`, '/tools/%ZZ/'])(
    'finds no file at %s',
    async (path) => {
      const { res } = await ask(path);
      expect(res.status).toBe(404);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expectSecurityHeaders(res);
    },
  );

  it('still sends an encoded path of an ordinary file to the plain one', async () => {
    const { res } = await ask('/duckdb/1.32.0/duckdb-browser-eh.worker.%6as');
    expect(res.status).toBe(307);
    expect(res.headers.get('Location')).toBe('/duckdb/1.32.0/duckdb-browser-eh.worker.js');
    expectSecurityHeaders(res);
  });
});

describe('site Worker: cache rules apply to successful responses only', () => {
  // What not_found_handling returns for a missing path. The binding may even carry the
  // _headers rule for the path (immutable for /_astro/*); the Worker must replace it.
  const notFound = (cacheControl?: string) => ({
    ASSETS: {
      async fetch() {
        return new Response('<!doctype html><title>Page not found · DataOpsKit</title>', {
          status: 404,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
          },
        });
      },
    },
  });

  it.each(['/_astro/missing.abc123.js', '/duckdb/1.32.0/missing.worker.js', '/duckdb/ext/v1.4.3/nope.js', '/no-such-page/'])(
    'a 404 for %s is never stored, never immutable',
    async (path) => {
      for (const env of [notFound(), notFound('public, max-age=31536000, immutable')]) {
        const res = await worker.fetch(get(path), env);
        expect(res.status).toBe(404);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
        expectSecurityHeaders(res);
      }
    },
  );

  it('keeps long caching on a 200 and on a 304 for the same engine path', async () => {
    const path = '/duckdb/1.32.0/duckdb-browser-eh.worker.js';
    const ok = await worker.fetch(get(path), assets(files).env);
    expect(ok.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    const notModified = {
      ASSETS: { fetch: async () => new Response(null, { status: 304, headers: { ETag: '"x"' } }) },
    };
    const res = await worker.fetch(get(path, { headers: { 'If-None-Match': '"x"' } }), notModified);
    expect(res.status).toBe(304);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('marks a 5xx from the assets binding no-store too', async () => {
    const failing = { ASSETS: { fetch: async () => new Response('oops', { status: 503 }) } };
    const res = await worker.fetch(get('/_astro/app.abc123.js'), failing);
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('Permissions-Policy and Trusted Types', () => {
  it('denies features the site never uses, with an empty allowlist each', () => {
    const policy = SECURITY_HEADERS['Permissions-Policy'] ?? '';
    for (const feature of ['camera', 'microphone', 'geolocation', 'usb', 'serial', 'hid', 'bluetooth', 'payment', 'midi', 'display-capture']) {
      expect(policy.split(', ')).toContain(`${feature}=()`);
    }
    expect(policy.split(', ')).toHaveLength(DENIED_FEATURES.length);
    expect(new Set(DENIED_FEATURES).size).toBe(DENIED_FEATURES.length);
  });

  it('leaves clipboard and fullscreen alone, and lists no feature Chrome no longer knows', () => {
    const policy = SECURITY_HEADERS['Permissions-Policy'] ?? '';
    for (const kept of ['clipboard-write', 'clipboard-read', 'fullscreen', 'web-share']) expect(policy).not.toContain(kept);
    // An unknown feature name logs a console error on every page in Chrome.
    for (const retired of ['interest-cohort', 'browsing-topics']) expect(policy).not.toContain(retired);
    // The static files' headers say the same as the Worker's.
    expect(headersFileText()).toContain(`  Permissions-Policy: ${policy}\n`);
  });

  it('enforces Trusted Types with the one script-URL policy, and reports nothing off the page', () => {
    const directives = CSP.split('; ');
    expect(directives).toContain("require-trusted-types-for 'script'");
    expect(directives).toContain('trusted-types dataopskit-script-url');
    expect(directives.filter((d) => d.startsWith('trusted-types'))).toEqual(['trusted-types dataopskit-script-url']);
    // The helper that creates the policy uses the same name, and duplicates stay disallowed.
    expect(TRUSTED_TYPES_POLICY).toBe(SCRIPT_URL_POLICY_NAME);
    expect(CSP).not.toContain("'allow-duplicates'");
    expect(CSP).not.toMatch(/report-(uri|to)/);
    // Enforced, not report-only (#115): no report-only header in the Worker or in _headers.
    expect(Object.keys(SECURITY_HEADERS)).not.toContain('Content-Security-Policy-Report-Only');
    expect(headersFileText()).not.toContain('Report-Only');
    expect(headersFileText()).toContain(`  Content-Security-Policy: ${CSP}\n`);
  });
});

const wranglerConfig = () =>
  JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')) as {
    workers_dev?: boolean;
    preview_urls?: boolean;
    routes?: Array<{ pattern: string; custom_domain?: boolean }>;
    assets: { run_worker_first: unknown; not_found_handling?: string };
  };

describe('one source for the headers (Q-009 design rule 7)', () => {
  it('sends HSTS for a year with subdomains and without preload (owner decides preload)', () => {
    expect(SECURITY_HEADERS['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains');
    expect(headersFileText()).toContain('  Strict-Transport-Security: max-age=31536000; includeSubDomains\n');
    expect(headersFileText()).not.toContain('preload');
  });

  it('writes every header to _headers for all paths, plus the asset cache rules', () => {
    const text = headersFileText();
    const lines = text.trimEnd().split('\n');
    expect(lines[1]).toBe('/*');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(lines).toContain(`  ${name}: ${value}`);
    expect(text).toContain('/_astro/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable');
    expect(text).toContain('/sw.js\n  ! Cache-Control\n  Cache-Control: public, max-age=0, must-revalidate');
    expect(text).not.toContain('unsafe-inline');
    expect(lines.every((l) => l.length <= 2000)).toBe(true);
  });

  it('keeps the offline service worker\'s list of security headers equal to these', () => {
    // public/sw.js reuses an unchanged file from the earlier offline copy only while these headers
    // match the live site's, so the list there has to name every one of them.
    const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    const list = sw.match(/const SECURITY_HEADER_NAMES = (\[[^\]]*\]);/)?.[1];
    expect(list).toBeDefined();
    const names = JSON.parse((list ?? '[]').replaceAll("'", '"')) as string[];
    expect([...names].sort()).toEqual(Object.keys(SECURITY_HEADERS).map((name) => name.toLowerCase()).sort());
  });

  it('keeps wrangler.jsonc run_worker_first equal to the Worker-first patterns', () => {
    const config = wranglerConfig();
    expect(config.assets.run_worker_first).toEqual(WORKER_FIRST_PATTERNS);
    expect(WORKER_FIRST_PATTERNS).toEqual(['/duckdb/*']);
  });

  it('serves only at the dataopskit.com Custom Domain; the Worker answers unknown paths', () => {
    const config = wranglerConfig();
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.routes).toEqual([{ pattern: 'dataopskit.com', custom_domain: true }]);
    expect(config.assets.not_found_handling).toBe('none');
  });

  it('caches hashed assets forever, versioned engine files forever, and revalidates the rest', () => {
    expect(cacheControlFor('/_astro/app.abc123.js')).toBe('public, max-age=31536000, immutable');
    expect(cacheControlFor('/duckdb/1.32.0/duckdb-eh.wasm')).toBe('public, max-age=31536000, immutable');
    expect(cacheControlFor('/sw.js')).toBe('public, max-age=0, must-revalidate');
    expect(cacheControlFor('/tools/jwt-inspector/')).toBeUndefined();
  });

  it('caches the unhashed icons and web app manifest for a day', () => {
    for (const path of ['/favicon.svg', '/favicon.ico', '/manifest.webmanifest', '/icons/icon-192.png']) {
      expect(cacheControlFor(path), path).toBe('public, max-age=86400');
    }
    expect(headersFileText()).toContain('/icons/*\n  ! Cache-Control\n  Cache-Control: public, max-age=86400');
    expect(cacheControlFor('/favicon.svg.bak')).toBeUndefined();
  });
});
