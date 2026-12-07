import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertShippedSet,
  buildDuckDBAssets,
  ENGINES_DIR,
  expectedOutputs,
  readPins,
  sha256,
  validatePins,
  vendorExtension,
  verifyPin,
  type PinsFile,
} from './duckdb-assets.mjs';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dok-duckdb-assets-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const enc = (s: string) => new TextEncoder().encode(s);
/** Returns a copy with one byte flipped. */
function flipByte(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index] = (copy[index] ?? 0) ^ 0xff;
  return copy;
}
const WORKER = enc('/* worker */');
const WASM = enc('wasm bytes '.repeat(100));
const EXT = enc('signed extension bytes');

function fakePins(extSha = sha256(EXT)): PinsFile {
  return {
    package: 'fake-duckdb',
    version: '9.9.9',
    bundle: 'eh',
    files: [
      { role: 'worker', from: 'dist/w.js', path: '/duckdb/9.9.9/w.js', sha256: sha256(WORKER), precompressed: false },
      { role: 'wasm', from: 'dist/e.wasm', path: '/duckdb/9.9.9/e.wasm', sha256: sha256(WASM), bytes: WASM.length, precompressed: true },
    ],
    extensions: {
      source: 'https://extensions.example',
      repositoryPath: '/duckdb/ext',
      revision: 'v9',
      platform: 'wasm_eh',
      pinned: [{ name: 'json', sha256: extSha }],
    },
  };
}

