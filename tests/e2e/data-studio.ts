/**
 * Helpers for the Data Studio e2e tests (DAT-03, DAT-01, SQL-07, SQL-04): request recording,
 * CSP and console capture, fixture files and the network audit.
 */
import { readFileSync } from 'node:fs';
import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { classifyRequests, type RecordedRequest } from '../../packages/core/src/netcheck.ts';

const FIXTURES = new URL('../../packages/tools/DAT-03/fixtures/', import.meta.url);

export function fixture(name: string): Buffer {
  return readFileSync(new URL(name, FIXTURES));
}

export interface Watch {
  requests: RecordedRequest[];
  consoleErrors: string[];
  /** Marks the moment input starts: later requests must be listed lazy assets. */
  inputStarted(): void;
}

/** Records every request, console error and CSP violation from now on. */
export async function watch(page: Page, context: BrowserContext): Promise<Watch> {
  const requests: RecordedRequest[] = [];
  const consoleErrors: string[] = [];
  let afterInput = false;
  context.on('request', (r) =>
    requests.push({ url: r.url(), method: r.method(), type: r.resourceType(), hasBody: Boolean(r.postDataBuffer()), afterInput }),
  );
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));
  await trackCsp(page);
  return { requests, consoleErrors, inputStarted: () => void (afterInput = true) };
}

/** Install before navigation. Each document starts with its own empty log. */
export async function trackCsp(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    const w = window as unknown as { __cspViolations?: string[] };
    if (w.__cspViolations) return;
    const log: string[] = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      log.push(`${e.disposition} ${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}:${e.columnNumber} ${e.sample}`);
    });
    w.__cspViolations = log;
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
  const manifest = (await (await request.get('/offline-manifest.json')).json()) as { assets: Array<{ url: string }> };
  const paths = manifest.assets.map((a) => a.url);
  const audit = classifyRequests({
    origin: new URL(baseURL!).origin,
    requests: w.requests,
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
