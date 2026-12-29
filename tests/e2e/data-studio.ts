/**
 * Helpers for the Data Studio e2e tests (DAT-03, DAT-01, SQL-07, SQL-04): request recording,
 * CSP and console capture, fixture files and the network audit.
 */
import { readFileSync } from 'node:fs';
import { expect, type APIRequestContext, type BrowserContext, type Page, type Request } from '@playwright/test';
import {
  classifyRequests,
  isPolicyBlockedError,
  type FailedRequest,
  type RecordedRequest,
} from '../../packages/core/src/netcheck.ts';

const FIXTURES = new URL('../../packages/tools/DAT-03/fixtures/', import.meta.url);

export function fixture(name: string): Buffer {
  return readFileSync(new URL(name, FIXTURES));
}

const STORAGE_KEY = '__dok_watch_events';

type WatchBridgeEvent =
  | { evId: string; kind: 'csp'; line: string; blockedURI: string }
  | { evId: string; kind: 'beacon'; url: string; hasBody: boolean; ok: boolean }
  | { evId: string; kind: 'keepalive-fetch'; url: string; method: string; hasBody: boolean };

const activeBridgeHandlers = new WeakMap<Page, (ev: WatchBridgeEvent) => void>();
const activeSyncHandlers = new WeakMap<Page, () => Promise<void>>();
const bridgeInstalled = new WeakSet<Page>();

