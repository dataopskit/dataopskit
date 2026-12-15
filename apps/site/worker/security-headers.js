// @ts-check
// The one source of the security response headers (SECURITY.md, privacy model) and cache rules.
// - worker/index.js applies them to everything the Worker serves (/duckdb/* and any path
//   that has no static asset: it answers those with the 404 page, as not_found_handling is "none").
// - scripts/build-headers-file.mjs writes the same rules to dist/_headers, which
//   Workers Static Assets applies to assets it serves without the Worker.
// Q-009 design rule 7, settled in #15: run_worker_first covers /duckdb/* only.
// Type-checked through its JSDoc (tsconfig.workers.json and the root tsconfig, which tests use).

/** Must match SCRIPT_URL_POLICY_NAME in packages/core/src/trusted-types.ts (worker.test.ts checks). */
export const TRUSTED_TYPES_POLICY = 'dataopskit-script-url';

export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  // Trusted Types, enforced (#115; report-only from #61 found no HTML sinks). Script-URL sinks
  // (new Worker, serviceWorker.register) take only a TrustedScriptURL from this one policy, which
  // packages/core/src/trusted-types.ts creates: same-origin /_astro/*, /duckdb/* and /sw.js.
  // No 'allow-duplicates': the helper creates the policy once per realm.
  "require-trusted-types-for 'script'",
  `trusted-types ${TRUSTED_TYPES_POLICY}`,
].join('; ');

// Features the site never uses, denied to the page and to anything it could embed.
// Not listed, on purpose: clipboard-write and clipboard-read (Copy buttons call
// navigator.clipboard.writeText), fullscreen and web-share. File pickers (<input type=file>,
// drag and drop) are not policy-controlled. Only names current Chrome recognizes: an unknown
// name (for example the retired interest-cohort) logs a console error on every page.
/** @type {readonly string[]} */
export const DENIED_FEATURES = [
  'accelerometer',
  'bluetooth',
  'browsing-topics',
  'camera',
  'display-capture',
  'geolocation',
  'gyroscope',
  'hid',
  'idle-detection',
  'magnetometer',
  'microphone',
  'midi',
  'payment',
  'serial',
  'usb',
  'xr-spatial-tracking',
];

export const PERMISSIONS_POLICY = DENIED_FEATURES.map((feature) => `${feature}=()`).join(', ');

/** @type {Readonly<Record<string, string>>} */
export const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': PERMISSIONS_POLICY,
  // One year, subdomains included. No `preload` yet: that is the owner's call once every
  // subdomain of dataopskit.com serves HTTPS (submission to hstspreload.org is hard to undo).
  // Browsers ignore this header over plain HTTP, so local http://127.0.0.1 previews are unaffected.
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

/** Paths the Worker answers first (wrangler.jsonc assets.run_worker_first must match). */
/** @type {readonly string[]} */
export const WORKER_FIRST_PATTERNS = ['/duckdb/*'];

const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'public, max-age=0, must-revalidate';
// Unhashed files every page links to (icons, web app manifest): one day, so a page view does not
// revalidate each of them. A changed icon reaches browsers within a day.
const ONE_DAY = 'public, max-age=86400';

/**
 * Cache rules for paths served straight from assets (also written to _headers).
 * @type {ReadonlyArray<{ pattern: string, value: string }>}
 */
export const ASSET_CACHE_RULES = [
  { pattern: '/_astro/*', value: IMMUTABLE },
  { pattern: '/sw.js', value: REVALIDATE },
  { pattern: '/offline-manifest.json', value: REVALIDATE },
  { pattern: '/favicon.svg', value: ONE_DAY },
  { pattern: '/favicon.ico', value: ONE_DAY },
  { pattern: '/manifest.webmanifest', value: ONE_DAY },
  { pattern: '/icons/*', value: ONE_DAY },
];

/**
 * @param {string} pattern
 * @param {string} pathname
 * @returns {boolean}
 */
export function matchesPattern(pattern, pathname) {
  return pattern.endsWith('/*') ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern;
}

/**
 * Cache-Control for a path, or undefined to keep the asset default
 * (public, max-age=0, must-revalidate).
 * Engine files live under a versioned folder (/duckdb/1.32.0/) whose npm bytes never change.
 * Extensions are pinned per DuckDB revision but could be re-pinned, so they get one day.
 * @param {string} pathname
 * @returns {string | undefined}
 */
export function cacheControlFor(pathname) {
  for (const rule of ASSET_CACHE_RULES) {
    if (matchesPattern(rule.pattern, pathname)) return rule.value;
  }
  if (/^\/duckdb\/\d+\.\d+\.\d+\//.test(pathname)) return IMMUTABLE;
  if (pathname.startsWith('/duckdb/ext/')) return 'public, max-age=86400';
  return undefined;
}

/** Cache-Control for errors (4xx and 5xx): never stored, so a path that is missing now can't be
 * cached as missing, or under a long rule such as /_astro/* immutable, after a deploy adds it. */
export const ERROR_CACHE_CONTROL = 'no-store';

/**
 * @param {Headers} headers
 * @returns {Headers}
 */
export function applySecurity(headers) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return headers;
}

/**
 * dist/_headers text: headers on every path, then the cache rules.
 * @returns {string}
 */
export function headersFileText() {
  const lines = ['# Generated by apps/site/scripts/build-headers-file.mjs from worker/security-headers.js. Do not edit.', '/*'];
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) lines.push(`  ${name}: ${value}`);
  for (const rule of ASSET_CACHE_RULES) {
    lines.push(rule.pattern, '  ! Cache-Control', `  Cache-Control: ${rule.value}`);
  }
  return `${lines.join('\n')}\n`;
}
