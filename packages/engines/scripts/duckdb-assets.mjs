// Vendors and ships the pinned DuckDB-WASM engine files (D-024, D-025).
//
//   node packages/engines/scripts/duckdb-assets.mjs --out apps/site/dist
//
// - Engine files come from the installed @duckdb/duckdb-wasm package (lockfile integrity),
//   and must match the SHA-256 in duckdb.pins.json.
// - Extensions are downloaded once into vendor/ from the official repository, verified,
//   and only then kept. A cached file that no longer matches its pin fails the build.
// - Large files ship only as .br and .gz (the site Worker serves them with Content-Encoding).
//   Compressed copies are cached in vendor/compressed/ by SHA-256 and re-verified on use.
// - The output under <out>/duckdb/ must be exactly the pinned set: no extra files, no test copies.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, constants, gunzipSync, gzipSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ENGINES_DIR = resolve(HERE, '..');
export const PINS_FILE = join(ENGINES_DIR, 'duckdb.pins.json');
export const DEFAULT_VENDOR_DIR = join(ENGINES_DIR, 'vendor');
export const FILE_LIMIT_BYTES = 25 * 1024 * 1024;

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function readPins(file = PINS_FILE) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function verifyPin(bytes, expected, label) {
  const actual = sha256(bytes);
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`);
  }
  return bytes;
}

export function extensionFileName(name) {
  return `${name}.duckdb_extension.wasm`;
}

/** Served path of an extension: {repository}/{revision}/{platform}/{name}.duckdb_extension.wasm */
export function extensionServedPath(pins, name) {
  const { repositoryPath, revision, platform } = pins.extensions;
  return `${repositoryPath}/${revision}/${platform}/${extensionFileName(name)}`;
}

/** Every file the build must write under <out>, relative to <out>, sorted. */
export function expectedOutputs(pins) {
  const out = [];
  for (const file of pins.files) {
    const rel = file.path.replace(/^\//, '');
    if (file.precompressed) out.push(`${rel}.br`, `${rel}.gz`);
    else out.push(rel);
  }
  for (const ext of pins.extensions.pinned) {
    const rel = extensionServedPath(pins, ext.name).replace(/^\//, '');
    out.push(`${rel}.br`, `${rel}.gz`);
  }
  return out.sort();
}

export function validatePins(pins) {
  const problems = [];
  const hex = /^[0-9a-f]{64}$/;
  for (const file of pins.files ?? []) {
    if (!file.path?.startsWith('/duckdb/')) problems.push(`${file.role}: path must be under /duckdb/`);
    if (!hex.test(file.sha256 ?? '')) problems.push(`${file.role}: invalid sha256`);
    if (file.bytes !== undefined && !(Number.isInteger(file.bytes) && file.bytes > 0)) {
      problems.push(`${file.role}: bytes must be a positive integer`);
    }
  }
  // The download progress bar measures against the decoded size (#188).
  if (!(pins.files ?? []).some((f) => f.role === 'wasm' && f.bytes !== undefined)) problems.push('wasm: bytes is required');
  if (!pins.extensions?.repositoryPath?.startsWith('/duckdb/')) problems.push('extensions.repositoryPath must be under /duckdb/');
  for (const ext of pins.extensions?.pinned ?? []) {
    if (!/^[a-z][a-z0-9_]*$/.test(ext.name ?? '')) problems.push(`invalid extension name ${ext.name}`);
    if (!hex.test(ext.sha256 ?? '')) problems.push(`${ext.name}: invalid sha256`);
  }
  if (problems.length) throw new Error(`Invalid duckdb.pins.json:\n${problems.join('\n')}`);
}

/**
 * Returns the verified bytes of a pinned extension, downloading it into vendor/ on first use.
 * A download is written to a temporary file and only renamed into place once it matches.
 */
export async function vendorExtension({ pins, ext, vendorDir = DEFAULT_VENDOR_DIR, fetchImpl = fetch, log = () => {} }) {
  const { source, revision, platform } = pins.extensions;
  const local = join(vendorDir, revision, platform, extensionFileName(ext.name));
  if (existsSync(local)) {
    try {
      return verifyPin(readFileSync(local), ext.sha256, `vendored ${relative(process.cwd(), local)}`);
    } catch (error) {
      throw new Error(`${error.message}\nThe vendored file does not match its pin. Delete it to download it again.`);
    }
  }
  const url = `${source}/${revision}/${platform}/${extensionFileName(ext.name)}`;
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`Download failed: ${url} → HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  verifyPin(bytes, ext.sha256, url);
  mkdirSync(dirname(local), { recursive: true });
  const tmp = `${local}.${process.pid}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, local);
  log(`Downloaded and verified ${url}`);
  return bytes;
}

/** Brotli (quality 11) and gzip (level 9) copies, cached by SHA-256 and checked by decoding. */
export function compressedCopies(bytes, expectedSha, cacheDir) {
  const brPath = join(cacheDir, `${expectedSha}.br`);
  const gzPath = join(cacheDir, `${expectedSha}.gz`);
  if (existsSync(brPath) && existsSync(gzPath)) {
    const br = readFileSync(brPath);
    const gz = readFileSync(gzPath);
    if (sha256(brotliDecompressSync(br)) === expectedSha && sha256(gunzipSync(gz)) === expectedSha) {
      return { br, gz };
    }
  }
  const br = brotliCompressSync(bytes, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length },
  });
  const gz = gzipSync(bytes, { level: 9 });
  verifyPin(brotliDecompressSync(br), expectedSha, 'brotli round trip');
  verifyPin(gunzipSync(gz), expectedSha, 'gzip round trip');
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(brPath, br);
  writeFileSync(gzPath, gz);
  return { br, gz };
}

function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(relative(base, full).split('\\').join('/'));
  }
  return out;
}

/** Fails unless <out>/duckdb holds exactly the pinned outputs, each under the per-file limit. */
export function assertShippedSet(outDir, pins) {
  const actual = listFiles(join(outDir, 'duckdb')).map((f) => `duckdb/${f}`).sort();
  const expected = expectedOutputs(pins);
  const extra = actual.filter((f) => !expected.includes(f));
  const missing = expected.filter((f) => !actual.includes(f));
  const tooBig = actual.filter((f) => statSync(join(outDir, f)).size > FILE_LIMIT_BYTES);
  if (extra.length || missing.length || tooBig.length) {
    throw new Error(
      [
        extra.length ? `Unexpected files under duckdb/: ${extra.join(', ')}` : '',
        missing.length ? `Missing files under duckdb/: ${missing.join(', ')}` : '',
        tooBig.length ? `Over the 25 MiB per-file limit: ${tooBig.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  return actual;
}

/** The installed package's folder (its exports map does not expose package.json). */
export function findPackageDir(name) {
  let dir = dirname(fileURLToPath(import.meta.resolve(name)));
  for (;;) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === name) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`Cannot find the installed ${name} package. Run npm ci.`);
    dir = parent;
  }
}

