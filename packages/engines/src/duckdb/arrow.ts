/**
 * Arrow → JavaScript conversion for query results (D-016, Q-009 rule 5, Q-013 rule 5).
 *
 * Exact values never pass through a JS number:
 * - BIGINT/UBIGINT arrive as bigint and become decimal strings.
 * - DECIMAL arrives unscaled (128-bit words); the field's scale is applied here.
 * - With arrowLosslessConversion enabled, HUGEINT, UHUGEINT, TIMETZ, BIT, UUID and BOOLEAN
 *   carry Arrow extension metadata (`arrow.opaque` / `arrow.uuid` / `arrow.bool8`) and are
 *   decoded directly from their raw buffers. DuckDB omits extension metadata on MAP entry
 *   children, so callers pass `DESCRIBE` types when a schema contains a MAP.
 * - TIMESTAMP/TIME are read from the raw 64-bit buffer, so microseconds survive.
 *   Arrow's own getter returns milliseconds as a float and would drop them.
 * Everything else uses Arrow's getter, normalised to plain JSON-safe values.
 *
 * Output shapes:
 *   BIGINT "9007199254740993" · HUGEINT/UHUGEINT decimal strings · DECIMAL(10,2) "12.50"
 *   DATE "2024-02-29" · TIMESTAMP "2024-02-29T12:30:00" · TIMESTAMPTZ "2024-02-29T12:30:00Z"
 *   TIME "12:30:01.5" · TIMETZ "12:30:00+05:30" · BIT "101" · UUID "550e8400-..."
 *   INTERVAL "1 year 2 months 3 days 04:05:06" · BLOB "\xAA..." (DuckDB's text form)
 *   LIST → array · STRUCT → object · MAP → array of { key, value }
 */
import {
  DateUnit,
  IntervalUnit,
  makeVector,
  Precision,
  TimeUnit,
  Type,
  UnionMode,
  type Data,
  type DataType,
  type Field,
  type RecordBatch,
  type Schema,
} from 'apache-arrow';
import type { QueryColumn } from '@dataopskit/core';
import { parseDuckDBType, type DuckDBType } from './type-parse.ts';

// ---------------------------------------------------------------------------
// Exact numbers

/** Reads little-endian 32-bit words as a two's-complement integer. */
export function wordsToBigInt(words: ArrayLike<number>): bigint {
  let value = 0n;
  for (let i = words.length - 1; i >= 0; i -= 1) {
    value = (value << 32n) | BigInt((words[i] ?? 0) >>> 0);
  }
  const top = words.length > 0 ? (words[words.length - 1] ?? 0) : 0;
  if ((top & 0x80000000) !== 0) value -= 1n << BigInt(words.length * 32);
  return value;
}

