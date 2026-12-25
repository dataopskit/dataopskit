import { expect, it } from 'vitest';
import fixtures from './fixtures.json';
import {
  convertEpoch,
  detectUnit,
  floorDiv,
  type EpochOptions,
} from './logic.ts';
import { executeTool } from '@dataopskit/core';
import { orc04Tool } from './tool.ts';
const run = (
  value: string,
  direction: EpochOptions['direction'] = 'epoch-to-iso',
  unit: EpochOptions['unit'] = 'seconds',
) => convertEpoch({ value }, { direction, unit });
for (const f of fixtures)
  it(f.name, () => {
    const r = run(
      f.value,
      f.direction as EpochOptions['direction'],
      f.unit as EpochOptions['unit'],
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.output.isoUtc).toBe(f.isoUtc);
    expect(r.output.nanoseconds).toBe(f.nanoseconds);
    const back = run(r.output.nanoseconds, 'epoch-to-iso', 'nanoseconds');
    expect(back.ok && back.output.isoUtc).toBe(f.isoUtc);
  });
it.each(['1.2', '1e3', '0x10', 'NaN', 'Infinity', '1 2', '--1', '12ms'])(
  'rejects non-integer epoch %s',
  (value) => expect(run(value).diagnostics[0]?.code).toBe('INVALID_EPOCH'),
);
it.each([
  '2024-02-30T00:00:00Z',
  '2023-02-29T00:00:00Z',
  '1900-02-29T00:00:00Z',
  '2024-13-01T00:00:00Z',
  '2024-01-00T00:00:00Z',
  '2024-01-01T24:00:00Z',
  '2024-01-01T00:00:60Z',
  '2024-01-01T00:00:00+24:00',
  '2024-01-01T00:00:00+01:60',
])('rejects impossible calendar %s', (value) =>
  expect(run(value, 'iso-to-epoch').diagnostics[0]?.code).toBe(
    'INVALID_CALENDAR',
  ),
);
it.each([
  '2024-02-29',
  '2024-02-29T12:00:00',
  '2024-02-29T12:00Z',
  '+010000-01-01T00:00:00Z',
  '2024-01-01T00:00:00.1234567890Z',
])('rejects ambiguous/unsupported ISO %s', (value) =>
  expect(run(value, 'iso-to-epoch').ok).toBe(false),
);
it('keeps floor division correct around zero and 32-bit boundaries', () => {
  const r = run('-1', 'epoch-to-iso', 'nanoseconds');
  expect(
    r.ok && [r.output.seconds, r.output.milliseconds, r.output.microseconds],
  ).toEqual(['-1', '-1', '-1']);
  expect(floorDiv(-1000n, 1000n)).toBe(-1n);
  expect(floorDiv(-1001n, 1000n)).toBe(-2n);
  for (const value of ['2147483647', '-2147483648'])
    expect(
      run(value).ok &&
        (run(value) as { output: { withinSigned32BitSeconds: boolean } }).output
          .withinSigned32BitSeconds,
    ).toBe(true);
  expect(run('2147483648').diagnostics.map((d) => d.code)).toContain(
    'SIGNED_32BIT_RANGE',
  );
});
it('makes auto boundaries and assumptions explicit', () => {
  for (const [n, unit] of [
    [99999999999n, 'seconds'],
    [100000000000n, 'milliseconds'],
    [100000000000000n, 'microseconds'],
    [100000000000000000n, 'nanoseconds'],
  ] as const) {
    expect(detectUnit(n)).toBe(unit);
    expect(detectUnit(-n)).toBe(unit);
  }
  const r = run('1700000000000', 'epoch-to-iso', 'auto');
  expect(r.ok && r.output.resolvedUnit).toBe('milliseconds');
  expect(r.diagnostics[0]?.code).toBe('UNIT_ASSUMED');
});
it('checks bounds, unknown offsets and input limits', () => {
  expect(run('').diagnostics[0]?.code).toBe('EMPTY_INPUT');
  expect(run('1'.repeat(2049)).diagnostics[0]?.code).toBe('INPUT_LIMIT');
  expect(run('9'.repeat(100)).diagnostics[0]?.code).toBe('OUT_OF_RANGE');
  expect(
    run('0000-01-01T00:00:00+00:01', 'iso-to-epoch').diagnostics[0]?.code,
  ).toBe('OUT_OF_RANGE');
  expect(
    run('9999-12-31T23:59:59-00:01', 'iso-to-epoch').diagnostics[0]?.code,
  ).toBe('OUT_OF_RANGE');
  expect(
    run('2000-01-01T00:00:00-00:00', 'iso-to-epoch').diagnostics[0]?.code,
  ).toBe('UNKNOWN_OFFSET');
  expect(run('2000-02-29T00:00:00Z', 'iso-to-epoch').ok).toBe(true);
});
it('preserves nanoseconds and floors each coarse unit over many signed instants', () => {
  for (let i = -200; i <= 200; i++) {
    const n = BigInt(i) * 123456789012345n + 17n;
    const r = run(n.toString(), 'epoch-to-iso', 'nanoseconds');
    expect(r.ok).toBe(true);
    if (!r.ok) continue;
    const back = run(r.output.isoUtc, 'iso-to-epoch');
    expect(back.ok && back.output.nanoseconds).toBe(n.toString());
    for (const [unit, scale] of [
      ['seconds', 1000000000n],
      ['milliseconds', 1000000n],
      ['microseconds', 1000n],
    ] as const) {
      const q = BigInt(r.output[unit]);
      expect(q * scale <= n && (q + 1n) * scale > n).toBe(true);
    }
  }
});
it('validates options through the contract', async () => {
  expect(
    (
      await executeTool(
        orc04Tool,
        { value: '1' },
        { direction: 'bad', unit: 'seconds' },
      )
    ).diagnostics[0]?.code,
  ).toBe('INVALID_OPTIONS');
});

it('accepts space-separated instants with offsets and sub-millisecond fractions', () => {
  for (const [space, withT] of [
    ['2026-12-02 18:30:00Z', '2026-12-02T18:30:00Z'],
    ['2026-12-02 18:30:00.123456Z', '2026-12-02T18:30:00.123456Z'],
    ['2026-11-01 01:30:00.987654321-04:00', '2026-11-01T01:30:00.987654321-04:00'],
    ['2026-03-08 03:00:00+05:30', '2026-03-08T03:00:00+05:30'],
  ] as const) {
    const a = convertEpoch({ value: space }, { direction: 'iso-to-epoch', unit: 'auto' });
    const b = convertEpoch({ value: withT }, { direction: 'iso-to-epoch', unit: 'auto' });
    expect(a.ok, space).toBe(true);
    expect(b.ok, withT).toBe(true);
    if (a.ok && b.ok) {
      expect(a.output).toEqual(b.output);
    }
  }
});
