/**
 * DAT-21 · Compare two lists.
 * Pure TypeScript, zero DOM access.
 *
 * Compares two newline-separated lists (List A and List B) with exact matching by default,
 * optional case-insensitivity and whitespace trimming, within-list duplicate counts,
 * near-match detection (case-only and space-only differences), multi-column warnings,
 * and dialect-aware SQL IN / VALUES output.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import {
  buildSqlList,
  type SqlListDialect,
  type SqlListFormat,
  type SqlListResult,
  type SqlValueType,
} from '@dataopskit/sql-list';

export const MAX_INPUT_BYTES = 4 * 1024 * 1024;
export const LIVE_BYTES = 128 * 1024;
export const MAX_ITEMS_PER_LIST = 50_000;
export const PREVIEW_LIMIT = 500;
export const MAX_NEAR_MATCHES = 500;

export const RESULT_GROUPS = ['onlyA', 'onlyB', 'both', 'union', 'dupA', 'dupB'] as const;
export type ResultGroup = (typeof RESULT_GROUPS)[number];

export const RESULT_GROUP_LABELS: Readonly<Record<ResultGroup, string>> = {
  onlyA: 'Only in A',
  onlyB: 'Only in B',
  both: 'In both',
  union: 'All unique (A ∪ B)',
  dupA: 'Repeated in A',
  dupB: 'Repeated in B',
};

export interface CompareListsInput {
  listA: string;
  listB: string;
}

export interface CompareListsOptions {
  ignoreCase: boolean;
  trimWhitespace: boolean;
  sqlGroup: ResultGroup;
  sqlDialect: SqlListDialect;
  sqlFormat: SqlListFormat;
  sqlValueType: SqlValueType;
  sqlDeduplicate: boolean;
  sqlSkipNulls: boolean;
}

export interface DuplicateEntry {
  value: string;
  count: number;
}

export type NearMatchReason = 'case' | 'spaces' | 'case-and-spaces';

export interface NearMatch {
  valueA: string;
  valueB: string;
  reason: NearMatchReason;
}

export interface ListStats {
  nonBlankLines: number;
  blankLines: number;
  uniqueCount: number;
  duplicateDistinctCount: number;
  duplicateExtraRows: number;
}

export interface CompareListsOutput {
  statsA: ListStats;
  statsB: ListStats;
  onlyA: string[];
  onlyB: string[];
  both: string[];
  union: string[];
  duplicatesA: DuplicateEntry[];
  duplicatesB: DuplicateEntry[];
  nearMatches: NearMatch[];
  nearMatchCount: number;
  activeRules: string[];
  sqlGroup: ResultGroup;
  sqlResult: SqlListResult;
}

/** True when both lists together are small enough to compare as you type (at most LIVE_BYTES of UTF-8). */
export function liveSized(listA: string, listB: string): boolean {
  // UTF-8 never has fewer bytes than the string has UTF-16 units, so most large lists skip the encoder.
  return listA.length + listB.length <= LIVE_BYTES && byteLength(listA) + byteLength(listB) <= LIVE_BYTES;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

interface ParsedList {
  items: string[];
  blankLines: number;
  tabMultiColLines: number;
  csvMultiColLines: number;
}

function parseList(raw: string): ParsedList {
  if (raw === '') {
    return { items: [], blankLines: 0, tabMultiColLines: 0, csvMultiColLines: 0 };
  }
  const lines = raw.split(/\r\n|\r|\n/);
  const items: string[] = [];
  let blankLines = 0;
  let tabMultiColLines = 0;
  const commaCounts = new Map<number, number>();

  for (const line of lines) {
    if (line.trim() === '') {
      blankLines++;
      continue;
    }
    items.push(line);
    if (line.includes('\t')) {
      tabMultiColLines++;
    } else if (line.includes(',')) {
      const commas = (line.match(/,/g) ?? []).length;
      commaCounts.set(commas, (commaCounts.get(commas) ?? 0) + 1);
    }
  }

  // Detect consistent CSV multi-column paste (at least 2 rows sharing the same comma count >= 1,
  // and at least half of non-blank lines having commas) without misflagging one-off prose items.
  let csvMultiColLines = 0;
  if (items.length >= 2) {
    let bestCount = 0;
    for (const freq of commaCounts.values()) {
      if (freq > bestCount) bestCount = freq;
    }
    if (bestCount >= 2 && bestCount * 2 >= items.length) {
      csvMultiColLines = bestCount;
    }
  }

  return { items, blankLines, tabMultiColLines, csvMultiColLines };
}

function normalize(value: string, options: Pick<CompareListsOptions, 'ignoreCase' | 'trimWhitespace'>): string {
  let out = options.trimWhitespace ? value.trim() : value;
  if (options.ignoreCase) out = out.toLowerCase();
  return out;
}

function indexList(
  items: readonly string[],
  options: Pick<CompareListsOptions, 'ignoreCase' | 'trimWhitespace'>,
): {
  order: string[];
  firstValue: Map<string, string>;
  counts: Map<string, number>;
  duplicates: DuplicateEntry[];
  duplicateExtraRows: number;
} {
  const order: string[] = [];
  const firstValue = new Map<string, string>();
  const counts = new Map<string, number>();

  for (const raw of items) {
    const key = normalize(raw, options);
    const prev = counts.get(key);
    if (prev === undefined) {
      order.push(key);
      firstValue.set(key, options.trimWhitespace ? raw.trim() : raw);
      counts.set(key, 1);
    } else {
      counts.set(key, prev + 1);
    }
  }

  const duplicates: DuplicateEntry[] = [];
  let duplicateExtraRows = 0;
  for (const key of order) {
    const count = counts.get(key)!;
    if (count > 1) {
      duplicates.push({ value: firstValue.get(key)!, count });
      duplicateExtraRows += count - 1;
    }
  }
  duplicates.sort((a, b) => b.count - a.count);

  return { order, firstValue, counts, duplicates, duplicateExtraRows };
}

export function groupValues(output: CompareListsOutput, group: ResultGroup): string[] {
  switch (group) {
    case 'onlyA':
      return output.onlyA;
    case 'onlyB':
      return output.onlyB;
    case 'both':
      return output.both;
    case 'union':
      return output.union;
    case 'dupA':
      return output.duplicatesA.map((d) => d.value);
    case 'dupB':
      return output.duplicatesB.map((d) => d.value);
  }
}

export function compareLists(input: CompareListsInput, options: CompareListsOptions): ToolResult<CompareListsOutput> {
  if (byteLength(input.listA) + byteLength(input.listB) > MAX_INPUT_BYTES) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INPUT_TOO_LARGE',
          message: `Combined input exceeds ${MAX_INPUT_BYTES / (1024 * 1024)} MiB. Paste smaller lists or use Data Diff for large files.`,
          path: 'listA',
        },
      ],
    };
  }

  const parsedA = parseList(input.listA);
  const parsedB = parseList(input.listB);

  if (parsedA.items.length === 0 && parsedB.items.length === 0) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'EMPTY_INPUT',
          message: 'Paste at least one non-blank value in List A or List B.',
          path: 'listA',
        },
      ],
    };
  }

  if (parsedA.items.length > MAX_ITEMS_PER_LIST || parsedB.items.length > MAX_ITEMS_PER_LIST) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'TOO_MANY_ITEMS',
          message: `Each list supports up to ${MAX_ITEMS_PER_LIST.toLocaleString('en-US')} lines (List A has ${parsedA.items.length.toLocaleString('en-US')}, List B has ${parsedB.items.length.toLocaleString('en-US')}).`,
          path: parsedA.items.length > MAX_ITEMS_PER_LIST ? 'listA' : 'listB',
        },
      ],
    };
  }

  const diagnostics: Diagnostic[] = [];

  const multiParts: string[] = [];
  if (parsedA.tabMultiColLines > 0) multiParts.push(`List A (${parsedA.tabMultiColLines} tab-separated lines)`);
  else if (parsedA.csvMultiColLines > 0) multiParts.push(`List A (${parsedA.csvMultiColLines} comma-separated lines)`);
  if (parsedB.tabMultiColLines > 0) multiParts.push(`List B (${parsedB.tabMultiColLines} tab-separated lines)`);
  else if (parsedB.csvMultiColLines > 0) multiParts.push(`List B (${parsedB.csvMultiColLines} comma-separated lines)`);

  if (multiParts.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'MULTI_COLUMN_DETECTED',
      message: `${multiParts.join(' and ')} look like multiple columns. Each full line was compared verbatim instead of guessing a column — paste a single column to compare individual values.`,
    });
  }

  const idxA = indexList(parsedA.items, options);
  const idxB = indexList(parsedB.items, options);

  const onlyA: string[] = [];
  const onlyB: string[] = [];
  const both: string[] = [];
  const union: string[] = [];

  for (const key of idxA.order) {
    const val = idxA.firstValue.get(key)!;
    union.push(val);
    if (idxB.counts.has(key)) both.push(val);
    else onlyA.push(val);
  }
  for (const key of idxB.order) {
    if (!idxA.counts.has(key)) {
      const val = idxB.firstValue.get(key)!;
      onlyB.push(val);
      union.push(val);
    }
  }

  // Detect near matches between unmatched items (onlyA vs onlyB) differing only by case and/or surrounding spaces.
  const nearMatches: NearMatch[] = [];
  let nearMatchCount = 0;
  if (!(options.ignoreCase && options.trimWhitespace) && onlyA.length > 0 && onlyB.length > 0) {
    const looseB = new Map<string, string[]>();
    for (const b of onlyB) {
      const loose = b.trim().toLowerCase();
      const bucket = looseB.get(loose);
      if (bucket) bucket.push(b);
      else looseB.set(loose, [b]);
    }
    for (const a of onlyA) {
      const bucket = looseB.get(a.trim().toLowerCase());
      if (!bucket) continue;
      nearMatchCount += bucket.length;
      if (nearMatches.length < MAX_NEAR_MATCHES) {
        const limit = Math.min(bucket.length, MAX_NEAR_MATCHES - nearMatches.length);
        for (let i = 0; i < limit; i++) {
          const b = bucket[i]!;
          const sameTrimmed = a.trim() === b.trim();
          const sameLower = a.toLowerCase() === b.toLowerCase();
          const reason: NearMatchReason = sameTrimmed ? 'spaces' : sameLower ? 'case' : 'case-and-spaces';
          nearMatches.push({ valueA: a, valueB: b, reason });
        }
      }
    }
  }

  const activeRules: string[] = [
    options.ignoreCase ? 'Case-insensitive' : 'Exact case',
    options.trimWhitespace ? 'Trimmed surrounding spaces' : 'Exact spaces',
  ];

  const statsA: ListStats = {
    nonBlankLines: parsedA.items.length,
    blankLines: parsedA.blankLines,
    uniqueCount: idxA.order.length,
    duplicateDistinctCount: idxA.duplicates.length,
    duplicateExtraRows: idxA.duplicateExtraRows,
  };
  const statsB: ListStats = {
    nonBlankLines: parsedB.items.length,
    blankLines: parsedB.blankLines,
    uniqueCount: idxB.order.length,
    duplicateDistinctCount: idxB.duplicates.length,
    duplicateExtraRows: idxB.duplicateExtraRows,
  };

  // Pick values for SQL list generation: for dupA/dupB or when deduplication is off, use the group's values.
  const partial: Omit<CompareListsOutput, 'sqlResult'> = {
    statsA,
    statsB,
    onlyA,
    onlyB,
    both,
    union,
    duplicatesA: idxA.duplicates,
    duplicatesB: idxB.duplicates,
    nearMatches,
    nearMatchCount,
    activeRules,
    sqlGroup: options.sqlGroup,
  };

  const onlyASet = new Set(idxA.order.filter((k) => !idxB.counts.has(k)));
  const onlyBSet = new Set(idxB.order.filter((k) => !idxA.counts.has(k)));
  const bothSet = new Set(idxA.order.filter((k) => idxB.counts.has(k)));
  const normVal = (raw: string) => (options.trimWhitespace ? raw.trim() : raw);

  let sqlInputValues: string[];
  switch (options.sqlGroup) {
    case 'onlyA':
      sqlInputValues = parsedA.items.filter((raw) => onlyASet.has(normalize(raw, options))).map(normVal);
      break;
    case 'onlyB':
      sqlInputValues = parsedB.items.filter((raw) => onlyBSet.has(normalize(raw, options))).map(normVal);
      break;
    case 'both': {
      // Multiset intersection (SQL INTERSECT ALL): keep each shared value up to min(countA, countB)
      // times, using List A's order and spelling. When neither list has duplicates, each shared value
      // appears once whether or not "Remove duplicates" is checked.
      const remaining = new Map<string, number>();
      for (const key of bothSet) {
        remaining.set(key, Math.min(idxA.counts.get(key) ?? 0, idxB.counts.get(key) ?? 0));
      }
      sqlInputValues = [];
      for (const raw of parsedA.items) {
        const key = normalize(raw, options);
        const left = remaining.get(key) ?? 0;
        if (left > 0) {
          sqlInputValues.push(normVal(raw));
          remaining.set(key, left - 1);
        }
      }
      break;
    }
    case 'union':
      sqlInputValues = [...parsedA.items.map(normVal), ...parsedB.items.map(normVal)];
      break;
    case 'dupA':
      sqlInputValues = parsedA.items.filter((raw) => (idxA.counts.get(normalize(raw, options)) ?? 0) > 1).map(normVal);
      break;
    case 'dupB':
      sqlInputValues = parsedB.items.filter((raw) => (idxB.counts.get(normalize(raw, options)) ?? 0) > 1).map(normVal);
      break;
  }

  const sqlResult = buildSqlList(sqlInputValues, {
    dialect: options.sqlDialect,
    format: options.sqlFormat,
    valueType: options.sqlValueType,
    deduplicate: options.sqlDeduplicate,
    skipNullLiterals: options.sqlSkipNulls,
    dedupKey: (raw) => normalize(raw, options),
  });

  diagnostics.push(...sqlResult.diagnostics);

  return {
    ok: true,
    output: {
      ...partial,
      sqlResult,
    },
    diagnostics,
  };
}