/** Formats an unscaled integer with `scale` digits after the point: (1250n, 2) → "12.50". */
export function formatScaled(unscaled: bigint, scale: number): string {
  if (!Number.isInteger(scale)) throw new Error(`Invalid decimal scale: ${scale}`);
  if (scale <= 0) return (unscaled * 10n ** BigInt(-scale)).toString();
  const negative = unscaled < 0n;
  const digits = (negative ? -unscaled : unscaled).toString().padStart(scale + 1, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

// ---------------------------------------------------------------------------
// Dates and times

const pad = (n: number | bigint, width = 2) => String(n).padStart(width, '0');

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

/** Days since 1970-01-01 → proleptic Gregorian date (H. Hinnant's civil_from_days). */
export function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return { year, month, day };
}

function formatYear(year: number): string {
  if (year >= 0 && year <= 9999) return pad(year, 4);
  return `${year < 0 ? '-' : '+'}${pad(Math.abs(year), 6)}`;
}

// DuckDB stores ±infinity as the extreme values of the physical type.
const DATE_INFINITY = 2147483647;
const TIMESTAMP_INFINITY = 9223372036854775807n;

export function formatDate(days: number): string {
  if (days === DATE_INFINITY) return 'infinity';
  if (days === -DATE_INFINITY) return '-infinity';
  const { year, month, day } = civilFromDays(days);
  return `${formatYear(year)}-${pad(month)}-${pad(day)}`;
}

const UNITS_PER_SECOND: Record<number, bigint> = {
  [TimeUnit.SECOND]: 1n,
  [TimeUnit.MILLISECOND]: 1_000n,
  [TimeUnit.MICROSECOND]: 1_000_000n,
  [TimeUnit.NANOSECOND]: 1_000_000_000n,
};

const FRACTION_DIGITS: Record<number, number> = {
  [TimeUnit.SECOND]: 0,
  [TimeUnit.MILLISECOND]: 3,
  [TimeUnit.MICROSECOND]: 6,
  [TimeUnit.NANOSECOND]: 9,
};

function formatFraction(fraction: bigint, unit: number): string {
  const digits = FRACTION_DIGITS[unit] ?? 0;
  if (digits === 0 || fraction === 0n) return '';
  return `.${pad(fraction, digits).replace(/0+$/, '')}`;
}

function formatTimeOfDay(secondsOfDay: bigint): string {
  const h = secondsOfDay / 3600n;
  const m = (secondsOfDay % 3600n) / 60n;
  const s = secondsOfDay % 60n;
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/** Raw timestamp in `unit` since the epoch → ISO 8601; `utc` appends Z (TIMESTAMPTZ). */
export function formatTimestamp(raw: bigint, unit: number, utc: boolean): string {
  if (raw === TIMESTAMP_INFINITY) return 'infinity';
  if (raw === -TIMESTAMP_INFINITY) return '-infinity';
  const perSecond = UNITS_PER_SECOND[unit] ?? 1n;
  const seconds = floorDiv(raw, perSecond);
  const fraction = raw - seconds * perSecond;
  const days = floorDiv(seconds, 86400n);
  const date = formatDate(Number(days));
  const time = formatTimeOfDay(seconds - days * 86400n);
  return `${date}T${time}${formatFraction(fraction, unit)}${utc ? 'Z' : ''}`;
}

/** Raw time of day in `unit` → "HH:MM:SS[.fff]". */
export function formatTime(raw: bigint, unit: number): string {
  const perSecond = UNITS_PER_SECOND[unit] ?? 1n;
  const seconds = floorDiv(raw, perSecond);
  return `${formatTimeOfDay(seconds)}${formatFraction(raw - seconds * perSecond, unit)}`;
}

/** Arrow MONTH_DAY_NANO interval → DuckDB-style text, e.g. "1 year 2 months 3 days 04:05:06". */
export function formatInterval(months: number, days: number, nanos: bigint): string {
  const parts: string[] = [];
  const plural = (n: number, word: string) => `${n} ${word}${Math.abs(n) === 1 ? '' : 's'}`;
  const years = Math.trunc(months / 12);
  const restMonths = months % 12;
  if (years !== 0) parts.push(plural(years, 'year'));
  if (restMonths !== 0) parts.push(plural(restMonths, 'month'));
  if (days !== 0) parts.push(plural(days, 'day'));
  if (nanos !== 0n || parts.length === 0) {
    const negative = nanos < 0n;
    const abs = negative ? -nanos : nanos;
    const micros = abs / 1_000n;
    const seconds = micros / 1_000_000n;
    parts.push(`${negative ? '-' : ''}${formatTimeOfDay(seconds)}${formatFraction(micros % 1_000_000n, TimeUnit.MICROSECOND)}`);
  }
  return parts.join(' ');
}

/** DuckDB's text form of a BLOB: printable ASCII as is, everything else as \xHH. */
export function formatBlob(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    const printable = b >= 32 && b <= 126 && b !== 0x5c && b !== 0x27 && b !== 0x22;
    out += printable ? String.fromCharCode(b) : `\\x${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

// DuckDB's dtime_tz_t packs 40 bits of microseconds (high) and 24 bits of offset (low),
// where offset_seconds = MAX_OFFSET - encoded_offset and MAX_OFFSET = 15:59:59 (57599s).
const TIMETZ_MAX_OFFSET = 16 * 3600 - 1;

/** DuckDB's 8-byte TIMETZ buffer → "HH:MM:SS[.fff]+HH[:MM[:SS]]". */
export function formatTimeTz(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
  const bits = view.getBigUint64(0, true);
  const micros = bits >> 24n;
  const offsetSeconds = TIMETZ_MAX_OFFSET - Number(bits & 0xffffffn);
  const sign = offsetSeconds < 0 ? '-' : '+';
  const abs = Math.abs(offsetSeconds);
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  let offset = `${sign}${pad(h)}`;
  if (s !== 0) offset += `:${pad(m)}:${pad(s)}`;
  else if (m !== 0) offset += `:${pad(m)}`;
  return `${formatTime(micros, TimeUnit.MICROSECOND)}${offset}`;
}

/** DuckDB's BIT buffer (1 leading padding-count byte + MSB-first bit bytes) → "101". */
export function formatBit(bytes: Uint8Array): string {
  if (bytes.length <= 1) return '';
  const padding = bytes[0]!;
  let out = '';
  for (let i = 1; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    const start = i === 1 ? padding : 0;
    for (let bit = 7 - start; bit >= 0; bit -= 1) {
      out += (byte & (1 << bit)) !== 0 ? '1' : '0';
    }
  }
  return out;
}

/** 16-byte little-endian HUGEINT (signed) or UHUGEINT (unsigned) → exact decimal string. */
export function formatHugeInt(bytes: Uint8Array, signed: boolean): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, 16);
  const lo = view.getBigUint64(0, true);
  const hi = view.getBigUint64(8, true);
  let value = (hi << 64n) | lo;
  if (signed && (hi & (1n << 63n)) !== 0n) value -= 1n << 128n;
  return value.toString();
}

/** 16-byte big-endian Arrow UUID buffer → canonical lowercase 8-4-4-4-12 string. */
export function formatUuid(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < 16; i += 1) hex += bytes[i]!.toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Type names (DuckDB spelling where Arrow carries enough information)

function quoteIdentifier(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
}

/**
 * The fields of an Arrow type that the readers below use. Each belongs to some subtypes only (Int
 * has bitWidth, Decimal precision and scale, Timestamp unit and timezone), and the switches pick
 * the subtype by `typeId` at run time, so they read the fields through this one typed view.
 */
type TypeFields = DataType & {
  readonly bitWidth?: number;
  readonly isSigned?: boolean;
  readonly precision?: number;
  readonly scale?: number;
  readonly unit?: number;
  readonly timezone?: string | null;
  readonly listSize?: number;
  readonly dictionary?: DataType;
  readonly mode?: UnionMode;
  readonly typeIdToChildIndex?: Record<number, number>;
};

type ExtensionKind = 'bool8' | 'hugeint' | 'uhugeint' | 'bit' | 'time_tz' | 'uuid';

function extensionFromField(field?: Field): ExtensionKind | null {
  const meta = field?.metadata;
  if (!meta || meta.size === 0) return null;
  const name = meta.get('ARROW:extension:name');
  if (name === 'arrow.bool8') return 'bool8';
  if (name === 'arrow.uuid') return 'uuid';
  if (name === 'arrow.opaque') {
    const raw = meta.get('ARROW:extension:metadata');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { type_name?: unknown; vendor_name?: unknown };
      if (parsed.vendor_name !== 'DuckDB') return null;
      if (
        parsed.type_name === 'hugeint' ||
        parsed.type_name === 'uhugeint' ||
        parsed.type_name === 'bit' ||
        parsed.type_name === 'time_tz'
      ) {
        return parsed.type_name;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function extensionFromHint(type: DataType, hint?: DuckDBType | null): ExtensionKind | null {
  if (!hint || hint.kind !== 'scalar') return null;
  const t = type as TypeFields;
  switch (hint.name) {
    case 'BOOLEAN':
      return type.typeId === Type.Int && t.bitWidth === 8 ? 'bool8' : null;
    case 'HUGEINT':
      return type.typeId === Type.FixedSizeBinary ? 'hugeint' : null;
    case 'UHUGEINT':
      return type.typeId === Type.FixedSizeBinary ? 'uhugeint' : null;
    case 'BIT':
      return type.typeId === Type.Binary || type.typeId === Type.LargeBinary ? 'bit' : null;
    case 'TIME WITH TIME ZONE':
    case 'TIMETZ':
      return type.typeId === Type.FixedSizeBinary ? 'time_tz' : null;
    case 'UUID':
      return type.typeId === Type.FixedSizeBinary ? 'uuid' : null;
    default:
      return null;
  }
}

function extensionKind(field: Field | undefined, type: DataType, hint?: DuckDBType | null): ExtensionKind | null {
  return extensionFromField(field) ?? extensionFromHint(type, hint);
}

const EXTENSION_TYPE_NAME: Record<ExtensionKind, string> = {
  bool8: 'BOOLEAN',
  hugeint: 'HUGEINT',
  uhugeint: 'UHUGEINT',
  bit: 'BIT',
  time_tz: 'TIME WITH TIME ZONE',
  uuid: 'UUID',
};

function typeNeedsDescribe(type: DataType): boolean {
  if (type.typeId === Type.Map || type.typeId === Type.Dictionary) return true;
  const children = (type as TypeFields).children as Field[] | undefined;
  return children ? children.some((c) => typeNeedsDescribe(c.type)) : false;
}

/**
 * True when any column in `schema` needs `DESCRIBE` metadata:
 * - `MAP`: DuckDB omits Arrow extension metadata on MAP entry children.
 * - `Dictionary` (`ENUM`): DuckDB-WASM's streaming IPC writer omits `DictionaryBatch` messages,
 *   so `data.dictionary` is empty and the enum labels must come from `DESCRIBE`.
 */
export function schemaNeedsDescribe(schema: Schema): boolean {
  return schema.fields.some((f) => typeNeedsDescribe(f.type));
}

export function duckdbTypeName(type: DataType, field?: Field, hint?: DuckDBType | null): string {
  const ext = extensionKind(field, type, hint);
  if (ext) return EXTENSION_TYPE_NAME[ext];
  const t = type as TypeFields;
  switch (type.typeId) {
    case Type.Null:
      return 'NULL';
    case Type.Bool:
      return 'BOOLEAN';
    case Type.Int: {
      const names: Record<number, string> = { 8: 'TINYINT', 16: 'SMALLINT', 32: 'INTEGER', 64: 'BIGINT' };
      const name = names[t.bitWidth ?? -1] ?? `INT${t.bitWidth}`;
      return t.isSigned ? name : `U${name}`;
    }
    case Type.Float:
      return t.precision === Precision.DOUBLE ? 'DOUBLE' : 'FLOAT';
    case Type.Decimal:
      return `DECIMAL(${t.precision},${t.scale})`;
    case Type.Utf8:
    case Type.LargeUtf8:
      return 'VARCHAR';
    case Type.Binary:
    case Type.LargeBinary:
    case Type.FixedSizeBinary:
      return 'BLOB';
    case Type.Date:
      return 'DATE';
    case Type.Time:
      return 'TIME';
    case Type.Timestamp: {
      if (t.timezone) return 'TIMESTAMP WITH TIME ZONE';
      const names: Record<number, string> = {
        [TimeUnit.SECOND]: 'TIMESTAMP_S',
        [TimeUnit.MILLISECOND]: 'TIMESTAMP_MS',
        [TimeUnit.MICROSECOND]: 'TIMESTAMP',
        [TimeUnit.NANOSECOND]: 'TIMESTAMP_NS',
      };
      return names[t.unit ?? -1] ?? 'TIMESTAMP';
    }
    case Type.Interval:
    case Type.Duration:
      return 'INTERVAL';
    case Type.List: {
      const child = t.children[0]!;
      return `${duckdbTypeName(child.type, child, hint?.kind === 'list' ? hint.element : null)}[]`;
    }
    case Type.FixedSizeList: {
      const child = t.children[0]!;
      return `${duckdbTypeName(child.type, child, hint?.kind === 'array' ? hint.element : null)}[${t.listSize}]`;
    }
    case Type.Struct:
      return `STRUCT(${(t.children as Field[])
        .map((f, k) => `${quoteIdentifier(f.name)} ${duckdbTypeName(f.type, f, hint?.kind === 'struct' ? hint.fields[k]?.type : null)}`)
        .join(', ')})`;
    case Type.Map: {
      const entry = t.children[0]!.type;
      const keyField = entry.children[0]!;
      const valField = entry.children[1]!;
      return `MAP(${duckdbTypeName(keyField.type, keyField, hint?.kind === 'map' ? hint.key : null)}, ${duckdbTypeName(valField.type, valField, hint?.kind === 'map' ? hint.value : null)})`;
    }
    case Type.Dictionary:
      return duckdbTypeName(t.dictionary!, undefined, hint);
    case Type.Union:
    case Type.DenseUnion:
    case Type.SparseUnion:
      return `UNION(${(t.children as Field[])
        .map((f, k) => `${quoteIdentifier(f.name)} ${duckdbTypeName(f.type, f, hint?.kind === 'union' ? hint.fields[k]?.type : null)}`)
        .join(', ')})`;
    default:
      return String(type);
  }
}

// ---------------------------------------------------------------------------
// Values

/** Makes a value from Arrow's generic getter JSON-safe, without rounding anything. */
export function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return formatBlob(value);
  if (ArrayBuffer.isView(value)) {
    return Array.from(value as unknown as ArrayLike<number | bigint>, (v) => normalizeValue(v));
  }
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (typeof value === 'object') {
    const v = value as { toArray?: () => unknown; toJSON?: () => unknown };
    if (typeof v.toJSON === 'function') return normalizeValue(v.toJSON());
    if (typeof v.toArray === 'function') return normalizeValue(v.toArray());
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(value)) defineKey(out, k, normalizeValue(inner));
    return out;
  }
  return value;
}

/** Defines an own enumerable key, so a column named "__proto__" cannot touch the prototype. */
function defineKey(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

type AnyData = Data<DataType>;

/**
 * Arrow JS 17 gives MONTH_DAY_NANO intervals a stride of 3 words instead of 4 (16 bytes),
 * so its view of the buffer is too short and its getter is wrong. Read the 16-byte values
 * straight from the underlying buffer, when it really holds them.
 */
function monthDayNanoWords(values: unknown, length: number): Int32Array | null {
  if (!(values instanceof Int32Array)) return null;
  if (values.byteOffset % 4 !== 0 || values.buffer.byteLength - values.byteOffset < length * 16) return null;
  return new Int32Array(values.buffer, values.byteOffset, length * 4);
}

class Converter {
  private readonly cache = new WeakMap<AnyData, unknown[]>();
  private readonly vectors = new WeakMap<AnyData, { get(i: number): unknown }>();

  /** All values of `data`, converted once and reused (list children are shared by every row). */
  all(data: AnyData, field?: Field, hint?: DuckDBType | null): unknown[] {
    let values = this.cache.get(data);
    if (!values) {
      values = new Array<unknown>(data.length);
      for (let i = 0; i < data.length; i += 1) values[i] = this.at(data, i, field, hint);
      this.cache.set(data, values);
    }
    return values;
  }

  private generic(data: AnyData, index: number): unknown {
    let vector = this.vectors.get(data);
    if (!vector) {
      vector = makeVector(data) as unknown as { get(i: number): unknown };
      this.vectors.set(data, vector);
    }
    return normalizeValue(vector.get(index));
  }

  at(data: AnyData, index: number, field?: Field, hint?: DuckDBType | null): unknown {
    if (!data.getValid(index)) return null;
    const type = data.type as TypeFields;
    const values = data.values;
    const ext = extensionKind(field, data.type, hint);
    if (ext) {
      switch (ext) {
        case 'bool8': {
          // DuckDB-WASM 1.32.0 (DuckDB v1.4.3) tags BOOLEAN with arrow.bool8 (Int8) under
          // arrowLosslessConversion, but still writes a 1-bit-per-row bit-packed buffer.
          const bit = index + data.offset;
          return (((values as Int8Array)[bit >> 3]! >>> (bit & 7)) & 1) !== 0;
        }
        case 'hugeint':
          return formatHugeInt((values as Uint8Array).subarray(index * 16, (index + 1) * 16), true);
        case 'uhugeint':
          return formatHugeInt((values as Uint8Array).subarray(index * 16, (index + 1) * 16), false);
        case 'time_tz':
          return formatTimeTz((values as Uint8Array).subarray(index * 8, (index + 1) * 8));
        case 'uuid':
          return formatUuid((values as Uint8Array).subarray(index * 16, (index + 1) * 16));
        case 'bit': {
          const offsets = data.valueOffsets as unknown as ArrayLike<number | bigint>;
          const bytes = (values as Uint8Array).subarray(Number(offsets[index]), Number(offsets[index + 1]));
          return formatBit(bytes);
        }
      }
    }
    switch (data.typeId) {
      case Type.Null:
        return null;
      case Type.Int:
        return type.bitWidth === 64 ? String(values[index]) : values[index];
      case Type.Decimal: {
        const stride = (type.bitWidth ?? 128) / 32;
        const words = (values as Uint32Array).subarray(index * stride, (index + 1) * stride);
        return formatScaled(wordsToBigInt(words), type.scale!);
      }
      case Type.Date:
        if (type.unit === DateUnit.DAY) return formatDate(values[index]);
        return formatDate(Math.floor(Number(this.genericRaw(data, index)) / 86_400_000));
      case Type.Timestamp:
        if (values instanceof BigInt64Array) {
          return formatTimestamp(values[index]!, type.unit!, Boolean(type.timezone));
        }
        return this.generic(data, index);
      case Type.Time: {
        const raw = values instanceof BigInt64Array ? values[index]! : BigInt(values[index]);
        return formatTime(raw, type.unit!);
      }
      case Type.Interval: {
        const words = type.unit === IntervalUnit.MONTH_DAY_NANO ? monthDayNanoWords(values, data.length) : null;
        if (!words) return this.generic(data, index);
        // int32 months, int32 days, int64 nanoseconds, little-endian.
        const base = index * 4;
        const nanos = (BigInt(words[base + 3]!) << 32n) | BigInt(words[base + 2]! >>> 0);
        return formatInterval(words[base]!, words[base + 1]!, nanos);
      }
      case Type.Binary:
      case Type.LargeBinary:
      case Type.FixedSizeBinary:
        return this.generic(data, index);
      case Type.List: {
        const offsets = data.valueOffsets as unknown as ArrayLike<number | bigint>;
        const child = data.children[0] as AnyData;
        const childField = (type.children as Field[])[0];
        const childHint = hint?.kind === 'list' ? hint.element : null;
        return this.all(child, childField, childHint).slice(Number(offsets[index]), Number(offsets[index + 1]));
      }
      case Type.Map: {
        const offsets = data.valueOffsets as unknown as ArrayLike<number | bigint>;
        const child = data.children[0] as AnyData;
        const entriesField = (type.children as Field[])[0];
        const entriesHint: DuckDBType | null =
          hint?.kind === 'map'
            ? { kind: 'struct', fields: [{ name: 'key', type: hint.key }, { name: 'value', type: hint.value }] }
            : null;
        return this.all(child, entriesField, entriesHint).slice(Number(offsets[index]), Number(offsets[index + 1]));
      }
      case Type.FixedSizeList: {
        const size = type.listSize as number;
        const childField = (type.children as Field[])[0];
        const childHint = hint?.kind === 'array' ? hint.element : null;
        return this.all(data.children[0] as AnyData, childField, childHint).slice(index * size, (index + 1) * size);
      }
      case Type.Struct: {
        const out: Record<string, unknown> = {};
        (type.children as Field[]).forEach((childField, k) => {
          const childHint = hint?.kind === 'struct' ? hint.fields[k]?.type : null;
          defineKey(out, childField.name, this.at(data.children[k] as AnyData, index, childField, childHint));
        });
        return out;
      }
      case Type.Dictionary: {
        const dictIndex = Number(values[index]);
        if (data.dictionary && data.dictionary.length > 0) {
          return normalizeValue(data.dictionary.get(dictIndex));
        }
        if (hint?.kind === 'enum') {
          return hint.values[dictIndex] ?? null;
        }
        return null;
      }
      case Type.Union:
      case Type.DenseUnion:
      case Type.SparseUnion: {
        const typeId = data.typeIds[index]!;
        const childIndex = type.typeIdToChildIndex?.[typeId];
        if (childIndex === undefined) return null;
        const child = data.children[childIndex] as AnyData | undefined;
        if (!child) return null;
        const childField = (type.children as Field[])[childIndex];
        const childHint = hint?.kind === 'union' ? hint.fields[childIndex]?.type : null;
        const childRow = type.mode === UnionMode.Dense ? data.valueOffsets[index]! : index;
        return this.at(child, childRow, childField, childHint);
      }
      default:
        return this.generic(data, index);
    }
  }

  private genericRaw(data: AnyData, index: number): unknown {
    let vector = this.vectors.get(data);
    if (!vector) {
      vector = makeVector(data) as unknown as { get(i: number): unknown };
      this.vectors.set(data, vector);
    }
    return vector.get(index);
  }
}

function parseHints(describedTypes: readonly string[] | undefined, count: number): Array<DuckDBType | null> | undefined {
  if (!describedTypes || describedTypes.length !== count) return undefined;
  return describedTypes.map((t) => parseDuckDBType(t));
}

/** Column list for a result schema. Repeated names get _1, _2… so every row key is unique. */
export function schemaColumns(schema: Schema, describedTypes?: readonly string[]): QueryColumn[] {
  const hints = parseHints(describedTypes, schema.fields.length);
  const used = new Set<string>();
  return schema.fields.map((field, k) => {
    let name = field.name;
    for (let n = 1; used.has(name); n += 1) name = `${field.name}_${n}`;
    used.add(name);
    return { name, type: duckdbTypeName(field.type, field, hints?.[k]) };
  });
}

/** Converts up to `limit` rows of a record batch. */
export function batchRows(
  batch: RecordBatch,
  columns: readonly QueryColumn[],
  limit: number,
  describedTypes?: readonly string[],
): Record<string, unknown>[] {
  const converter = new Converter();
  const count = Math.max(0, Math.min(limit, batch.numRows));
  const children = batch.data.children as AnyData[];
  const fields = batch.schema.fields;
  const hints = parseHints(describedTypes, fields.length);
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < count; r += 1) {
    const row: Record<string, unknown> = {};
    columns.forEach((column, k) => defineKey(row, column.name, converter.at(children[k]!, r, fields[k], hints?.[k])));
    rows.push(row);
  }
  return rows;
}
