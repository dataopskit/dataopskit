/**
 * The home page drop zone (issue #62): which live tools a dropped file can open, and how each one
 * opens in place on the home page. Built into the page as data, so the home script needs no tool code.
 */
import type { DetectableTool, ToolDef } from '@dataopskit/core';

/**
 * How a tool opens on the home page. "studio" mounts Data Studio at that tool's panel;
 * "jwt" mounts IDN-01 with the file's text; "metering" mounts SNF-01 with the file; "dbt" mounts
 * ORC-11 with the manifest or run results; "doctor" mounts DAT-19 with a CSV no tool could open.
 */
export type Opener = 'studio' | 'jwt' | 'metering' | 'dbt' | 'doctor';

export const IN_PLACE: Readonly<Record<string, Opener>> = {
  'DAT-03': 'studio',
  'DAT-01': 'studio',
  'SQL-07': 'studio',
  'SQL-04': 'studio',
  'DAT-12': 'studio',
  'DAT-04': 'studio',
  'IDN-01': 'jwt',
  'SNF-01': 'metering',
  'ORC-11': 'dbt',
};

export interface DropTool extends DetectableTool {
  name: string;
  slug: string;
  opener: Opener;
}

/** Every live tool that declares `detects` and can open in place, in registry order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function dropCatalog(tools: readonly ToolDef<any, any, any>[]): DropTool[] {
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function doctorTool(tools: readonly ToolDef<any, any, any>[]): DropTool | null {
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

/** "2.1 KiB", "30.0 MiB": file sizes for the drop zone's messages. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`;
}