async function readStorageEvents(context: BrowserContext): Promise<WatchBridgeEvent[]> {
  try {
    const state = await context.storageState();
    const out: WatchBridgeEvent[] = [];
    for (const o of state.origins) {
      for (const item of o.localStorage) {
        if (item.name !== STORAGE_KEY) continue;
        try {
          const parsed = JSON.parse(item.value);
          if (Array.isArray(parsed)) out.push(...(parsed as WatchBridgeEvent[]));
        } catch {
          // Ignore malformed entries.
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function ensureWatchBridge(
  page: Page,
  handler: (ev: WatchBridgeEvent) => void,
  sync: () => Promise<void>,
): Promise<void> {
  activeBridgeHandlers.set(page, handler);
  activeSyncHandlers.set(page, sync);
  if (bridgeInstalled.has(page)) return;
  bridgeInstalled.add(page);
  await page.exposeFunction('__dokWatchEvent', (ev: WatchBridgeEvent) => {
    activeBridgeHandlers.get(page)?.(ev);
  });
  await page.addInitScript((storageKey: string) => {
    const w = window as unknown as {
      __dokWatchInstrumented?: boolean;
      __dokWatchEvent?: (ev: WatchBridgeEvent) => void;
      __dokPersistWatchEvent?: (ev: WatchBridgeEvent) => void;
    };
    if (w.__dokWatchInstrumented) return;
    w.__dokWatchInstrumented = true;

    const persist = (ev: WatchBridgeEvent) => {
      // Persist synchronously in localStorage ONLY when a beacon, keepalive fetch, or CSP
      // violation occurs, so teardown attempts survive cross-process navigation (about:blank)
      // without touching localStorage on clean pages.
      try {
        const raw = window.localStorage.getItem(storageKey);
        const list: WatchBridgeEvent[] = raw ? JSON.parse(raw) : [];
        list.push(ev);
        if (list.length > 200) list.splice(0, list.length - 200);
        window.localStorage.setItem(storageKey, JSON.stringify(list));
      } catch {
        // Ignore on opaque origins where localStorage is unavailable.
      }
      try {
        w.__dokWatchEvent?.(ev);
      } catch {
        // Ignore if page is already torn down.
      }
    };
    w.__dokPersistWatchEvent = persist;

    const makeId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const resolveUrl = (raw: string | URL): string => {
      try {
        return new URL(String(raw), location.href).href;
      } catch {
        return String(raw);
      }
    };

    if (typeof Navigator !== 'undefined' && typeof Navigator.prototype.sendBeacon === 'function') {
      const origBeacon = Navigator.prototype.sendBeacon;
      Navigator.prototype.sendBeacon = function sendBeacon(url: string | URL, data?: BodyInit | null): boolean {
        const resolved = resolveUrl(url);
        const ok = origBeacon.call(this, url, data);
        persist({
          evId: makeId(),
          kind: 'beacon',
          url: resolved,
          hasBody: data !== undefined && data !== null,
          ok: Boolean(ok),
        });
        return ok;
      };
    }

    if (typeof window.fetch === 'function') {
      const origFetch = window.fetch.bind(window);
      window.fetch = function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const isKeepalive = Boolean(
          init?.keepalive || (typeof Request !== 'undefined' && input instanceof Request && input.keepalive),
        );
        if (isKeepalive) {
          const rawUrl = typeof input === 'string' || input instanceof URL ? input : input.url;
          const method = (
            init?.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
          ).toUpperCase();
          const hasBody = Boolean(
            init?.body ?? (typeof Request !== 'undefined' && input instanceof Request && input.body !== null),
          );
          persist({ evId: makeId(), kind: 'keepalive-fetch', url: resolveUrl(rawUrl), method, hasBody });
        }
        return origFetch(input, init);
      };
    }
  }, STORAGE_KEY);
}

export interface Watch {
  requests: RecordedRequest[];
  failed: FailedRequest[];
  consoleErrors: string[];
  /** CSP violations persisted outside the document across delayed timers and navigation. */
  cspViolations: string[];
  /** Marks the moment input starts: later requests must be listed lazy assets. */
  inputStarted(): void;
  /** Pulls any teardown events persisted across navigation via browser storage. */
  sync(): Promise<void>;
}

/** Records every request, failed/blocked attempt, console error and CSP violation from now on. */
export async function watch(page: Page, context: BrowserContext): Promise<Watch> {
  const requests: RecordedRequest[] = [];
  const failed: FailedRequest[] = [];
  const consoleErrors: string[] = [];
  const cspLog: string[] = [];
  const reqIds = new WeakMap<Request, string>();
  const reqById = new Map<string, RecordedRequest>();
  const seenEventIds = new Set<string>();
  for (const ev of await readStorageEvents(context)) seenEventIds.add(ev.evId);
  let nextId = 1;
  let afterInput = false;

  const ingestEvent = (ev: WatchBridgeEvent) => {
    if (seenEventIds.has(ev.evId)) return;
    seenEventIds.add(ev.evId);
    if (ev.kind === 'csp') {
      cspLog.push(ev.line);
      failed.push({ url: ev.blockedURI, error: 'csp' });
      return;
    }
    if (ev.kind === 'beacon') {
      const alreadyRecorded = requests.some(
        (r) => r.url === ev.url && r.method.toUpperCase() === 'POST' && r.type === 'beacon',
      );
      if (!alreadyRecorded) {
        const id = `b${nextId++}`;
        requests.push({
          id,
          url: ev.url,
          method: 'POST',
          type: 'beacon',
          hasBody: ev.hasBody,
          afterInput,
          outcome: ev.ok ? 'unknown' : 'failed',
        });
        if (!ev.ok) failed.push({ id, url: ev.url, error: 'beacon-rejected' });
      }
      return;
    }
    if (ev.kind === 'keepalive-fetch') {
      const alreadyRecorded = requests.some(
        (r) => r.url === ev.url && r.method.toUpperCase() === ev.method && r.type === 'fetch',
      );
      if (!alreadyRecorded) {
        requests.push({
          id: `k${nextId++}`,
          url: ev.url,
          method: ev.method,
          type: 'fetch',
          hasBody: ev.hasBody,
          afterInput,
          outcome: 'unknown',
        });
      }
    }
  };

  const sync = async () => {
    for (const ev of await readStorageEvents(context)) ingestEvent(ev);
  };

  context.on('request', (r) => {
    const id = `r${nextId++}`;
    reqIds.set(r, id);
    const rec: RecordedRequest = {
      id,
      url: r.url(),
      method: r.method(),
      type: r.resourceType(),
      hasBody: Boolean(r.postDataBuffer()),
      afterInput,
      outcome: 'unknown',
    };
    requests.push(rec);
    reqById.set(id, rec);
  });
  context.on('response', (res) => {
    const id = reqIds.get(res.request());
    if (!id) return;
    const rec = reqById.get(id);
    if (rec) rec.outcome = 'sent';
  });
  context.on('requestfinished', (r) => {
    const id = reqIds.get(r);
    if (!id) return;
    const rec = reqById.get(id);
    if (rec && rec.outcome === 'unknown') rec.outcome = 'sent';
  });
  context.on('requestfailed', (r) => {
    const id = reqIds.get(r);
    const error = r.failure()?.errorText ?? 'failed';
    if (id) {
      const rec = reqById.get(id);
      if (rec) rec.outcome = isPolicyBlockedError(error) ? 'blocked' : 'failed';
    }
    failed.push({ ...(id ? { id } : {}), url: r.url(), error });
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));

  await ensureWatchBridge(page, ingestEvent, sync);
  await trackCsp(page);
  return {
    requests,
    failed,
    consoleErrors,
    cspViolations: cspLog,
    inputStarted: () => void (afterInput = true),
    sync,
  };
}

/**
 * Gives delayed timers and real navigation-time teardown (trusted visibilitychange / pagehide)
 * a chance to fire while the observer is attached, then navigates away and syncs any persisted
 * teardown events before running `expectCleanNetwork`. Uses a documented bounded negative-observation
 * window because no event fires to signal the absence of a delayed timer.
 */
export async function flushNetworkObservation(
  page: Page,
  { delayMs = 400, navigate = true }: { delayMs?: number; navigate?: boolean } = {},
): Promise<void> {
  if (delayMs > 0) await page.waitForTimeout(delayMs);
  if (navigate) {
    await page.goto('about:blank', { waitUntil: 'load' });
    await page.waitForTimeout(50);
  }
  await activeSyncHandlers.get(page)?.();
}

/** Install before navigation. Each document starts with its own empty log. */
export async function trackCsp(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    const w = window as unknown as {
      __cspViolations?: string[];
      __cspBlockedUris?: string[];
      __dokPersistWatchEvent?: (ev: { evId: string; kind: 'csp'; line: string; blockedURI: string }) => void;
    };
    if (w.__cspViolations) return;
    const log: string[] = [];
    const blocked: string[] = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      const line = `${e.disposition} ${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}:${e.columnNumber} ${e.sample}`;
      const blockedURI = e.blockedURI || e.violatedDirective || 'csp';
      log.push(line);
      blocked.push(blockedURI);
      try {
        w.__dokPersistWatchEvent?.({
          evId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          kind: 'csp',
          line,
          blockedURI,
        });
      } catch {
        // Ignore if page is tearing down.
      }
    });
    w.__cspViolations = log;
    w.__cspBlockedUris = blocked;
  });
}

