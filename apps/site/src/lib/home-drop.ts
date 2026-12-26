/**
 * The home page drop zone (issue #62): which live tools a dropped file can open, and how each one
 * opens in place on the home page. Built into the page as data, so the home script needs no tool code.
 */
import type { DetectableTool, ToolDef } from '@dataopskit/core';

/**
 * How a tool opens on the home page. "studio" mounts Data Studio at that tool's panel;
 * "jwt" mounts IDN-01 with the file's text; "metering" mounts SNF-01 with the file; "dbt" mounts
 * ORC-11 with the manifest or run results; "doctor" mounts DAT-19 with a CSV no tool could open;
 * "flatten" mounts DAT-05 with nested JSON or NDJSON, from a file or a paste.
 */
export type Opener =
  | 'studio'
  | 'jwt'
  | 'metering'
  | 'dbt'
  | 'doctor'
  | 'flatten'
  | 'config'
  | 'diff'
  | 'hash'
  | 'lists'
  | 'table'
  | 'duplicates'
  | 'delta';

export const IN_PLACE: Readonly<Record<string, Opener>> = {
  'DAT-03': 'studio',
  'DAT-01': 'studio',
  'SQL-07': 'studio',
  'SQL-04': 'studio',
  'DAT-12': 'studio',
  'DAT-04': 'studio',
  'DAT-22': 'duplicates',
  'DBX-07': 'delta',
  'IDN-01': 'jwt',
  'SNF-01': 'metering',
  'ORC-11': 'dbt',
  'SWE-07': 'config',
  'SWE-03': 'diff',
  'SWE-04': 'hash',
  'DAT-20': 'table',
  'DAT-21': 'lists',
};

export interface DropTool extends DetectableTool {
  name: string;
  slug: string;
  opener: Opener;
}

/** Every live tool that declares `detects` and can open in place, in registry order. */
export function dropCatalog(tools: readonly ToolDef<unknown, unknown, unknown>[]): DropTool[] {
  return tools.flatMap((t) => {
    const opener = IN_PLACE[t.id];
    if (!t.detects?.length || !opener) return [];
    return [{
      id: t.id,
      name: t.name,
      slug: t.slug,
      opener,
      detects: t.detects,
      ...(t.limits.maxInputBytes !== undefined ? { maxInputBytes: t.limits.maxInputBytes } : {}),
    }];
  });
}

/** CSV File Load Doctor: offered for a delimited text file that no tool can open (#43). */
export const DOCTOR_ID = 'DAT-19';
const DIAGNOSE_EXTENSIONS: readonly string[] = ['.csv', '.tsv', '.txt'];

/**
 * The CSV File Load Doctor, when it is live, as the drop zone offers it. It declares no `detects`:
 * the home page offers it by name, only when detection finds no tool for the file (#43).
 */
export function doctorTool(tools: readonly ToolDef<unknown, unknown, unknown>[]): DropTool | null {
  const t = tools.find((tool) => tool.id === DOCTOR_ID);
  if (!t) return null;
  return {
    id: t.id,
    name: t.name,
    slug: t.slug,
    opener: 'doctor',
    detects: [],
    ...(t.limits.maxInputBytes !== undefined ? { maxInputBytes: t.limits.maxInputBytes } : {}),
  };
}

