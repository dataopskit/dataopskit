/**
 * Engine startup and lockdown (Q-009 design rule 1, Q-013 design rules 1 and 8).
 * Pure: builds and checks the SQL. engine.ts runs it in the worker.
 */

export const USER_DIR = '/user/';

/** Default cap on DuckDB's buffer memory. Set before the lock, since the lock freezes it. */
export const DEFAULT_MEMORY_LIMIT = '1GB';

export interface StartupConfig {
  /** Absolute URL of the same-origin extension repository, without a trailing slash. */
  extensionRepository: string;
  /** Extensions to LOAD before the lock, in order. */
  extensions: readonly string[];
  /** DuckDB memory_limit, e.g. "1GB". */
  memoryLimit: string;
}

const EXTENSION_NAME = /^[a-z][a-z0-9_]*$/;
const MEMORY_LIMIT = /^\d{1,6}(?:\.\d{1,3})?\s?(?:KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i;

/** Quotes a SQL string literal. Only ever used on values this module validated. */
export function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Resolves the extension repository against the site origin and refuses anything that
 * is not on that exact origin: the engine never loads code from another site.
 */
export function resolveExtensionRepository(origin: string, repositoryPath: string): string {
  const base = new URL(origin);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error(`Engine origin must be http(s), got ${base.protocol}`);
  }
  if (!repositoryPath.startsWith('/') || repositoryPath.startsWith('//')) {
    throw new Error('Extension repository must be a same-origin absolute path.');
  }
  const url = new URL(repositoryPath, base.origin);
  if (url.origin !== base.origin || url.search !== '' || url.hash !== '') {
    throw new Error('Extension repository must be a same-origin path without a query or hash.');
  }
  return url.href.replace(/\/+$/, '');
}

export function validateStartupConfig(config: StartupConfig): void {
  const repo = new URL(config.extensionRepository);
  if (repo.protocol !== 'https:' && repo.protocol !== 'http:') {
    throw new Error('Extension repository must be an http(s) URL.');
  }
  if (config.extensionRepository.includes("'")) {
    throw new Error('Extension repository URL must not contain quotes.');
  }
  for (const name of config.extensions) {
    if (!EXTENSION_NAME.test(name)) throw new Error(`Invalid extension name: ${name}`);
  }
  if (!MEMORY_LIMIT.test(config.memoryLimit)) {
    throw new Error(`Invalid memory limit: ${config.memoryLimit}`);
  }
}

/**
 * The startup statements, in the order issue #15 fixes:
 * 1. extension repository → 2. LOAD each extension → 3. memory_limit →
 * 4. autoinstall/autoload off → 5. allowed_directories → 6. external access off → 7. lock.
 * Nothing user-provided runs before the last statement succeeds.
 */
export function startupStatements(config: StartupConfig): string[] {
  validateStartupConfig(config);
  return [
    `SET custom_extension_repository = ${sqlString(config.extensionRepository)}`,
    ...config.extensions.map((name) => `LOAD ${name}`),
    `SET memory_limit = ${sqlString(config.memoryLimit)}`,
    'SET autoinstall_known_extensions = false',
    'SET autoload_known_extensions = false',
    `SET allowed_directories = [${sqlString(USER_DIR)}]`,
    'SET enable_external_access = false',
    'SET lock_configuration = true',
  ];
}

/** Read back after the lock. Every value must match, or the engine is never offered. */
export const LOCK_CHECK_SQL = `SELECT
  current_setting('lock_configuration')::VARCHAR AS lock_configuration,
  current_setting('enable_external_access')::VARCHAR AS enable_external_access,
  current_setting('autoinstall_known_extensions')::VARCHAR AS autoinstall_known_extensions,
  current_setting('autoload_known_extensions')::VARCHAR AS autoload_known_extensions,
  current_setting('allow_unsigned_extensions')::VARCHAR AS allow_unsigned_extensions,
  current_setting('allowed_directories')::VARCHAR AS allowed_directories,
  current_setting('custom_extension_repository')::VARCHAR AS custom_extension_repository,
  (SELECT string_agg(extension_name, ',' ORDER BY extension_name) FROM duckdb_extensions() WHERE loaded)::VARCHAR AS loaded_extensions`;

export interface LockCheckRow {
  lock_configuration: unknown;
  enable_external_access: unknown;
  autoinstall_known_extensions: unknown;
  autoload_known_extensions: unknown;
  allow_unsigned_extensions: unknown;
  allowed_directories: unknown;
  custom_extension_repository: unknown;
  loaded_extensions: unknown;
}

/** Returns the problems found; an empty list means the engine is locked as intended. */
export function lockProblems(row: LockCheckRow, config: StartupConfig): string[] {
  const problems: string[] = [];
  const expect = (name: keyof LockCheckRow, value: string) => {
    if (String(row[name]) !== value) problems.push(`${name} is ${String(row[name])}, expected ${value}`);
  };
  expect('lock_configuration', 'true');
  expect('enable_external_access', 'false');
  expect('autoinstall_known_extensions', 'false');
  expect('autoload_known_extensions', 'false');
  expect('allow_unsigned_extensions', 'false');
  expect('allowed_directories', `[${USER_DIR}]`);
  expect('custom_extension_repository', config.extensionRepository);
  const loaded = new Set(String(row.loaded_extensions ?? '').split(','));
  for (const name of config.extensions) {
    if (!loaded.has(name)) problems.push(`extension ${name} is not loaded`);
  }
  return problems;
}
