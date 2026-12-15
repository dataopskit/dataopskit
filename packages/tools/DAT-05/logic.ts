import type { ToolResult } from '@dataopskit/core';

export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_ROWS = 50_000;
export const MAX_COLUMNS = 200;
export const TIMEOUT_MS = 8000;
const encoder = new TextEncoder();

export interface Options {
  separator: '.' | '_' | '/';
  arrays: 'keep' | 'explode' | 'index';
  collisions: 'suffix' | 'first' | 'error';
  depth: number;
}

export interface Cell {
  kind: 'string' | 'number' | 'boolean' | 'null' | 'json';
  text: string;
}
export interface Table {
  count: number;
  headers: string[];
  collisions: number;
  preview: (Cell | null)[][];
  csv: string;
}

// Index numeric tokens before parsing so even browsers without reviver source
// support can preserve large IDs and trailing decimal zeros. Validate first.
class Numeric {
  constructor(readonly raw: string) {}
}
type Value = Numeric | string | boolean | null | Value[] | { [name: string]: Value };

function records(text: string): Value[] {
  if (text.length > MAX_BYTES || encoder.encode(text).length > MAX_BYTES) throw Error('Input exceeds 2 MiB.');
  if (!text.trim()) throw Error('Enter JSON or one JSON record per line.');
  let lines = false;
  try {
    JSON.parse(text);
  } catch (failure) {
    // Only switch formats if the file starts with a complete record.
    const first = text.split(/\r\n?|\n/).find((line) => line.trim());
    try {
      JSON.parse(first!);
    } catch {
      const location = failure instanceof Error && /\bline\s+(\d+)\s+column\s+(\d+)/i.exec(failure.message);
      if (location) throw Error('Invalid JSON at line ' + location[1] + ', column ' + location[2] + '.');
      throw Error('Invalid JSON.');
    }
    lines = true;
  }
  let tokens = 0;
  function parse(source: string, line: number): Value {
    if (lines) {
      try { JSON.parse(source); }
      catch { throw Error('Invalid JSON. For NDJSON, check line ' + line + '.'); }
    }
    const numbers: string[] = [];
    let depth = 0;
    const indexed = source.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[\[\]{}]|true|false|null/g, (token) => {
      if (++tokens > 300_000) throw Error('Input exceeds 300,000 JSON tokens.');
      if (token === '[' || token === '{') depth++;
      if (token === ']' || token === '}') depth--;
      if (depth > 128) throw Error('Input exceeds 128 levels of nesting.');
      return /^[-0-9]/.test(token) ? String(numbers.push(token) - 1) : token;
    });
    return JSON.parse(indexed, (_, value) => typeof value === 'number' ? new Numeric(numbers[value]!) : value);
  }
  if (!lines) {
    const value = parse(text, 1);
    return Array.isArray(value) ? value : [value];
  }
  return text.split(/\r\n?|\n/).flatMap((line, i) => line.trim() ? [parse(line, i + 1)] : []);
}

