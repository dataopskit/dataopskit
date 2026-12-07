import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_URL_POLICY_NAME, checkScriptUrl } from './trusted-types.ts';

const ORIGIN = 'https://dataopskit.com';
const POLICY_KEY = Symbol.for('dataopskit.trusted-types.script-url-policy');

describe('checkScriptUrl', () => {
  it('allows the site’s own built scripts, as absolute same-origin URLs', () => {
    expect(checkScriptUrl('/_astro/worker.Bx9c2.js', ORIGIN)).toBe(`${ORIGIN}/_astro/worker.Bx9c2.js`);
    expect(checkScriptUrl('/duckdb/1.32.0/duckdb-browser-eh.worker.js', ORIGIN)).toBe(
      `${ORIGIN}/duckdb/1.32.0/duckdb-browser-eh.worker.js`,
    );
    expect(checkScriptUrl('/sw.js', ORIGIN)).toBe(`${ORIGIN}/sw.js`);
    expect(checkScriptUrl(`${ORIGIN}/_astro/scan.worker-abc.js`, ORIGIN)).toBe(`${ORIGIN}/_astro/scan.worker-abc.js`);
  });

  it('rejects other origins, including look-alike hosts, other schemes and other ports', () => {
    for (const url of [
      'https://evil.test/_astro/x.js',
      'https://dataopskit.com.evil.test/_astro/x.js',
      'http://dataopskit.com/_astro/x.js',
      'https://dataopskit.com:8443/_astro/x.js',
      '//evil.test/_astro/x.js',
      'data:text/javascript,postMessage(1)',
      'blob:https://dataopskit.com/0b1c',
      'javascript:alert(1)',
    ]) {
      expect(() => checkScriptUrl(url, ORIGIN), url).toThrow(TypeError);
    }
  });

  it('rejects other same-origin paths, traversal and look-alike prefixes', () => {
    for (const url of [
      '/',
      '/evil.js',
      '/_astro',
      '/_astro/',
      '/duckdb/',
      '/_astrox/x.js',
      '/duckdbx/x.js',
      '/sw.js/',
      '/sw.jsx',
      '/tools/sw.js',
      '/_astro/../evil.js',
      '/_astro/%2e%2e/evil.js',
      '/_astro/..%2Fevil.js',
      '/_astro/x%2Ejs',
      '/_astro\\..\\evil.js',
    ]) {
      expect(() => checkScriptUrl(url, ORIGIN), url).toThrow(TypeError);
    }
  });

  it('rejects a query or a hash, which a built script never has', () => {
    expect(() => checkScriptUrl('/sw.js?v=1', ORIGIN)).toThrow(TypeError);
    expect(() => checkScriptUrl('/_astro/x.js#a', ORIGIN)).toThrow(TypeError);
  });

  it('in Vite dev, allows any same-origin URL and still rejects other origins', () => {
    expect(checkScriptUrl('/packages/tools/DAT-02/worker.ts?worker_file&type=module', ORIGIN, { dev: true })).toBe(
      `${ORIGIN}/packages/tools/DAT-02/worker.ts?worker_file&type=module`,
    );
    expect(() => checkScriptUrl('https://evil.test/x.js', ORIGIN, { dev: true })).toThrow(TypeError);
  });
});

type Rules = { createScriptURL(input: string): string };

/** A stand-in for window.trustedTypes that, like the browser, refuses a second policy of a name. */
function fakeTrustedTypes() {
  const names: string[] = [];
  return {
    names,
    createPolicy: vi.fn((name: string, rules: Rules) => {
      if (names.includes(name)) throw new TypeError(`Policy "${name}" disallowed (duplicate).`);
      names.push(name);
      return { createScriptURL: (input: string) => ({ trusted: rules.createScriptURL(input) }) };
    }),
  };
}

async function freshModule() {
  vi.resetModules();
  return import('./trusted-types.ts');
}

describe('trustedScriptURL', () => {
  const holder = globalThis as unknown as Record<string | symbol, unknown>;

  beforeEach(() => {
    vi.stubGlobal('location', { origin: ORIGIN });
    vi.stubEnv('DEV', false);
    delete holder[POLICY_KEY];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete holder[POLICY_KEY];
  });

  it('returns a TrustedScriptURL from the dataopskit-script-url policy', async () => {
    const tt = fakeTrustedTypes();
    vi.stubGlobal('trustedTypes', tt);
    const { trustedScriptURL } = await freshModule();
    expect(trustedScriptURL('/_astro/w.js')).toEqual({ trusted: `${ORIGIN}/_astro/w.js` });
    expect(tt.names).toEqual([SCRIPT_URL_POLICY_NAME]);
  });

  it('throws for a URL the policy rejects', async () => {
    vi.stubGlobal('trustedTypes', fakeTrustedTypes());
    const { trustedScriptURL } = await freshModule();
    expect(() => trustedScriptURL('https://evil.test/_astro/w.js')).toThrow(TypeError);
    expect(() => trustedScriptURL(new URL('/evil.js', ORIGIN))).toThrow(TypeError);
  });

  it('creates the policy once per realm, even when the module is loaded twice', async () => {
    const tt = fakeTrustedTypes();
    vi.stubGlobal('trustedTypes', tt);
    const first = await freshModule();
    first.trustedScriptURL('/_astro/a.js');
    first.trustedScriptURL('/_astro/b.js');
    // A second copy of the module (say, a duplicated chunk) reuses the realm's policy.
    const second = await freshModule();
    expect(second).not.toBe(first);
    expect(second.trustedScriptURL('/duckdb/1.32.0/w.js')).toEqual({ trusted: `${ORIGIN}/duckdb/1.32.0/w.js` });
    expect(tt.createPolicy).toHaveBeenCalledTimes(1);
  });

  it('falls back to the checked URL string where Trusted Types is missing', async () => {
    vi.stubGlobal('trustedTypes', undefined);
    const { trustedScriptURL } = await freshModule();
    expect(trustedScriptURL('/sw.js')).toBe(`${ORIGIN}/sw.js`);
    expect(() => trustedScriptURL('/evil.js')).toThrow(TypeError);
  });

  it('refuses when the page has no origin', async () => {
    vi.stubGlobal('location', { origin: 'null' });
    vi.stubGlobal('trustedTypes', undefined);
    const { trustedScriptURL } = await freshModule();
    expect(() => trustedScriptURL('/sw.js')).toThrow(TypeError);
  });
});
