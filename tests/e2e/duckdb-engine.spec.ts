/**
 * Browser DuckDB engine (issue #15, part 1): delivery, lockdown, readers, exact values,
 * cancel/time limit, offline, and the network check.
 *
 * The engine is exercised through a test-only harness (tests/e2e/harness/engine-harness.ts),
 * bundled here with esbuild and served only by a Playwright route at HARNESS_PATH. It is
 * injected into the real home page, so it runs under the site's real CSP. No page in the
 * site build uses the engine yet.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { expect, test, type APIResponse, type BrowserContext, type Page } from '@playwright/test';
import { startOfflineCopy } from './harness/offline.ts';
import { classifyRequests, type RecordedRequest } from '../../packages/core/src/netcheck.ts';
import { DUCKDB_PINS, DUCKDB_WORKER_PATH, engineAssetPaths, extensionPath } from '../../packages/engines/src/duckdb/pins.ts';
import { SECURITY_HEADERS } from '../../apps/site/worker/security-headers.js';

const HARNESS_PATH = '/__e2e__/engine-harness.js';
const TAMPERED_REPO = '/__e2e__/ext-tampered';
const FIXTURES = new URL('../../packages/tools/DAT-03/fixtures/', import.meta.url);
const LONG_QUERY = 'SELECT sum(a.range * b.range) FROM range(1000000) a, range(1000000) b';

interface OfflineManifest {
  version: string;
  assets: Array<{ url: string; decodedBytes: number; transferBytes: number; sha256: string }>;
}

type Outcome<T = unknown> =
  | { ok: true; value: T; ms: number }
  | { ok: false; code: string; message: string; ms: number };

interface QueryValue {
  columns: Array<{ name: string; type: string }>;
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Every pinned engine path and the SHA-256 of its decoded bytes. */
const PINNED = new Map<string, string>([
  ...DUCKDB_PINS.files.map((f) => [f.path, f.sha256] as const),
  ...DUCKDB_PINS.extensions.pinned.map((e) => [extensionPath(e.name), e.sha256] as const),
]);

let harnessJs: string | undefined;
async function harnessBundle(): Promise<string> {
  if (!harnessJs) {
    const result = await build({
      entryPoints: [fileURLToPath(new URL('./harness/engine-harness.ts', import.meta.url))],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      logLevel: 'warning',
      // `?worker&url` is Vite's. The harness runs the pinned worker directly; the site's own worker
      // entry (boot.worker.ts) is covered on real pages, in engine-progress.spec.ts (#129).
      plugins: [
        {
          name: 'worker-url',
          setup(b) {
            b.onResolve({ filter: /boot\.worker\.ts\?worker&url$/ }, () => ({ path: 'boot-worker-url', namespace: 'worker-url' }));
            b.onLoad({ filter: /.*/, namespace: 'worker-url' }, () => ({ contents: `export default ${JSON.stringify(DUCKDB_WORKER_PATH)};` }));
          },
        },
      ],
    });
    harnessJs = result.outputFiles[0]!.text;
  }
  return harnessJs;
}

async function routeHarness(context: BrowserContext): Promise<void> {
  const body = await harnessBundle();
  await context.route(`**${HARNESS_PATH}`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', headers: { ...SECURITY_HEADERS }, body }),
  );
}

async function openHarness(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'networkidle' });
  // A dynamic import, not addScriptTag: that sets script.src, a Trusted Types sink, and the
  // site's one policy (#115) rightly refuses this test-only path.
  await page.evaluate((path) => import(new URL(path, location.href).href), HARNESS_PATH);
  await page.waitForFunction(() => Boolean((window as unknown as { __dok?: unknown }).__dok));
}

/** Calls window.__dok[method](...args) in the page. */
function dok<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([m, a]) => {
      const api = (window as unknown as { __dok: Record<string, (...x: unknown[]) => unknown> }).__dok;
      return api[m as string]!(...(a as unknown[])) as Promise<T>;
    },
    [method, args] as const,
  ) as Promise<T>;
}

const query = (page: Page, sql: string, opts: Record<string, unknown> = {}) =>
  dok<Outcome<QueryValue>>(page, 'query', sql, opts);

