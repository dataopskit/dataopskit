import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_FONT_LICENSES,
  collectThirdPartyNotices,
  formatThirdPartyNoticesText,
  isPermissiveLicense,
} from './third-party-notices.ts';

describe('isPermissiveLicense', () => {
  it('accepts permissive SPDX licenses and valid compound expressions', () => {
    expect(isPermissiveLicense('MIT')).toBe(true);
    expect(isPermissiveLicense('ISC')).toBe(true);
    expect(isPermissiveLicense('Apache-2.0')).toBe(true);
    expect(isPermissiveLicense('BSD-3-Clause')).toBe(true);
    expect(isPermissiveLicense('Unlicense')).toBe(true);
    expect(isPermissiveLicense('(MIT OR Apache-2.0)')).toBe(true);
    expect(isPermissiveLicense('(MIT OR GPL-3.0-only)')).toBe(true);
    expect(isPermissiveLicense('(MIT AND BSD-3-Clause)')).toBe(true);
  });

  it('rejects copyleft, unlicensed, or missing licenses', () => {
    expect(isPermissiveLicense('GPL-3.0-only')).toBe(false);
    expect(isPermissiveLicense('AGPL-3.0-or-later')).toBe(false);
    expect(isPermissiveLicense('LGPL-3.0-only')).toBe(false);
    expect(isPermissiveLicense('(MIT AND GPL-3.0-only)')).toBe(false);
    expect(isPermissiveLicense('UNLICENSED')).toBe(false);
    expect(isPermissiveLicense('')).toBe(false);
    expect(isPermissiveLicense(undefined)).toBe(false);
  });
});

