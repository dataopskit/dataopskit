import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Build-time collector for D-022 third-party license notices.
 * Walks the runtime dependency graph of browser-shipped workspaces and packages
 * (plus the pinned DuckDB-WASM extensions), verifies every shipped dependency
 * carries a permissive SPDX license, and formats both structured data for
 * `/notices/` and plain text for `/THIRD-PARTY-NOTICES.txt`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

function findRepoRoot(startDir: string = HERE): string {
  for (const seed of [startDir, process.cwd()]) {
    let dir = resolve(seed);
    for (;;) {
      if (
        existsSync(join(dir, 'package.json')) &&
        existsSync(join(dir, 'apps/site/package.json'))
      ) {
        return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(`Could not locate DataOpsKit repo root from ${startDir}`);
}

export const REPO_ROOT = findRepoRoot();

/**
 * Packages in apps/site/package.json `dependencies` that run only at static
 * site generation time in Node and are never bundled into browser assets.
 */
const BUILD_ONLY_SITE_DEPS = new Set(['astro', '@astrojs/markdown-satteri', '@astrojs/react', '@astrojs/sitemap']);

export const ALLOWED_LICENSES = new Set([
  'MIT',
  'ISC',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'Unlicense',
  'CC0-1.0',
  'Zlib',
  'BlueOak-1.0.0',
  'Python-2.0',
]);

/**
 * Verbatim MIT license text from the pinned DuckDB v1.4.3 and DuckDB-WASM v1.32.0
 * release tags (https://github.com/duckdb/duckdb/blob/v1.4.3/LICENSE and
 * https://github.com/duckdb/duckdb-wasm/blob/v1.32.0/LICENSE).
 */
const DUCKDB_MIT_LICENSE_TEXT = `Copyright 2018-2025 Stichting DuckDB Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

/**
 * Explicitly reviewed, version-pinned license texts for bundled packages whose
 * npm tarballs omit a LICENSE file. Keyed by exact `name@version` so any upgrade
 * fails the build until the new version's upstream license is re-verified.
 */
const PINNED_PACKAGE_LICENSES: Record<
  string,
  { licenseText: string; noticeText?: string }
> = {
  '@duckdb/duckdb-wasm@1.32.0': {
    licenseText: DUCKDB_MIT_LICENSE_TEXT,
    noticeText:
      'License text pinned from https://github.com/duckdb/duckdb-wasm/blob/v1.32.0/LICENSE (npm tarball omits LICENSE file).',
  },
};

/**
 * Explicitly reviewed, revision-pinned license metadata for vendored DuckDB
 * extensions in packages/engines/duckdb.pins.json. Keyed by `name@revision`.
 */
const PINNED_EXTENSION_LICENSES: Record<
  string,
  { license: string; repository: string; licenseSourceUrl: string; licenseText: string }
> = {
  'parquet@v1.4.3': {
    license: 'MIT',
    repository: 'https://github.com/duckdb/duckdb/tree/v1.4.3',
    licenseSourceUrl: 'https://github.com/duckdb/duckdb/blob/v1.4.3/LICENSE',
    licenseText: DUCKDB_MIT_LICENSE_TEXT,
  },
  'json@v1.4.3': {
    license: 'MIT',
    repository: 'https://github.com/duckdb/duckdb/tree/v1.4.3',
    licenseSourceUrl: 'https://github.com/duckdb/duckdb/blob/v1.4.3/LICENSE',
    licenseText: DUCKDB_MIT_LICENSE_TEXT,
  },
};

export interface ThirdPartyNotice {
  name: string;
  version: string;
  license: string;
  repository: string | null;
  licenseText: string;
  noticeText: string | null;
}

export interface ThirdPartyNoticesReport {
  packageCount: number;
  licenseCounts: Record<string, number>;
  entries: ThirdPartyNotice[];
}

interface PackageJson {
  name?: string;
  version?: string;
  license?: string | { type?: string };
  licenses?: Array<{ type?: string }>;
  repository?: string | { url?: string };
  homepage?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/**
 * Font licenses accepted only for the self-hosted fonts pinned in apps/site/src/fonts/fonts.pins.json,
 * never for npm packages: OFL-1.1 is permissive for embedding a font in a site, not for code.
 */
export const ALLOWED_FONT_LICENSES = new Set(['OFL-1.1']);

interface FontPinsFile {
  fonts?: Array<{
    name: string;
    version: string;
    file: string;
    sha256: string;
    license: string;
    licenseFile: string;
    repository: string;
  }>;
}

interface DuckDBPinsFile {
  extensions?: {
    revision?: string;
    platform?: string;
    pinned?: Array<{ name: string; sha256: string }>;
  };
}

/**
 * Evaluates an SPDX license string (including simple `OR` / `AND` expressions)
 * against the permissive license allowlist.
 */
export function isPermissiveLicense(rawLicense: string | undefined): boolean {
  if (!rawLicense) return false;
  const trimmed = rawLicense.trim();
  if (!trimmed) return false;

  // Strip balanced outer parentheses
  const expr = stripOuterParens(trimmed);

  // Split top-level OR (any branch permissive -> allowed)
  const orParts = splitTopLevel(expr, 'OR');
  if (orParts.length > 1) {
    return orParts.some((part) => isPermissiveLicense(part));
  }

  // Split top-level AND (every branch must be permissive)
  const andParts = splitTopLevel(expr, 'AND');
  if (andParts.length > 1) {
    return andParts.every((part) => isPermissiveLicense(part));
  }

  return ALLOWED_LICENSES.has(expr);
}

function stripOuterParens(input: string): string {
  let s = input.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      if (depth === 0 && i < s.length - 1) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevel(expr: string, keyword: 'OR' | 'AND'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  const token = ` ${keyword} `;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (depth === 0 && expr.slice(i, i + token.length) === token) {
      parts.push(expr.slice(start, i).trim());
      start = i + token.length;
      i += token.length - 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

function extractLicenseString(pkg: PackageJson): string {
  if (typeof pkg.license === 'string' && pkg.license.trim()) {
    return pkg.license.trim();
  }
  if (pkg.license && typeof pkg.license === 'object' && pkg.license.type) {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    const types = pkg.licenses.map((l) => l.type?.trim()).filter(Boolean) as string[];
    if (types.length > 0) return types.join(' OR ');
  }
  return '';
}

function normalizeUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url = raw.trim();
  if (!url) return null;
  if (url.startsWith('git+')) url = url.slice(4);
  if (url.startsWith('git://')) url = `https://${url.slice(6)}`;
  if (url.startsWith('ssh://git@github.com/')) {
    url = `https://github.com/${url.slice('ssh://git@github.com/'.length)}`;
  }
  if (url.startsWith('github:')) url = `https://github.com/${url.slice(7)}`;
  if (url.endsWith('.git')) url = url.slice(0, -4);
  if (!/^https?:\/\//i.test(url)) return null;
  return url;
}

function extractRepositoryUrl(pkg: PackageJson): string | null {
  const repoRaw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  return normalizeUrl(repoRaw) ?? normalizeUrl(pkg.homepage);
}

function readPackageTextFile(pkgDir: string, pattern: RegExp): string | null {
  const entries = readdirSync(pkgDir).sort();
  const match = entries.find((file) => pattern.test(file));
  if (!match) return null;
  const full = join(pkgDir, match);
  try {
    return readFileSync(full, 'utf8').replace(/\r\n/g, '\n').trim();
  } catch {
    return null;
  }
}

function resolvePackageDir(packageName: string, fromDir: string, rootDir: string): string | null {
  let current = resolve(fromDir);
  const stop = resolve(rootDir);

  for (;;) {
    const candidate = join(current, 'node_modules', packageName);
    if (existsSync(join(candidate, 'package.json'))) {
      return candidate;
    }
    if (current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

export function collectThirdPartyNotices(rootDir: string = REPO_ROOT): ThirdPartyNoticesReport {
  const siteDir = join(rootDir, 'apps/site');
  const sitePkg = readJson<PackageJson>(join(siteDir, 'package.json'));

  const visitedDirs = new Set<string>();
  const collected = new Map<string, ThirdPartyNotice>();
  const licenseFailures: string[] = [];

  const queue: Array<{ name: string; fromDir: string; optional: boolean }> = [];
  for (const dep of Object.keys(sitePkg.dependencies ?? {}).sort()) {
    if (BUILD_ONLY_SITE_DEPS.has(dep)) continue;
    queue.push({ name: dep, fromDir: siteDir, optional: false });
  }

  while (queue.length > 0) {
    const next = queue.shift()!;
    const pkgDir = resolvePackageDir(next.name, next.fromDir, rootDir);
    if (!pkgDir) {
      if (next.optional) continue;
      throw new Error(`Could not resolve bundled dependency "${next.name}" from ${next.fromDir}`);
    }
    if (visitedDirs.has(pkgDir)) continue;
    visitedDirs.add(pkgDir);

    const pkg = readJson<PackageJson>(join(pkgDir, 'package.json'));
    const pkgName = pkg.name ?? next.name;
    const pkgVersion = pkg.version ?? '0.0.0';

    // Always recurse into runtime dependencies (including from @dataopskit/* workspaces).
    for (const dep of Object.keys(pkg.dependencies ?? {}).sort()) {
      queue.push({ name: dep, fromDir: pkgDir, optional: false });
    }
    for (const dep of Object.keys(pkg.optionalDependencies ?? {}).sort()) {
      queue.push({ name: dep, fromDir: pkgDir, optional: true });
    }

    // Internal monorepo workspaces are covered by DataOpsKit's own MIT LICENSE.
    if (pkgName.startsWith('@dataopskit/')) continue;

    const license = extractLicenseString(pkg);
    if (!isPermissiveLicense(license)) {
      licenseFailures.push(`${pkgName}@${pkgVersion}: ${license || '(missing license)'}`);
      continue;
    }

    const key = `${pkgName}@${pkgVersion}`;
    if (collected.has(key)) continue;

    const tarballLicenseText = readPackageTextFile(
      pkgDir,
      /^licen[cs]e(?:\.(?:txt|md))?$|^licen[cs]e-mit$|^copying(?:\.(?:txt|md))?$/i,
    );
    const pinned = PINNED_PACKAGE_LICENSES[key];
    const licenseText = tarballLicenseText ?? pinned?.licenseText;
    if (!licenseText) {
      licenseFailures.push(
        `${key}: missing LICENSE file in package tarball (review upstream license and pin it in PINNED_PACKAGE_LICENSES)`,
      );
      continue;
    }
    const noticeText =
      readPackageTextFile(pkgDir, /^notice(?:\.(?:txt|md))?$/i) ??
      pinned?.noticeText ??
      null;

    collected.set(key, {
      name: pkgName,
      version: pkgVersion,
      license,
      repository: extractRepositoryUrl(pkg),
      licenseText,
      noticeText,
    });
  }

  // Include pinned DuckDB-WASM signed extensions served from /duckdb/ext/.
  const pinsPath = join(rootDir, 'packages/engines/duckdb.pins.json');
  if (existsSync(pinsPath)) {
    const pins = readJson<DuckDBPinsFile>(pinsPath);
    const revision = pins.extensions?.revision ?? 'unknown';
    const platform = pins.extensions?.platform ?? 'wasm_eh';
    for (const ext of pins.extensions?.pinned ?? []) {
      const extKey = `${ext.name}@${revision}`;
      const extMeta = PINNED_EXTENSION_LICENSES[extKey];
      if (!extMeta) {
        licenseFailures.push(
          `duckdb-extension-${ext.name}@${revision}: missing pinned license entry in PINNED_EXTENSION_LICENSES`,
        );
        continue;
      }
      if (!isPermissiveLicense(extMeta.license)) {
        licenseFailures.push(
          `duckdb-extension-${ext.name}@${revision}: ${extMeta.license}`,
        );
        continue;
      }
      const name = `duckdb-extension-${ext.name}`;
      const version = `${revision} (${platform})`;
      collected.set(`${name}@${version}`, {
        name,
        version,
        license: extMeta.license,
        repository: extMeta.repository,
        licenseText: extMeta.licenseText,
        noticeText: [
          `Signed DuckDB ${ext.name} extension (${revision}, ${platform}), SHA-256: ${ext.sha256}`,
          `License text pinned from ${extMeta.licenseSourceUrl}`,
        ].join('\n'),
      });
    }
  }

  // Include the self-hosted fonts in apps/site/src/fonts/ (issue #137), checked against their pins.
  const fontsDir = join(siteDir, 'src/fonts');
  const fontPinsPath = join(fontsDir, 'fonts.pins.json');
  if (existsSync(fontPinsPath)) {
    for (const font of readJson<FontPinsFile>(fontPinsPath).fonts ?? []) {
      const key = `${font.name}@${font.version}`;
      if (!ALLOWED_FONT_LICENSES.has(font.license)) {
        licenseFailures.push(`font ${key}: ${font.license}`);
        continue;
      }
      const fontPath = join(fontsDir, font.file);
      const licensePath = join(fontsDir, font.licenseFile);
      if (!existsSync(fontPath) || !existsSync(licensePath)) {
        licenseFailures.push(`font ${key}: missing ${font.file} or ${font.licenseFile}`);
        continue;
      }
      const sha256 = createHash('sha256').update(readFileSync(fontPath)).digest('hex');
      if (sha256 !== font.sha256) {
        licenseFailures.push(`font ${key}: ${font.file} SHA-256 ${sha256} does not match its pin`);
        continue;
      }
      collected.set(key, {
        name: font.name,
        version: font.version,
        license: font.license,
        repository: font.repository,
        licenseText: readFileSync(licensePath, 'utf8').trim(),
        noticeText: `Self-hosted Latin subset (${font.file}), SHA-256: ${font.sha256}`,
      });
    }
  }

  if (licenseFailures.length > 0) {
    throw new Error(
      `Disallowed or missing license in bundled third-party dependencies:\n- ${licenseFailures.join('\n- ')}`,
    );
  }

  const entries = [...collected.values()].sort((a, b) => {
    const byName = a.name.localeCompare(b.name);
    return byName !== 0 ? byName : a.version.localeCompare(b.version);
  });

  const licenseCounts: Record<string, number> = {};
  for (const entry of entries) {
    licenseCounts[entry.license] = (licenseCounts[entry.license] ?? 0) + 1;
  }

  return {
    packageCount: entries.length,
    licenseCounts,
    entries,
  };
}

export function formatThirdPartyNoticesText(report: ThirdPartyNoticesReport): string {
  const divider = '='.repeat(78);
  const subDivider = '-'.repeat(78);
  const lines: string[] = [
    'DataOpsKit — Third-Party Software Notices',
    divider,
    'DataOpsKit itself is licensed under the MIT License (see LICENSE).',
    `This file lists the ${report.packageCount} third-party packages, signed WebAssembly`,
    'extensions and fonts bundled into or served by the DataOpsKit web application.',
    '',
  ];

  for (const entry of report.entries) {
    lines.push(subDivider);
    lines.push(`${entry.name} ${entry.version}`);
    lines.push(`License: ${entry.license}`);
    if (entry.repository) lines.push(`Source: ${entry.repository}`);
    lines.push('');
    lines.push(entry.licenseText);
    if (entry.noticeText) {
      lines.push('');
      lines.push('NOTICE:');
      lines.push(entry.noticeText);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}
