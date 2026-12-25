import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const MAX_BYTES = 16 * 1024 * 1024;
export const MAX_ROWS = 100_000;
export const MAX_COLUMNS = 256;

/** The WAREHOUSE_METERING_HISTORY columns the analysis needs. */
export const REQUIRED_COLUMNS = [
  'START_TIME',
  'END_TIME',
  'WAREHOUSE_ID',
  'WAREHOUSE_NAME',
  'CREDITS_USED',
  'CREDITS_USED_COMPUTE',
  'CREDITS_USED_CLOUD_SERVICES',
  'CREDITS_ATTRIBUTED_COMPUTE_QUERIES',
] as const;

type Column = (typeof REQUIRED_COLUMNS)[number];

const SCALE = 38;
const DECIMAL_RE = /^(\d{1,38})(?:\.(\d{1,38}))?$/;
const CENT_SCALE = 100n;
// Snowflake writes up to 9 fraction digits and, in its default TIMESTAMP_TZ output, a space
// before the offset: 2026-11-01 00:00:00.000000 +0000 (#179). Digits past milliseconds must be
// zeros, so no precision is ever dropped silently.
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,3})0{0,6})? ?(Z|([+-])([01]\d|2[0-3]):?([0-5]\d))$/;

const missing = (text: string) => text === '' || /^null$/i.test(text);

class ImportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Linear-time CSV record reader using indexOf scanning (no backtracking or
 * recursive regexes, so multi-megabyte quoted fields never overflow the stack).
 * Strips a leading UTF-8 BOM, supports CRLF/LF/CR inside quoted fields and
 * doubled quotes, and skips empty lines between or after records.
 */
function* records(text: string): Generator<string[]> {
  const len = text.length;
  let pos = text.startsWith('\uFEFF') ? 1 : 0;
  let dataRecord = 0;

  while (pos < len) {
    // Skip empty lines before header, between records, or at trailing EOF.
    while (pos < len && (text[pos] === '\r' || text[pos] === '\n')) {
      pos += text[pos] === '\r' && text[pos + 1] === '\n' ? 2 : 1;
    }
    if (pos >= len) break;

    const label = dataRecord === 0 ? 'Header' : `Record ${dataRecord}`;
    const cells: string[] = [];

    while (true) {
      if (cells.length >= MAX_COLUMNS) {
        throw new ImportError(
          'INVALID_ROW',
          `${label}: exceeds ${MAX_COLUMNS}-column limit.`,
        );
      }

      if (text[pos] === '"') {
        pos++;
        let value = '';
        let segmentStart = pos;

        while (true) {
          const quoteIdx = text.indexOf('"', pos);
          if (quoteIdx === -1) {
            throw new ImportError(
              'INVALID_ROW',
              `${label}: unclosed quoted field.`,
            );
          }
          if (text[quoteIdx + 1] === '"') {
            value += text.slice(segmentStart, quoteIdx) + '"';
            pos = quoteIdx + 2;
            segmentStart = pos;
          } else {
            const tail = text.slice(segmentStart, quoteIdx);
            value = value === '' ? tail : value + tail;
            pos = quoteIdx + 1;
            break;
          }
        }

        cells.push(value);

        if (pos < len) {
          const ch = text[pos];
          if (ch === ',') {
            pos++;
            continue;
          }
          if (ch === '\r') {
            pos += text[pos + 1] === '\n' ? 2 : 1;
            break;
          }
          if (ch === '\n') {
            pos++;
            break;
          }
          throw new ImportError(
            'INVALID_ROW',
            `${label}: unexpected character after closing quote.`,
          );
        }
        break;
      } else {
        const start = pos;
        while (pos < len) {
          const ch = text[pos];
          if (ch === ',' || ch === '\r' || ch === '\n') break;
          if (ch === '"') {
            throw new ImportError(
              'INVALID_ROW',
              `${label}: unexpected quote in unquoted field.`,
            );
          }
          pos++;
        }

        cells.push(text.slice(start, pos));

        if (pos < len) {
          const ch = text[pos];
          if (ch === ',') {
            pos++;
            continue;
          }
          if (ch === '\r') {
            pos += text[pos + 1] === '\n' ? 2 : 1;
            break;
          }
          if (ch === '\n') {
            pos++;
            break;
          }
        }
        break;
      }
    }

    yield cells;
    dataRecord++;
  }
}

