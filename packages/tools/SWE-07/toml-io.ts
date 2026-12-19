/**
 * Pinned TOML 1.0 wrapper using `smol-toml@1.9.1`.
 * Preserves exact 64-bit integers via BigInt, native TOML dates/times via TomlDate,
 * rejects duplicate keys with line/column, detects TOML `#` comments outside strings,
 * and rejects nulls, non-table roots, and out-of-range integers when writing TOML.
 * Pure TypeScript, no DOM.
 */
import { parse, stringify, TomlDate, TomlError } from 'smol-toml';
import {
  ConfigParseError,
  isConfigDate,
  isConfigFloat,
  isConfigInt,
  isConfigMap,
  MAX_DEPTH,
  MAX_TOML_INT64,
  MAX_VALUES,
  MIN_TOML_INT64,
  type ConfigMap,
  type ConfigValue,
} from './types.ts';

export interface TomlReadReport {
  value: ConfigMap;
  hasComments: boolean;
  dateCount: number;
}

/**
 * Scan TOML source to detect whether at least one `#` comment appears outside
 * of basic ("...", """...""") and literal ('...', '''...''') strings.
 */
export function hasTomlComments(text: string): boolean {
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i]!;
    if (ch === '#') return true;
    if (ch === '"') {
      if (text.startsWith('"""', i)) {
        i += 3;
        while (i < len) {
          if (text[i] === '\\') {
            i += 2;
            continue;
          }
          if (text.startsWith('"""', i)) {
            i += 3;
            // Handle up to 2 extra quotes at end of multiline string ("""""")
            while (i < len && text[i] === '"') i++;
            break;
          }
          i++;
        }
      } else {
        i++;
        while (i < len && text[i] !== '\n') {
          if (text[i] === '\\') {
            i += 2;
            continue;
          }
          if (text[i] === '"') {
            i++;
            break;
          }
          i++;
        }
      }
      continue;
    }
    if (ch === "'") {
      if (text.startsWith("'''", i)) {
        i += 3;
        while (i < len) {
          if (text.startsWith("'''", i)) {
            i += 3;
            while (i < len && text[i] === "'") i++;
            break;
          }
          i++;
        }
      } else {
        i++;
        while (i < len && text[i] !== '\n') {
          if (text[i] === "'") {
            i++;
            break;
          }
          i++;
        }
      }
      continue;
    }
    i++;
  }
  return false;
}