/** True for a .csv, .tsv or .txt name: the files the Doctor is offered for when nothing else opens them. */
export function offersDiagnosis(fileName: string): boolean {
  const name = fileName.trim().toLowerCase();
  return DIAGNOSE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/** JSON Flattener: offered for JSON or NDJSON whose records nest, dropped or pasted (#153). */
export const FLATTENER_ID = 'DAT-05';
const FLATTEN_EXTENSIONS: readonly string[] = ['.json', '.ndjson', '.jsonl'];

/**
 * The JSON Flattener, when it is live, as the drop zone offers it. Like the Doctor it declares no
 * `detects`: the home page offers it by name, when a JSON file's records nest (#153).
 */
export function flattenerTool(tools: readonly ToolDef<unknown, unknown, unknown>[]): DropTool | null {
  const t = tools.find((tool) => tool.id === FLATTENER_ID);
  if (!t) return null;
  return {
    id: t.id,
    name: t.name,
    slug: t.slug,
    opener: 'flatten',
    detects: [],
    ...(t.limits.maxInputBytes !== undefined ? { maxInputBytes: t.limits.maxInputBytes } : {}),
  };
}

const JSON_SPACE = new Set([' ', '\t', '\n', '\r']);

/**
 * True when JSON text has records that nest: an object or array, not empty, inside a record. A
 * top-level array's items are its records; otherwise the document, or each NDJSON line, is one.
 * Reads only structure and skips strings, so it works on a file's first bytes cut off anywhere.
 * It does not check that the text is valid JSON: the Flattener says where it breaks.
 */
export function looksNested(text: string): boolean {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (JSON_SPACE.has(text[i]!)) i += 1;
  const first = text[i];
  if (first !== '{' && first !== '[') return false;
  // Containers open around a record: the top-level array, if there is one.
  const outside = first === '[' ? 1 : 0;
  let depth = 0;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    } else if (ch === '{' || ch === '[') {
      if (depth > outside) {
        let j = i + 1;
        while (JSON_SPACE.has(text[j]!)) j += 1;
        // An empty {} or [] holds nothing to flatten. Cut off right after it opens: not known yet.
        if (j < text.length && text[j] !== (ch === '{' ? '}' : ']')) return true;
      }
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return false;
}

/**
 * True when the drop zone should offer the JSON Flattener for a file: a .json, .ndjson or .jsonl
 * name, within the tool's input limit, whose first bytes are UTF-8 with records that nest. Flat
 * records stay with Data Studio, and a larger file is never offered to the Flattener.
 */
export function offersFlattener(tool: DropTool, file: { name: string; size: number }, head: Uint8Array): boolean {
  if (tool.maxInputBytes !== undefined && file.size > tool.maxInputBytes) return false;
  const name = file.name.trim().toLowerCase();
  if (!FLATTEN_EXTENSIONS.some((ext) => name.endsWith(ext))) return false;
  let text: string;
  try {
    // stream: true tolerates a character cut in half at the end of the sample.
    text = new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
  } catch {
    return false;
  }
  return looksNested(text);
}

/** "2.1 KiB", "30.0 MiB": file sizes for the drop zone's messages. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`;
}

const COMPARE_EXTENSIONS: readonly string[] = ['.csv', '.tsv', '.parquet', '.json', '.ndjson', '.jsonl'];

/** True when a file name has a tabular/data extension that Data Diff and Join Checker read. */
export function isCompareDataFile(fileName: string): boolean {
  const name = fileName.trim().toLowerCase();
  return COMPARE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

export interface MultiFileNotice {
  /** Appended to the drop status line so screen readers announce it too. */
  statusSuffix: string;
  /** True when two data files were dropped, so Home can link to Data Diff and Join Checker. */
  compareLinks: boolean;
}

/** Notice for dropping 2+ files on Home, where only the first file is checked (#217). */
export function multiFileNotice(files: readonly { name: string }[]): MultiFileNotice | null {
  if (files.length < 2) return null;
  const compareLinks = files.length === 2 && files.every((f) => isCompareDataFile(f.name));
  return {
    statusSuffix: ` Only the first of ${files.length} dropped files was used.`,
    compareLinks,
  };
}

export interface MountEntry<Host> {
  host: Host;
  close: () => Promise<void>;
}

export interface MountGuard<Host> {
  /** Registers the currently mounted tool host and its async cleanup callback. */
  mount(entry: MountEntry<Host>): void;
  /**
   * Closes the currently mounted tool, if any. Calls `onHide()` immediately, awaits cleanup,
   * then calls `removeHost(host)` on ONLY the closed tool's host so a newer tool mounted
   * while cleanup was pending is never wiped.
   */
  close(onHide: () => void, removeHost: (host: Host) => void): Promise<void>;
  /** Returns the currently active mount entry, or null when none is mounted. */
  current(): MountEntry<Host> | null;
}

/** Tracks the active in-place home tool mount so async close never wipes a newer mount. */
export function createMountGuard<Host>(): MountGuard<Host> {
  let active: MountEntry<Host> | null = null;
  return {
    mount(entry) {
      active = entry;
    },
    async close(onHide, removeHost) {
      const running = active;
      active = null;
      onHide();
      if (!running) return;
      try {
        await running.close();
      } finally {
        removeHost(running.host);
      }
    },
    current() {
      return active;
    },
  };
}
