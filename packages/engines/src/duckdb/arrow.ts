/**
 * Arrow → JavaScript conversion for query results (D-016, Q-009 rule 5, Q-013 rule 5).
 *
 * Exact values never pass through a JS number:
 * - BIGINT/UBIGINT arrive as bigint and become decimal strings.
 * - DECIMAL arrives unscaled (128-bit words); the field's scale is applied here.
 *   DuckDB exports HUGEINT as DECIMAL(38,0), so it takes the same path.
 * - TIMESTAMP/TIME are read from the raw 64-bit buffer, so microseconds survive.
 *   Arrow's own getter returns milliseconds as a float and would drop them.
 * Everything else uses Arrow's getter, normalised to plain JSON-safe values.
 *
 * Output shapes:
 *   BIGINT "9007199254740993" · DECIMAL(10,2) "12.50" · DATE "2024-02-29"
 *   TIMESTAMP "2024-02-29T12:30:00" · TIMESTAMPTZ "2024-02-29T12:30:00Z"
 *   TIME "12:30:01.5" · INTERVAL "1 year 2 months 3 days 04:05:06"
 *   BLOB "\xAA..." (DuckDB's text form) · LIST → array · STRUCT → object
 *   MAP → array of { key, value }
 */
import {
  DateUnit,
  IntervalUnit,
  makeVector,
  Precision,
  TimeUnit,
  Type,
  type Data,
  type DataType,
  type Field,
  type RecordBatch,
  type Schema,
} from 'apache-arrow';
import type { QueryColumn } from '@dataopskit/core';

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
};

export function duckdbTypeName(type: DataType): string {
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
    case Type.List:
      return `${duckdbTypeName(t.children[0]!.type)}[]`;
    case Type.FixedSizeList:
      return `${duckdbTypeName(t.children[0]!.type)}[${t.listSize}]`;
    case Type.Struct:
      return `STRUCT(${(t.children as Field[]).map((f) => `${quoteIdentifier(f.name)} ${duckdbTypeName(f.type)}`).join(', ')})`;
    case Type.Map: {
      const entry = t.children[0]!.type;
      return `MAP(${duckdbTypeName(entry.children[0]!.type)}, ${duckdbTypeName(entry.children[1]!.type)})`;
    }
    case Type.Dictionary:
      return duckdbTypeName(t.dictionary!);
    case Type.Union:
      return `UNION(${(t.children as Field[]).map((f) => `${quoteIdentifier(f.name)} ${duckdbTypeName(f.type)}`).join(', ')})`;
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
  all(data: AnyData): unknown[] {
    let values = this.cache.get(data);
    if (!values) {
      values = new Array<unknown>(data.length);
      for (let i = 0; i < data.length; i += 1) values[i] = this.at(data, i);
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

  at(data: AnyData, index: number): unknown {
    if (!data.getValid(index)) return null;
    const type = data.type as TypeFields;
    const values = data.values;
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
      case Type.List:
      case Type.Map: {
        const offsets = data.valueOffsets as unknown as ArrayLike<number | bigint>;
        const child = data.children[0] as AnyData;
        return this.all(child).slice(Number(offsets[index]), Number(offsets[index + 1]));
      }
      case Type.FixedSizeList: {
        const size = type.listSize as number;
        return this.all(data.children[0] as AnyData).slice(index * size, (index + 1) * size);
      }
      case Type.Struct: {
        const out: Record<string, unknown> = {};
        (type.children as Field[]).forEach((field, k) => {
          defineKey(out, field.name, this.at(data.children[k] as AnyData, index));
        });
        return out;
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

/** Column list for a result schema. Repeated names get _1, _2… so every row key is unique. */
export function schemaColumns(schema: Schema): QueryColumn[] {
  const used = new Set<string>();
  return schema.fields.map((field) => {
    let name = field.name;
    for (let n = 1; used.has(name); n += 1) name = `${field.name}_${n}`;
    used.add(name);
    return { name, type: duckdbTypeName(field.type) };
  });
}

/** Converts up to `limit` rows of a record batch. */
export function batchRows(batch: RecordBatch, columns: readonly QueryColumn[], limit: number): Record<string, unknown>[] {
  const converter = new Converter();
  const count = Math.max(0, Math.min(limit, batch.numRows));
  const children = batch.data.children as AnyData[];
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < count; r += 1) {
    const row: Record<string, unknown> = {};
    columns.forEach((column, k) => defineKey(row, column.name, converter.at(children[k]!, r)));
    rows.push(row);
  }
  return rows;
}
