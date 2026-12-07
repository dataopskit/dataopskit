import { describe, expect, it } from 'vitest';
import { isGeneratedUserPath, safeExtension, userFilePath } from './files.ts';
import { lockProblems, resolveExtensionRepository, startupStatements, type LockCheckRow } from './lockdown.ts';
import { DUCKDB_PINS, engineAssetPaths, extensionPath } from './pins.ts';

const config = {
  extensionRepository: 'https://dataopskit.com/duckdb/ext',
  extensions: ['parquet', 'json'],
  memoryLimit: '1GB',
};

describe('startup lockdown (issue #15 order)', () => {
  it('runs the seven steps in order, ending with the lock', () => {
    expect(startupStatements(config)).toEqual([
      "SET custom_extension_repository = 'https://dataopskit.com/duckdb/ext'",
      'LOAD parquet',
      'LOAD json',
      "SET memory_limit = '1GB'",
      'SET autoinstall_known_extensions = false',
      'SET autoload_known_extensions = false',
      "SET allowed_directories = ['/user/']",
      'SET enable_external_access = false',
      'SET lock_configuration = true',
    ]);
  });

  it('refuses values that could change the SQL', () => {
    expect(() => startupStatements({ ...config, memoryLimit: "1GB'; SET x = 1; --" })).toThrow(/memory limit/);
    expect(() => startupStatements({ ...config, extensions: ['json; INSTALL httpfs'] })).toThrow(/extension name/);
    expect(() => startupStatements({ ...config, extensionRepository: "https://a.test/x'y" })).toThrow(/quotes/);
    expect(() => startupStatements({ ...config, extensionRepository: 'file:///tmp/ext' })).toThrow(/http/);
  });

  it('keeps the extension repository on the page origin', () => {
    expect(resolveExtensionRepository('https://dataopskit.com', '/duckdb/ext')).toBe('https://dataopskit.com/duckdb/ext');
    expect(resolveExtensionRepository('http://127.0.0.1:4321/', '/duckdb/ext/')).toBe('http://127.0.0.1:4321/duckdb/ext');
    expect(() => resolveExtensionRepository('https://dataopskit.com', 'https://extensions.duckdb.org')).toThrow();
    expect(() => resolveExtensionRepository('https://dataopskit.com', '//evil.test/ext')).toThrow();
    expect(() => resolveExtensionRepository('https://dataopskit.com', '/duckdb/ext?x=1')).toThrow();
    expect(() => resolveExtensionRepository('file:///', '/duckdb/ext')).toThrow();
  });

  it('accepts only a fully locked engine', () => {
    const locked: LockCheckRow = {
      lock_configuration: 'true',
      enable_external_access: 'false',
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
      allow_unsigned_extensions: 'false',
      allowed_directories: '[/user/]',
      custom_extension_repository: config.extensionRepository,
      loaded_extensions: 'core_functions,json,parquet',
    };
    expect(lockProblems(locked, config)).toEqual([]);
    expect(lockProblems({ ...locked, lock_configuration: 'false' }, config)).toEqual([
      'lock_configuration is false, expected true',
    ]);
    expect(lockProblems({ ...locked, allow_unsigned_extensions: 'true' }, config)).toHaveLength(1);
    expect(lockProblems({ ...locked, allowed_directories: '[/user/, /]' }, config)).toHaveLength(1);
    expect(lockProblems({ ...locked, loaded_extensions: 'core_functions,parquet' }, config)).toEqual([
      'extension json is not loaded',
    ]);
  });
});

describe('user file paths', () => {
  it('generates paths under /user/ and keeps only a safe extension', () => {
    expect(userFilePath(1, 'orders.parquet')).toBe('/user/f1.parquet');
    expect(userFilePath(2, 'Sales Q3.CSV')).toBe('/user/f2.csv');
    expect(userFilePath(3, 'log.ndjson.gz')).toBe('/user/f3.ndjson.gz');
    expect(userFilePath(4, "x'); DROP TABLE t; --.csv")).toBe('/user/f4.csv');
    expect(userFilePath(5, '../../etc/passwd')).toBe('/user/f5');
    expect(userFilePath(6, 'no-extension')).toBe('/user/f6');
    expect(safeExtension('a.tsv')).toBe('.tsv');
    expect(safeExtension('évil.çsv')).toBe('');
    expect(() => userFilePath(0, 'a.csv')).toThrow();
  });

  it('recognises only generated paths', () => {
    expect(isGeneratedUserPath('/user/f12.csv')).toBe(true);
    expect(isGeneratedUserPath('/user/f1.csv.gz')).toBe(true);
    expect(isGeneratedUserPath('/user/../f1.csv')).toBe(false);
    expect(isGeneratedUserPath('/tmp/f1.csv')).toBe(false);
  });
});

describe('pinned engine paths', () => {
  it('serves every engine file under /duckdb/ in the layout DuckDB requests', () => {
    expect(DUCKDB_PINS.version).toBe('1.32.0');
    expect(DUCKDB_PINS.bundle).toBe('eh');
    expect(extensionPath('json')).toBe('/duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm');
    expect(engineAssetPaths()).toEqual([
      '/duckdb/1.32.0/duckdb-browser-eh.worker.js',
      '/duckdb/1.32.0/duckdb-eh.wasm',
      '/duckdb/ext/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm',
      '/duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm',
    ]);
  });

  it('ships only parquet and json (icu and avro stay out, Q-013 rules 6 and 7)', () => {
    expect(DUCKDB_PINS.extensions.pinned.map((e) => e.name)).toEqual(['parquet', 'json']);
  });
});