function decimal(text: string, name: Column, row: number): bigint | null {
  const value = text.trim();
  if (missing(value)) return null;
  const parsed = scaledDecimal(value);
  if (parsed === null) {
    throw new ImportError('INVALID_CREDITS', `Record ${row}: invalid ${name}.`);
  }
  return parsed;
}

function scaledDecimal(value: string): bigint | null {
  const match = DECIMAL_RE.exec(value);
  return match ? BigInt(match[1] + (match[2] ?? '').padEnd(SCALE, '0')) : null;
}

export function parseCreditRate(value: string): bigint | null {
  return scaledDecimal(value.trim());
}

function roundRatio(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

function twoPlaces(value: bigint): string {
  return (value / CENT_SCALE) + '.' + (value % CENT_SCALE).toString().padStart(2, '0');
}

export function estimateIdleCost(idle: string | null, rate: bigint): string | null {
  if (idle === null) return null;
  // Totals can have more integer digits than the input parser accepts.
  const [whole, fraction = ''] = idle.split('.');
  const credits = BigInt(whole + fraction.padEnd(SCALE, '0'));
  return twoPlaces(roundRatio(credits * rate * CENT_SCALE, 10n ** BigInt(2 * SCALE)));
}

function format(value: bigint): string {
  const digits = value.toString().padStart(SCALE + 1, '0');
  const fraction = digits.slice(-SCALE).replace(/0+$/, '');
  return digits.slice(0, -SCALE) + (fraction ? '.' + fraction : '');
}

/**
 * Deterministic cross-browser timestamp parser (never delegates non-standard
 * space separators or colonless offsets to Date.parse).
 */
function instant(value: string, name: Column, row: number): number {
  const m = TIMESTAMP_RE.exec(value);
  if (!m) {
    throw new ImportError(
      'INVALID_ROW',
      `Record ${row}: invalid ${name} or missing timezone.`,
    );
  }

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const millisPart = m[7] ? Number(m[7].padEnd(3, '0')) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new ImportError(
      'INVALID_ROW',
      `Record ${row}: invalid ${name} calendar date.`,
    );
  }

  const utcDate = new Date(0);
  utcDate.setUTCFullYear(year, month - 1, day);
  utcDate.setUTCHours(hour, minute, second, millisPart);
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    throw new ImportError(
      'INVALID_ROW',
      `Record ${row}: invalid ${name} calendar date.`,
    );
  }

  let offsetMinutes = 0;
  if (m[8] !== 'Z') {
    const sign = m[9] === '+' ? 1 : -1;
    offsetMinutes = sign * (Number(m[10]) * 60 + Number(m[11]));
  }

  const millis = utcDate.getTime() - offsetMinutes * 60_000;
  if (!Number.isFinite(millis)) {
    throw new ImportError(
      'INVALID_ROW',
      `Record ${row}: invalid ${name} or missing timezone.`,
    );
  }
  return millis;
}

interface Bucket {
  total: bigint;
  eligibleCompute: bigint;
  eligible: number;
  observed: number;
}

const bucket = (): Bucket => ({ total: 0n, eligibleCompute: 0n, eligible: 0, observed: 0 });

function include(b: Bucket, idle: bigint | null, compute: bigint | null) {
  b.observed++;
  if (idle !== null && compute !== null) {
    b.eligibleCompute += compute;
    b.eligible++;
    b.total += idle;
  }
}

function summarize(b: Bucket) {
  return {
    idle: b.eligible ? format(b.total) : null,
    idleShare: b.eligibleCompute > 0n
      ? twoPlaces(roundRatio(b.total * 10_000n, b.eligibleCompute)) + '%'
      : null,
    eligible: b.eligible,
    observed: b.observed,
  };
}

