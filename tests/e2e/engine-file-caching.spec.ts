import { expect, test } from '@playwright/test';
import { SECURITY_HEADERS } from '../../apps/site/worker/security-headers.js';

// The Worker with Wrangler's copy of Cloudflare's file store. The unit tests in
// apps/site/worker/worker.test.ts cover each case with a stand-in. Wrangler, like Cloudflare, gives
// the Worker "Accept-Encoding: br, gzip" whatever the client sent, so only they can cover that.
const EXTENSION = '/duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm';
const ENGINE = '/duckdb/1.32.0/duckdb-eh.wasm';

test('an unchanged engine file is answered with a 304 and the same headers', async ({ request }) => {
  for (const [path, cache] of [[EXTENSION, 'public, max-age=86400'], [ENGINE, 'public, max-age=31536000, immutable']] as const) {
    const first = await request.head(path);
    expect(first.status()).toBe(200);
    const etag = first.headers()['etag'] ?? '';
    expect(etag).toMatch(/^"[^"]+-br"$/);

    for (const method of ['GET', 'HEAD']) {
      const again = await request.fetch(path, { method, headers: { 'If-None-Match': etag } });
      expect(again.status(), `${method} ${path}`).toBe(304);
      expect((await again.body()).length).toBe(0);
      const headers = again.headers();
      expect(headers['etag']).toBe(etag);
      expect(headers['vary']).toBe('Accept-Encoding');
      expect(headers['cache-control']).toBe(cache);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(headers[name.toLowerCase()]).toBe(value);
    }

    const other = await request.head(path, { headers: { 'If-None-Match': '"other"' } });
    expect(other.status()).toBe(200);
  }
});

test('a percent-encoded path does not lead to the compressed files', async ({ request }) => {
  for (const [path, status] of [
    [`${EXTENSION}.%62r`, 404],
    [`${EXTENSION}%2Egz`, 404],
    [`${ENGINE}.b%72`, 404],
    [`${EXTENSION}.%2562r`, 404],
    [EXTENSION.replace('.wasm', '.%77asm'), 404],
    [`${EXTENSION}.%ZZr`, 400],
  ] as const) {
    const res = await request.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(status);
    const headers = res.headers();
    expect(headers['location'], path).toBeUndefined();
    expect(headers['cache-control'], path).toBe('no-store');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(headers[name.toLowerCase()], path).toBe(value);
  }
});
