import type { QueryEngine } from '@dataopskit/core';
import { ensureInput, rowsSql, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { duckSql, quoteIdent as q } from '@dataopskit/tool-dat-03/types';
import { textSql } from '@dataopskit/engines/decimal-text';
export interface Options {
  keys: string[];
  from: string;
  to: string;
  current: string;
  sentinel: string;
  inclusive: boolean;
  precision: 'second' | 'millisecond' | 'microsecond';
}
export const defaults: Options = {
  keys: ['id'],
  from: 'valid_from',
  to: 'valid_to',
  current: 'is_current',
  sentinel: '9999-12-31',
  inclusive: false,
  precision: 'second',
};
export const limit = 10000;
export function usesDates(table: ImportedTable, o: Options) {
  return [o.from, o.to].every((k) =>
    table.columns.some((c) => c.name === k && c.type.kind === 'scalar' && c.type.name === 'DATE'),
  );
}
/** Text can hold dates or times. Only a check reads the values, so before it the page can't tell. */
export function mayHoldOnlyDates(table: ImportedTable, o: Options) {
  return [o.from, o.to].every((k) =>
    table.columns.some((c) => c.name === k && c.type.kind === 'scalar' && (c.type.name === 'DATE' || c.type.name === 'VARCHAR')),
  );
}
export function sqlFor(table: ImportedTable, o: Options, warehouse = false, dateOnly = usesDates(table, o)) {
  const names = table.columns.map((c) => c.name);
  const selected = [...o.keys, o.from, o.to, ...(o.current ? [o.current] : [])];
  if (!o.keys.length || selected.some((k) => !names.includes(k)) || new Set(selected).size !== selected.length)
    throw Error('Choose distinct keys, validity columns and optional flag.');
  if (
    o.sentinel &&
    (!/^\d{4}-\d\d-\d\d$/.test(o.sentinel) ||
      !Number.isFinite(Date.parse(o.sentinel)) ||
      new Date(o.sentinel).toISOString().slice(0, 10) !== o.sentinel)
  )
    throw Error('Enter a real sentinel date or leave it blank.');
  // Only closed intervals advance by one unit. Never splice user text into the interval.
  const unit = dateOnly
    ? 'DAY'
    : o.precision === 'second'
      ? 'SECOND'
      : o.precision === 'millisecond'
        ? 'MILLISECOND'
        : 'MICROSECOND';
  // The offline engine has no ICU cast from TIMESTAMPTZ to DATE.
  // Reconstruct the UTC timestamp from the instant before doing date arithmetic.
  // epoch_us() has no value for PostgreSQL's infinity and -infinity, so keep those as they are.
  function fromInstant(instant: string) {
    return `CASE WHEN ${instant} = TIMESTAMPTZ 'infinity' THEN TIMESTAMP 'infinity' WHEN ${instant} = TIMESTAMPTZ '-infinity' THEN TIMESTAMP '-infinity' ELSE make_timestamp(epoch_us(${instant})) END`;
  }
  function timestamp(k: string) {
    const column = 'src.' + q(k);
    const type = table.columns.find((c) => c.name === k)?.type;
    if (!warehouse && type?.kind === 'scalar') {
      if (type.name === 'TIMESTAMPTZ') return fromInstant(column);
      if (type.name === 'VARCHAR') return fromInstant('TRY_CAST(' + column + ' AS TIMESTAMPTZ)');
    }
    return 'TRY_CAST(' + column + ' AS TIMESTAMP)';
  }
  const keys = o.keys.map((k) => 'src.' + q(k)).join(', ');
  const end = 'src.' + q(o.to);
  const sentinel = o.sentinel ? "CAST(finish AS DATE) = DATE '" + o.sentinel + "'" : 'FALSE';
  const flag = o.current ? 'TRY_CAST(src.' + q(o.current) + ' AS BOOLEAN)' : 'NULL';
  const ord = warehouse ? 'src.source_row_id' : 'src.' + q(table.ordinal);
  // In the browser, a decimal between -1 and 1 keeps its zero (0.25, never DuckDB's .25). The
  // warehouse draft stays plain SQL.
  const text = (c: ImportedTable['columns'][number]) =>
    warehouse ? 'CAST(src.' + q(c.name) + ' AS VARCHAR)' : textSql('src.' + q(c.name), duckSql(c.type));
  const values = table.columns.map((c, i) => text(c) + ' AS v' + i).join(',\n    ');
  // A running maximum handles an interval nested inside a longer version. Open ends
  // are tracked separately so there is no artificial cap on valid dates.
  // PostgreSQL's infinity is later than every date, so as an end it is open; as a start the
  // version never begins. -infinity is earlier than every date: a start since the beginning,
  // and as an end the version is over before it starts.
  return `WITH raw_data AS (
 SELECT ${ord} AS row_id, dense_rank() OVER (ORDER BY ${keys}) AS gid,
    ${timestamp(o.from)} AS begin_at,
    ${timestamp(o.to)} AS finish,
    ${end} IS NULL AS null_end, ${flag} AS flag_value,
    ${values}
 FROM ${warehouse ? 'history_table' : rowsSql(table)} src
), marked AS (
 SELECT *, coalesce(${sentinel}, false) AS special_end,
    coalesce(finish = TIMESTAMP 'infinity', false) AS infinite_end,
    coalesce(begin_at = TIMESTAMP '-infinity', false) AS open_start
 FROM raw_data
), versions AS (
 SELECT *, null_end OR special_end OR infinite_end AS unbounded,
    begin_at IS NOT NULL AND begin_at < TIMESTAMP 'infinity' AND (null_end OR special_end OR infinite_end
      OR (finish > TIMESTAMP '-infinity' AND finish ${o.inclusive ? '>=' : '>'} begin_at)) AS usable
 FROM marked
), coverage AS (
 SELECT *,
   max(CASE WHEN usable AND NOT unbounded THEN finish END) OVER prior_rows AS frontier,
   max(CASE WHEN usable AND unbounded THEN 1 ELSE 0 END) OVER prior_rows AS already_open,
   sum(CASE WHEN ${o.current ? 'flag_value' : 'unbounded'} THEN 1 ELSE 0 END) OVER (PARTITION BY gid) AS n_current,
   max(CASE WHEN null_end THEN 1 ELSE 0 END) OVER () AS has_null,
   max(CASE WHEN special_end THEN 1 ELSE 0 END) OVER () AS has_special,
   max(CASE WHEN infinite_end THEN 1 ELSE 0 END) OVER () AS has_infinity
 FROM versions
 WINDOW prior_rows AS (PARTITION BY gid ORDER BY begin_at NULLS LAST, row_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
)
SELECT *,
  ${warehouse ? '' : 'epoch_ms(begin_at) AS start_ms, epoch_ms(finish) AS end_ms,'}
  CASE WHEN begin_at IS NULL OR (NOT null_end AND finish IS NULL) THEN 'Invalid date'
       WHEN NOT usable THEN 'Inverted or empty'
       WHEN already_open = 1 OR begin_at ${o.inclusive ? '<=' : '<'} frontier THEN 'Overlap'
       WHEN begin_at > frontier${o.inclusive ? " + INTERVAL '1' " + unit : ''} THEN 'Gap' END AS interval_issue,
  CASE WHEN n_current = 0 THEN 'No current' WHEN n_current > 1 THEN 'Multiple current' END AS current_issue,
  (has_null + has_special + has_infinity > 1) AS mixed_markers,
  ${o.current ? "CASE WHEN flag_value IS NULL THEN 'Invalid flag' WHEN flag_value <> unbounded THEN 'Flag mismatch' END" : 'CAST(NULL AS VARCHAR)'} AS flag_issue
FROM coverage ORDER BY gid, begin_at NULLS LAST, row_id`;
}
export type Version = {
  id: string;
  key: string;
  start: string;
  end: string;
  open: boolean;
  /** Starts at -infinity: valid since the beginning. */
  openStart: boolean;
  startMs: number;
  endMs: number;
  issues: string[];
  values: unknown[];
};
export function summarize(rows: Record<string, unknown>[], names: string[], o: Options) {
  const groups = new Map<string, Version[]>(),
    counts = new Map<string, number>();
  let problems = 0;
  for (const row of rows) {
    const group = String(row.gid);
    const values = names.map((_, i) => row['v' + i]);
    const read = (k: string) => values[names.indexOf(k)] ?? null;
    const issues = [row.interval_issue, row.current_issue, row.flag_issue].filter(Boolean).map(String);
    const versions = groups.get(group) ?? [];
    for (const issue of issues)
      if (issue !== row.current_issue || !versions.length) counts.set(issue, (counts.get(issue) ?? 0) + 1);
    if (issues.length) problems++;
    versions.push({
      id: String(row.row_id),
      key: JSON.stringify(o.keys.map(read)),
      start: String(read(o.from)),
      end: String(read(o.to)),
      open: !!row.unbounded,
      openStart: !!row.open_start,
      startMs: row.start_ms == null ? NaN : Number(row.start_ms),
      endMs: row.end_ms == null ? NaN : Number(row.end_ms),
      issues,
      values,
    });
    groups.set(group, versions);
  }
  const ranked = Array.from(groups.values(), (versions) => ({
    versions,
    bad: versions.filter((v) => v.issues.length).length,
  }))
    .filter((g) => g.bad)
    .sort((a, b) => b.bad - a.bad);
  const first = rows[0] ?? {};
  // The open-end markers found in the file, in a fixed order, for the mixed-marker note.
  const markers = [
    ['NULL', first.has_null],
    [o.sentinel, first.has_special],
    ['infinity', first.has_infinity],
  ].flatMap(([name, seen]) => (Number(seen) === 1 ? [String(name)] : []));
  return { mixedMarkers: first.mixed_markers === true, markers, ranked, counts, problems, keys: groups.size, names };
}
async function hasOnlyDateValues(engine: QueryEngine, table: ImportedTable, o: Options, signal: AbortSignal): Promise<boolean> {
  if (usesDates(table, o)) return true;
  if (!mayHoldOnlyDates(table, o)) return false;
  const types = [o.from, o.to].map((k) => table.columns.find((c) => c.name === k)?.type);
  const textCols = [o.from, o.to].filter((_, i) => types[i]?.kind === 'scalar' && types[i]?.name === 'VARCHAR');
  const checks = textCols.map((k, i) => {
    const col = 'src.' + q(k);
    // Finite values only: infinity and -infinity say nothing about dates or times.
    const instant = `make_timestamp(epoch_us(TRY_CAST(${col} AS TIMESTAMPTZ)))`;
    const parsed = `${instant} IS NOT NULL`;
    const isDateLiteral = `regexp_matches(trim(${col}), '^\\d{4}-\\d{1,2}-\\d{1,2}$')`;
    // An open end on the sentinel day, such as 9999-12-31 00:00:00, is a marker, not a time of day.
    // sqlFor() has already checked that the sentinel is a real YYYY-MM-DD date.
    const notMarker = k === o.to && o.sentinel ? ` AND CAST(${instant} AS DATE) <> DATE '${o.sentinel}'` : '';
    return `count(*) FILTER (WHERE ${parsed}) AS n_${i}, count(*) FILTER (WHERE ${parsed} AND NOT ${isDateLiteral}${notMarker}) AS t_${i}`;
  });
  const res = await engine.query(`SELECT ${checks.join(', ')} FROM ${rowsSql(table)} src`, { signal, maxRows: 1 });
  const row = res.rows[0];
  if (!row) return false;
  let totalParsed = 0;
  for (let i = 0; i < textCols.length; i++) {
    totalParsed += Number(row[`n_${i}`] ?? 0);
    if (Number(row[`t_${i}`] ?? 0) > 0) return false;
  }
  return totalParsed > 0 || types.some((t) => t?.kind === 'scalar' && t.name === 'DATE');
}

export async function analyze(engine: QueryEngine, table: ImportedTable, o: Options, signal: AbortSignal) {
  if (table.rowCount > limit || table.columns.length * table.rowCount > 200000)
    throw Error('Use at most 10,000 versions and 200,000 cells.');
  // Validate options before querying.
  sqlFor(table, o);
  await ensureInput(engine, table, signal);
  const dateOnly = o.inclusive ? await hasOnlyDateValues(engine, table, o, signal) : usesDates(table, o);
  const sql = sqlFor(table, o, false, dateOnly);
  const result = await engine.query(sql, { signal, maxRows: limit });
  if (result.truncated || result.rows.length !== table.rowCount) throw Error('Incomplete history. Try a smaller file.');
  return {
    ...summarize(
      result.rows,
      table.columns.map((c) => c.name),
      o,
    ),
    sql,
    /** The values are dates, so an inclusive window steps by a day and the precision isn't used. */
    countsDays: dateOnly,
    draft: sqlFor(table, o, true, dateOnly),
  };
}
