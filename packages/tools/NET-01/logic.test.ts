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

describe('NET-01 address type (#161)', () => {
  const type = async (cidr: string) => {
    const res = await executeTool(net01Tool, { cidr }, {});
    if (!res.ok) throw new Error(`${cidr} did not calculate`);
    return res.output.addressType;
  };

  it('names a block wholly inside one special-purpose range', async () => {
    expect(await type('10.0.0.0/8')).toMatchObject({ kind: 'special', category: 'private', name: 'Private-Use', matchedCidr: '10.0.0.0/8', rfc: [1918], contains: [], publicAddresses: 0 });
    expect(await type('10.42.5.17/24')).toMatchObject({ kind: 'special', category: 'private', matchedCidr: '10.0.0.0/8' });
    expect(await type('192.168.0.0/16')).toMatchObject({ category: 'private', matchedCidr: '192.168.0.0/16' });
    expect(await type('172.16.0.0/12')).toMatchObject({ category: 'private', matchedCidr: '172.16.0.0/12' });
    expect(await type('192.0.2.0/24')).toMatchObject({ kind: 'special', category: 'documentation' });
    expect(await type('127.0.0.1/32')).toMatchObject({ kind: 'special', category: 'loopback' });
    expect(await type('239.1.2.0/24')).toMatchObject({ kind: 'special', category: 'multicast', matchedCidr: '224.0.0.0/4' });
  });

  it('keeps CGNAT shared address space apart from RFC 1918 private use', async () => {
    expect(await type('100.64.0.0/10')).toMatchObject({ kind: 'special', category: 'shared', rfc: [6598] });
    expect(await type('100.64.0.0/9')).toMatchObject({
      kind: 'mixed',
      contains: [{ cidr: '100.64.0.0/10', category: 'shared', addresses: 4_194_304 }],
      publicAddresses: 4_194_304,
    });
  });

  it('calls a block that touches no special-purpose range public', async () => {
    expect(await type('8.8.8.0/24')).toEqual({ kind: 'public', category: 'public', name: 'Public', matchedCidr: null, rfc: [], contains: [], publicAddresses: 256 });
    expect(await type('52.94.0.0/16')).toMatchObject({ kind: 'public', publicAddresses: 65_536 });
  });

  it('splits a block that covers both into its special-purpose ranges and the public rest', async () => {
    expect(await type('10.0.0.0/7')).toMatchObject({
      kind: 'mixed',
      contains: [{ cidr: '10.0.0.0/8', name: 'Private-Use', category: 'private', addresses: 16_777_216 }],
      publicAddresses: 16_777_216,
    });
    // 172.0.0.0/8 holds 172.16.0.0/12 and nothing else special.
    expect(await type('172.0.0.0/8')).toMatchObject({ kind: 'mixed', contains: [{ cidr: '172.16.0.0/12' }], publicAddresses: 2 ** 24 - 2 ** 20 });
  });

  it('lists only the outermost ranges inside the block, in address order', async () => {
    const all = await type('0.0.0.0/0');
    expect(all.kind).toBe('mixed');
    const cidrs = all.contains.map((c) => c.cidr);
    expect(cidrs[0]).toBe('0.0.0.0/8');
    expect(cidrs).toContain('10.0.0.0/8');
    expect(cidrs).toContain('192.0.0.0/24');
    // Nested exceptions are covered by their outer range.
    expect(cidrs).not.toContain('0.0.0.0/32');
    expect(cidrs).not.toContain('192.0.0.0/29');
    expect(cidrs).not.toContain('192.88.99.2/32');
    const starts = all.contains.map((c) => c.cidr.split('/')[0]!.split('.').reduce((a, o) => a * 256 + Number(o), 0));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(all.publicAddresses + all.contains.reduce((s, c) => s + c.addresses, 0)).toBe(2 ** 32);
    // Multicast and reserved together leave nothing public.
    expect(await type('224.0.0.0/3')).toMatchObject({ kind: 'mixed', publicAddresses: 0, contains: [{ cidr: '224.0.0.0/4' }, { cidr: '240.0.0.0/4' }] });
  });

  it('names the enclosing range and lists the more specific ones inside it', async () => {
    const t = await type('192.0.0.0/24');
    expect(t).toMatchObject({ kind: 'special', category: 'protocol', matchedCidr: '192.0.0.0/24', publicAddresses: 0 });
    expect(t.contains.map((c) => c.cidr)).toEqual([
      '192.0.0.0/29',
      '192.0.0.8/32',
      '192.0.0.9/32',
      '192.0.0.10/32',
      '192.0.0.170/32',
      '192.0.0.171/32',
    ]);
  });
});