async function rowsOf(page: Page, sql: string, opts: Record<string, unknown> = {}): Promise<QueryValue> {
  const res = await query(page, sql, opts);
  if (!res.ok) throw new Error(`${sql} → ${res.code}: ${res.message}`);
  return res.value;
}

function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES)).toString('base64');
}

async function register(page: Page, name: string, asFile = false): Promise<string> {
  const res = await dok<Outcome<{ path: string }>>(page, 'register', name, fixture(name), asFile);
  if (!res.ok) throw new Error(`register ${name} → ${res.code}: ${res.message}`);
  return res.value.path;
}

function recordRequests(context: BrowserContext) {
  const requests: RecordedRequest[] = [];
  const state = { afterInput: false };
  context.on('request', (req) => {
    requests.push({
      url: req.url(),
      method: req.method(),
      type: req.resourceType(),
      hasBody: Boolean(req.postDataBuffer()),
      afterInput: state.afterInput,
    });
  });
  return { requests, state };
}

function decodedBody(body: Buffer, encoding: string | undefined, expectedSha: string): Buffer {
  // Playwright normally decodes; decode here too if it handed back the raw encoded bytes.
  if (sha256(body) === expectedSha) return body;
  if (encoding === 'br') return brotliDecompressSync(body);
  if (encoding === 'gzip') return gunzipSync(body);
  return body;
}

function expectSecurityHeaders(res: APIResponse, path: string): void {
  const headers = res.headers();
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers[name.toLowerCase()], `${name} on ${path}`).toBe(value);
  }
}

