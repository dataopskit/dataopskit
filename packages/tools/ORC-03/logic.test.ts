import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import fixtures from './fixtures/cases.json' with { type: 'json' };
import { ORC03_MAX_INPUT_BYTES } from './logic.ts';
import { orc03Tool } from './tool.ts';

describe('ORC-03 UTC and timezone converter', () => {
  for (const tc of fixtures.valid) {
    it(`converts valid case: ${tc.name}`, async () => {
      const res = await executeTool(orc03Tool, tc.input, tc.options);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.output).toMatchObject(tc.expected);
        expect(res.output.localTime.length).toBeGreaterThan(0);
        const expectedDiagnostics = 'diagnosticCodes' in tc ? tc.diagnosticCodes : [];
        expect(res.diagnostics.map((d) => d.code)).toEqual(expectedDiagnostics);
      }
    });
  }

  for (const tc of fixtures.invalid) {
    it(`rejects invalid case: ${tc.name}`, async () => {
      const res = await executeTool(orc03Tool, tc.input, tc.options);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe(tc.expectedCode);
      }
    });
  }

  it('rejects oversized input via schema validation', async () => {
    const huge = '2'.repeat(ORC03_MAX_INPUT_BYTES + 1);
    const res = await executeTool(orc03Tool, { instant: huge }, { timezone: 'UTC' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics[0]?.code).toBe('INVALID_INPUT');
    }
  });

  it('runs the built-in sample cleanly', async () => {
    const res = await executeTool(orc03Tool, orc03Tool.sample.input, orc03Tool.sample.options);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.output.utc).toBe('2026-12-02T18:30:00.000Z');
      expect(res.output.localIso).toBe('2026-12-03T00:00:00+05:30');
    }
  });
});
