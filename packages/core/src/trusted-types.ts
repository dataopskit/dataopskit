/**
 * Trusted Types for script URLs (issue #115).
 *
 * The site's CSP has `require-trusted-types-for 'script'; trusted-types dataopskit-script-url`.
 * With that, a script-URL sink (`new Worker(url)`, `navigator.serviceWorker.register(url)`,
 * `importScripts(url)`) throws for a plain string, and the only policy a page may create is the
 * one below. It accepts same-origin URLs for the site's own built scripts, and nothing else:
 *
 * - `/_astro/…`: Vite's hashed chunks and workers;
 * - `/duckdb/…`: the pinned DuckDB-WASM engine files;
 * - `/sw.js`: the offline service worker.
 *
 * In a browser without `trustedTypes` the same check runs and the sink gets the checked URL as a
 * plain string, so a disallowed URL fails the same way everywhere.
 *
 * Route every script-URL sink through `trustedWorker` or `registerTrustedServiceWorker` (or
 * `trustedScriptURL` for a sink these don't cover). Import this module from
 * `@dataopskit/core/trusted-types`, not the package root, so small pages don't pull in zod.
 */

export const SCRIPT_URL_POLICY_NAME = 'dataopskit-script-url';

const ALLOWED_PREFIXES = ['/_astro/', '/duckdb/'] as const;
const ALLOWED_EXACT = ['/sw.js'] as const;

/** Opaque: a browser TrustedScriptURL, or the checked URL string where Trusted Types is missing. */
export interface ScriptURL {
  readonly __dataopskitScriptUrl: never;
}

interface TrustedTypePolicyLike {
  createScriptURL(input: string): unknown;
}

interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL(input: string): string }): TrustedTypePolicyLike;
}

/**
 * Checks a script URL against the allowlist and returns its absolute href.
 * Throws a TypeError for anything else: another origin, another path, a query or a hash, or a
 * percent-escape (so an encoded `..` or `/` can't reach a different file than the one checked).
 * `dev` (Vite's dev server only) allows any same-origin URL: there workers and chunks are served
 * from source paths with queries, and the dev server sends no CSP.
 */
export function checkScriptUrl(input: string, origin: string, options: { dev?: boolean } = {}): string {
  let url: URL;
  try {
    url = new URL(input, origin);
  } catch {
    throw new TypeError(`Blocked script URL (not a URL): ${input}`);
  }
  if (url.origin !== origin) throw new TypeError(`Blocked script URL (not this site): ${url.href}`);
  if (options.dev) return url.href;
  const path = url.pathname;
  const allowed =
    ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix) && path.length > prefix.length) ||
    (ALLOWED_EXACT as readonly string[]).includes(path);
  if (!allowed || url.search || url.hash || path.includes('%') || input.includes('\\')) {
    throw new TypeError(`Blocked script URL (not an allowed path): ${url.href}`);
  }
  return url.href;
}

function currentOrigin(): string {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  if (!origin || origin === 'null') throw new TypeError('Blocked script URL: this page has no origin.');
  return origin;
}

function isDev(): boolean {
  // Vite replaces import.meta.env at build time (DEV is false in `astro build`). Elsewhere (Node,
  // esbuild bundles) it is undefined, which counts as not dev.
  return import.meta.env?.DEV === true;
}

function check(input: string): string {
  return checkScriptUrl(input, currentOrigin(), { dev: isDev() });
}

// One policy per realm (window or worker). Cached on globalThis under a registry symbol, not in a
// module variable: if this module is ever bundled into two chunks, both find the same policy, as
// createPolicy throws for a second policy of the same name (no 'allow-duplicates' in the CSP).
const POLICY_KEY = Symbol.for('dataopskit.trusted-types.script-url-policy');

type PolicyHolder = { [POLICY_KEY]?: TrustedTypePolicyLike | null; trustedTypes?: TrustedTypesLike };

function policy(): TrustedTypePolicyLike | null {
  const holder = globalThis as unknown as PolicyHolder;
  const cached = holder[POLICY_KEY];
  if (cached !== undefined) return cached;
  const factory = holder.trustedTypes;
  const created = factory && typeof factory.createPolicy === 'function'
    ? factory.createPolicy(SCRIPT_URL_POLICY_NAME, { createScriptURL: check })
    : null;
  // Not writable or enumerable; configurable only so unit tests can reset the realm.
  Object.defineProperty(holder, POLICY_KEY, { value: created, writable: false, enumerable: false, configurable: true });
  return created;
}

/** The URL as a TrustedScriptURL from the site's one policy. Throws if the URL isn't allowed. */
export function trustedScriptURL(url: string | URL): ScriptURL {
  const input = String(url);
  const active = policy();
  return (active ? active.createScriptURL(input) : check(input)) as ScriptURL;
}

/** `new Worker(url, options)` through the policy. */
export function trustedWorker(url: string | URL, options?: WorkerOptions): Worker {
  // lib.dom has no Trusted Types yet; a TrustedScriptURL is what Worker accepts under the CSP.
  return new Worker(trustedScriptURL(url) as unknown as string, options);
}

/** `navigator.serviceWorker.register(url, options)` through the policy. */
export function registerTrustedServiceWorker(
  url: string | URL,
  options?: RegistrationOptions,
): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.register(trustedScriptURL(url) as unknown as string, options);
}