export async function cspViolations(page: Page): Promise<string[]> {
  const log = await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations);
  if (!Array.isArray(log)) throw new Error('Missing CSP monitoring. Call trackCsp(page) or watch(page, context) before navigation.');
  return log;
}

/**
 * Network audit: every request is a same-origin GET for a path in the offline manifest; after input,
 * only pinned, content-addressed assets may load (the engine under /duckdb/ and code chunks under
 * /_astro/); no request carries a body, a query string or any input token.
 */
export async function expectCleanNetwork(
  request: APIRequestContext,
  baseURL: string | undefined,
  w: Watch,
  inputTokens: string[],
): Promise<void> {
  await w.sync();
  const manifestUrl = baseURL ? new URL('/offline-manifest.json', baseURL).href : '/offline-manifest.json';
  const manifest = (await (await request.get(manifestUrl)).json()) as { assets: Array<{ url: string }> };
  const paths = manifest.assets.map((a) => a.url);
  const audit = classifyRequests({
    origin: new URL(baseURL!).origin,
    requests: w.requests,
    failed: w.failed,
    allowedPaths: paths,
    allowedLazyAssetPaths: paths.filter((p) => p.startsWith('/duckdb/') || p.startsWith('/_astro/')),
    disallowQueryStrings: true,
    inputTokens,
  });
  expect(audit.passed, JSON.stringify(audit, null, 2)).toBe(true);
}

/** Drops a file on the page the way a browser does: a real DataTransfer on a drop event. */
export async function dropFile(page: Page, selector: string, name: string, bytes: Buffer, type = ''): Promise<void> {
  const transfer = await page.evaluateHandle(
    ({ name, data, type }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(data)], name, { type }));
      return dt;
    },
    { name, data: [...bytes], type },
  );
  await page.dispatchEvent(selector, 'dragenter', { dataTransfer: transfer });
  await page.dispatchEvent(selector, 'dragover', { dataTransfer: transfer });
  await page.dispatchEvent(selector, 'drop', { dataTransfer: transfer });
}

/**
 * Clicks a Download button and returns the saved file (issue #58). The bytes come from a blob:
 * URL built in the tab, so the network audit sees no request for them.
 */
export async function downloadFrom(page: Page, name: string): Promise<{ fileName: string; bytes: Buffer; text: string }> {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: `Download ${name}`, exact: true }).click()]);
  expect(download.url()).toMatch(/^blob:/);
  const path = await download.path();
  const bytes = readFileSync(path);
  return { fileName: download.suggestedFilename(), bytes, text: bytes.toString('utf8') };
}

/** Picks a file with the studio's file input. */
export async function chooseFile(page: Page, name: string, buffer: Buffer, mimeType = 'application/octet-stream'): Promise<void> {
  await page.locator('.studio-file-input').setInputFiles({ name, mimeType, buffer });
}

/**
 * Picks a file of `size` bytes, built in the page (issue #57): `head`, then spaces, then `tail`.
 * The middle repeats one 1 MiB Blob, which browsers reference rather than copy, so a file of
 * hundreds of MiB costs about 1 MiB and nothing large crosses from the test to the browser.
 */
export async function chooseSizedFile(
  page: Page,
  selector: string,
  name: string,
  size: number,
  { head = '', tail = '' }: { head?: string; tail?: string } = {},
): Promise<void> {
  await page.evaluate(
    ({ selector, name, size, head, tail }) => {
      const MiB = 1024 * 1024;
      const chunk = new Blob([new Uint8Array(MiB).fill(0x20)]);
      const parts: BlobPart[] = [head];
      let left = size - new Blob([head, tail]).size;
      for (; left >= MiB; left -= MiB) parts.push(chunk);
      parts.push(chunk.slice(0, left), tail);
      const files = new DataTransfer();
      files.items.add(new File(parts, name));
      const input = document.querySelector<HTMLInputElement>(selector)!;
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    { selector, name, size, head, tail },
  );
}
