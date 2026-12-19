/**
 * ORC-14: simulates an incremental load that filters a source table on a saved high-water mark.
 * Pure TypeScript, no DOM. Nothing here reads a clock: every time comes from the input.
 *
 * The model: each input line is one version of a row, with the cursor value the writer stamped
 * (`updated_at`) and the moment the version can be read (`visible_at`, when it commits). A run reads
 * the versions that are visible at its run time and pass the filter, then saves the largest cursor
 * value it has read so far. A version disappears when a later version of the same id becomes visible.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const CURSORS = ['updated_at', 'updated_at_id'] as const;
export type Cursor = (typeof CURSORS)[number];
export const COMPARISONS = ['>', '>='] as const;
export type Comparison = (typeof COMPARISONS)[number];
export const DIALECTS = ['postgres', 'snowflake', 'bigquery', 'databricks', 'sqlserver'] as const;
export type Dialect = (typeof DIALECTS)[number];
export const DIALECT_LABELS: Readonly<Record<Dialect, string>> = {
  postgres: 'PostgreSQL',
  snowflake: 'Snowflake',
  bigquery: 'BigQuery',
  databricks: 'Databricks SQL',
  sqlserver: 'SQL Server',
};

export const MAX_ROWS = 40;
export const MAX_RUNS = 10;
export const MAX_MINUTES = 43_200;
export const MAX_INPUT_BYTES = 8 * 1024;
export const MAX_RUNS_TEXT = 400;
/** At most this many bad lines are reported at once. */
const MAX_LINE_ERRORS = 5;
const MINUTE_US = 60_000_000;
const DAY_US = 1440 * MINUTE_US;
const MAX_YEAR = 2254;
/** The end of 2254. Whole microseconds stop being exact in a JS number during 2255-06-05. */
const END_US = Date.UTC(MAX_YEAR + 1, 0, 1) * 1000;

export interface SimulatorInput {
  /** One row version a line: `id, updated_at, visible_at`. */
  rows: string;
}

export interface SimulatorOptions {
  /** Run times, in order, separated by commas or line breaks. */
  runs: string;
  cursor: Cursor;
  comparison: Comparison;
  lookbackMinutes: number;
  /** How long after `updated_at` a row marked `late` becomes visible. */
  lateMinutes: number;
  dialect: Dialect;
}

/** An instant in whole microseconds (since 1970, or since midnight for times without a date). */
export interface Moment {
  us: number;
  text: string;
}

/** What became of one row version over all the runs. */
export type Outcome = 'once' | 'again' | 'missed' | 'replaced' | 'waiting';

export interface RowReport {
  /** Position in the input, from 0: the id alone may repeat. */
  index: number;
  id: number;
  updatedAt: Moment;
  visibleAt: Moment;
  outcome: Outcome;
  /** Numbers of the runs that read it, from 1. */
  readBy: number[];
  /** The first run that could see it and skipped it, or null. */
  missedBy: number | null;
  explanation: string;
}

export interface Mark {
  updatedAt: Moment;
  id: number;
}

export interface RunReport {
  index: number;
  at: Moment;
  /** The saved cursor value the run started from; null on the first load. */
  markBefore: Mark | null;
  markAfter: Mark | null;
  /** The time in the filter: the saved value less the lookback. Null when the run reads everything. */
  from: Moment | null;
  /** The filter with its values filled in. */
  filter: string;
  /** Row positions (RowReport.index). */
  readNew: number[];
  readAgain: number[];
  /** Versions first skipped by this run. No later run can read them. */
  missed: number[];
}

export interface Simulation {
  cursor: Cursor;
  rows: RowReport[];
  runs: RunReport[];
  counts: Record<Outcome, number>;
  /** Rows read over all the runs, counting each repeat. */
  rowsRead: number;
  /** How many of those reads were repeats. */
  repeatReads: number;
  verdict: string;
  /** The smallest whole-minute lookback that misses nothing in this data; null when nothing is missed. */
  neededLookback: number | null;
  where: Record<Dialect, string>;
  notes: string[];
}

