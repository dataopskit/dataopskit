import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import fixtures from './fixtures/cases.json' with { type: 'json' };
import { net01Tool } from './tool.ts';
import { bitmaskView, NET01_MAX_INPUT_BYTES } from './logic.ts';

describe('NET-01 IPv4 CIDR calculator', () => {
  for (const tc of fixtures.valid) {
    it(`computes valid case: ${tc.name}`, async () => {
      const res = await executeTool(net01Tool, tc.input, tc.options);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.output).toMatchObject(tc.expected);
        expect(res.diagnostics.map((d) => d.code)).toEqual(tc.diagnosticCodes);
      }
    });
  }

  for (const tc of fixtures.invalid) {
    it(`rejects invalid case: ${tc.name}`, async () => {
      const res = await executeTool(net01Tool, tc.input, {});
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe(tc.expectedCode);
      }
    });
  }

  it('rejects input exceeding maxInputBytes via schema validation', async () => {
    const huge = '1'.repeat(NET01_MAX_INPUT_BYTES + 1);
    const res = await executeTool(net01Tool, { cidr: huge }, {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics[0]?.code).toBe('INVALID_INPUT');
    }
  });

  it('runs the built-in sample cleanly', async () => {
    const res = await executeTool(net01Tool, net01Tool.sample.input, net01Tool.sample.options);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.output.network).toBe('10.42.5.0/24');
      expect(res.output.usableHosts).toBe(254);
    }
  });
});

describe('bitmaskView (#139)', () => {
  it('splits 10.42.5.17/24 at bit 24 and reads each octet', () => {
    const v = bitmaskView('10.42.5.17', 24)!;
    expect(v.bits).toHaveLength(32);
    expect(v.bits.filter((b) => b.network)).toHaveLength(24);
    expect(v.bits[23]!.network).toBe(true);
    expect(v.bits[24]!.network).toBe(false);
    expect(v.octets.map((o) => o.value)).toEqual([10, 42, 5, 17]);
    expect(v.octets[3]!.bits.map((b) => b.value).join('')).toBe('00010001');
    expect(v.parts).toEqual([
      { kind: 'network', label: 'Network', count: 1, first: '10.42.5.0', last: '10.42.5.0' },
      { kind: 'usable', label: 'Usable', count: 254, first: '10.42.5.1', last: '10.42.5.254' },
      { kind: 'broadcast', label: 'Broadcast', count: 1, first: '10.42.5.255', last: '10.42.5.255' },
    ]);
  });

  it('/0 has no network bits and covers every address', () => {
    const v = bitmaskView('255.255.255.255', 0)!;
    expect(v.bits.every((b) => !b.network && b.value === 1)).toBe(true);
    expect(v.parts.map((p) => p.count)).toEqual([1, 2 ** 32 - 2, 1]);
    expect(v.parts[0]!.first).toBe('0.0.0.0');
    expect(v.parts[2]!.last).toBe('255.255.255.255');
  });

  it('/31 is one point-to-point pair and /32 one host', () => {
    expect(bitmaskView('192.0.2.7', 31)!.parts).toEqual([
      { kind: 'usable', label: 'Usable (point-to-point)', count: 2, first: '192.0.2.6', last: '192.0.2.7' },
    ]);
    const host = bitmaskView('192.0.2.7', 32)!;
    expect(host.bits.every((b) => b.network)).toBe(true);
    expect(host.parts).toEqual([{ kind: 'host', label: 'Host', count: 1, first: '192.0.2.7', last: '192.0.2.7' }]);
  });

  it('parts always add up to the block size', () => {
    for (let p = 0; p <= 32; p++) {
      const v = bitmaskView('172.16.200.9', p)!;
      expect(v.parts.reduce((s, x) => s + x.count, 0)).toBe(2 ** (32 - p));
    }
  });

  it('rejects bad input', () => {
    expect(bitmaskView('10.0.0.256', 8)).toBeNull();
    expect(bitmaskView('010.0.0.1', 8)).toBeNull();
    expect(bitmaskView('10.0.0.1', 33)).toBeNull();
    expect(bitmaskView('10.0.0.1', -1)).toBeNull();
    expect(bitmaskView('10.0.0.1', 1.5)).toBeNull();
  });
});