function compact(value: Value): string {
  if (value instanceof Numeric) return value.raw;
  if (Array.isArray(value)) return '[' + value.map(compact).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).map(([k, v]) => JSON.stringify(k) + ':' + compact(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}

function cell(value: Value): Cell {
  if (value instanceof Numeric) return { kind: 'number', text: value.raw };
  if (value === null) return { kind: 'null', text: 'null' };
  if (typeof value === 'string') return { kind: 'string', text: value };
  if (typeof value === 'boolean') return { kind: 'boolean', text: String(value) };
  return { kind: 'json', text: compact(value) };
}

// Alternatives add rows. Independent fields multiply them. This plan has
// one leaf per input value and never allocates the Cartesian product.
type Plan =
  | { kind: 'dropped'; count: 1 }
  | { kind: 'field'; column: number; value: Cell; count: number }
  | { kind: 'product' | 'choices'; parts: Plan[]; count: number };

function buildPlan(values: Value[], options: Options) {
  const headers: string[] = [];
  const paths = new Map<string, number>();
  let collisions = 0;
  function column(path: string[]) {
    const base = path.join(options.separator) || 'value';
    if (base.length > 1024) throw Error('A column name exceeds 1,024 characters.');
    const id = JSON.stringify(path);
    const prior = paths.get(id);
    if (prior !== undefined) return prior;
    let name = base;
    if (headers.includes(name)) {
      collisions++;
      if (options.collisions === 'error') throw Error('Two paths produce “' + base + '”. Change the separator or collision rule.');
      if (options.collisions === 'first') {
        paths.set(id, -1);
        return -1;
      }
      let suffix = 2;
      while (headers.includes(name)) name = base + '_' + suffix++;
    }
    if (headers.length >= MAX_COLUMNS) throw Error('More than 200 columns. Keep arrays as JSON or reduce depth.');
    paths.set(id, headers.length);
    return headers.push(name) - 1;
  }
  // Discarded subtrees contribute one empty combination. Keep each
  // top-level record, even if all its fields drop.
  const dropped: Plan = { kind: 'dropped', count: 1 };
  function plan(value: Value, path: string[], depth: number): Plan {
    if (depth < options.depth && value && typeof value === 'object' && !(value instanceof Numeric)) {
      const array = Array.isArray(value);
      if (array && value.length && options.arrays === 'explode') {
        const parts = value.map((item) => plan(item, path, depth + 1));
        return parts.every((part) => part.kind === 'dropped') ? dropped : choices(parts);
      }
      if (!array || options.arrays === 'index') {
        const entries = Object.entries(value);
        if (entries.length) {
          const parts = entries.map(([key, item]) => plan(item, [...path, key], depth + 1))
            .filter((part) => part.kind !== 'dropped');
          if (!parts.length) return dropped;
          const count = parts.reduce((n, p) => n * p.count, 1);
          return { kind: 'product', parts, count };
        }
      }
    }
    const index = column(path);
    return index < 0 ? dropped : { kind: 'field', column: index, value: cell(value), count: 1 };
  }
  function choices(parts: Plan[]): Plan {
    return { kind: 'choices', parts, count: parts.reduce((n, p) => n + p.count, 0) };
  }
  const root = choices(values.map((item) => plan(item, [], 0)));
  if (!root.count) throw Error('The top-level array has no records.');
  if (!Number.isSafeInteger(root.count)) throw Error('Over 9 quadrillion rows. Keep arrays as JSON.');
  if (root.count > MAX_ROWS || root.count * headers.length > 500_000) {
    const size = root.count.toLocaleString('en-US') + ' rows × ' + headers.length.toLocaleString('en-US') + ' columns';
    throw Error(size + ' exceeds 50,000 rows or 500,000 cells. Keep arrays as JSON, index them into columns or lower the maximum depth.');
  }
  return { root, headers, collisions };
}

// Write one combination at a time into a reusable row. Iterate siblings
// without deep recursion even when many paths are discarded by keep-first.
function* combinations(plan: Plan, row: (Cell | null)[]): Generator<void> {
  if (plan.kind === 'dropped') {
    yield;
  } else if (plan.kind === 'field') {
    row[plan.column] = plan.value;
    yield;
    row[plan.column] = null;
  } else if (plan.kind === 'choices') {
    for (const part of plan.parts) yield* combinations(part, row);
  } else {
    const stack: Generator<void>[] = [];
    let i = 0;
    while (i >= 0) {
      const next = stack[i] ??= combinations(plan.parts[i]!, row);
      if (next.next().done) {
        stack.pop();
        i--;
      } else if (i === plan.parts.length - 1) yield;
      else i++;
    }
  }
}

function csvField(text: string) {
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

/**
 * Sizes the table first (`buildPlan`), so one over the limits stops with its size before any row is
 * built (#49). There is no separate count step (#149).
 */
export function flatten(text: string, options: Options): ToolResult<Table> {
  try {
    const { root, headers, collisions } = buildPlan(records(text), options);
    const lines = [headers.map(csvField).join(',')];
    let bytes = encoder.encode(lines[0]).length + 2;
    const preview: (Cell | null)[][] = [];
    const row = Array<Cell | null>(headers.length).fill(null);
    for (const _ of combinations(root, row)) {
      const line = row.map((v) => !v || v.kind === 'null' ? '' : csvField(v.text)).join(',') || '""';
      bytes += encoder.encode(line).length + 2;
      if (bytes > 8 * 1024 * 1024) throw Error('CSV exceeds 8 MiB. Keep arrays as JSON or use fewer records.');
      lines.push(line);
      if (preview.length < 25) preview.push(row.slice());
    }
    const output: Table = { headers, collisions, count: root.count, preview, csv: lines.join('\r\n') + '\r\n' };
    return { ok: true, output, diagnostics: [] };
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : 'Could not flatten the document.';
    return { ok: false, diagnostics: [{ level: 'error', code: 'FLATTEN', message }] };
  }
}