class InputError extends Error {}

const TIME = /^(?:(\d{4})-(\d{2})-(\d{2})[T ])?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z)?$/i;
const pad = (n: number, width = 2) => String(n).padStart(width, '0');

interface ParsedTime {
  us: number;
  dated: boolean;
}

function parseTime(raw: string): ParsedTime {
  const m = TIME.exec(raw);
  if (!m) {
    if (/[+-]\d{2}:?\d{2}$/.test(raw) && raw.includes(':')) throw new InputError('Offsets are not read. Convert the time to UTC first.');
    throw new InputError('Use a time such as 10:30, 10:30:15.250 or 2026-12-07 10:30.');
  }
  const [, y, mo, d, h, mi, s = '0', frac = ''] = m;
  const [hour, minute, second] = [Number(h), Number(mi), Number(s)];
  if (hour > 23 || minute > 59 || second > 59) throw new InputError('Hours go to 23, minutes and seconds to 59.');
  let days = 0;
  if (y) {
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d));
    const back = new Date(ms);
    if (Number(y) < 1970 || Number(y) > MAX_YEAR) throw new InputError(`Use a year from 1970 to ${MAX_YEAR}.`);
    if (back.getUTCMonth() !== Number(mo) - 1 || back.getUTCDate() !== Number(d)) throw new InputError('That date does not exist.');
    days = ms / 86_400_000;
  }
  const us = days * DAY_US + ((hour * 60 + minute) * 60 + second) * 1_000_000 + Number(frac.padEnd(6, '0'));
  return { us, dated: y !== undefined };
}

