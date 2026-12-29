import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  classifyRequests,
  decodeToolHash,
  encodeToolHash,
  executeTool,
  isSameOrigin,
  type ToolDef,
} from './index.ts';

const echoTool: ToolDef<{ text: string }, { upper: boolean }, { result: string }> = {
  id: 'TST-01',
  slug: 'test-echo',
  name: 'Test echo',
  summary: 'Echoes text.',
  category: 'software',
  roles: ['S'],
  inputs: ['Text'],
  outputs: ['Text'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({ text: z.string().min(1, 'Text is required') }),
  optionsSchema: z.object({ upper: z.boolean() }),
  limits: { maxInputBytes: 1024, notes: ['Test limit'] },
  sample: { input: { text: 'hello' }, options: { upper: false } },
  async run(input, options) {
    return {
      ok: true,
      output: { result: options.upper ? input.text.toUpperCase() : input.text },
      diagnostics: [],
    };
  },
};

const secretTool: ToolDef<{ token: string }, { showRaw: boolean }, { decoded: string }> = {
  ...echoTool,
  id: 'TST-02',
  slug: 'test-secret',
  shareInput: 'never',
  inputSchema: z.object({ token: z.string().min(1) }),
  optionsSchema: z.object({ showRaw: z.boolean() }),
  sample: { input: { token: 'sample' }, options: { showRaw: false } },
  async run(input) {
    return { ok: true, output: { decoded: input.token }, diagnostics: [] };
  },
};

describe('executeTool (D-015)', () => {
  it('validates input and options and returns output on valid call', async () => {
    const res = await executeTool(echoTool, { text: 'hello' }, { upper: true });
    expect(res).toEqual({ ok: true, output: { result: 'HELLO' }, diagnostics: [] });
  });

  it('returns structured diagnostics on invalid input and options without throwing', async () => {
    const res = await executeTool(echoTool, { text: '' }, { upper: 'yes' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.map((d) => d.code)).toEqual(['INVALID_INPUT', 'INVALID_OPTIONS']);
      expect(res.diagnostics[0]?.path).toBe('text');
      expect(res.diagnostics[1]?.path).toBe('upper');
    }
  });

  it('respects an aborted AbortSignal before running', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await executeTool(echoTool, { text: 'hello' }, { upper: false }, { signal: controller.signal });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics[0]?.code).toBe('ABORTED');
    }
  });
});

