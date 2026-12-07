import { describe, expect, it } from 'vitest';
import { assetKind, classifyResources, groupSummary, headline } from './local-only.ts';

const ORIGIN = 'https://dataopskit.dev';
const at = (path: string) => ({ name: `${ORIGIN}${path}` });

describe('assetKind', () => {
  it.each([
    ['/_astro/ui.Bx1.js', 'script'],
    ['/_astro/worker.mjs', 'script'],
    ['/_astro/global.css', 'style'],
    ['/_astro/inter-latin-wght.Ab.woff2', 'font'],
    ['/duckdb/duckdb-eh.wasm', 'wasm'],
    ['/duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm', 'wasm'],
    ['/favicon.svg', 'image'],
    ['/icons/icon-192.PNG', 'image'],
    ['/manifest.webmanifest', 'data'],
    ['/offline-manifest.json', 'data'],
    ['/tools/x/', 'other'],
    ['/LICENSE', 'other'],
  ] as const)('%s is %s', (path, kind) => {
    expect(assetKind(path)).toBe(kind);
  });
});

describe('classifyResources', () => {
  it('reports nothing for an empty timeline', () => {
    const report = classifyResources([], ORIGIN);
    expect(report).toEqual({ external: [], externalCount: 0, sameOrigin: [], sameOriginCount: 0, otherSchemes: 0 });
    expect(headline(report)).toBe('0 requests to other sites. 0 files from this site.');
    expect(groupSummary(report)).toBe('');
  });

  it('groups same-origin files by kind in a fixed order and counts each path once', () => {
    const report = classifyResources(
      [at('/_astro/a.css'), at('/_astro/b.js'), at('/_astro/b.js?v=2'), at('/_astro/c.js#x'), at('/f.woff2'), at('/d.wasm')],
      ORIGIN,
    );
    expect(report.sameOrigin.map((g) => [g.label, g.paths])).toEqual([
      ['Scripts', ['/_astro/b.js', '/_astro/c.js']],
      ['Stylesheets', ['/_astro/a.css']],
      ['Fonts', ['/f.woff2']],
      ['WebAssembly', ['/d.wasm']],
    ]);
    expect(report.sameOriginCount).toBe(5);
    expect(report.externalCount).toBe(0);
    expect(headline(report)).toBe('0 requests to other sites. 5 files from this site.');
    expect(groupSummary(report)).toBe('Scripts 2 · Stylesheets 1 · Fonts 1 · WebAssembly 1');
  });

  it('counts every request to another origin, per origin, including subdomains and other ports', () => {
    const report = classifyResources(
      [
        { name: 'https://cdn.example.com/lib.js' },
        { name: 'https://cdn.example.com/lib.js' },
        { name: 'https://api.dataopskit.dev/collect' },
        { name: 'http://dataopskit.dev/insecure.js' },
        { name: 'https://dataopskit.dev:8443/x.js' },
        at('/_astro/a.js'),
      ],
      ORIGIN,
    );
    expect(report.external).toEqual([
      { origin: 'https://cdn.example.com', count: 2 },
      { origin: 'https://api.dataopskit.dev', count: 1 },
      { origin: 'http://dataopskit.dev', count: 1 },
      { origin: 'https://dataopskit.dev:8443', count: 1 },
    ]);
    expect(report.externalCount).toBe(5);
    expect(headline(report)).toBe('5 requests to other sites. 1 file from this site.');
  });

  it('keeps browser extension, blob: and data: entries apart from both counts', () => {
    const report = classifyResources(
      [
        { name: 'chrome-extension://abc/content.js' },
        { name: 'blob:https://dataopskit.dev/1234' },
        { name: 'data:image/png;base64,AAAA' },
        { name: 'not a url' },
      ],
      ORIGIN,
    );
    expect(report.otherSchemes).toBe(4);
    expect(report.externalCount).toBe(0);
    expect(report.sameOriginCount).toBe(0);
  });

  it('uses the singular for one request', () => {
    const report = classifyResources([{ name: 'https://x.example/a' }], ORIGIN);
    expect(headline(report)).toBe('1 request to other sites. 0 files from this site.');
  });
});
