import { describe, expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import fixtures from './fixtures.json';
import { registry } from '@dataopskit/tool-net-01/ranges';
import {
  classifyIpv4,
  MAX_INPUT_BYTES,
  REGISTRY_CHECKED,
  REGISTRY_UPDATED,
} from './logic.ts';
import { net02Tool } from './tool.ts';
const run = (address: string) => classifyIpv4({ address });
describe('NET-02 golden boundaries from IANA CSV and Python ipaddress', () => {
  for (const f of fixtures)
    it(f.name, () => {
      const result = run(f.address);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect({
        category: result.output.category,
        matchedCidr: result.output.matchedCidr,
        globallyReachable: result.output.globallyReachable,
      }).toEqual(f.expected);
    });
});
it('records the pinned registry scope and covers both edges of all 26 blocks plus multicast', () => {
  expect(registry.entries.length).toBe(26);
  expect(REGISTRY_UPDATED).toBe('2025-10-09');
  expect(REGISTRY_CHECKED).toBe('2026-12-04');
  expect(registry.csvSha256).toMatch(/^[a-f0-9]{64}$/);
  for (const cidr of [...registry.entries.map((r) => r.cidr), '224.0.0.0/4']) {
    expect(fixtures.some((f) => f.name === cidr + ' first')).toBe(true);
    expect(fixtures.some((f) => f.name === cidr + ' last')).toBe(true);
  }
});
it.each([
  '010.0.0.1',
  '10.00.0.1',
  '01.2.3.4',
  '1.2.3',
  '1.2.3.4.5',
  '0x7f.0.0.1',
  '2130706433',
  '-1.2.3.4',
  '+1.2.3.4',
  '１.2.3.4',
  'localhost',
  '<img src=x onerror=alert(1)>',
  '1.2.3.4\n5.6.7.8',
])('refuses ambiguous or invalid IPv4 %j', (address) => {
  expect(run(address).ok).toBe(false);
});
it.each(['256.0.0.1', '1.2.999.4', '255.255.255.256'])(
  'refuses out-of-range octets %s',
  (address) => {
    expect(run(address).diagnostics[0]?.code).toBe('OCTET_OUT_OF_RANGE');
  },
);
it('has clear empty, whitespace, CIDR, IPv6 and size diagnostics', () => {
  expect(run('').diagnostics[0]?.code).toBe('EMPTY_INPUT');
  for (const address of [' 1.2.3.4', '1.2.3.4 ', '1.2.3.4\n', '\t'])
    expect(run(address).diagnostics[0]?.code).toBe('WHITESPACE_NOT_ALLOWED');
  expect(run('10.0.0.1/24').diagnostics[0]?.code).toBe('CIDR_NOT_ADDRESS');
  expect(run('::1').diagnostics[0]?.code).toBe('IPV6_UNSUPPORTED');
  expect(run('10.0.0.1:80').diagnostics[0]?.code).toBe('IPV6_UNSUPPORTED');
  expect(run('x'.repeat(MAX_INPUT_BYTES + 1)).diagnostics[0]?.code).toBe(
    'INPUT_LIMIT',
  );
  expect(run('😀'.repeat(MAX_INPUT_BYTES / 4 + 1)).diagnostics[0]?.code).toBe(
    'INPUT_LIMIT',
  );
});
it('preserves unsigned 32-bit values, hexadecimal and dotted binary at both extremes', () => {
  const low = run('0.0.0.0'),
    high = run('255.255.255.255'),
    sample = run('100.64.1.20');
  expect(low.ok && low.output.unsignedInteger).toBe(0);
  expect(low.ok && low.output.hex).toBe('0x00000000');
  expect(low.ok && low.output.binary).toBe(
    '00000000.00000000.00000000.00000000',
  );
  expect(high.ok && high.output.unsignedInteger).toBe(4294967295);
  expect(high.ok && high.output.hex).toBe('0xFFFFFFFF');
  expect(high.ok && high.output.binary).toBe(
    '11111111.11111111.11111111.11111111',
  );
  expect(sample.ok && sample.output.unsignedInteger).toBe(1681916180);
  expect(sample.ok && sample.output.hex).toBe('0x64400114');
  expect(sample.ok && sample.output.binary).toBe(
    '01100100.01000000.00000001.00010100',
  );
});
it('distinguishes the IANA flag from multicast and ordinary-unicast assumptions', () => {
  const exception = run('192.0.0.9'),
    broad = run('192.0.0.11'),
    deprecated = run('192.88.99.1'),
    multicast = run('224.0.1.1'),
    normal = run('8.8.8.8');
  expect(exception.ok && exception.output.rfc).toEqual([7723]);
  expect(exception.ok && exception.output.globallyReachable).toBe(true);
  expect(broad.ok && broad.output.globallyReachable).toBe(false);
  expect(deprecated.ok && deprecated.output.globallyReachable).toBeNull();
  expect(deprecated.ok && deprecated.output.reachabilityBasis).toBe(
    'iana-snapshot',
  );
  expect(multicast.ok && multicast.output.globallyReachable).toBeNull();
  expect(multicast.ok && multicast.output.reachabilityBasis).toBe(
    'multicast-group-dependent',
  );
  expect(normal.ok && normal.output.reachabilityBasis).toBe(
    'ordinary-unicast-assumption',
  );
  expect(normal.ok && normal.output.note).toContain('not proof of allocation');
  const metadata = run('169.254.169.254');
  expect(metadata.ok && metadata.output.note).toContain('AWS EC2 IMDS');
});
it('validates its contract and excludes address inputs from default links', async () => {
  expect(
    (await executeTool(net02Tool, { address: 123 }, {})).diagnostics[0]?.code,
  ).toBe('INVALID_INPUT');
  const state = { input: { address: '100.64.1.20' }, options: {} };
  const omitted = encodeToolHash(net02Tool, state);
  const included = encodeToolHash(net02Tool, state, { includeInput: true });
  if (omitted.ok)
    expect(decodeToolHash(net02Tool, omitted.hash)).toEqual({
      ok: true,
      options: {},
      input: undefined,
    });
  if (included.ok)
    expect(decodeToolHash(net02Tool, included.hash)).toEqual({
      ok: true,
      ...state,
    });
});

it('agrees with the CIDR Calculator (NET-01) on every /32 at the edges of each range (#161)', async () => {
  const { calculateIpv4Cidr, ipToText } = await import('@dataopskit/tool-net-01/logic');
  const { SPECIAL_RANGES } = await import('@dataopskit/tool-net-01/ranges');
  const edges = SPECIAL_RANGES.flatMap((r) => [r.start - 1, r.start, r.start + r.size - 1, r.start + r.size]).filter(
    (n) => n >= 0 && n < 2 ** 32,
  );
  for (const n of edges) {
    const address = ipToText(n);
    const single = classifyIpv4({ address });
    const block = calculateIpv4Cidr({ cidr: `${address}/32` });
    if (!single.ok || !block.ok) throw new Error(address);
    expect(block.output.addressType.category, address).toBe(single.output.category);
    expect(block.output.addressType.matchedCidr, address).toBe(single.output.matchedCidr);
  }
});