function fakePackage(wasm: Uint8Array = WASM): string {
  const dir = tempDir();
  mkdirSync(join(dir, 'dist'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fake-duckdb', version: '9.9.9' }));
  writeFileSync(join(dir, 'dist/w.js'), WORKER);
  writeFileSync(join(dir, 'dist/e.wasm'), wasm);
  return dir;
}

function fetchReturning(bytes: Uint8Array) {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    return { ok: true, status: 200, arrayBuffer: async () => bytes.slice().buffer };
  };
  return { fetchImpl, calls };
}

describe('the real pin file', () => {
  it('is valid and lists exactly the shipped outputs', () => {
    const pins = readPins();
    expect(() => validatePins(pins)).not.toThrow();
    expect(expectedOutputs(pins)).toEqual([
      'duckdb/1.32.0/duckdb-browser-eh.worker.js',
      'duckdb/1.32.0/duckdb-eh.wasm.br',
      'duckdb/1.32.0/duckdb-eh.wasm.gz',
      'duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm.br',
      'duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm.gz',
      'duckdb/ext/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm.br',
      'duckdb/ext/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm.gz',
    ]);
  });

  it('refuses pins that would be served outside /duckdb/', () => {
    const pins = fakePins();
    pins.files[0]!.path = '/w.js';
    expect(() => validatePins(pins)).toThrow(/under \/duckdb\//);
  });

  it('pins the decoded WASM size the progress bar measures against (#188), matching the package file', () => {
    const pins = readPins();
    const wasm = pins.files.find((f) => f.role === 'wasm')!;
    // The workspace's hoisted install (findPackageDir uses import.meta.resolve, which Vitest lacks).
    const file = readFileSync(join(ENGINES_DIR, '..', '..', 'node_modules', pins.package, wasm.from));
    expect(wasm.bytes).toBe(file.length);
  });

  it('refuses a WASM pin without a valid byte count', () => {
    const missing = fakePins();
    delete missing.files[1]!.bytes;
    expect(() => validatePins(missing)).toThrow(/wasm: bytes is required/);
    const bad = fakePins();
    bad.files[1]!.bytes = 1.5;
    expect(() => validatePins(bad)).toThrow(/bytes must be a positive integer/);
  });
});

describe('SHA-256 pins', () => {
  it('fails on a single flipped byte', () => {
    const bytes = EXT.slice();
    expect(verifyPin(bytes, sha256(EXT), 'json')).toBe(bytes);
    expect(() => verifyPin(flipByte(EXT, EXT.length >> 1), sha256(EXT), 'json')).toThrow(/SHA-256 mismatch for json/);
  });

  it('downloads an extension once, verified, then reuses vendor/', async () => {
    const vendorDir = tempDir();
    const { fetchImpl, calls } = fetchReturning(EXT);
    const pins = fakePins();
    const ext = pins.extensions.pinned[0]!;
    await expect(vendorExtension({ pins, ext, vendorDir, fetchImpl })).resolves.toEqual(Buffer.from(EXT));
    await vendorExtension({ pins, ext, vendorDir, fetchImpl });
    expect(calls).toEqual(['https://extensions.example/v9/wasm_eh/json.duckdb_extension.wasm']);
  });

  it('never keeps a corrupted download', async () => {
    const vendorDir = tempDir();
    const { fetchImpl } = fetchReturning(flipByte(EXT, 3));
    const pins = fakePins();
    await expect(vendorExtension({ pins, ext: pins.extensions.pinned[0]!, vendorDir, fetchImpl })).rejects.toThrow(
      /SHA-256 mismatch/,
    );
    expect(existsSync(join(vendorDir, 'v9'))).toBe(false);
  });

  it('fails the build when a cached vendor file no longer matches its pin', async () => {
    const vendorDir = tempDir();
    const local = join(vendorDir, 'v9/wasm_eh/json.duckdb_extension.wasm');
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, enc('changed on disk'));
    const pins = fakePins();
    await expect(
      vendorExtension({ pins, ext: pins.extensions.pinned[0]!, vendorDir, fetchImpl: fetchReturning(EXT).fetchImpl }),
    ).rejects.toThrow(/does not match its pin/);
  });
});

describe('buildDuckDBAssets', () => {
  it('ships exactly the pinned set, pre-compressed where pinned, and each copy decodes to the pin', async () => {
    const outDir = tempDir();
    const report = await buildDuckDBAssets({
      outDir,
      pins: fakePins(),
      packageDir: fakePackage(),
      vendorDir: tempDir(),
      fetchImpl: fetchReturning(EXT).fetchImpl,
    });
    expect(report.map((r) => r.path)).toEqual([
      '/duckdb/9.9.9/w.js',
      '/duckdb/9.9.9/e.wasm',
      '/duckdb/ext/v9/wasm_eh/json.duckdb_extension.wasm',
    ]);
    expect(assertShippedSet(outDir, fakePins())).toEqual(expectedOutputs(fakePins()));
    expect(existsSync(join(outDir, 'duckdb/9.9.9/e.wasm'))).toBe(false);
    expect(sha256(brotliDecompressSync(readFileSync(join(outDir, 'duckdb/9.9.9/e.wasm.br'))))).toBe(sha256(WASM));
    expect(sha256(gunzipSync(readFileSync(join(outDir, 'duckdb/ext/v9/wasm_eh/json.duckdb_extension.wasm.gz'))))).toBe(
      sha256(EXT),
    );
  });

  it('writes nothing when an engine file differs from its pin', async () => {
    const outDir = tempDir();
    const changed = flipByte(WASM, 0);
    await expect(
      buildDuckDBAssets({
        outDir,
        pins: fakePins(),
        packageDir: fakePackage(changed),
        vendorDir: tempDir(),
        fetchImpl: fetchReturning(EXT).fetchImpl,
      }),
    ).rejects.toThrow(/SHA-256 mismatch for fake-duckdb\/dist\/e.wasm/);
    expect(existsSync(join(outDir, 'duckdb'))).toBe(false);
  });

  it('writes nothing when the pinned byte count is wrong', async () => {
    const outDir = tempDir();
    const pins = fakePins();
    pins.files[1]!.bytes = WASM.length + 1;
    await expect(
      buildDuckDBAssets({
        outDir,
        pins,
        packageDir: fakePackage(),
        vendorDir: tempDir(),
        fetchImpl: fetchReturning(EXT).fetchImpl,
      }),
    ).rejects.toThrow(new RegExp(`${WASM.length} bytes, but duckdb.pins.json says ${WASM.length + 1}`));
    expect(existsSync(join(outDir, 'duckdb'))).toBe(false);
  });

  it('refuses an output folder holding anything unpinned, such as a corrupted test copy', async () => {
    const outDir = tempDir();
    await buildDuckDBAssets({
      outDir,
      pins: fakePins(),
      packageDir: fakePackage(),
      vendorDir: tempDir(),
      fetchImpl: fetchReturning(EXT).fetchImpl,
    });
    const stray = join(outDir, 'duckdb/ext-tampered/v9/wasm_eh/json.duckdb_extension.wasm.br');
    mkdirSync(dirname(stray), { recursive: true });
    writeFileSync(stray, enc('x'));
    expect(() => assertShippedSet(outDir, fakePins())).toThrow(/Unexpected files under duckdb\/: duckdb\/ext-tampered/);
  });
});
