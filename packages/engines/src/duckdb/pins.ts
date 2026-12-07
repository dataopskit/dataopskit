import pinsJson from '../../duckdb.pins.json' with { type: 'json' };

export interface PinnedEngineFile {
  role: 'worker' | 'wasm';
  /** Path inside the npm package. */
  from: string;
  /** Same-origin path the site serves it at. */
  path: string;
  sha256: string;
  /**
   * Decoded size in bytes. Pinned for the WASM file, the one big download: the progress bar
   * measures DuckDB's decoded byte count against it, because Content-Length counts compressed
   * bytes (#188). The build checks it against the file.
   */
  bytes?: number;
  /** Shipped only as .br and .gz, served by the site Worker with Content-Encoding. */
  precompressed: boolean;
}

export interface PinnedExtension {
  name: string;
  sha256: string;
}

export interface DuckDBPins {
  package: string;
  version: string;
  bundle: string;
  files: PinnedEngineFile[];
  extensions: {
    source: string;
    repositoryPath: string;
    revision: string;
    platform: string;
    pinned: PinnedExtension[];
  };
}

export const DUCKDB_PINS = pinsJson as DuckDBPins;

function fileFor(role: PinnedEngineFile['role']): PinnedEngineFile {
  const file = DUCKDB_PINS.files.find((f) => f.role === role);
  if (!file) throw new Error(`duckdb.pins.json has no ${role} entry`);
  return file;
}

/** Same-origin path of an extension, in the layout DuckDB requests from its repository. */
export function extensionPath(name: string, pins: DuckDBPins = DUCKDB_PINS): string {
  const { repositoryPath, revision, platform } = pins.extensions;
  return `${repositoryPath}/${revision}/${platform}/${name}.duckdb_extension.wasm`;
}

/** Every same-origin path the engine requests while starting, in request order. */
export function engineAssetPaths(pins: DuckDBPins = DUCKDB_PINS): string[] {
  return [
    fileFor('worker').path,
    fileFor('wasm').path,
    ...pins.extensions.pinned.map((e) => extensionPath(e.name, pins)),
  ];
}

export const DUCKDB_WORKER_PATH = fileFor('worker').path;
export const DUCKDB_WASM_PATH = fileFor('wasm').path;
export const DUCKDB_WASM_BYTES = fileFor('wasm').bytes ?? 0;
export const DUCKDB_EXTENSIONS = DUCKDB_PINS.extensions.pinned.map((e) => e.name);