type Summary = ReturnType<typeof summarize>;

export interface Report {
  total: Summary;
  warehouses: { id: string; name: string; summary: Summary }[];
  days: { day: string; summary: Summary }[];
  rows: {
    warehouse: string;
    start: string;
    compute: string | null;
    attributed: string | null;
    idle: string | null;
  }[];
  excluded: number;
}

function parse(csv: string): ToolResult<Report> {
  if (
    csv.length > MAX_BYTES ||
    new TextEncoder().encode(csv).length > MAX_BYTES
  ) {
    throw new ImportError('FILE_LIMIT', 'Choose a CSV of 16 MiB or less.');
  }

  const reader = records(csv);
  const header: string[] = reader.next().value ?? [];
  const names = header.map((h) => h.trim().toUpperCase());
  const index = {} as Record<Column, number>;

  const missingColumns: Column[] = [];
  const ambiguousColumns: Column[] = [];

  for (const name of REQUIRED_COLUMNS) {
    const first = names.indexOf(name);
    if (first < 0) {
      missingColumns.push(name);
    } else if (names.lastIndexOf(name) !== first) {
      ambiguousColumns.push(name);
    } else {
      index[name] = first;
    }
  }

  if (missingColumns.length > 0) {
    throw new ImportError(
      'MISSING_COLUMN',
      `Missing ${missingColumns.join(', ')}. Use the Snowflake export query at the top of this page.`,
    );
  }

  if (ambiguousColumns.length > 0) {
    throw new ImportError(
      'AMBIGUOUS_COLUMN',
      `Repeated required column${ambiguousColumns.length > 1 ? 's' : ''}: ${ambiguousColumns.join(', ')}.`,
    );
  }

  const total = bucket();
  const groups = new Map<string, { name: string; counts: Bucket }>();
  const days = new Map<string, Bucket>();
  const keys = new Set<string>();
  const rows: Report['rows'] = [];
  let raw = 0;
  let excluded = 0;

  for (const cells of reader) {
    raw++;
    if (raw > MAX_ROWS) {
      throw new ImportError('ROW_LIMIT', 'Select at most 100,000 records.');
    }
    if (cells.length !== names.length) {
      throw new ImportError(
        'INVALID_ROW',
        `Record ${raw}: expected ${names.length} columns, got ${cells.length}.`,
      );
    }

    const get = (name: Column) => cells[index[name]]!;
    const idText = get('WAREHOUSE_ID').trim();
    if (!missing(idText) && !/^-?\d{1,38}$/.test(idText)) {
      throw new ImportError('INVALID_ROW', `Record ${raw}: invalid WAREHOUSE_ID.`);
    }

    const numericId = missing(idText) ? 0n : BigInt(idText);
    if (numericId <= 0n) {
      excluded++;
      continue;
    }

    const id = numericId.toString();
    const start = instant(get('START_TIME'), 'START_TIME', raw);
    if (instant(get('END_TIME'), 'END_TIME', raw) - start !== 3_600_000) {
      throw new ImportError(
        'INVALID_ROW',
        `Record ${raw}: START_TIME to END_TIME must be a one-hour interval.`,
      );
    }

    const stamp = new Date(start).toISOString();
    const key = id + '/' + stamp;
    if (keys.has(key)) {
      throw new ImportError('DUPLICATE_HOUR', `Duplicate warehouse-hour ${key}.`);
    }
    keys.add(key);

    decimal(get('CREDITS_USED'), 'CREDITS_USED', raw);
    decimal(
      get('CREDITS_USED_CLOUD_SERVICES'),
      'CREDITS_USED_CLOUD_SERVICES',
      raw,
    );
    const compute = decimal(
      get('CREDITS_USED_COMPUTE'),
      'CREDITS_USED_COMPUTE',
      raw,
    );
    const attributed = decimal(
      get('CREDITS_ATTRIBUTED_COMPUTE_QUERIES'),
      'CREDITS_ATTRIBUTED_COMPUTE_QUERIES',
      raw,
    );
    const idle =
      compute !== null && attributed !== null ? compute - attributed : null;

    if (idle !== null && idle < 0n) {
      throw new ImportError(
        'INVALID_CREDITS',
        `Record ${raw}: CREDITS_ATTRIBUTED_COMPUTE_QUERIES exceeds CREDITS_USED_COMPUTE.`,
      );
    }

    const group = groups.get(id) ?? {
      name: get('WAREHOUSE_NAME'),
      counts: bucket(),
    };
    groups.set(id, group);

    const day = stamp.slice(0, 10);
    const trend = days.get(day) ?? bucket();
    days.set(day, trend);

    for (const b of [total, group.counts, trend]) include(b, idle, compute);

    rows.push({
      warehouse: id,
      start: stamp,
      idle: idle === null ? null : format(idle),
      compute: compute === null ? null : format(compute),
      attributed: attributed === null ? null : format(attributed),
    });
  }

  const diagnostics: Diagnostic[] = [];
  if (!raw) {
    diagnostics.push({
      level: 'info',
      code: 'EMPTY_EXPORT',
      message: 'The export contains headers only.',
    });
  }
  if (excluded) {
    diagnostics.push({
      level: 'info',
      code: 'EXCLUDED_WAREHOUSE_ID',
      message: `${excluded} record${excluded === 1 ? '' : 's'} lacked a positive warehouse ID and ${excluded === 1 ? 'was' : 'were'} excluded.`,
    });
  }
  if (total.eligible < total.observed) {
    diagnostics.push({
      level: 'warning',
      code: 'INCOMPLETE_CREDITS',
      message: `Some hours lack compute or attribution (${total.eligible} of ${total.observed} warehouse-hours covered). Totals cover complete hours only.`,
    });
  }
  if (raw === 10_000 || raw === 100_000) {
    diagnostics.push({
      level: 'warning',
      code: 'POSSIBLE_TRUNCATION',
      message:
        'This record count matches a common export cutoff. Compare it with the source count.',
    });
  }

  return {
    ok: true,
    diagnostics,
    output: {
      total: summarize(total),
      excluded,
      rows,
      warehouses: [...groups].map(([id, g]) => ({
        id,
        name: g.name,
        summary: summarize(g.counts),
      })),
      days: [...days.keys()]
        .sort()
        .map((day) => ({ day, summary: summarize(days.get(day)!) })),
    },
  };
}