export async function buildDuckDBAssets({
  outDir,
  pins = readPins(),
  packageDir,
  vendorDir = DEFAULT_VENDOR_DIR,
  fetchImpl = fetch,
  log = () => {},
}) {
  validatePins(pins);
  const pkgDir = packageDir ?? findPackageDir(pins.package);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  if (pkg.version !== pins.version) {
    throw new Error(`Installed ${pins.package} is ${pkg.version}, but duckdb.pins.json pins ${pins.version}. Run npm ci.`);
  }

  // Verify everything before writing anything.
  const items = [];
  for (const file of pins.files) {
    const bytes = verifyPin(readFileSync(join(pkgDir, file.from)), file.sha256, `${pins.package}/${file.from}`);
    if (file.bytes !== undefined && bytes.length !== file.bytes) {
      throw new Error(`${pins.package}/${file.from}: ${bytes.length} bytes, but duckdb.pins.json says ${file.bytes}`);
    }
    items.push({ path: file.path, sha256: file.sha256, bytes, precompressed: file.precompressed });
  }
  for (const ext of pins.extensions.pinned) {
    const bytes = await vendorExtension({ pins, ext, vendorDir, fetchImpl, log });
    items.push({ path: extensionServedPath(pins, ext.name), sha256: ext.sha256, bytes, precompressed: true });
  }

  rmSync(join(outDir, 'duckdb'), { recursive: true, force: true });
  const report = [];
  for (const item of items) {
    const target = join(outDir, item.path.replace(/^\//, ''));
    mkdirSync(dirname(target), { recursive: true });
    if (item.precompressed) {
      const { br, gz } = compressedCopies(item.bytes, item.sha256, join(vendorDir, 'compressed'));
      writeFileSync(`${target}.br`, br);
      writeFileSync(`${target}.gz`, gz);
      report.push({ path: item.path, sha256: item.sha256, rawBytes: item.bytes.length, brBytes: br.length, gzBytes: gz.length });
    } else {
      writeFileSync(target, item.bytes);
      report.push({ path: item.path, sha256: item.sha256, rawBytes: item.bytes.length });
    }
  }
  assertShippedSet(outDir, pins);
  return report;
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const i = process.argv.indexOf('--out');
  const outArg = i >= 0 ? process.argv[i + 1] : undefined;
  if (!outArg) {
    console.error('Usage: node duckdb-assets.mjs --out <site build directory>');
    process.exit(2);
  }
  try {
    const report = await buildDuckDBAssets({ outDir: resolve(outArg), log: (m) => console.log(`[duckdb-assets] ${m}`) });
    const mib = (n) => (n / 1048576).toFixed(2);
    for (const r of report) {
      const sizes = r.brBytes ? `${mib(r.rawBytes)} MiB raw · ${mib(r.brBytes)} br · ${mib(r.gzBytes)} gz` : `${mib(r.rawBytes)} MiB`;
      console.log(`[duckdb-assets] ${r.path} · ${sizes} · sha256 ok`);
    }
  } catch (error) {
    console.error(`[duckdb-assets] ${error.message}`);
    process.exit(1);
  }
}
