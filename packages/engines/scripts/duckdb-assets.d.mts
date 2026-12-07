// Types for duckdb-assets.mjs, so Vitest and the type check can import it.
export interface PinsFile {
  package: string;
  version: string;
  bundle: string;
  files: Array<{ role: string; from: string; path: string; sha256: string; bytes?: number; precompressed: boolean }>;
  extensions: {
    source: string;
    repositoryPath: string;
    revision: string;
    platform: string;
    pinned: Array<{ name: string; sha256: string }>;
  };
}
export interface AssetReport {
  path: string;
  sha256: string;
  rawBytes: number;
  brBytes?: number;
  gzBytes?: number;
}
type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
export declare const ENGINES_DIR: string;
export declare const PINS_FILE: string;
export declare const DEFAULT_VENDOR_DIR: string;
export declare const FILE_LIMIT_BYTES: number;
export declare function sha256(bytes: Uint8Array): string;
export declare function readPins(file?: string): PinsFile;
export declare function verifyPin<T extends Uint8Array>(bytes: T, expected: string, label: string): T;
export declare function extensionFileName(name: string): string;
export declare function extensionServedPath(pins: PinsFile, name: string): string;
export declare function expectedOutputs(pins: PinsFile): string[];
export declare function validatePins(pins: PinsFile): void;
export declare function vendorExtension(options: {
  pins: PinsFile;
  ext: { name: string; sha256: string };
  vendorDir?: string;
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
}): Promise<Uint8Array>;
export declare function compressedCopies(bytes: Uint8Array, expectedSha: string, cacheDir: string): { br: Uint8Array; gz: Uint8Array };
export declare function assertShippedSet(outDir: string, pins: PinsFile): string[];
export declare function findPackageDir(name: string): string;
export declare function buildDuckDBAssets(options: {
  outDir: string;
  pins?: PinsFile;
  packageDir?: string;
  vendorDir?: string;
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
}): Promise<AssetReport[]>;