describe('collectThirdPartyNotices', () => {
  it('collects all bundled runtime dependencies and DuckDB extensions with full license texts', () => {
    const report = collectThirdPartyNotices();
    const byName = new Map(report.entries.map((e) => [e.name, e]));

    expect(report.packageCount).toBe(report.entries.length);
    expect(report.packageCount).toBeGreaterThan(20);

    // Core bundled browser/WASM dependencies, including one only a tool's own package declares
    for (const expected of [
      'react',
      'react-dom',
      'zod',
      '@codemirror/view',
      '@duckdb/duckdb-wasm',
      'apache-arrow',
      'duckdb-extension-parquet',
      'duckdb-extension-json',
    ]) {
      expect(byName.has(expected), `Expected ${expected} in notices`).toBe(true);
    }

    // Internal monorepo workspaces and build-only SSG packages stay out
    expect([...byName.keys()].some((n) => n.startsWith('@dataopskit/'))).toBe(false);
    // SNF-01 draws its chart with @dataopskit/charts, so Observable Plot and d3 no longer ship.
    expect(byName.has('@observablehq/plot')).toBe(false);
    expect([...byName.keys()].some((n) => n === 'd3' || n.startsWith('d3-'))).toBe(false);
    expect(byName.has('astro')).toBe(false);
    expect(byName.has('@astrojs/react')).toBe(false);

    for (const entry of report.entries) {
      const allowed = isPermissiveLicense(entry.license) || ALLOWED_FONT_LICENSES.has(entry.license);
      expect(allowed, `${entry.name}: ${entry.license}`).toBe(true);
      expect(entry.licenseText.length, `${entry.name} missing license text`).toBeGreaterThan(80);
      expect(entry.licenseText).not.toContain('no separate LICENSE file');
    }

    // The self-hosted fonts (issue #137) carry their full OFL-1.1 text; OFL stays font-only.
    for (const name of ['Inter', 'JetBrains Mono']) {
      const entry = byName.get(name);
      expect(entry?.license, `${name} in notices`).toBe('OFL-1.1');
      expect(entry?.licenseText).toContain('SIL OPEN FONT LICENSE Version 1.1');
    }
    expect(isPermissiveLicense('OFL-1.1')).toBe(false);

    // DuckDB-WASM and vendored extensions embed the full MIT grant, condition, and disclaimer
    // from their pinned tags (never a moving main-branch link).
    for (const name of [
      '@duckdb/duckdb-wasm',
      'duckdb-extension-parquet',
      'duckdb-extension-json',
    ]) {
      const entry = byName.get(name)!;
      expect(entry.licenseText).toContain('Copyright 2018-2025 Stichting DuckDB Foundation');
      expect(entry.licenseText).toContain('Permission is hereby granted, free of charge');
      expect(entry.licenseText).toContain('The above copyright notice and this permission notice');
      expect(entry.licenseText).toContain('THE SOFTWARE IS PROVIDED "AS IS"');
      expect(entry.noticeText).not.toContain('/blob/main/');
    }

    expect(byName.get('duckdb-extension-parquet')?.noticeText).toContain('/blob/v1.4.3/LICENSE');
    expect(byName.get('@duckdb/duckdb-wasm')?.noticeText).toContain('/blob/v1.32.0/LICENSE');

    const formatted = formatThirdPartyNoticesText(report);
    expect(formatted).toContain('DataOpsKit — Third-Party Software Notices');
    expect(formatted).toContain('@codemirror/view');
    expect(formatted).toContain('@duckdb/duckdb-wasm');
    expect(formatted).toContain('duckdb-extension-parquet');
  });

  it('fails the build when a bundled dependency has a copyleft or missing license', () => {
    const root = mkdtempSync(join(tmpdir(), 'dok-notices-gpl-'));
    try {
      mkdirSync(join(root, 'apps/site'), { recursive: true });
      mkdirSync(join(root, 'node_modules/gpl-pkg'), { recursive: true });
      writeFileSync(
        join(root, 'apps/site/package.json'),
        JSON.stringify({ name: '@dataopskit/site', dependencies: { 'gpl-pkg': '1.0.0' } }),
      );
      writeFileSync(
        join(root, 'node_modules/gpl-pkg/package.json'),
        JSON.stringify({ name: 'gpl-pkg', version: '1.0.0', license: 'GPL-3.0-only' }),
      );

      expect(() => collectThirdPartyNotices(root)).toThrow(/gpl-pkg@1\.0\.0: GPL-3\.0-only/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails the build when a bundled package omits its LICENSE file and has no pinned review entry', () => {
    const root = mkdtempSync(join(tmpdir(), 'dok-notices-missing-file-'));
    try {
      mkdirSync(join(root, 'apps/site'), { recursive: true });
      mkdirSync(join(root, 'node_modules/no-license-file-pkg'), { recursive: true });
      writeFileSync(
        join(root, 'apps/site/package.json'),
        JSON.stringify({
          name: '@dataopskit/site',
          dependencies: { 'no-license-file-pkg': '1.2.3' },
        }),
      );
      writeFileSync(
        join(root, 'node_modules/no-license-file-pkg/package.json'),
        JSON.stringify({ name: 'no-license-file-pkg', version: '1.2.3', license: 'MIT' }),
      );

      expect(() => collectThirdPartyNotices(root)).toThrow(
        /no-license-file-pkg@1\.2\.3: missing LICENSE file/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails the build when a vendored DuckDB extension revision lacks a pinned license entry', () => {
    const root = mkdtempSync(join(tmpdir(), 'dok-notices-unpinned-ext-'));
    try {
      mkdirSync(join(root, 'apps/site'), { recursive: true });
      mkdirSync(join(root, 'packages/engines'), { recursive: true });
      writeFileSync(
        join(root, 'apps/site/package.json'),
        JSON.stringify({ name: '@dataopskit/site', dependencies: {} }),
      );
      writeFileSync(
        join(root, 'packages/engines/duckdb.pins.json'),
        JSON.stringify({
          extensions: {
            revision: 'v9.9.9',
            platform: 'wasm_eh',
            pinned: [{ name: 'parquet', sha256: '0'.repeat(64) }],
          },
        }),
      );

      expect(() => collectThirdPartyNotices(root)).toThrow(
        /duckdb-extension-parquet@v9\.9\.9: missing pinned license entry/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