describe('URL hash state codec (D-012)', () => {
  it('excludes input by default even for opt-in tools', () => {
    const encoded = encodeToolHash(echoTool, { input: { text: 'private' }, options: { upper: true } });
    expect(encoded.ok).toBe(true);
    if (encoded.ok) {
      expect(encoded.includesInput).toBe(false);
      const decoded = decodeToolHash(echoTool, encoded.hash);
      expect(decoded).toEqual({ ok: true, options: { upper: true }, input: undefined });
    }
  });

  it('allows including input only when explicitly opted-in', () => {
    const encoded = encodeToolHash(
      echoTool,
      { input: { text: '10.0.0.1/24' }, options: { upper: false } },
      { includeInput: true },
    );
    expect(encoded.ok).toBe(true);
    if (encoded.ok) {
      expect(encoded.includesInput).toBe(true);
      const decoded = decodeToolHash(echoTool, encoded.hash);
      expect(decoded).toEqual({
        ok: true,
        options: { upper: false },
        input: { text: '10.0.0.1/24' },
      });
    }
  });

  it('refuses to encode state that would not restore (#179)', () => {
    const badOptions = encodeToolHash(echoTool, { options: { upper: 'yes' as unknown as boolean } });
    expect(badOptions).toMatchObject({ ok: false, code: 'INVALID_STATE' });
    if (!badOptions.ok) expect(badOptions.message).toContain('options.upper');

    const badInput = encodeToolHash(echoTool, { input: { text: '' }, options: { upper: true } }, { includeInput: true });
    expect(badInput).toMatchObject({ ok: false, code: 'INVALID_STATE' });
    if (!badInput.ok) expect(badInput.message).toContain('input.text');

    // Input that is left out of the link is not checked: it never reaches the fragment.
    expect(encodeToolHash(echoTool, { input: { text: '' }, options: { upper: true } })).toMatchObject({ ok: true });
  });

  it('forbids encoding input and strips decoded input for shareInput: "never" tools', () => {
    const forbidden = encodeToolHash(
      secretTool,
      { input: { token: 'eyJ.secret.sig' }, options: { showRaw: true } },
      { includeInput: true },
    );
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.code).toBe('INPUT_SHARING_FORBIDDEN');
    }

    // Even a handcrafted hash containing an input field is stripped on decode
    const raw = btoa(JSON.stringify({ v: 1, tool: 'TST-02', options: { showRaw: true }, input: { token: 'leaked' } }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    const decoded = decodeToolHash(secretTool, `#state=${raw}`);
    expect(decoded).toEqual({ ok: true, options: { showRaw: true }, input: undefined });
  });

  it('refuses a link version it does not know, and still opens one without a version', () => {
    const linkOf = (payload: object) => `#state=${btoa(JSON.stringify(payload)).replace(/=+$/g, '')}`;
    const state = { tool: 'TST-01', options: { upper: true } };
    expect(decodeToolHash(echoTool, linkOf({ v: 1, ...state }))).toEqual({ ok: true, options: { upper: true }, input: undefined });
    expect(decodeToolHash(echoTool, linkOf(state))).toEqual({ ok: true, options: { upper: true }, input: undefined });

    const refused = {
      ok: false,
      code: 'INVALID_HASH',
      message: 'This shared link was made for a different version of this page. Reload the page, or ask for a new link.',
    };
    for (const v of [2, 0, 1.5, '1', null, [1]]) expect(decodeToolHash(echoTool, linkOf({ v, ...state })), String(v)).toEqual(refused);
    // Another version may name its fields differently, so the version is checked before them.
    expect(decodeToolHash(echoTool, linkOf({ v: 2, id: 'TST-01', settings: {} }))).toEqual(refused);
  });

  it('restores a link of exactly the largest size, and refuses one byte more', () => {
    /** A link whose JSON is `size` bytes. */
    const linkOf = (size: number) => {
      const json = (text: string) => JSON.stringify({ v: 1, tool: 'TST-01', options: { upper: false }, input: { text } });
      return `#state=${btoa(json('a'.repeat(size - json('').length))).replace(/=+$/g, '')}`;
    };
    expect(decodeToolHash(echoTool, linkOf(16 * 1024))).toMatchObject({ ok: true, options: { upper: false } });
    expect(decodeToolHash(echoTool, linkOf(16 * 1024 + 1))).toEqual({ ok: false, code: 'INVALID_HASH', message: 'Shared link payload is too large.' });
  });

  it('refuses a huge link before decoding any of it', () => {
    const atob = vi.spyOn(globalThis, 'atob');
    try {
      for (const huge of ['A'.repeat(20 * 1024 * 1024), '%'.repeat(1024 * 1024)]) {
        expect(decodeToolHash(echoTool, `#state=${huge}`)).toEqual({ ok: false, code: 'INVALID_HASH', message: 'Shared link payload is too large.' });
      }
      expect(atob).not.toHaveBeenCalled();
    } finally {
      atob.mockRestore();
    }
  });
});