export function analyze(csv: string): ToolResult<Report> {
  try {
    return parse(csv);
  } catch (error) {
    if (error instanceof ImportError) {
      return {
        ok: false,
        diagnostics: [
          { level: 'error', code: error.code, message: error.message },
        ],
      };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Chart helper (#140): active and idle credits per warehouse, from complete hours only.
// ---------------------------------------------------------------------------------------------

export interface WarehouseCredits {
  id: string;
  name: string;
  /** Credits with a query attributed. */
  active: number;
  /** Credits with no query attributed. */
  idle: number;
  total: number;
}

export interface WarehouseCreditsSummary {
  rows: WarehouseCredits[];
  omitted: number;
  /** The warehouse with the most idle credits across all eligible warehouses, or null if none is idle. */
  mostIdle: WarehouseCredits | null;
}

/**
 * Warehouses ranked by total credits, largest first, each split into active and idle, summed
 * over the hours that have both compute and attribution (the same hours the idle totals use).
 * Warehouses with no such hour are left out; the rest past `top` are left out of `rows`, while
 * `mostIdle` still considers every eligible warehouse.
 */
export function warehouseCredits(report: Report, top = 10): WarehouseCreditsSummary {
  // The sum reads every hourly row. A report never changes once made, so each one keeps its
  // answer: typing a price per credit re-renders the page but no longer re-sums (#5).
  let byTop = creditsCache.get(report);
  if (!byTop) creditsCache.set(report, (byTop = new Map()));
  let cached = byTop.get(top);
  if (!cached) byTop.set(top, (cached = sumWarehouseCredits(report, top)));
  return cached;
}

const creditsCache = new WeakMap<Report, Map<number, WarehouseCreditsSummary>>();

function sumWarehouseCredits(report: Report, top: number): WarehouseCreditsSummary {
  const names = new Map(report.warehouses.map((w) => [w.id, w.name]));
  const sums = new Map<string, { compute: number; idle: number }>();
  for (const r of report.rows) {
    if (r.compute === null || r.idle === null) continue;
    const s = sums.get(r.warehouse) ?? { compute: 0, idle: 0 };
    s.compute += Number(r.compute);
    s.idle += Number(r.idle);
    sums.set(r.warehouse, s);
  }
  const all = [...sums]
    .map(([id, s]) => {
      const idle = round6(s.idle);
      const total = round6(s.compute);
      return { id, name: names.get(id) || id, active: round6(Math.max(0, total - idle)), idle, total };
    })
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  let mostIdle: WarehouseCredits | null = null;
  for (const w of all) {
    if (w.idle > 0 && (!mostIdle || w.idle > mostIdle.idle)) mostIdle = w;
  }
  return { rows: all.slice(0, Math.max(0, top)), omitted: Math.max(0, all.length - Math.max(0, top)), mostIdle };
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

// ---------------------------------------------------------------------------------------------
// Page derivations (#5): computed once per report, so typing a price per credit doesn't redo
// O(rows) work on every keystroke. A report never changes once made.
// ---------------------------------------------------------------------------------------------

export interface DailyPoint {
  day: string;
  value: number;
  idleText: string;
  complete: boolean;
  coverageLabel: string;
}

export interface DailyTrend {
  points: DailyPoint[];
  /** Days with no eligible hour: left out rather than plotted as zero. */
  unavailableDays: number;
  /** Days whose total is too large for a chart number: the table still shows them exactly. */
  overflowDays: number;
}

const trendCache = new WeakMap<Report['days'], DailyTrend>();

/** The daily idle-credits chart's bars. */
export function dailyTrend(days: Report['days']): DailyTrend {
  const cached = trendCache.get(days);
  if (cached) return cached;
  const trend: DailyTrend = { points: [], unavailableDays: 0, overflowDays: 0 };
  for (const d of days) {
    if (d.summary.idle === null) {
      trend.unavailableDays++;
      continue;
    }
    const value = Number(d.summary.idle);
    if (!Number.isFinite(value)) {
      trend.overflowDays++;
      continue;
    }
    trend.points.push({
      day: d.day,
      value,
      idleText: d.summary.idle,
      complete: d.summary.eligible === d.summary.observed,
      coverageLabel: `${d.summary.eligible} of ${d.summary.observed} hours`,
    });
  }
  trendCache.set(days, trend);
  return trend;
}

export const coverageText = (s: Summary): string => s.eligible + ' of ' + s.observed;

export interface ReportTables {
  /** Date, idle credits, coverage. */
  daily: string[][];
  /** UTC start, warehouse ID, compute, query-attributed, idle. */
  hourly: string[][];
  /** Warehouse ID to its idle credits, for the chart's "most idle" cost. */
  idleById: Map<string, string | null>;
}

const tablesCache = new WeakMap<Report, ReportTables>();

/** The table rows that don't depend on the price per credit. */
export function reportTables(report: Report): ReportTables {
  const cached = tablesCache.get(report);
  if (cached) return cached;
  const na = (v: string | null) => v ?? 'Unavailable';
  const tables: ReportTables = {
    daily: report.days.map((d) => [d.day, na(d.summary.idle), coverageText(d.summary)]),
    hourly: report.rows.map((r) => [r.start, r.warehouse, na(r.compute), na(r.attributed), na(r.idle)]),
    idleById: new Map(report.warehouses.map((w) => [w.id, w.summary.idle])),
  };
  tablesCache.set(report, tables);
  return tables;
}