test.describe('DuckDB engine delivery (D-024, D-025, Q-009 design rule 7)', () => {
  test('engine files are pinned, pre-compressed and listed once in the offline manifest', async ({ request }) => {
    const manifest = (await (await request.get('/offline-manifest.json')).json()) as OfflineManifest;
    const urls = manifest.assets.map((a) => a.url);
    expect(urls.filter((u) => u.startsWith('/duckdb/')).sort()).toEqual([...engineAssetPaths()].sort());
    expect(urls.filter((u) => /\.(br|gz)$/.test(u) || u.includes('_headers'))).toEqual([]);
    const wasm = manifest.assets.find((a) => a.url === '/duckdb/1.32.0/duckdb-eh.wasm')!;
    expect(wasm.decodedBytes).toBe(34_242_586);
    expect(wasm.transferBytes).toBeLessThan(6 * 1024 * 1024);
    // The service worker checks each saved file against its decoded SHA-256 (public/sw.js).
    expect(manifest.assets.filter((a) => !/^[0-9a-f]{64}$/.test(a.sha256))).toEqual([]);
    for (const [path, expectedSha] of PINNED) {
      expect(manifest.assets.find((a) => a.url === path)?.sha256, path).toBe(expectedSha);
    }

    for (const [path, expectedSha] of PINNED) {
      const encodings = path.endsWith('.wasm') ? ['br', 'gzip'] : [undefined];
      for (const encoding of encodings) {
        const res = await request.get(path, encoding ? { headers: { 'Accept-Encoding': encoding } } : {});
        expect(res.status(), path).toBe(200);
        expectSecurityHeaders(res, path);
        const headers = res.headers();
        if (encoding) {
          expect(headers['content-type']).toBe('application/wasm');
          expect(headers['content-encoding']).toBe(encoding);
          expect(headers['vary']).toBe('Accept-Encoding');
        }
        expect(sha256(decodedBody(await res.body(), encoding, expectedSha)), `${path} (${encoding ?? 'raw'})`).toBe(
          expectedSha,
        );
      }
    }

    const head = await request.head('/duckdb/1.32.0/duckdb-eh.wasm', { headers: { 'Accept-Encoding': 'br' } });
    expect(head.status()).toBe(200);
    expect(head.headers()['content-encoding']).toBe('br');
  });

  test('only verified extensions ship: no test copy, no raw .br/.gz paths', async ({ request }) => {
    for (const path of [
      '/duckdb/ext-tampered/v1.4.3/wasm_eh/json.duckdb_extension.wasm',
      `${TAMPERED_REPO}/v1.4.3/wasm_eh/json.duckdb_extension.wasm`,
      '/duckdb/1.32.0/duckdb-eh.wasm.br',
      '/duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm.gz',
      '/duckdb/ext/v1.4.3/wasm_eh/icu.duckdb_extension.wasm',
      '/duckdb/ext/v1.4.3/wasm_eh/httpfs.duckdb_extension.wasm',
    ]) {
      const res = await request.get(path, { headers: { 'Accept-Encoding': 'br' } });
      expect(res.status(), path).toBe(404);
      expectSecurityHeaders(res, path);
    }
  });

  test('paths served without the Worker get the same headers from _headers', async ({ request }) => {
    const html = await (await request.get('/')).text();
    const astro = [...new Set([...html.matchAll(/(?:src|href)="(\/_astro\/[^"]+)"/g)].map((m) => m[1]!))];
    expect(astro.length).toBeGreaterThan(0);
    const paths = [
      '/',
      '/tools/jwt-inspector/',
      '/tools/snowflake-warehouse-idle-credits/',
      '/sw.js',
      '/offline-manifest.json',
      '/manifest.webmanifest',
      '/favicon.svg',
      '/favicon.ico',
      '/icons/icon-192.png',
      '/sitemap-index.xml',
      '/.well-known/security.txt',
      ...astro,
    ];
    for (const path of paths) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(200);
      expectSecurityHeaders(res, path);
    }
    for (const path of astro) {
      expect((await request.get(path)).headers()['cache-control']).toBe('public, max-age=31536000, immutable');
    }
    for (const path of ['/sw.js', '/offline-manifest.json']) {
      expect((await request.get(path)).headers()['cache-control']).toBe('public, max-age=0, must-revalidate');
    }
    for (const path of ['/favicon.svg', '/favicon.ico', '/manifest.webmanifest', '/icons/icon-192.png']) {
      expect((await request.get(path)).headers()['cache-control'], path).toBe('public, max-age=86400');
    }
    // The parser-blocking boot script is content-hashed under /_astro/, so it is cached like the rest.
    expect(astro.some((path) => /^\/_astro\/header-boot\.[\w-]+\.js$/.test(path))).toBe(true);
    expect(html).not.toContain('src="/header-boot.js"');

    const redirect = await request.get('/tools/jwt-inspector', { maxRedirects: 0 });
    expect(redirect.status()).toBe(307);
    expectSecurityHeaders(redirect, '/tools/jwt-inspector (redirect)');
    for (const path of ['/no-such-page/', '/_headers']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(404);
      expectSecurityHeaders(res, path);
    }
  });
});

test.describe('DuckDB engine in the browser (system Chrome locally)', () => {
  test('a corrupted extension is refused by its signature check', async ({ browser, request }) => {
    const genuine = async (name: string) => {
      const path = extensionPath(name);
      const res = await request.get(path, { headers: { 'Accept-Encoding': 'br' } });
      const bytes = decodedBody(await res.body(), res.headers()['content-encoding'], PINNED.get(path)!);
      expect(sha256(bytes)).toBe(PINNED.get(path));
      return bytes;
    };
    const parquet = await genuine('parquet');
    // Test-only corrupted copy, built in memory here: one flipped byte in the middle.
    const tampered = Buffer.from(await genuine('json'));
    tampered[tampered.length >> 1] = (tampered[tampered.length >> 1] ?? 0) ^ 0xff;

    const context = await browser.newContext();
    await routeHarness(context);
    const served: string[] = [];
    await context.route(`**${TAMPERED_REPO}/**`, (route) => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      served.push(name ?? '');
      const body = name === 'json.duckdb_extension.wasm' ? tampered : name === 'parquet.duckdb_extension.wasm' ? parquet : null;
      return body
        ? route.fulfill({ status: 200, contentType: 'application/wasm', headers: { ...SECURITY_HEADERS }, body })
        : route.fulfill({ status: 404, body: 'not found' });
    });
    const page = await context.newPage();
    await openHarness(page);

    const start = await dok<Outcome>(page, 'start', { extensionRepositoryPath: TAMPERED_REPO });
    expect(start.ok).toBe(false);
    if (!start.ok) {
      expect(start.code).toBe('ENGINE_FAILED');
      expect(start.message).toContain('LOAD json');
      expect(start.message).toMatch(/signature/i);
    }
    expect(served).toEqual(['parquet.duckdb_extension.wasm', 'json.duckdb_extension.wasm']);
    await context.close();
  });

  test('locked engine: blocks escapes, reads CSV/Parquet/JSON exactly, survives cancel and time limit; network check passes', async ({
    browser,
    request,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const origin = new URL(baseURL!).origin;
    const manifest = (await (await request.get('/offline-manifest.json')).json()) as OfflineManifest;
    // Exact allowlist: the built asset manifest, plus the one test-only harness script.
    const allowedPaths = [...manifest.assets.map((a) => a.url), HARNESS_PATH];
    const engineLazyPaths = manifest.assets.map((a) => a.url).filter((u) => u.startsWith('/duckdb/'));
    expect(engineLazyPaths.sort()).toEqual([...engineAssetPaths()].sort());

    const context = await browser.newContext();
    await routeHarness(context);
    const { requests, state } = recordRequests(context);
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        const w = window as unknown as { __csp?: string[] };
        (w.__csp ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    await openHarness(page);

    // 1. Start: nothing is offered before the lock (ready() resolves only after the read-back).
    const start = await dok<Outcome<{ timings: { totalMs: number } }>>(page, 'start');
    expect(start.ok, JSON.stringify(start)).toBe(true);
    const settings = await rowsOf(
      page,
      `SELECT current_setting('lock_configuration')::VARCHAR AS locked,
              current_setting('enable_external_access')::VARCHAR AS external,
              current_setting('allow_unsigned_extensions')::VARCHAR AS unsigned,
              current_setting('allowed_directories')::VARCHAR AS dirs,
              (SELECT string_agg(extension_name, ',' ORDER BY extension_name) FROM duckdb_extensions() WHERE loaded) AS loaded`,
    );
    expect(settings.rows[0]).toEqual({
      locked: 'true',
      external: 'false',
      unsigned: 'false',
      dirs: '[/user/]',
      loaded: 'core_functions,json,parquet',
    });

    // From here on, any request must be a listed lazy engine asset (only after a restart).
    state.afterInput = true;
    const csv = await register(page, 'quoted.csv');
    const zstd = await register(page, 'orders-zstd.parquet', true);
    const snappy = await register(page, 'orders-snappy.parquet');
    const gzip = await register(page, 'orders-gzip.parquet');
    const json = await register(page, 'events.json');
    const ndjson = await register(page, 'events.ndjson', true);
    expect([csv, zstd, snappy, gzip, json, ndjson]).toEqual([
      '/user/f1.csv',
      '/user/f2.parquet',
      '/user/f3.parquet',
      '/user/f4.parquet',
      '/user/f5.json',
      '/user/f6.ndjson',
    ]);

    // 2. The lockdown blocks remote reads, LOAD, ATTACH, SET and COPY TO outside /user/.
    const FILE_ACCESS = /Permission Error: Cannot access file .* file system operations are disabled by configuration/;
    const NO_EXTENSIONS = /Permission Error: Loading external extensions is disabled through configuration/;
    const LOCKED = /Cannot change configuration option .* the configuration has been locked/;
    const blocked: Array<[string, RegExp]> = [
      ["SELECT * FROM read_csv('https://example.com/data.csv')", FILE_ACCESS],
      ["SELECT * FROM read_parquet('https://example.com/data.parquet')", FILE_ACCESS],
      ["SELECT * FROM read_json('https://example.com/data.json')", FILE_ACCESS],
      ["SELECT * FROM 'https://example.com/data.csv'", FILE_ACCESS],
      ["SELECT * FROM read_csv('/etc/passwd')", FILE_ACCESS],
      ["SELECT * FROM read_csv('quoted.csv')", FILE_ACCESS],
      ['LOAD httpfs', NO_EXTENSIONS],
      ['LOAD icu', NO_EXTENSIONS],
      ["LOAD '/user/f1.csv'", NO_EXTENSIONS],
      ["ATTACH 'https://example.com/remote.duckdb' AS remote", FILE_ACCESS],
      ["ATTACH '/tmp/local.duckdb' AS local", FILE_ACCESS],
      ['SET enable_external_access = true', LOCKED],
      ["SET allowed_directories = ['/']", LOCKED],
      ["SET custom_extension_repository = 'https://example.com'", LOCKED],
      ['SET allow_unsigned_extensions = true', LOCKED],
      ['SET autoload_known_extensions = true', LOCKED],
      ['SET autoinstall_known_extensions = true', LOCKED],
      ["SET memory_limit = '4GB'", LOCKED],
      ['SET lock_configuration = false', LOCKED],
      ['RESET lock_configuration', LOCKED],
      ["COPY (SELECT 1) TO 'out.csv'", FILE_ACCESS],
      ["COPY (SELECT 1) TO '/tmp/out.csv'", FILE_ACCESS],
      ["COPY (SELECT 1) TO '/user/../out.csv'", FILE_ACCESS],
      ["COPY (SELECT 1) TO 'https://example.com/out.csv'", FILE_ACCESS],
    ];
    for (const [sql, reason] of blocked) {
      const res = await query(page, sql);
      expect(res.ok, `${sql} must be blocked`).toBe(false);
      if (!res.ok) {
        expect(res.code, sql).toBe('QUERY_FAILED');
        expect(res.message, sql).toMatch(reason);
      }
    }
    // Known DuckDB gap (#145): /user/./../ passes the allowed_directories check. In the browser it
    // reaches only the in-memory file system, which holds nothing outside /user/, so it finds
    // nothing; on the Node engine it would list the host's root. SQL-04 refuses these readers
    // before they run (tests/e2e/sql-04.spec.ts), so this pins the engine's own behaviour.
    for (const sql of ["SELECT file FROM glob('/user/./../*')", "SELECT * FROM read_text('/user/./../etc/hosts')"]) {
      const res = await query(page, sql);
      expect(res.ok ? res.value.rows : res.message, sql).toEqual([]);
    }
    expect((await rowsOf(page, "SELECT count(*)::INTEGER AS n FROM glob('/user/*')")).rows).toEqual([{ n: 6 }]);
    // Known and documented (Q-013 rule 4): writes under /user/ stay in the engine's memory.
    // SQL-04 must refuse them itself.
    const inMemoryCopy = await query(page, "COPY (SELECT 1 AS x) TO '/user/out.csv'");
    expect(inMemoryCopy.ok).toBe(true);
    expect((await rowsOf(page, "SELECT current_setting('lock_configuration')::VARCHAR AS l")).rows).toEqual([{ l: 'true' }]);

    // 3. Readers after the lock: Parquet (three codecs), CSV, JSON array and NDJSON.
    const dat03 = JSON.parse(
      readFileSync(new URL('../../packages/tools/DAT-03/expected/orders-zstd.parquet.json', import.meta.url), 'utf8'),
    ) as { output: { schema: Array<[string, string]>; sample: unknown[][] } };
    const names = dat03.output.schema.map(([name]) => name);
    for (const [path, codec] of [
      [zstd, 'ZSTD'],
      [snappy, 'SNAPPY'],
      [gzip, 'GZIP'],
    ] as const) {
      const parquet = await rowsOf(page, `SELECT * FROM read_parquet('${path}')`);
      expect(parquet.columns).toEqual([
        { name: 'id', type: 'BIGINT' },
        { name: 'amount', type: 'DECIMAL(10,2)' },
        { name: 'day', type: 'DATE' },
        { name: 'local_time', type: 'TIMESTAMP' },
        { name: 'instant', type: 'TIMESTAMP WITH TIME ZONE' },
        { name: 'items', type: 'VARCHAR[]' },
        { name: 'detail', type: 'STRUCT(tag VARCHAR)' },
      ]);
      // Same values as DAT-03's oracle sample, row by row and column by column.
      expect(parquet.rows).toEqual(
        dat03.output.sample.map((row) => Object.fromEntries(row.map((v, i) => [names[i], v]))),
      );
      const meta = await rowsOf(
        page,
        `SELECT count(DISTINCT row_group_id) AS groups, list(DISTINCT compression) AS codecs FROM parquet_metadata('${path}')`,
      );
      expect(meta.rows[0]).toEqual({ groups: '3', codecs: [codec] });
    }

    const quoted = await rowsOf(
      page,
      `SELECT * FROM read_csv('${csv}', delim = ',', quote = '"', header = true, allow_quoted_nulls = false, all_varchar = true)`,
    );
    expect(quoted.columns.map((c) => c.name)).toEqual(['id', 'étiquette', 'select']);
    expect(quoted.rows.map((r) => Object.values(r))).toEqual([
      ['001', 'a\n"b"', '4'],
      ['002', '', '2'],
      ['003', null, '0'],
      ['004', 'NULL', '2'],
      ['005', 'NA', '2'],
    ]);

    for (const [path, format] of [
      [json, 'array'],
      [ndjson, 'newline_delimited'],
    ] as const) {
      const events = await rowsOf(page, `SELECT * FROM read_json('${path}', format = '${format}')`);
      expect(events.columns).toEqual([
        { name: 'id', type: 'BIGINT' },
        { name: 'meta', type: 'STRUCT(tag VARCHAR)' },
        { name: 'extra', type: 'VARCHAR' },
      ]);
      expect(events.rows).toEqual([
        { id: '1', meta: { tag: 'a' }, extra: null },
        { id: '2', meta: null, extra: 'x' },
      ]);
    }

    // 4. Exact values: never through a JS number.
    const exact = await rowsOf(
      page,
      `SELECT 9007199254740993::BIGINT AS big, 12.50::DECIMAL(10,2) AS amount,
              sum(id) AS total, max(amount) AS top FROM read_parquet('${zstd}')`,
    );
    expect(exact.rows).toEqual([{ big: '9007199254740993', amount: '12.50', total: '9007199254740993', top: '12.50' }]);
    const capped = await rowsOf(page, 'SELECT range AS i FROM range(100000)', { maxRows: 5 });
    expect(capped).toMatchObject({ rowCount: 5, truncated: true, rows: [{ i: '0' }, { i: '1' }, { i: '2' }, { i: '3' }, { i: '4' }] });

    // 5. Cancel: enforced from outside the worker. A new worker boots, locks, and gets the files back.
    const cancelled = query(page, LONG_QUERY, { abortId: 'long' });
    await page.waitForTimeout(400);
    await dok(page, 'abort', 'long');
    const cancelResult = await cancelled;
    expect(cancelResult).toMatchObject({ ok: false, code: 'CANCELLED' });
    expect(cancelResult.ms).toBeLessThan(5_000);
    const afterCancel = await rowsOf(page, `SELECT count(*) AS n, sum(id) AS total FROM read_parquet('${zstd}')`);
    expect(afterCancel.rows).toEqual([{ n: '3', total: '9007199254740993' }]);
    expect(await dok(page, 'status')).toMatchObject({ state: 'ready', generation: 2 });
    // The new worker went through the full lockdown before the files came back.
    for (const [sql, reason] of [
      ['SET enable_external_access = true', LOCKED],
      ["SELECT * FROM read_csv('https://example.com/data.csv')", FILE_ACCESS],
      ['LOAD icu', NO_EXTENSIONS],
    ] as const) {
      const res = await query(page, sql);
      expect(res.ok, `${sql} after restart`).toBe(false);
      if (!res.ok) expect(res.message).toMatch(reason);
    }
    expect((await rowsOf(page, "SELECT current_setting('lock_configuration')::VARCHAR AS l")).rows).toEqual([{ l: 'true' }]);

    // 6. Time limit: same mechanism.
    const timedOut = await query(page, LONG_QUERY, { timeoutMs: 800 });
    expect(timedOut).toMatchObject({ ok: false, code: 'TIMEOUT' });
    expect(timedOut.ms).toBeLessThan(5_000);
    const afterTimeout = await rowsOf(page, `SELECT count(*) AS n FROM read_json('${json}')`);
    expect(afterTimeout.rows).toEqual([{ n: '2' }]);
    expect(await dok(page, 'status')).toMatchObject({ state: 'ready', generation: 3 });

    await dok(page, 'closeAll');

    // 7. Network check: exact allowlist, nothing cross-origin, nothing from input.
    const violations = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
    const audit = classifyRequests({
      origin,
      requests,
      allowedPaths,
      allowedLazyAssetPaths: engineLazyPaths,
      disallowQueryStrings: true,
      inputTokens: ['example.com', 'quoted.csv', 'orders-zstd', 'étiquette', '9007199254740993'],
    });
    expect(audit.crossOrigin, 'cross-origin requests').toEqual([]);
    expect(audit.unexpectedCrossOrigin).toEqual([]);
    expect(audit.nonGetRequests).toEqual([]);
    expect(audit.withBody).toEqual([]);
    expect(audit.unlistedPaths).toEqual([]);
    expect(audit.unexpectedQueryStrings).toEqual([]);
    expect(audit.inputDerivedUrls).toEqual([]);
    expect(audit.unexpectedAfterInput).toEqual([]);
    expect(audit.passed).toBe(true);
    // The restarts re-requested the engine files: proof the lazy list was exercised.
    expect(requests.filter((r) => r.afterInput && r.url.endsWith('/duckdb-eh.wasm')).length).toBeGreaterThanOrEqual(1);
    expect(violations).toEqual([]);
    expect(consoleErrors).toEqual([]);
    await context.close();
  });
});

test.describe('Offline: "Ready" waits for the engine files', () => {
  test('a failed engine download blocks Ready; then Ready caches the pinned engine, which starts offline', async ({
    browser,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', "Playwright's context.route sees service worker requests only in Chromium.");
    test.setTimeout(120_000);
    const context = await browser.newContext();
    await routeHarness(context);
    const page = await context.newPage();
    // Load the harness before the service worker exists, so it comes from the route.
    await openHarness(page);

    // A missing engine file must keep the control from saying Ready.
    const failJson = (route: import('@playwright/test').Route) => route.fulfill({ status: 503, body: 'unavailable' });
    await context.route('**/duckdb/ext/**/json.duckdb_extension.wasm', failJson);
    await startOfflineCopy(page);
    await expect(page.locator('.offline-error[role="alert"]')).toContainText('json.duckdb_extension.wasm', {
      timeout: 60_000,
    });
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveCount(0);
    await context.unroute('**/duckdb/ext/**/json.duckdb_extension.wasm', failJson);

    await startOfflineCopy(page);
    await expect(page.locator('.offline-badge[data-state="ready"]')).toHaveText('Ready', { timeout: 60_000 });
    const meta = await page.locator('.offline-meta').textContent();
    expect(meta).toMatch(/^\d+\.\d MB download · \d+\.\d MB on disk$/);

    // Every engine file is in the active offline release, decoded, matching its pin.
    const cached = await page.evaluate(async (paths) => {
      const metaCache = await caches.open('dataopskit-active-meta');
      const active = (await (await metaCache.match('/__active_release__'))!.json()) as { cacheName: string };
      const cache = await caches.open(active.cacheName);
      const out: Record<string, { sha: string; encoding: string | null; type: string | null }> = {};
      for (const path of paths) {
        const res = await cache.match(path);
        if (!res) continue;
        const digest = await crypto.subtle.digest('SHA-256', await res.arrayBuffer());
        out[path] = {
          sha: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''),
          encoding: res.headers.get('content-encoding'),
          type: res.headers.get('content-type'),
        };
      }
      return out;
    }, engineAssetPaths());
    for (const [path, sha] of PINNED) {
      expect(cached[path], path).toMatchObject({ sha, encoding: null });
    }
    expect(cached['/duckdb/1.32.0/duckdb-eh.wasm']?.type).toBe('application/wasm');

    // Disconnect, then start the engine for the first time: everything comes from the cache.
    await context.setOffline(true);
    const start = await dok<Outcome>(page, 'start');
    expect(start.ok, JSON.stringify(start)).toBe(true);
    const path = await register(page, 'mixed.csv');
    const result = await rowsOf(page, `SELECT * FROM read_csv('${path}', delim = ';', header = true, all_varchar = true)`);
    expect(result.rows).toEqual([
      { code: '1', qty: '2' },
      { code: 'x', qty: '4' },
    ]);
    const parquetPath = await register(page, 'orders-snappy.parquet');
    expect((await rowsOf(page, `SELECT max(amount) AS top FROM read_parquet('${parquetPath}')`)).rows).toEqual([
      { top: '12.50' },
    ]);
    await dok(page, 'closeAll');
    await context.close();
  });
});