export function parseTomlDocument(rawText: string): TomlReadReport {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const hasComments = hasTomlComments(text);

  // Reject blank or comment-only TOML inputs so Clear/empty behaves consistently.
  const stripped = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*#.*$/, '').trim())
    .join('');
  if (!stripped) {
    throw new ConfigParseError('EMPTY_INPUT', 'TOML input is empty or contains only comments.');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parse(text, {
      integersAsBigInt: true,
      useLegacyDate: true,
      unsafeKeyBehaviour: 'keep',
      maxDepth: MAX_DEPTH,
    });
  } catch (err) {
    if (err instanceof TomlError) {
      const isDup = /redefine|duplicate|already exists|cannot overwrite/i.test(err.message);
      const cleanMsg = err.message.split('\n')[0] ?? err.message;
      throw new ConfigParseError(
        isDup ? 'DUPLICATE_KEY' : 'INVALID_TOML',
        `Line ${err.line}, column ${err.column}: ${cleanMsg}`,
        err.line,
        err.column,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigParseError('INVALID_TOML', msg);
  }

  let values = 0;
  let dateCount = 0;

  function convert(node: unknown, depth: number): ConfigValue {
    if (++values > MAX_VALUES) {
      throw new ConfigParseError(
        'VALUE_LIMIT',
        `TOML document exceeds the ${MAX_VALUES.toLocaleString('en-US')} value limit.`,
      );
    }
    if (depth > MAX_DEPTH) {
      throw new ConfigParseError('DEPTH_LIMIT', `TOML nesting exceeds the ${MAX_DEPTH}-level limit.`);
    }
    if (typeof node === 'boolean' || typeof node === 'string') return node;
    if (typeof node === 'bigint') {
      return { kind: 'int', value: node, raw: node.toString() };
    }
    if (typeof node === 'number') {
      const raw = Number.isNaN(node) ? 'nan' : !Number.isFinite(node) ? (node < 0 ? '-inf' : 'inf') : String(node);
      return { kind: 'float', value: node, raw };
    }
    if (node instanceof TomlDate) {
      dateCount++;
      return { kind: 'date', iso: node.toISOString(), tomlDate: node };
    }
    if (Array.isArray(node)) {
      return node.map((item) => convert(item, depth + 1));
    }
    if (node && typeof node === 'object') {
      const map: ConfigMap = new Map();
      for (const key of Object.keys(node)) {
        map.set(key, convert((node as Record<string, unknown>)[key], depth + 1));
      }
      return map;
    }
    return null;
  }

  const root = convert(parsed, 0);
  if (!isConfigMap(root)) {
    throw new ConfigParseError('TOML_ROOT_TABLE_REQUIRED', 'TOML root must be a table.');
  }

  return { value: root, hasComments, dateCount };
}

/**
 * Serialize a ConfigValue to TOML 1.0 text.
 * Rejects non-table roots, null values (TOML has no null type), and integers outside
 * TOML 1.0's signed 64-bit range [-2^63, 2^63 - 1].
 */
export function stringifyTomlFromConfig(root: ConfigValue): string {
  if (!isConfigMap(root)) {
    const kind =
      root === null
        ? 'null'
        : Array.isArray(root)
          ? 'an array'
          : typeof root === 'string'
            ? 'a string'
            : typeof root === 'boolean'
              ? 'a boolean'
              : 'a scalar value';
    throw new ConfigParseError(
      'TOML_ROOT_TABLE_REQUIRED',
      `TOML requires a single top-level table (object), but the root value is ${kind}. Wrap it in an object (for example, { "items": [...] }) before converting to TOML.`,
    );
  }

  const nullPaths: string[] = [];
  const outOfRangeInts: string[] = [];

  function toPlain(node: ConfigValue, depth: number, path: string): unknown {
    if (depth > MAX_DEPTH) {
      throw new ConfigParseError('DEPTH_LIMIT', `TOML output nesting exceeds the ${MAX_DEPTH}-level limit.`);
    }
    if (node === null) {
      if (nullPaths.length < 5) nullPaths.push(path);
      return null;
    }
    if (typeof node === 'boolean' || typeof node === 'string') return node;
    if (isConfigInt(node)) {
      if (node.value > MAX_TOML_INT64 || node.value < MIN_TOML_INT64) {
        if (outOfRangeInts.length < 5) outOfRangeInts.push(`${path} (${node.value.toString()})`);
      }
      return node.value;
    }
    if (isConfigFloat(node)) return node.value;
    if (isConfigDate(node)) return node.tomlDate;
    if (Array.isArray(node)) {
      return node.map((item, idx) => toPlain(item, depth + 1, `${path}[${idx}]`));
    }
    if (isConfigMap(node)) {
      const obj = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of node.entries()) {
        const childPath = /^[A-Za-z0-9_-]+$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`;
        Object.defineProperty(obj, k, {
          value: toPlain(v, depth + 1, childPath),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return obj;
    }
    return null;
  }

  const plain = toPlain(root, 0, '$');

  if (nullPaths.length > 0) {
    const extra = nullPaths.length >= 5 ? ' (and possibly more)' : '';
    throw new ConfigParseError(
      'TOML_NULL_UNSUPPORTED',
      `TOML has no null type, so null values cannot be written to TOML. Found null at ${nullPaths.join(', ')}${extra}. Remove or replace null fields before converting to TOML.`,
    );
  }

  if (outOfRangeInts.length > 0) {
    throw new ConfigParseError(
      'TOML_INT64_OUT_OF_RANGE',
      `TOML 1.0 integers must fit in signed 64-bit range (-9,223,372,036,854,775,808 to 9,223,372,036,854,775,807). Out-of-range integer at ${outOfRangeInts.join(', ')}.`,
    );
  }

  try {
    return stringify(plain, { maxDepth: MAX_DEPTH });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigParseError('TOML_SERIALIZE_ERROR', `Could not write TOML: ${msg}`);
  }
}
