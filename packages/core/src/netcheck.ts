/**
 * Classifies browser requests recorded during Playwright privacy checks (SECURITY.md, privacy model).
 * Built on the Q-009 spike's netcheck.mjs and extended with exact asset allowlists,
 * query-string checks, input-leak checks, and post-input checks.
 */

export interface RecordedRequest {
  url: string;
  method: string;
  type: string;
  hasBody: boolean;
  afterInput?: boolean;
}

export interface FailedRequest {
  url: string;
  error?: string;
}

/**
 * Compares full origins, never string prefixes:
 * https://dataopskit.com.evil.test/ starts with "https://dataopskit.com" but is cross-origin.
 */
export function isSameOrigin(url: string, origin: string): boolean {
  const parsed = new URL(url);
  if (parsed.protocol === 'data:') return true;
  return parsed.origin === origin;
}

export interface ClassifyOptions {
  origin: string;
  requests: readonly RecordedRequest[];
  failed?: readonly FailedRequest[];
  deliberateProbe?: string;
  inputTokens?: readonly string[];
  /**
   * Exact same-origin pathnames permitted during initial load (e.g. from offline-manifest.json
   * plus navigation routes). When provided, any other same-origin pathname fails the audit.
   */
  allowedPaths?: readonly string[];
  /**
   * Exact same-origin pathnames permitted to load lazily after user input starts
   * (for example pinned DuckDB-WASM worker/wasm paths). Leave empty for zero-post-input tools.
   */
  allowedLazyAssetPaths?: readonly string[];
  /**
   * When true (default when allowedPaths is supplied), any non-empty query string on a
   * same-origin request is flagged as unexpected.
   */
  disallowQueryStrings?: boolean;
}

export interface NetworkAuditReport {
  crossOrigin: RecordedRequest[];
  unexpectedCrossOrigin: RecordedRequest[];
  probeNotBlocked: number;
  nonGetRequests: RecordedRequest[];
  withBody: RecordedRequest[];
  unlistedPaths: RecordedRequest[];
  unexpectedQueryStrings: RecordedRequest[];
  inputDerivedUrls: RecordedRequest[];
  unexpectedAfterInput: RecordedRequest[];
  /** Requests that were actually sent (not blocked by browser policy/CSP). */
  sentRequests: RecordedRequest[];
  /** Non-probe attempts blocked by browser policy/CSP (recorded in `failed`). */
  blockedAttempts: FailedRequest[];
  /** Non-probe failed/blocked attempts whose URL carried an input token. */
  inputDerivedFailedUrls: FailedRequest[];
  passed: boolean;
}

const POLICY_BLOCKED_RE = /csp|ERR_BLOCKED_BY_CSP|ERR_BLOCKED_BY_CLIENT|CONTENT_BLOCKED|blocked/i;

function isPolicyBlocked(error?: string): boolean {
  return Boolean(error && POLICY_BLOCKED_RE.test(error));
}

export function classifyRequests(opts: ClassifyOptions): NetworkAuditReport {
  const {
    origin,
    requests,
    failed = [],
    deliberateProbe,
    inputTokens = [],
    allowedPaths,
    allowedLazyAssetPaths = [],
    disallowQueryStrings = allowedPaths !== undefined,
  } = opts;

  const allowedSet = allowedPaths ? new Set(allowedPaths) : null;
  const lazySet = new Set(allowedLazyAssetPaths);

  const crossOrigin = requests.filter((r) => !isSameOrigin(r.url, origin));
  const unexpectedCrossOrigin = deliberateProbe
    ? crossOrigin.filter((r) => r.url !== deliberateProbe)
    : crossOrigin;

  let probeNotBlocked = 0;
  if (deliberateProbe) {
    const probeRequests = crossOrigin.filter((r) => r.url === deliberateProbe).length;
    const probeBlocked = failed.filter(
      (f) => f.url === deliberateProbe && (f.error === 'csp' || f.error?.includes('ERR_BLOCKED_BY_CSP')),
    ).length;
    probeNotBlocked = Math.max(0, probeRequests - probeBlocked);
  }

  const nonGetRequests = requests.filter((r) => {
    if (deliberateProbe && r.url === deliberateProbe) return false;
    return r.method.toUpperCase() !== 'GET' && r.method.toUpperCase() !== 'HEAD';
  });

  const withBody = requests.filter((r) => r.hasBody);

  const unlistedPaths: RecordedRequest[] = [];
  const unexpectedQueryStrings: RecordedRequest[] = [];

  for (const r of requests) {
    if (deliberateProbe && r.url === deliberateProbe) continue;
    let parsed: URL;
    try {
      parsed = new URL(r.url);
    } catch {
      unlistedPaths.push(r);
      continue;
    }
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') continue;
    if (parsed.origin !== origin) continue;

    if (allowedSet && !allowedSet.has(parsed.pathname) && !(r.afterInput && lazySet.has(parsed.pathname))) {
      unlistedPaths.push(r);
    }
    if (disallowQueryStrings && parsed.search !== '') {
      unexpectedQueryStrings.push(r);
    }
  }

  const normalizedTokens = inputTokens
    .filter((t) => t.length >= 3)
    .flatMap((t) => [t, encodeURIComponent(t)]);

  const inputDerivedUrls =
    normalizedTokens.length === 0
      ? []
      : requests.filter((r) => normalizedTokens.some((tok) => r.url.includes(tok)));

  const blockedAttempts = failed.filter(
    (f) => (!deliberateProbe || f.url !== deliberateProbe) && isPolicyBlocked(f.error),
  );

  const blockedUrls = new Set(failed.filter((f) => isPolicyBlocked(f.error)).map((f) => f.url));
  const sentRequests = requests.filter((r) => !blockedUrls.has(r.url));

  const inputDerivedFailedUrls =
    normalizedTokens.length === 0
      ? []
      : failed.filter(
          (f) => (!deliberateProbe || f.url !== deliberateProbe) && normalizedTokens.some((tok) => f.url.includes(tok)),
        );

  const unexpectedAfterInput = requests.filter((r) => {
    if (!r.afterInput) return false;
    if (deliberateProbe && r.url === deliberateProbe) return false;
    try {
      const parsed = new URL(r.url);
      if (parsed.protocol === 'data:') return false;
      // A same-origin blob: URL names an object already in this tab's memory (WebKit reports
      // DuckDB-WASM's reads of a registered file this way); it never reaches the network.
      if (parsed.protocol === 'blob:' && parsed.origin === origin) return false;
      if (parsed.origin !== origin) return true;
      if (disallowQueryStrings && parsed.search !== '') return true;
      return !lazySet.has(parsed.pathname);
    } catch {
      return true;
    }
  });

  const passed =
    unexpectedCrossOrigin.length === 0 &&
    probeNotBlocked === 0 &&
    nonGetRequests.length === 0 &&
    withBody.length === 0 &&
    unlistedPaths.length === 0 &&
    unexpectedQueryStrings.length === 0 &&
    inputDerivedUrls.length === 0 &&
    unexpectedAfterInput.length === 0 &&
    blockedAttempts.length === 0 &&
    inputDerivedFailedUrls.length === 0;

  return {
    crossOrigin,
    unexpectedCrossOrigin,
    probeNotBlocked,
    nonGetRequests,
    withBody,
    unlistedPaths,
    unexpectedQueryStrings,
    inputDerivedUrls,
    unexpectedAfterInput,
    sentRequests,
    blockedAttempts,
    inputDerivedFailedUrls,
    passed,
  };
}
