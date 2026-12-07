/**
 * Shared by the Data Studio tools' Vitest files (DAT-03, DAT-01, SQL-07, SQL-04): the fixture
 * inputs and the oracle's diagnostic shape. Test only (reads node:fs).
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { Diagnostic } from '@dataopskit/core';

const FIXTURES = new URL('./fixtures/', import.meta.url);

/** The shared inputs, by file name: the same names the expected/ oracles use, minus ".json". */
export function fixtureNames(): string[] {
  return readdirSync(FIXTURES)
    .filter((name) => !name.startsWith('.') && !['SHA256SUMS', 'generate_parquet.py'].includes(name))
    .sort();
}

export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(name, FIXTURES)));
}

/** Reads packages/tools/<tool>/expected/<fixture>.json. */
export function oracle(expectedDir: URL, fixture: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`${fixture}.json`, expectedDir), 'utf8')) as Record<string, unknown>;
}

/** The oracle's diagnostics: the codes, plus details for diagnostics that carry a record number. */
export function diagnosticShape(diagnostics: readonly Diagnostic[]): {
  diagnostics: string[];
  diagnosticDetails?: Array<Record<string, unknown>>;
} {
  const codes = diagnostics.map((d) => d.code);
  const details = diagnostics
    .filter((d) => (d as { record?: number }).record !== undefined)
    .map((d) => {
      const { code, record, expected, actual } = d as Diagnostic & { record?: number; expected?: number; actual?: number };
      return { code, record, expected, actual };
    });
  return details.length > 0 ? { diagnostics: codes, diagnosticDetails: details } : { diagnostics: codes };
}
