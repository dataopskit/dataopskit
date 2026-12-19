import type { TomlDate } from 'smol-toml';

export type ConfigFormat = 'yaml' | 'json' | 'toml';
export type SourceFormat = 'auto' | ConfigFormat;

export interface ConfigInt {
  readonly kind: 'int';
  readonly value: bigint;
  readonly raw: string;
}

export interface ConfigFloat {
  readonly kind: 'float';
  readonly value: number;
  readonly raw: string;
}

export interface ConfigDate {
  readonly kind: 'date';
  readonly iso: string;
  readonly tomlDate: TomlDate;
}

export type ConfigMap = Map<string, ConfigValue>;

export type ConfigValue =
  | null
  | boolean
  | string
  | ConfigInt
  | ConfigFloat
  | ConfigDate
  | ConfigValue[]
  | ConfigMap;

export function isConfigInt(value: ConfigValue): value is ConfigInt {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'int';
}

export function isConfigFloat(value: ConfigValue): value is ConfigFloat {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'float';
}

export function isConfigDate(value: ConfigValue): value is ConfigDate {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'date';
}

export function isConfigMap(value: ConfigValue): value is ConfigMap {
  return value instanceof Map;
}

export class ConfigParseError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly line?: number,
    readonly column?: number,
  ) {
    super(message);
  }
}

export const MAX_INPUT_BYTES = 1 * 1024 * 1024; // 1 MiB UTF-8
export const LIVE_INPUT_BYTES = 64 * 1024; // 64 KiB for live-as-you-type
export const MAX_DEPTH = 128;
export const MAX_VALUES = 200_000;
export const MAX_SAFE_BIGINT = 9_007_199_254_740_991n;
export const MIN_SAFE_BIGINT = -9_007_199_254_740_991n;
export const MAX_TOML_INT64 = 9_223_372_036_854_775_807n;
export const MIN_TOML_INT64 = -9_223_372_036_854_775_808n;
