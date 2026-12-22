import type { ToolResult } from '@dataopskit/core';
import { parseExactJson } from '@dataopskit/config-io/json-exact';
import { parseYamlDocuments } from '@dataopskit/config-io/yaml-io';
import { ConfigParseError, type ConfigValue } from '@dataopskit/config-io/types';

export type Input = { before: string; after: string };
export type Options = { format: 'text' | 'json' | 'yaml' };
type Change = {
  kind: 'Added' | 'Removed' | 'Changed' | 'Type changed';
  path: string;
  before?: string;
  after?: string;
};
export type Output = { changes: Change[]; total: number; clipped: boolean; report: string };
const MAX_CELLS = 2_000_000;
export const MAX_BYTES = 128 * 1024;
const MAX_CHANGES = 500;
type Emit = (change: Change) => void;

function lines(value: string) {
  return value === '' ? [] : value.replace(/\r\n?/g, '\n').split('\n');
}
// Trim matching ends before allocating a bounded longest-common-subsequence matrix.
function compareLines(a: string[], b: string[], emit: Emit) {
  let start = 0,
    endA = a.length,
    endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start,
    m = endB - start,
    stride = m + 1;
  if ((n + 1) * stride > MAX_CELLS)
    throw new ConfigParseError(
      'DIFF_LIMIT',
      'The changed region exceeds two million line pairs. Compare a smaller section.',
    );
  const lengths = new Uint32Array((n + 1) * stride);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      const k = i * stride + j;
      lengths[k] =
        a[start + i] === b[start + j]
          ? 1 + lengths[k + stride + 1]!
          : Math.max(lengths[k + 1]!, lengths[k + stride]!);
    }
  let i = 0,
    j = 0;
  while (i < n || j < m) {
    const k = i * stride + j;
    if (i < n && j < m && a[start + i] === b[start + j]) {
      i++;
      j++;
    } else if (i < n && (j === m || lengths[k + stride]! >= lengths[k + 1]!)) {
      emit({ kind: 'Removed', path: 'Before line ' + (start + i + 1), before: a[start + i++]! });
    } else emit({ kind: 'Added', path: 'After line ' + (start + j + 1), after: b[start + j++]! });
  }
}

function kind(v: ConfigValue): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'list';
  if (v instanceof Map) return 'object';
  return typeof v === 'object' ? v.kind : typeof v;
}
function display(v: ConfigValue): string {
  if (v instanceof Map) return 'Object (' + v.size + ' keys)';
  if (Array.isArray(v)) return 'List (' + v.length + ' items)';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (v.kind === 'date') return v.iso;
  if (v.kind === 'int') return String(v.value);
  return Object.is(v.value, -0)
    ? '-0.0'
    : Number.isInteger(v.value) && Math.abs(v.value) < 1e21
      ? String(v.value) + '.0'
      : String(v.value);
}
// JSON has a single numeric type. Compare decimal coefficients, without expanding
// exponents or treating two large IDs as the same JavaScript number.
function decimal(raw: string) {
  const [mantissa = '', power = '0'] = raw.toLowerCase().split('e');
  const [whole = '', fraction = ''] = mantissa.replace(/^-/, '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const scale = BigInt(power) + BigInt(digits.length - end - fraction.length);
  return (raw.startsWith('-') ? '-' : '') + digits.slice(0, end) + 'e' + scale;
}

function walk(a: ConfigValue | undefined, b: ConfigValue | undefined, path: string, emit: Emit, json: boolean) {
  if (a === undefined && b !== undefined) {
    emit({ kind: 'Added', path, after: display(b) });
    return;
  }
  if (b === undefined && a !== undefined) {
    emit({ kind: 'Removed', path, before: display(a) });
    return;
  }
  if (a === undefined || b === undefined) return;
  if (a instanceof Map && b instanceof Map) {
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const suffix = /^[a-zA-Z_$][\w$]*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']';
      walk(a.get(key), b.get(key), path + suffix, emit, json);
    }
  } else if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) walk(a[i], b[i], path + '[' + i + ']', emit, json);
  } else {
    if (json && a && b && typeof a === 'object' && typeof b === 'object' && 'raw' in a && 'raw' in b) {
      if (decimal(a.raw) !== decimal(b.raw)) emit({ kind: 'Changed', path, before: a.raw, after: b.raw });
      return;
    }
    const before = display(a),
      after = display(b);
    if (kind(a) !== kind(b)) emit({ kind: 'Type changed', path, before, after });
    else if (before !== after) emit({ kind: 'Changed', path, before, after });
  }
}

export function run({ before, after }: Input, { format }: Options): ToolResult<Output> {
  const changes: Change[] = [];
  let total = 0,
    clipped = false;
  function clip(s: string) {
    if (s.length <= 500) return s;
    clipped = true;
    return s.slice(0, 245) + ' … ' + s.slice(-245);
  }
  const emit: Emit = (c) => {
    total++;
    if (total > MAX_CHANGES) {
      clipped = true;
      return;
    }
    changes.push({
      ...c,
      path: clip(c.path),
      ...(c.before !== undefined ? { before: clip(c.before) } : {}),
      ...(c.after !== undefined ? { after: clip(c.after) } : {}),
    });
  };
  let side = '';
  try {
    if ([before, after].some((t) => t.length > MAX_BYTES || new TextEncoder().encode(t).length > MAX_BYTES))
      throw new ConfigParseError('INPUT_LIMIT', 'Use up to 128 KiB on each side.');
    if (format === 'text') compareLines(lines(before), lines(after), emit);
    else {
      const read = (s: string, label: string) => {
        side = label + ' — ';
        if (format === 'json') return parseExactJson(s);
        const report = parseYamlDocuments(s);
        if (report.documents.length !== 1)
          throw new ConfigParseError('MULTIPLE_DOCUMENTS', 'Compare one YAML document per side.');
        if (report.nonStringKeys.length)
          throw new ConfigParseError('KEY_TYPE', 'Quote non-string YAML keys before comparing.');
        return report.documents[0]!;
      };
      const left = read(before, 'Before'),
        right = read(after, 'After');
      side = '';
      walk(left, right, '$', emit, format === 'json');
    }
  } catch (e) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: e instanceof ConfigParseError ? e.code : 'COMPARE_ERROR',
          message: side + (e instanceof Error ? e.message : 'Could not compare these inputs.'),
        },
      ],
    };
  }
  const report = changes
    .map((c) =>
      [
        c.kind + ' · ' + c.path,
        ...(c.before !== undefined ? ['− ' + (c.before || '(empty line)')] : []),
        ...(c.after !== undefined ? ['+ ' + (c.after || '(empty line)')] : []),
      ].join('\n'),
    )
    .join('\n\n');
  return {
    ok: true,
    output: {
      changes,
      total,
      clipped,
      report: total === 0 ? 'No differences' : (clipped ? 'Partial preview\n' : '') + report,
    },
    diagnostics: [],
  };
}
