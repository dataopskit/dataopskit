export type Entry = { path: string; size: number; modified?: number };
export type Options = { pattern: string; start: string; end: string; minimum: number; grace: number; offset: string };
export type Finding = { issue: string; path: string; partition: string; bytes: number | null; modified: string };
export const MAX = 10000;
const hour = 3600000;
function instant(value: string, offset: string) {
  if (!/^(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(offset)) throw Error('Use a UTC offset like +00:00.');
  const t = value.replace(' ', 'T');
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?$/;
  const ms = Date.parse(t + (/(Z|[+-]\d\d:\d\d)$/.test(t) ? '' : offset));
  if (
    !iso.test(t) ||
    !Number.isFinite(ms) ||
    new Date(t.slice(0, 10) + 'T00:00Z').toISOString().slice(0, 10) !== t.slice(0, 10)
  )
    throw Error('Invalid listing timestamp: ' + value);
  return ms;
}
/**
 * The cells of one CSV record (RFC 4180). A quote may only open a cell, close it, or be doubled inside
 * one. Dropping a misplaced quote would turn part-a"b".parquet into another file's path.
 */
function csv(line: string, number: number) {
  const fields: string[] = [];
  let cell = '',
    state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (state === 'quoted') {
      if (c !== '"') cell += c;
      else if (line[i + 1] === '"') {
        cell += '"';
        i++;
      } else state = 'closed';
    } else if (c === ',') {
      fields.push(cell);
      cell = '';
      state = 'start';
    } else if (c === '"' && state === 'start') state = 'quoted';
    else if (c === '"' || state === 'closed')
      throw Error(
        `Line ${number} has a misplaced quote. Put quotes around the whole value and double any quote inside it, as in "a""b".`,
      );
    else {
      cell += c;
      state = 'plain';
    }
  }
  if (state === 'quoted') throw Error(`Line ${number} has a quote that is never closed. Each record must fit on one line.`);
  return [...fields, cell];
}
/** The first line's cells, lower-cased, or none when it isn't a CSV header (a cloud listing). */
function headerOf(line: string) {
  if (/^\s*(\d{4}-|\d+\s)/.test(line)) return [];
  try {
    return csv(line, 1).map((s) => s.trim().toLowerCase());
  } catch {
    return [];
  }
}
export function parse(text: string, offset: string): Entry[] {
  if (text.length > 2000000) throw Error('Listing exceeds 2 million characters.');
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line, i) => ({ line, number: i + 1 }))
    .filter(({ line }) => line.trim());
  const header = headerOf(lines[0]?.line ?? '');
  const name = header.findIndex((s) => ['path', 'name', 'key'].includes(s)),
    size = header.findIndex((s) => ['size', 'bytes'].includes(s)),
    date = header.findIndex((s) => ['modified', 'lastmodified', 'timestamp'].includes(s));
  if (name >= 0 && size >= 0) lines.shift();

  const entries: Entry[] = [];
  for (const { line, number } of lines) {
    let path, bytes, time;
    if (name >= 0 && size >= 0) {
      const cells = csv(line, number);
      if (cells.length !== header.length)
        throw Error(`Line ${number} has ${cells.length} columns, but the header has ${header.length}.`);
      path = cells[name]?.replace(/^(?:s3|gs):\/\/[^/]+\//, '');
      bytes = cells[size];
      time = cells[date];
    } else {
      if (/^\s*TOTAL:\s+\d+ objects?/.test(line)) continue;
      if (/^\s*Total (?:Objects|Size):\s+\d+\s*$/.test(line) || /^gs:\/\/[^/]+(?:\/.*)?:\s*$/.test(line)) continue;
      const aws = line.match(/^\s*(\d{4}-\d\d-\d\d \S+)\s+(\d+)\s(.+)$/);
      const gs = line.match(/^\s*(\d+)\s+(\S+)\s+gs:\/\/[^/]+\/(.+)$/);
      path = aws?.[3] ?? gs?.[3];
      bytes = aws?.[2] ?? gs?.[1];
      time = aws?.[1] ?? gs?.[2];
    }
    if (!path || !bytes || !/^\d+$/.test(bytes) || !Number.isSafeInteger(+bytes))
      throw Error('Expected an S3 or gsutil listing, or CSV with path,size,modified.');
    if (path.endsWith('/') && +bytes === 0) continue;
    if (entries.length >= MAX) throw Error('Too many files.');
    entries.push({ path, size: +bytes, ...(time ? { modified: instant(time, offset) } : {}) });
  }
  return entries;
}
export function check(input: string | Entry[], o: Options) {
  const entries = typeof input === 'string' ? parse(input, o.offset) : input;
  if (!entries.length || entries.length > MAX) throw Error('Supply 1 to 10,000 files.');
  // Match uppercase token runs, including the ISO T separator, without
  // extracting MM from SUMMARY or DD from ADDRESSES. Lowercase affixes
  // such as ordersYYYYMMDD and yYYYY/mMM/dDD are literal text.
  const fields = /(?<![A-Z])(?:YYYY|MM|DD|THH|HH)+(?![A-Z])/g;
  const tokens = o.pattern.match(fields)?.join('').replace('THH', 'HH');
  const hourly = tokens?.includes('HH'),
    step = hourly ? hour : 24 * hour;
  const label = (ms: number) => new Date(ms).toISOString().slice(0, hourly ? 13 : 10);
  function bound(s: string) {
    const t = Date.parse(s + (hourly ? ':00Z' : 'T00:00Z'));
    if (!Number.isFinite(t) || label(t) !== s)
      throw Error('Use ' + (hourly ? 'YYYY-MM-DDTHH' : 'YYYY-MM-DD') + ' for both bounds.');
    return t;
  }
  const start = bound(o.start),
    end = bound(o.end);
  if (end < start || (end - start) / step >= MAX || !(o.minimum >= 0 && o.grace >= 0))
    throw Error('Use an ordered range of at most 10,000 partitions and nonnegative thresholds.');
  // One wildcard per path component. Token positions are fixed before any wildcard.
  if (
    o.pattern.length > 512 ||
    tokens !== (hourly ? 'YYYYMMDDHH' : 'YYYYMMDD') ||
    o.pattern.split('/').some((s) => s.split('*').length > 2 || (s.includes('*') && s.split('*')[1]?.match(fields)))
  )
    throw Error('Use YYYY, MM, DD and optional HH in order. One * per segment after any date fields.');
  const parts = o.pattern.split('/').map(
    (s) =>
      new RegExp(
        '^' +
          s
            .replace(/[.+?^${()|[\]\\]/g, '\\$&')
            .replace(fields, (run) => run.replace(/YYYY|MM|DD|HH/g, (t) => (t === 'YYYY' ? '(\\d{4})' : '(\\d{2})')))
            .replaceAll('*', '[^/]*') +
          '$',
      ),
  );
  const found = new Set<number>(),
    paths = new Set<string>(),
    names = new Set<string>(),
    findings: Finding[] = [];
  // The original can appear later in the listing. Upload times may differ.
  const signature = (path: string, size: number) => JSON.stringify([path, size]);
  const signatures = new Set(entries.map((e) => signature(e.path, e.size)));
  // Equal modification times give no evidence of which partition came first.
  let latest = -Infinity,
    earlier = -Infinity,
    previousTime = -Infinity;
  for (const entry of [...entries].sort((a, b) => (a.modified ?? Infinity) - (b.modified ?? Infinity))) {
    const { path, size, modified } = entry;
    const segments = path.split('/');
    const match = segments.length === parts.length ? parts.map((r, i) => r.exec(segments[i]!)) : [];
    const [y, m, d, h] = match.flatMap((a) => a?.slice(1) ?? []);
    const stamp = y + '-' + m + '-' + d + (hourly ? 'T' + h : '');
    const t = Date.parse(stamp + (hourly ? ':00Z' : 'T00:00Z'));
    const valid = match.length && match.every(Boolean) && Number.isFinite(t) && label(t) === stamp;
    const flag = (issue: string) =>
      findings.push({
        issue,
        path,
        partition: valid ? stamp : '',
        bytes: size,
        modified: modified === undefined ? '' : new Date(modified).toISOString(),
      });
    if (valid && (t < start || t > end)) {
      flag('Outside date range');
      continue;
    }
    // Region and other Hive dimensions can produce the same part name
    // independently. Unmatched files have no inferred partition.
    const dimensions = segments.slice(0, -1).filter((s) => s.includes('='));
    const nameKey = JSON.stringify([stamp, dimensions, segments.at(-1), size]);
    if (paths.has(path)) flag('Duplicate path');
    else if (valid && names.has(nameKey)) flag('Duplicate filename');
    else {
      const original = path.replace(/(?: \(\d+\)|[-_ ]copy)(?=(?:\.[^./]+)*$)/i, '');
      if (original !== path && signatures.has(signature(original, size))) flag('Possible copy');
    }
    paths.add(path);
    if (valid) names.add(nameKey);
    if (!size) flag('Empty file');
    else if (size < o.minimum) flag('Small file');
    if (!valid) {
      flag('Unexpected path');
      continue;
    }
    found.add(t);
    if (modified !== undefined) {
      if (modified > t + step + o.grace * hour) flag('Late');
      if (modified !== previousTime) {
        earlier = latest;
        previousTime = modified;
      }
      if (t < earlier) flag('Out of order');
      latest = Math.max(latest, t);
    }
  }
  const missing: Finding[] = [];
  for (let t = start; t <= end; t += step)
    if (!found.has(t))
      missing.push({ issue: 'Missing partition', partition: label(t), path: '', bytes: null, modified: '' });
  return {
    findings: [...missing, ...findings],
    files: entries.length,
    covered: found.size,
    total: 1 + (end - start) / step,
    undated: entries.filter((e) => e.modified === undefined).length,
  };
}