describe('netcheck (privacy model & Q-009)', () => {
  const origin = 'https://dataopskit.com';
  const get = (url: string, extra: Partial<{ hasBody: boolean; method: string; afterInput: boolean }> = {}) => ({
    url,
    method: extra.method ?? 'GET',
    type: 'fetch',
    hasBody: extra.hasBody ?? false,
    afterInput: extra.afterInput ?? false,
  });

  it('rejects look-alike host prefixes as cross-origin', () => {
    expect(isSameOrigin('https://dataopskit.com.evil.test/x', origin)).toBe(false);
    expect(isSameOrigin('https://dataopskit.com:8443/x', origin)).toBe(false);
    expect(isSameOrigin('http://dataopskit.com/x', origin)).toBe(false);
    expect(isSameOrigin('https://dataopskit.com/tools/ipv4-cidr-calculator/', origin)).toBe(true);
    expect(isSameOrigin('data:image/svg+xml,<svg/>', origin)).toBe(true);
  });

  it('passes clean same-origin GET asset loads matching the exact allowlist', () => {
    const report = classifyRequests({
      origin,
      requests: [get(`${origin}/`), get(`${origin}/_astro/app.js`)],
      allowedPaths: ['/', '/_astro/app.js'],
      inputTokens: ['10.99.88.77/24'],
    });
    expect(report.passed).toBe(true);
    expect(report.unlistedPaths).toEqual([]);
    expect(report.unexpectedQueryStrings).toEqual([]);
  });

  it('fails on unlisted startup paths and unexpected query strings', () => {
    const unlisted = classifyRequests({
      origin,
      requests: [get(`${origin}/`), get(`${origin}/unlisted-startup.js`)],
      allowedPaths: ['/'],
    });
    expect(unlisted.passed).toBe(false);
    expect(unlisted.unlistedPaths).toHaveLength(1);

    const withQuery = classifyRequests({
      origin,
      requests: [get(`${origin}/tools/ipv4-cidr-calculator/?ref=leak`)],
      allowedPaths: ['/tools/ipv4-cidr-calculator/'],
    });
    expect(withQuery.passed).toBe(false);
    expect(withQuery.unexpectedQueryStrings).toHaveLength(1);
  });

  it('fails on look-alike cross-origin, body, input-derived URL, or unexpected post-input request', () => {
    const r1 = classifyRequests({ origin, requests: [get('https://dataopskit.com.evil.test/a')] });
    expect(r1.passed).toBe(false);
    expect(r1.unexpectedCrossOrigin).toHaveLength(1);

    const r2 = classifyRequests({ origin, requests: [get(`${origin}/api`, { hasBody: true, method: 'POST' })] });
    expect(r2.passed).toBe(false);
    expect(r2.withBody).toHaveLength(1);

    const r3 = classifyRequests({
      origin,
      requests: [get(`${origin}/search?q=10.99.88.77%2F24`)],
      inputTokens: ['10.99.88.77/24'],
    });
    expect(r3.passed).toBe(false);
    expect(r3.inputDerivedUrls).toHaveLength(1);

    const r4 = classifyRequests({
      origin,
      requests: [get(`${origin}/duckdb/other.wasm`, { afterInput: true })],
      allowedPaths: ['/'],
      allowedLazyAssetPaths: ['/duckdb/duckdb-eh.wasm'],
    });
    expect(r4.passed).toBe(false);
    expect(r4.unexpectedAfterInput).toHaveLength(1);

    const r5 = classifyRequests({
      origin,
      requests: [get(`${origin}/duckdb/duckdb-eh.wasm`, { afterInput: true })],
      allowedPaths: ['/'],
      allowedLazyAssetPaths: ['/duckdb/duckdb-eh.wasm'],
    });
    expect(r5.passed).toBe(true);

    // WebKit reports reads of an in-memory blob: as requests: local on this origin, never elsewhere.
    const r6 = classifyRequests({
      origin,
      requests: [get(`blob:${origin}/1f3a9747-b139-4141-a19b-358bf1f2cdbd`, { afterInput: true })],
      allowedPaths: ['/'],
    });
    expect(r6.passed).toBe(true);
    const r7 = classifyRequests({
      origin,
      requests: [get('blob:https://elsewhere.example/1f3a9747-b139-4141-a19b-358bf1f2cdbd', { afterInput: true })],
      allowedPaths: ['/'],
    });
    expect(r7.passed).toBe(false);
  });

  it('distinguishes blocked/failed attempts from sent requests and catches input tokens in failed URLs', () => {
    const blockedUrl = 'https://blocked.invalid/?q=SYNTHETIC_SECRET_124';
    // Even if a browser reports a CSP-blocked attempt only in `failed` (not `requests`), it must fail.
    const failedOnly = classifyRequests({
      origin,
      requests: [get(`${origin}/`)],
      failed: [{ url: blockedUrl, error: 'net::ERR_BLOCKED_BY_CSP' }],
      allowedPaths: ['/'],
      inputTokens: ['SYNTHETIC_SECRET_124'],
    });
    expect(failedOnly.passed).toBe(false);
    expect(failedOnly.blockedAttempts).toEqual([{ url: blockedUrl, error: 'net::ERR_BLOCKED_BY_CSP' }]);
    expect(failedOnly.inputDerivedFailedUrls).toEqual([{ url: blockedUrl, error: 'net::ERR_BLOCKED_BY_CSP' }]);
    expect(failedOnly.sentRequests.map((r) => r.url)).toEqual([`${origin}/`]);

    // When reported in both `requests` and `failed`, sentRequests excludes the CSP-blocked attempt.
    const both = classifyRequests({
      origin,
      requests: [get(`${origin}/`), get(blockedUrl, { afterInput: true })],
      failed: [{ url: blockedUrl, error: 'net::ERR_BLOCKED_BY_CSP' }],
      allowedPaths: ['/'],
      inputTokens: ['SYNTHETIC_SECRET_124'],
    });
    expect(both.passed).toBe(false);
    expect(both.blockedAttempts).toHaveLength(1);
    expect(both.sentRequests.map((r) => r.url)).toEqual([`${origin}/`]);

    // A deliberate CSP probe that is blocked stays allowed.
    const probe = classifyRequests({
      origin,
      requests: [get(`${origin}/`), get('https://probe.invalid/')],
      failed: [{ url: 'https://probe.invalid/', error: 'net::ERR_BLOCKED_BY_CSP' }],
      deliberateProbe: 'https://probe.invalid/',
      allowedPaths: ['/'],
    });
    expect(probe.passed).toBe(true);
    expect(probe.blockedAttempts).toEqual([]);
    expect(probe.inputDerivedFailedUrls).toEqual([]);
  });
});