/** Writes an instant the way the input was written: with a date only when the input has dates. */
function formatTime(us: number, dated: boolean): string {
  const day = Math.floor(us / DAY_US);
  const rest = us - day * DAY_US;
  const seconds = Math.floor(rest / 1_000_000);
  const frac = rest - seconds * 1_000_000;
  let clock = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}`;
  if (seconds % 60 || frac) clock += `:${pad(seconds % 60)}`;
  if (frac) clock += `.${pad(frac, 6).replace(/0+$/, '')}`;
  if (dated) return `${new Date(day * 86_400_000).toISOString().slice(0, 10)} ${clock}`;
  // Times without a date can still pass midnight: a lookback goes before it, a late row after it.
  return day === 0 ? clock : `${clock} (${day > 0 ? '+' : '−'}${Math.abs(day)} d)`;
}

interface Version {
  index: number;
  line: number;
  id: number;
  updated: number;
  visible: number;
}

const DELAY = /^\+\s*(\d{1,6})\s*(s|m|h)$/i;
const DELAY_US: Readonly<Record<string, number>> = { s: 1_000_000, m: MINUTE_US, h: 60 * MINUTE_US };

const error = (code: string, message: string, path: string): Diagnostic => ({ level: 'error', code, message, path });
const quote = (text: string) => `"${text.length > 40 ? `${text.slice(0, 40)}…` : text}"`;

interface Parsed {
  versions: Version[];
  runs: number[];
  dated: boolean;
}

function parseAll(input: SimulatorInput, options: SimulatorOptions): { ok: true; value: Parsed } | { ok: false; diagnostics: Diagnostic[] } {
  const problems: Diagnostic[] = [];
  if (new TextEncoder().encode(input.rows).byteLength > MAX_INPUT_BYTES) {
    return { ok: false, diagnostics: [error('INPUT_TOO_LARGE', `Rows can take up to ${MAX_INPUT_BYTES / 1024} KiB of text.`, 'rows')] };
  }

  // Whether each time has a date, to refuse a mix: 10:30 and 2026-12-07 10:30 cannot be compared.
  const dated = { rows: new Set<boolean>(), runs: new Set<boolean>() };
  const versions: Version[] = [];
  const lines = input.rows.split(/\r\n|\r|\n/);
  let seenContent = false;
  for (const [i, text] of lines.entries()) {
    if (!text.trim()) continue;
    const cells = text.split(/[,\t]/).map((cell) => cell.trim());
    const isHeader = !seenContent && /^"?id"?$/i.test(cells[0]!);
    seenContent = true;
    if (isHeader) continue;
    try {
      if (cells.length < 2 || cells.length > 3) throw new InputError('Write id, updated_at and, if it differs, visible_at.');
      const [idText, updatedText, visibleText = ''] = cells as [string, string, string?];
      const id = Number(idText);
      if (!/^\d+$/.test(idText) || !Number.isSafeInteger(id)) throw new InputError(`${quote(idText)} is not a whole-number id.`);
      const updated = parseTime(updatedText);
      dated.rows.add(updated.dated);
      let visible = updated.us;
      const delay = DELAY.exec(visibleText);
      if (/^late$/i.test(visibleText)) visible += options.lateMinutes * MINUTE_US;
      else if (delay) visible += Number(delay[1]) * DELAY_US[delay[2]!.toLowerCase()]!;
      else if (visibleText) {
        const parsed = parseTime(visibleText);
        dated.rows.add(parsed.dated);
        visible = parsed.us;
      }
      // A delay can pass the last year a typed date may have.
      if (visible >= END_US) throw new InputError(`The delay makes the row visible after ${MAX_YEAR}.`);
      versions.push({ index: versions.length, line: i + 1, id, updated: updated.us, visible });
    } catch (e) {
      if (!(e instanceof InputError)) throw e;
      problems.push(error('INVALID_ROW', `Line ${i + 1}: ${e.message}`, 'rows'));
    }
  }
  if (problems.length > MAX_LINE_ERRORS) {
    const more = problems.length - MAX_LINE_ERRORS;
    problems.splice(MAX_LINE_ERRORS, more, error('INVALID_ROW', `${more} more line${more === 1 ? '' : 's'} could not be read.`, 'rows'));
  }
  if (!versions.length && !problems.length) problems.push(error('NO_ROWS', 'Add at least one row, such as 1, 10:30.', 'rows'));
  if (versions.length > MAX_ROWS) problems.push(error('TOO_MANY_ROWS', `Use up to ${MAX_ROWS} rows; this has ${versions.length}.`, 'rows'));
  const moments = new Map<string, number>();
  for (const v of versions) {
    const key = `${v.id}@${v.visible}`;
    const first = moments.get(key);
    if (first === undefined) moments.set(key, v.line);
    else problems.push(error('DUPLICATE_VERSION', `Lines ${first} and ${v.line}: two versions of row ${v.id} become visible at the same moment, so neither is the current one.`, 'rows'));
  }

  const runs: number[] = [];
  const runTexts = options.runs.split(/[,\n\r]+/).map((t) => t.trim()).filter(Boolean);
  for (const text of runTexts) {
    try {
      const t = parseTime(text);
      dated.runs.add(t.dated);
      runs.push(t.us);
    } catch (e) {
      if (!(e instanceof InputError)) throw e;
      problems.push(error('INVALID_RUN_TIME', `${quote(text)}: ${e.message}`, 'runs'));
      break;
    }
  }
  if (!runTexts.length) problems.push(error('NO_RUNS', 'Add at least one run time, such as 10:00.', 'runs'));
  if (runTexts.length > MAX_RUNS) problems.push(error('TOO_MANY_RUNS', `Use up to ${MAX_RUNS} runs; this has ${runTexts.length}.`, 'runs'));

  if (dated.rows.size > 1) problems.push(error('MIXED_DATES', 'Some rows have a date and some have only a time. Use one form for all of them.', 'rows'));
  else if (dated.runs.size > 1) problems.push(error('MIXED_DATES', 'Some run times have a date and some do not. Use one form for all of them.', 'runs'));
  else if (dated.rows.size && dated.runs.size && dated.rows.has(true) !== dated.runs.has(true)) {
    problems.push(error('MIXED_DATES', `The rows ${dated.rows.has(true) ? 'have dates, so the run times need them too' : 'have no dates, so the run times cannot have them'}.`, 'runs'));
  } else if (runs.some((t, i) => i > 0 && t <= runs[i - 1]!)) {
    problems.push(error('RUNS_OUT_OF_ORDER', 'Each run time must be later than the one before it.', 'runs'));
  }
  if (problems.length) return { ok: false, diagnostics: problems };
  return { ok: true, value: { versions, runs, dated: dated.rows.has(true) } };
}

interface MarkUs {
  updated: number;
  id: number;
}

const compare = (a: MarkUs, b: MarkUs) => a.updated - b.updated || a.id - b.id;

/** Whether the filter lets a version through, given the saved value. */
function passes(v: Version, mark: MarkUs, options: SimulatorOptions): boolean {
  const inclusive = options.comparison === '>=';
  // With a lookback the window already covers every row tied with the saved value, whatever its id.
  const order = options.cursor === 'updated_at_id' && options.lookbackMinutes === 0
    ? compare(v, mark)
    : v.updated - (mark.updated - options.lookbackMinutes * MINUTE_US);
  return inclusive ? order >= 0 : order > 0;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `lookbackMinutes` and `lateMinutes` are whole numbers of minutes: tool.ts's schema checks them. */
export function simulate(input: SimulatorInput, options: SimulatorOptions): ToolResult<Simulation> {
  const parsed = parseAll(input, options);
  if (!parsed.ok) return parsed;
  const { versions, runs: runTimes, dated } = parsed.value;
  const moment = (us: number): Moment => ({ us, text: formatTime(us, dated) });
  const toMark = (m: MarkUs | null): Mark | null => (m ? { updatedAt: moment(m.updated), id: m.id } : null);
  const composite = options.cursor === 'updated_at_id';
  const op = options.comparison;

  /** When the version stops being the current one: the next commit of the same id, or never. */
  const replacedAt = versions.map((v) =>
    Math.min(Infinity, ...versions.filter((w) => w.id === v.id && w.visible > v.visible).map((w) => w.visible)),
  );
  const readBy = versions.map((): number[] => []);
  const missedBy = versions.map((): number | null => null);
  /** The saved value at the run that first missed each version. */
  const missedMark = versions.map((): MarkUs | null => null);

  let mark: MarkUs | null = null;
  const runs = runTimes.map((at, i): RunReport => {
    const index = i + 1;
    const before: MarkUs | null = mark;
    const visible = versions.filter((v) => v.visible <= at && at < replacedAt[v.index]!);
    const read = before ? visible.filter((v) => passes(v, before, options)) : visible;
    const readSet = new Set(read.map((v) => v.index));
    const readAgain = read.filter((v) => readBy[v.index]!.length > 0).map((v) => v.index);
    const readNew = read.filter((v) => readBy[v.index]!.length === 0).map((v) => v.index);
    const missed = visible
      .filter((v) => !readSet.has(v.index) && readBy[v.index]!.length === 0 && missedBy[v.index] === null)
      .map((v) => v.index);
    for (const row of missed) {
      missedBy[row] = index;
      missedMark[row] = before;
    }
    for (const v of read) {
      readBy[v.index]!.push(index);
      // Never moves back: a lookback can read only rows older than the saved value.
      if (!mark || compare(v, mark) > 0) mark = { updated: v.updated, id: v.id };
    }
    const from = before ? moment(before.updated - options.lookbackMinutes * MINUTE_US) : null;
    const filter = !before || !from
      ? 'No saved value yet: reads every row'
      : composite && options.lookbackMinutes === 0
        ? `(updated_at, id) ${op} (${from.text}, ${before.id})`
        : `updated_at ${op} ${from.text}`;
    return { index, at: moment(at), markBefore: toMark(before), markAfter: toMark(mark), from, filter, readNew, readAgain, missed };
  });

  const lastRun = runTimes.at(-1)!;
  const rows = versions.map((v): RowReport => {
    const reads = readBy[v.index]!;
    const skippedBy = missedBy[v.index]!;
    const outcome: Outcome = reads.length > 1 ? 'again' : reads.length === 1 ? 'once' : skippedBy !== null ? 'missed' : v.visible > lastRun ? 'waiting' : 'replaced';
    const updatedAt = moment(v.updated);
    const visibleAt = moment(v.visible);
    let explanation: string;
    if (outcome === 'missed') {
      const saved = missedMark[v.index]!;
      explanation = v.updated === saved.updated
        ? composite && options.lookbackMinutes === 0
          ? `Tied with the saved value ${moment(saved.updated).text}, and its id is ${v.id === saved.id ? 'the saved one' : `below the saved id ${saved.id}`}. It became visible after that value was saved.`
          : `Tied with the saved value ${moment(saved.updated).text}. It became visible after that value was saved, and ${op} skips ties.`
        : `Run ${skippedBy} started from the saved value ${moment(saved.updated).text}. This row became visible at ${visibleAt.text} with an older updated_at${options.lookbackMinutes ? ', outside the lookback' : ''}.`;
      const later = versions.find((w) => w.id === v.id && w.visible > v.visible && readBy[w.index]!.length > 0);
      if (later) explanation += ` Run ${readBy[later.index]![0]} read a later version of the row.`;
    } else if (outcome === 'again') {
      explanation = `Read ${reads.length} times, by runs ${reads.slice(0, -1).join(', ')} and ${reads.at(-1)}.`;
    } else if (outcome === 'once') explanation = `Read once, by run ${reads[0]}.`;
    else if (outcome === 'waiting') explanation = 'Not visible until after the last run.';
    else explanation = `Replaced by a later version at ${moment(replacedAt[v.index]!).text}, before any run could read it.`;
    return { index: v.index, id: v.id, updatedAt, visibleAt, outcome, readBy: reads, missedBy: outcome === 'missed' ? skippedBy : null, explanation };
  });

  const counts: Record<Outcome, number> = { once: 0, again: 0, missed: 0, replaced: 0, waiting: 0 };
  for (const row of rows) counts[row.outcome] += 1;
  const rowsRead = runs.reduce((sum, r) => sum + r.readNew.length + r.readAgain.length, 0);
  const repeatReads = runs.reduce((sum, r) => sum + r.readAgain.length, 0);

  // A lookback never changes the saved values (it reads only older rows), so the gap between a
  // missed row and the value saved when it was missed is the window that would have caught it.
  let neededLookback: number | null = null;
  for (const row of rows) {
    if (row.outcome !== 'missed') continue;
    const gap = missedMark[row.index]!.updated - row.updatedAt.us;
    const minutes = op === '>' ? Math.floor(gap / MINUTE_US) + 1 : Math.max(1, Math.ceil(gap / MINUTE_US));
    neededLookback = Math.max(neededLookback ?? 0, minutes);
  }

  return {
    ok: true,
    output: {
      cursor: options.cursor,
      rows,
      runs,
      counts,
      rowsRead,
      repeatReads,
      verdict: verdictFor(counts, repeatReads, neededLookback),
      neededLookback,
      where: Object.fromEntries(DIALECTS.map((d) => [d, whereClause(d, options)])) as Record<Dialect, string>,
      notes: buildNotes(rows, options),
    },
    diagnostics: [],
  };
}

function verdictFor(counts: Record<Outcome, number>, repeats: number, needed: number | null): string {
  const parts: string[] = [];
  if (counts.missed) {
    parts.push(`These runs miss ${plural(counts.missed, 'row')}.`);
    if (needed !== null) {
      parts.push(
        needed > MAX_MINUTES
          ? `A lookback of at least ${plural(needed, 'minute')} would catch ${counts.missed === 1 ? 'it' : 'them'}, which is more than this tool simulates.`
          : `A lookback of at least ${plural(needed, 'minute')} would catch ${counts.missed === 1 ? 'it' : 'them'}.`,
      );
    }
  } else parts.push('Every row that a run could see was loaded.');
  parts.push(
    repeats
      ? `${plural(repeats, 'read is a repeat', 'reads are repeats')}, so merge on id: a plain append would store duplicates.`
      : 'No row was read twice.',
  );
  return parts.join(' ');
}

function buildNotes(rows: readonly RowReport[], options: SimulatorOptions): string[] {
  const notes: string[] = [];
  if (rows.some((r) => r.visibleAt.us < r.updatedAt.us)) {
    notes.push('A row here is visible before its own updated_at, as when a writer’s clock runs fast. It pushes the saved value into the future, and rows stamped with the right time then fall behind it.');
  }
  if (options.cursor === 'updated_at_id' && options.lookbackMinutes > 0) {
    notes.push('With a lookback, the filter drops the id: the window already re-reads every row tied with the saved value.');
  }
  return notes;
}

/** A filter for the options, with named parameters for the saved values. */
export function whereClause(dialect: Dialect, options: Pick<SimulatorOptions, 'cursor' | 'comparison' | 'lookbackMinutes'>): string {
  const { comparison: op, lookbackMinutes: minutes } = options;
  const param = (name: string) => (dialect === 'bigquery' || dialect === 'sqlserver' ? '@' : ':') + name;
  const ts = param('last_updated_at');
  const id = param('last_id');
  if (options.cursor === 'updated_at_id' && minutes === 0) {
    if (dialect === 'postgres') return `WHERE (updated_at, id) ${op} (${ts}, ${id})`;
    return [`WHERE updated_at >= ${ts}`, `  AND (updated_at > ${ts}`, `    OR id ${op} ${id})`].join('\n');
  }
  if (minutes === 0) return `WHERE updated_at ${op} ${ts}`;
  const start: Record<Dialect, string> = {
    postgres: `${ts} - INTERVAL '${minutes} minutes'`,
    snowflake: `DATEADD(minute, -${minutes}, ${ts})`,
    bigquery: `TIMESTAMP_SUB(${ts}, INTERVAL ${minutes} MINUTE)`,
    databricks: `${ts} - INTERVAL '${minutes}' MINUTE`,
    sqlserver: `DATEADD(minute, -${minutes}, ${ts})`,
  };
  return `WHERE updated_at ${op} ${start[dialect]}`;
}

/** The run an arrow key, Home or End moves to, or null for another key. */
export function stepRun(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight' || key === 'ArrowDown') return Math.min(index + 1, count - 1);
  if (key === 'ArrowLeft' || key === 'ArrowUp') return Math.max(index - 1, 0);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export interface Scenario {
  id: string;
  label: string;
  input: SimulatorInput;
  options: SimulatorOptions;
}

const ORDERS = `id, updated_at, visible_at
1, 09:20
2, 09:45
3, 10:00
4, 10:00, +1m
5, 10:30
7, 10:40, late
6, 10:50
2, 11:30
8, 11:35`;
const HOURLY = '10:00, 11:00, 12:00, 13:00';
const base: SimulatorOptions = { runs: HOURLY, cursor: 'updated_at', comparison: '>', lookbackMinutes: 0, lateMinutes: 45, dialect: 'postgres' };

/** The first is the sample. The first four load the same rows, so only the filter differs. */
export const SCENARIOS: readonly Scenario[] = [
  { id: 'strict', label: 'Filter with >', input: { rows: ORDERS }, options: base },
  { id: 'inclusive', label: 'Filter with >=', input: { rows: ORDERS }, options: { ...base, comparison: '>=' } },
  { id: 'composite', label: 'Cursor on (updated_at, id)', input: { rows: ORDERS }, options: { ...base, cursor: 'updated_at_id' } },
  { id: 'lookback', label: '15-minute lookback', input: { rows: ORDERS }, options: { ...base, lookbackMinutes: 15 } },
  {
    id: 'skew',
    label: 'A fast clock',
    input: { rows: `id, updated_at, visible_at\n1, 09:30\n2, 10:20\n3, 11:40, 10:50\n4, 11:10\n5, 11:30\n6, 12:15` },
    options: base,
  },
];
