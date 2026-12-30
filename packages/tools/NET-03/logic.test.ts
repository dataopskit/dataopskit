import { describe, expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import golden from './fixtures/golden.json';
import {
  aggregate,
  belowScale,
  findOverlaps,
  overlapMaps,
  formatIpv6,
  MAX_LIST_CHARS,
  MAX_LIST_LINES,
  MAX_PAIRS_LISTED,
  MAX_SUBNETS_LISTED,
  parseAddress,
  parseIpv6,
  planSplit,
  rangeToCidrs,
  runNet03,
  splitMap,
  visibleShareInput,
  type Net03Input,
  type Net03Options,
} from './logic.ts';
import { net03Tool } from './tool.ts';

const OPTS: Net03Options = {
  mode: 'overlap',
  splitBy: 'count',
  count: 4,
  prefix: 24,
  cloud: 'none',
  strictHostBits: false,
};
const input = (over: Partial<Net03Input>): Net03Input => ({ list: '', block: '', hosts: '', ...over });
const opts = (over: Partial<Net03Options>): Net03Options => ({ ...OPTS, ...over });

function overlap(list: string, over: Partial<Net03Options> = {}) {
  const r = findOverlaps(input({ list }), opts(over));
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return r;
}
function agg(list: string) {
  const r = aggregate(input({ list }), opts({ mode: 'aggregate' }));
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return r.output;
}
function split(block: string, over: Partial<Net03Options>, hosts = '') {
  return planSplit(input({ block, hosts }), opts({ mode: 'split', ...over }));
}
function okSplit(block: string, over: Partial<Net03Options>, hosts = '') {
  const r = split(block, over, hosts);
  if (!r.ok) throw new Error(JSON.stringify(r.diagnostics));
  return r;
}
const codes = (r: { diagnostics: { code: string }[] }) => r.diagnostics.map((d) => d.code);
const messages = (r: { diagnostics: { message: string }[] }) => r.diagnostics.map((d) => d.message);

describe('golden fixtures from Python ipaddress', () => {
  it(`were generated with Python ${golden.python}`, () => {
    expect(golden.ipv6.length).toBeGreaterThan(50);
    expect(golden.ranges.length).toBeGreaterThan(80);
    expect(golden.lists.length).toBe(30);
  });

  it.each(golden.ipv6)('canonical IPv6 text for $input', ({ input: text, canonical }) => {
    const parsed = parseIpv6(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(formatIpv6(parsed.value)).toBe(canonical);
  });

  it.each(golden.ranges)('range $first - $last splits into the fewest CIDRs', ({ family, first, last, cidrs }) => {
    const a = parseAddress(first);
    const b = parseAddress(last);
    if (!a.ok || !b.ok) throw new Error('fixture address did not parse');
    expect(rangeToCidrs(family as 4 | 6, a.value.value, b.value.value)).toEqual(cidrs);
  });

  it.each(golden.lists.map((l, i) => ({ ...l, i })))('list $i aggregates and overlaps like Python', (l) => {
    const list = l.lines.join('\n');
    const out = agg(list);
    expect(out.ipv4).toEqual(l.ipv4);
    expect(out.ipv6).toEqual(l.ipv6);
    const pairs = overlap(list).output.pairs.map((p) => ({ a: p.a.line, b: p.b.line, relation: p.relation }));
    expect(pairs).toEqual(l.pairs);
  });
});

describe('address and CIDR parsing', () => {
  it('handles ::, embedded IPv4 and upper case', () => {
    expect(agg('::/0').ipv6).toEqual(['::/0']);
    expect(agg('::1/128').ipv6).toEqual(['::1/128']);
    expect(agg('::FFFF:192.0.2.1/128').ipv6).toEqual(['::ffff:192.0.2.1/128']);
    expect(agg('64:ff9b::192.0.2.33/128').ipv6).toEqual(['64:ff9b::c000:221/128']);
    expect(agg('2001:DB8:0:0:0:0:0:0/32').ipv6).toEqual(['2001:db8::/32']);
  });

  it('refuses zone IDs with a clear message', () => {
    const r = findOverlaps(input({ list: 'fe80::1%eth0/64' }), OPTS);
    expect(r.ok).toBe(false);
    expect(messages(r)[0]).toMatch(/^Line 1: .*zone IDs such as %eth0/);
  });

  it.each([
    ['2001:db8::1::/64', '"::" may appear only once'],
    ['1:2:3:4:5:6:7:8:9/64', 'expected 8 groups'],
    ['1:2:3:4:5:6:7::8/64', 'too many groups'],
    ['1:2:3/64', 'expected 8 groups'],
    ['2001:db8:::/64', 'too many colons'],
    ['12345::/16', 'not a 1 to 4 digit hex group'],
    ['1.2.3.4::/96', 'embedded IPv4 address may appear only at the end'],
    ['::1.2.3/128', 'embedded IPv4 address "1.2.3" is not valid'],
    ['[2001:db8::]/32', 'square brackets'],
    ['010.0.0.0/8', 'without leading zeros'],
    ['10.0.0.256/24', 'between 0 and 255'],
    ['10.0.0.0/33', 'from 0 to 32 for IPv4'],
    ['2001:db8::/129', 'from 0 to 128 for IPv6'],
    ['10.0.0.0/08', 'prefix length must be a whole number'],
    ['10.0.0.0/', 'prefix length must be a whole number'],
    ['10.0.0.0/8/9', 'use address/prefix'],
    ['10.0.0.9-10.0.0.1', 'first address is after the last'],
    ['10.0.0.1-2001:db8::1', 'same IP version'],
    ['10.0.0.1-10.0.0.2-10.0.0.3', 'first-last'],
    ['vpc-prod', 'is not an IP address, CIDR or range'],
  ])('rejects %s', (line, message) => {
    const r = findOverlaps(input({ list: line }), OPTS);
    expect(r.ok).toBe(false);
    expect(messages(r)[0]).toContain(message);
    expect(messages(r)[0]).toMatch(/^Line 1: /);
  });

  it('reports every invalid line with its line number, sorted', () => {
    const list = ['10.0.0.0/8', 'bogus', '', '# comment', '10.0.0.1/33 bad', '2001:db8::/48', 'fe80::1%2'].join('\n');
    const r = findOverlaps(input({ list }), OPTS);
    expect(r.ok).toBe(false);
    expect(messages(r).map((m) => m.slice(0, 7))).toEqual(['Line 2:', 'Line 5:', 'Line 7:']);
    expect(codes(r)).toEqual(['INVALID_LINE', 'INVALID_LINE', 'INVALID_LINE']);
  });

  it.each([
    ['10.0.0.0/8,192.168.0.0/24', '"192.168.0.0/24" is a second network on the same line'],
    ['10.0.0.0/8 192.168.0.0/24 prod', '"192.168.0.0/24" is a second network'],
    ['prod 10.0.0.0/8; 10.0.0.5', '"10.0.0.0/8" is a second network'],
    ['10.0.0.0 /16', '"/16" is a prefix separated from its address by a space'],
    ['vpc 10.0.0.0 /16', '"/16" is a prefix separated'],
  ])('refuses %s instead of reading part of it as a label (#146)', (line, message) => {
    const r = findOverlaps(input({ list: `172.16.0.0/12\n${line}` }), OPTS);
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(['INVALID_LINE']);
    expect(messages(r)[0]).toMatch(/^Line 2: /);
    expect(messages(r)[0]).toContain(message);
  });

  it('notes host bits by default and refuses them when strict', () => {
    const loose = overlap('10.0.0.1/24 app\n10.0.0.0/25');
    expect(loose.output.entries[0]!.text).toBe('10.0.0.0/24');
    expect(loose.diagnostics).toEqual([
      expect.objectContaining({
        level: 'warning',
        code: 'HOST_BITS_SET',
        message: 'Line 1: 10.0.0.1/24 has host bits set; used 10.0.0.0/24.',
      }),
    ]);
    const strict = findOverlaps(input({ list: '10.0.0.0/8\n2001:db8::1/64' }), opts({ strictHostBits: true }));
    expect(strict.ok).toBe(false);
    expect(codes(strict)).toEqual(['HOST_BITS_SET']);
    expect(messages(strict)[0]).toMatch(/^Line 2: 2001:db8::1\/64 has host bits set; the network is 2001:db8::\/64/);
  });

  it('reads labels before or after the network, quotes, comments, ranges with spaces and bare addresses', () => {
    const list = [
      '10.0.0.0/16 vpc prod # main',
      'staging = "10.1.0.0/16"',
      'office: 192.168.0.0/24',
      "'10.2.0.0/16', peered",
      '10.3.0.5 - 10.3.0.9 legacy pool',
      '10.4.0.1 dns',
      '2001:db8::/32 | v6',
    ].join('\n');
    const e = overlap(list).output.entries.map((x) => [x.line, x.label, x.kind, x.text]);
    expect(e).toEqual([
      [1, 'vpc prod', 'cidr', '10.0.0.0/16'],
      [2, 'staging', 'cidr', '10.1.0.0/16'],
      [3, 'office', 'cidr', '192.168.0.0/24'],
      [4, 'peered', 'cidr', '10.2.0.0/16'],
      [5, 'legacy pool', 'range', '10.3.0.5-10.3.0.9'],
      [6, 'dns', 'address', '10.4.0.1'],
      [7, 'v6', 'cidr', '2001:db8::/32'],
    ]);
  });

  it('caps the input size before parsing', () => {
    const lines = findOverlaps(input({ list: '\n'.repeat(MAX_LIST_LINES) }), OPTS);
    expect(codes(lines)).toEqual(['INPUT_TOO_LARGE']);
    const chars = findOverlaps(input({ list: 'x'.repeat(MAX_LIST_CHARS + 1) }), OPTS);
    expect(codes(chars)).toEqual(['INPUT_TOO_LARGE']);
    const long = findOverlaps(input({ list: `10.0.0.0/8 ${'x'.repeat(300)}` }), OPTS);
    expect(messages(long)).toEqual(['Line 1: longer than 256 characters.']);
    const empty = findOverlaps(input({ list: '\n# only a comment\n' }), OPTS);
    expect(codes(empty)).toEqual(['EMPTY_INPUT']);
  });

  it('caps line diagnostics at 50 and summarizes the rest', () => {
    const r = findOverlaps(input({ list: Array.from({ length: 60 }, () => 'nope').join('\n') }), OPTS);
    expect(r.diagnostics).toHaveLength(51);
    expect(r.diagnostics[50]!.message).toBe('…and 10 more invalid lines.');
  });
});

describe('overlap', () => {
  it('runs the sample: containment, a duplicate, a partial overlap, and no IPv4/IPv6 cross matches', () => {
    const o = overlap(net03Tool.sample.input.list).output;
    expect([o.ipv4Count, o.ipv6Count]).toEqual([9, 2]);
    expect([o.pairCount, o.duplicateCount, o.containmentCount, o.partialCount]).toEqual([9, 1, 7, 1]);
    const partial = o.pairs.find((p) => p.relation === 'partial')!;
    expect(partial).toMatchObject({ overlap: '10.1.255.0/24', overlapSize: '256' });
    expect(partial.summary).toBe('Line 5 (vpc-staging) and line 6 (vpn-pool) partly overlap.');
    expect(o.pairs.find((p) => p.relation === 'duplicate')!.summary).toBe(
      'Line 2 (vpc-prod) and line 10 (vpc-prod-copy) are the same range.',
    );
    expect(o.pairs.find((p) => p.a.line === 11)!).toMatchObject({
      relation: 'a-contains-b',
      overlap: '2001:db8:0:10::/64',
    });
  });

  it('treats adjacent blocks as clean and touching ranges as overlapping', () => {
    expect(overlap('10.0.0.0/25\n10.0.0.128/25').output.pairCount).toBe(0);
    expect(overlap('10.0.0.0-10.0.0.10\n10.0.0.11-10.0.0.20').output.pairCount).toBe(0);
    const touch = overlap('10.0.0.0-10.0.0.10\n10.0.0.10-10.0.0.20').output.pairs;
    expect(touch).toEqual([expect.objectContaining({ relation: 'partial', overlap: '10.0.0.10/32', overlapSize: '1' })]);
  });

  it('describes containment from the later line too', () => {
    const p = overlap('10.0.1.0/24 small\n10.0.0.0/16 big').output.pairs[0]!;
    expect(p.relation).toBe('b-contains-a');
    expect(p.summary).toBe('Line 2 (big) contains line 1 (small).');
  });

  it('handles /0, /32 and /128', () => {
    const o = overlap('0.0.0.0/0\n255.255.255.255/32\n::/0\nffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff/128\n0.0.0.0/32').output;
    expect(o.pairs.map((p) => [p.a.line, p.b.line, p.relation, p.overlap])).toEqual([
      [1, 2, 'a-contains-b', '255.255.255.255/32'],
      [1, 5, 'a-contains-b', '0.0.0.0/32'],
      [3, 4, 'a-contains-b', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff/128'],
    ]);
    expect(o.entries[2]!.size).toBe(String(2n ** 128n));
  });

  it('never compares IPv4 with IPv4-mapped IPv6', () => {
    expect(overlap('10.0.0.0/8\n::ffff:10.0.0.0/104').output.pairCount).toBe(0);
  });

  it('counts every pair but lists at most the cap', () => {
    const list = Array.from({ length: 1100 }, (_, i) => `10.0.0.0/8 n${i}`).join('\n');
    const r = overlap(list);
    expect(r.output.pairCount).toBe((1100 * 1099) / 2);
    expect(r.output.pairs).toHaveLength(MAX_PAIRS_LISTED);
    expect(r.output.pairsTruncated).toBe(true);
    expect(codes(r)).toContain('PAIRS_TRUNCATED');
  });

  it('produces JSON-safe output', () => {
    expect(() => JSON.stringify(overlap(net03Tool.sample.input.list).output)).not.toThrow();
  });
});

describe('aggregate', () => {
  it('summarizes the sample without extra addresses', () => {
    const o = agg(net03Tool.sample.input.list);
    expect(o.ipv4).toEqual(['10.0.0.0/15', '10.2.0.0/24', '172.16.0.0/12', '192.168.10.0/24']);
    expect(o.ipv6).toEqual(['2001:db8::/48']);
    expect(o).toMatchObject({ inputCount: 11, outputCount: 5, redundantCount: 5, ipv4Addresses: '1180160' });
  });

  it('merges adjacent blocks and covers non-aligned ranges exactly', () => {
    expect(agg('10.0.0.0/25\n10.0.0.128/25').ipv4).toEqual(['10.0.0.0/24']);
    expect(agg('10.0.0.1-10.0.0.6').ipv4).toEqual(['10.0.0.1/32', '10.0.0.2/31', '10.0.0.4/31', '10.0.0.6/32']);
    expect(agg('10.0.0.0/24\n10.0.1.0/25\n10.0.1.128-10.0.1.255').ipv4).toEqual(['10.0.0.0/23']);
    expect(agg('10.0.0.255\n10.0.1.0').ipv4).toEqual(['10.0.0.255/32', '10.0.1.0/32']);
    expect(agg('2001:db8::1-2001:db8::6').ipv6).toEqual([
      '2001:db8::1/128',
      '2001:db8::2/127',
      '2001:db8::4/127',
      '2001:db8::6/128',
    ]);
  });

  it('handles the full spaces and keeps families apart', () => {
    const o = agg('0.0.0.0/1\n128.0.0.0/1\n::/1\n8000::/1\n10.0.0.0/8');
    expect(o.ipv4).toEqual(['0.0.0.0/0']);
    expect(o.ipv6).toEqual(['::/0']);
    expect(o.ipv4Addresses).toBe(String(2n ** 32n));
    expect(o.ipv6Addresses).toBe(String(2n ** 128n));
  });
});

describe('split', () => {
  it('splits into N equal subnets and shows the rest when N is not a power of two', () => {
    const r = okSplit('10.20.0.0/16', { splitBy: 'count', count: 3 });
    expect(r.output.subnets.map((s) => s.cidr)).toEqual(['10.20.0.0/18', '10.20.64.0/18', '10.20.128.0/18']);
    expect(r.output.unused).toEqual(['10.20.192.0/18']);
    expect([r.output.subnetPrefix, r.output.usedAddresses, r.output.unusedAddresses]).toEqual([18, '49152', '16384']);
    expect(codes(r)).toEqual(['COUNT_ROUNDED']);
  });

  it('splits /0 in two and refuses more subnets than the block holds', () => {
    expect(okSplit('0.0.0.0/0', { splitBy: 'count', count: 2 }).output.subnets.map((s) => s.cidr)).toEqual([
      '0.0.0.0/1',
      '128.0.0.0/1',
    ]);
    expect(okSplit('::/0', { splitBy: 'count', count: 2 }).output.subnets.map((s) => s.cidr)).toEqual([
      '::/1',
      '8000::/1',
    ]);
    expect(codes(split('10.0.0.0/31', { splitBy: 'count', count: 3 }))).toEqual(['BLOCK_TOO_SMALL']);
  });

  it('keeps /32 and /128 as single addresses', () => {
    const v4 = okSplit('192.0.2.7/32', { splitBy: 'prefix', prefix: 32 }).output.subnets;
    expect(v4).toEqual([expect.objectContaining({ cidr: '192.0.2.7/32', size: '1', usable: '1' })]);
    const v6 = okSplit('2001:db8::7/128', { splitBy: 'prefix', prefix: 128 }).output.subnets;
    expect(v6).toEqual([expect.objectContaining({ cidr: '2001:db8::7/128', size: '1', usable: '1' })]);
  });

  it('counts usable hosts per convention and per cloud', () => {
    const usable = (cloud: Net03Options['cloud'], prefix: number) =>
      okSplit('10.0.0.0/16', { splitBy: 'prefix', prefix, cloud }).output.subnets[0]!.usable;
    expect([usable('none', 24), usable('none', 30), usable('none', 31), usable('none', 32)]).toEqual([
      '254',
      '2',
      '2',
      '1',
    ]);
    expect([usable('aws', 24), usable('azure', 24), usable('gcp', 24)]).toEqual(['251', '251', '252']);
    expect(usable('aws', 30)).toBe('0');
    const v6 = (cloud: Net03Options['cloud']) =>
      okSplit('2001:db8::/48', { splitBy: 'prefix', prefix: 64, cloud }).output.subnets[0]!.usable;
    expect([v6('none'), v6('aws'), v6('azure')]).toEqual([
      String(2n ** 64n),
      String(2n ** 64n - 5n),
      String(2n ** 64n),
    ]);
  });

  it('warns about subnet sizes a cloud does not allow', () => {
    const aws = okSplit('10.0.0.0/24', { splitBy: 'prefix', prefix: 29, cloud: 'aws' });
    expect(messages(aws)).toEqual(['AWS IPv4 subnets must be /16 to /28. 32 planned subnets are /29.']);
    const azure = okSplit('2001:db8::/48', { splitBy: 'prefix', prefix: 56, cloud: 'azure' });
    expect(messages(azure)).toEqual(['Azure IPv6 subnets must be exactly /64. 256 planned subnets are /56.']);
    expect(codes(okSplit('10.0.0.0/24', { splitBy: 'prefix', prefix: 28, cloud: 'aws' }))).toEqual([]);
  });

  it('lists at most the cap and counts the rest with BigInt', () => {
    const r = okSplit('2001:db8::/32', { splitBy: 'prefix', prefix: 64 });
    expect(r.output.subnetCount).toBe(String(2n ** 32n));
    expect(r.output.subnets).toHaveLength(MAX_SUBNETS_LISTED);
    expect(r.output.subnets[1]!.cidr).toBe('2001:db8:0:1::/64');
    expect(r.output.subnetsTruncated).toBe(true);
    expect(codes(r)).toEqual(['SUBNETS_TRUNCATED']);
  });

  it('refuses a target prefix shorter than the block or past the family size', () => {
    expect(codes(split('10.0.0.0/16', { splitBy: 'prefix', prefix: 8 }))).toEqual(['INVALID_PREFIX']);
    expect(codes(split('10.0.0.0/16', { splitBy: 'prefix', prefix: 33 }))).toEqual(['INVALID_PREFIX']);
  });

  it('plans host counts largest first, aligned, with the sample', () => {
    const { block, hosts } = net03Tool.sample.input;
    const r = okSplit(block, { splitBy: 'hosts', cloud: 'aws' }, hosts);
    expect(r.output.subnets.map((s) => [s.label, s.cidr, s.usable, s.requested])).toEqual([
      ['app', '10.20.0.0/20', '4091', '4000'],
      ['data', '10.20.16.0/22', '1019', '1000'],
      ['cache', '10.20.20.0/24', '251', '200'],
      ['bastion', '10.20.21.0/28', '11', '10'],
    ]);
    expect(r.output.unused[0]).toBe('10.20.21.16/28');
    expect(r.output.unused.at(-1)).toBe('10.20.128.0/17');
    expect(r.output.usedAddresses).toBe('5392');
  });

  it('sorts mixed host lines largest first and keeps input order on ties', () => {
    const r = okSplit('10.0.0.0/24', { splitBy: 'hosts' }, '2 a\n100 b\nc 2\n50 d');
    expect(r.output.subnets.map((s) => `${s.label} ${s.cidr}`)).toEqual([
      'b 10.0.0.0/25',
      'd 10.0.0.128/26',
      'a 10.0.0.192/31',
      'c 10.0.0.194/31',
    ]);
  });

  it('rounds small cloud subnets up to the smallest allowed size', () => {
    const r = okSplit('10.0.0.0/24', { splitBy: 'hosts', cloud: 'aws' }, 'tiny 2');
    expect(r.output.subnets[0]).toMatchObject({ cidr: '10.0.0.0/28', usable: '11' });
    expect(codes(r)).toEqual(['CLOUD_MINIMUM_SIZE']);
    // Google Cloud's 4 reserved addresses already make /29 the smallest that fits 2 hosts.
    const gcp = okSplit('10.0.0.0/24', { splitBy: 'hosts', cloud: 'gcp' }, 'tiny 2');
    expect(gcp.output.subnets[0]).toMatchObject({ cidr: '10.0.0.0/29', usable: '4' });
    expect(codes(gcp)).toEqual([]);
  });

  it('refuses plans that do not fit, with the shortfall', () => {
    const tooBig = split('10.0.0.0/24', { splitBy: 'hosts' }, 'big 300');
    expect(codes(tooBig)).toEqual(['REQUIREMENT_TOO_LARGE']);
    expect(messages(tooBig)[0]).toBe('Line 1 (big): 300 hosts do not fit in 10.0.0.0/24, which has 254 usable.');
    const sum = split('10.0.0.0/24', { splitBy: 'hosts' }, 'a 120\nb 120\nc 10');
    expect(messages(sum)[0]).toBe(
      'The subnets need 272 addresses, but 10.0.0.0/24 has 256. Use a larger block or fewer hosts.',
    );
    const bad = split('10.0.0.0/24', { splitBy: 'hosts' }, 'a 10\nb many\n0 c');
    expect(messages(bad)).toEqual([
      'Line 2: write a whole number of hosts and an optional name, for example "app 500".',
      'Line 3: the host count must be at least 1.',
    ]);
  });

  it('plans IPv6 host counts as /64 subnets', () => {
    const r = okSplit('2001:db8:1::/56', { splitBy: 'hosts', cloud: 'aws' }, 'web 300\ndb 20');
    expect(r.output.subnets.map((s) => s.cidr)).toEqual(['2001:db8:1::/64', '2001:db8:1:1::/64']);
    expect(codes(r)).toEqual(['IPV6_SLASH_64']);
  });

  it('notes or refuses host bits in the block', () => {
    expect(codes(okSplit('10.0.0.1/24', { splitBy: 'count', count: 2 }))).toEqual(['HOST_BITS_SET']);
    expect(okSplit('10.0.0.1/24', { splitBy: 'count', count: 2 }).output.block).toBe('10.0.0.0/24');
    const strict = split('10.0.0.1/24', { splitBy: 'count', count: 2, strictHostBits: true });
    expect(strict.ok).toBe(false);
    expect(codes(split('', { splitBy: 'count' }))).toEqual(['EMPTY_INPUT']);
    expect(codes(split('fe80::/10%eth0', { splitBy: 'count' }))).toEqual(['IPV6_ZONE_ID']);
  });
});

describe('tool contract', () => {
  it('runs every mode on the sample through executeTool', async () => {
    for (const mode of ['overlap', 'split', 'aggregate'] as const) {
      const r = await executeTool(net03Tool, net03Tool.sample.input, { ...net03Tool.sample.options, mode });
      expect(r.ok, mode).toBe(true);
    }
  });

  it('validates options with readable messages', async () => {
    const r = await executeTool(net03Tool, net03Tool.sample.input, { ...net03Tool.sample.options, count: 2000 });
    expect(r).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'INVALID_OPTIONS', message: 'Split into at most 1024 subnets.' }],
    });
  });

  it('shares input only when the user opts in', () => {
    const state = { input: net03Tool.sample.input, options: net03Tool.sample.options };
    const without = encodeToolHash(net03Tool, state);
    const withInput = encodeToolHash(net03Tool, state, { includeInput: true });
    if (!without.ok || !withInput.ok) throw new Error('encode failed');
    expect(decodeToolHash(net03Tool, without.hash)).toEqual({
      ok: true,
      options: net03Tool.sample.options,
      input: undefined,
    });
    expect(decodeToolHash(net03Tool, withInput.hash)).toMatchObject({ ok: true, input: net03Tool.sample.input });
  });

  it('includes only the active task inputs in opt-in share links while keeping old links readable', () => {
    const filled: Net03Input = {
      list: '10.11.0.0/16 MARKER_LIST',
      block: '10.22.0.0/16',
      hosts: 'MARKER_HOSTS 500',
    };
    expect(visibleShareInput(filled, { mode: 'overlap', splitBy: 'hosts' })).toEqual({
      list: filled.list,
      block: '',
      hosts: '',
    });
    expect(visibleShareInput(filled, { mode: 'aggregate', splitBy: 'hosts' })).toEqual({
      list: filled.list,
      block: '',
      hosts: '',
    });
    expect(visibleShareInput(filled, { mode: 'split', splitBy: 'hosts' })).toEqual({
      list: '',
      block: filled.block,
      hosts: filled.hosts,
    });
    expect(visibleShareInput(filled, { mode: 'split', splitBy: 'count' })).toEqual({
      list: '',
      block: filled.block,
      hosts: '',
    });
    expect(visibleShareInput(filled, { mode: 'split', splitBy: 'prefix' })).toEqual({
      list: '',
      block: filled.block,
      hosts: '',
    });

    // Older links that encoded all three fields still decode cleanly.
    const legacy = encodeToolHash(net03Tool, { input: filled, options: opts({ mode: 'overlap' }) }, { includeInput: true });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect(decodeToolHash(net03Tool, legacy.hash)).toMatchObject({ ok: true, input: filled });
  });

  it('copies no link for a blank count that the link could not restore (#179)', () => {
    const blank = encodeToolHash(net03Tool, {
      input: net03Tool.sample.input,
      options: { ...net03Tool.sample.options, mode: 'split', splitBy: 'count', count: Number.NaN },
    });
    expect(blank).toMatchObject({ ok: false, code: 'INVALID_STATE' });
    if (!blank.ok) expect(blank.message).toContain('options.count');
  });

  it('dispatches by mode', () => {
    expect(runNet03(net03Tool.sample.input, opts({ mode: 'aggregate' }))).toMatchObject({
      ok: true,
      output: { mode: 'aggregate' },
    });
  });
});

describe('address-space maps (#139)', () => {
  const overlap = (list: string) => {
    const r = findOverlaps(input({ list }), OPTS);
    if (!r.ok) throw new Error('parse failed');
    return r.output;
  };
  const split = (block: string, over: Partial<Net03Options>) => {
    const r = planSplit(input({ block }), { ...OPTS, mode: 'split', ...over });
    if (!r.ok) throw new Error('split failed');
    return r.output;
  };

  it('split by count: four /18s fill a /16 with no free space', () => {
    const m = splitMap(split('10.20.0.0/16', { splitBy: 'count', count: 4 }))!;
    expect(m.first).toBe('10.20.0.0');
    expect(m.last).toBe('10.20.255.255');
    expect(m.regions.map((r) => r.text)).toEqual(['10.20.0.0/18', '10.20.64.0/18', '10.20.128.0/18', '10.20.192.0/18']);
    expect(m.regions.every((r) => r.kind === 'subnet')).toBe(true);
  });

  it('split by hosts: the regions cover the block exactly, free space included', () => {
    const out = planSplit(input({ block: '10.20.0.0/16', hosts: 'app 4000\ndata 1000\ncache 200\nbastion 10' }), { ...OPTS, mode: 'split', splitBy: 'hosts' });
    if (!out.ok) throw new Error('split failed');
    const m = splitMap(out.output)!;
    expect(m.regions.some((r) => r.kind === 'free')).toBe(true);
    let at = m.start;
    for (const r of m.regions) {
      expect(r.start).toBe(at);
      at = r.end;
    }
    expect(at).toBe(m.end);
  });

  it('split: a /32 block in one /32 subnet, and IPv6 /128', () => {
    const v4 = splitMap(split('192.0.2.1/32', { splitBy: 'prefix', prefix: 32 }))!;
    expect(v4.end - v4.start).toBe(1n);
    expect(v4.regions).toHaveLength(1);
    const v6 = splitMap(split('2001:db8::1/128', { splitBy: 'prefix', prefix: 128 }))!;
    expect(v6.family).toBe(6);
    expect(v6.regions.map((r) => r.end - r.start)).toEqual([1n]);
    expect(v6.first).toBe(v6.last);
  });

  it('split: /0 spans all of IPv4, and regions are capped', () => {
    const m = splitMap(split('0.0.0.0/0', { splitBy: 'count', count: 2 }))!;
    expect(m.end - m.start).toBe(2n ** 32n);
    const capped = splitMap(split('10.0.0.0/16', { splitBy: 'prefix', prefix: 24 }), 10)!;
    expect(capped.regions).toHaveLength(10);
    expect(capped.omitted).toBe(246);
  });

  it('overlap: one map per cluster, each spanning only its cluster', () => {
    const { maps, omittedMaps } = overlapMaps(overlap('10.0.0.0/16 a\n10.0.32.0/20 b\n10.0.40.0/21 c\n10.1.0.0/16 alone\n172.16.0.0/12 corp\n172.31.0.0/16 dflt\n2001:db8::/48 v6\n2001:db8:0:10::/64 v6app'));
    expect(omittedMaps).toBe(0);
    expect(maps.map((m) => `${m.first}-${m.last}`)).toEqual([
      '10.0.0.0-10.0.255.255',
      '172.16.0.0-172.31.255.255',
      '2001:db8::-2001:db8:0:ffff:ffff:ffff:ffff:ffff',
    ]);
    // 10.0.0.0/16 contains both /20 and /21, and the /21 sits inside the /20: three lanes.
    expect(maps[0]!.regions.map((r) => [r.label, r.lane])).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
    expect(maps[2]!.family).toBe(6);
  });

  it('overlap: touching blocks are not a cluster; partial overlaps share lanes where they can', () => {
    expect(overlapMaps(overlap('10.0.0.0/25\n10.0.0.128/25')).maps).toEqual([]);
    const m = overlapMaps(overlap('10.0.0.0-10.0.0.99 a\n10.0.0.50-10.0.0.149 b\n10.0.0.120-10.0.0.200 c')).maps;
    expect(m).toHaveLength(1);
    // a and c do not overlap, so c goes back to lane 0.
    expect(m[0]!.regions.map((r) => r.lane)).toEqual([0, 1, 0]);
    expect(m[0]!.lanes).toBe(2);
  });

  it('overlap: duplicates and deep nesting beyond the lane cap are counted, not drawn', () => {
    const list = Array.from({ length: 12 }, (_, i) => `10.0.0.0/${16 + i}`).join('\n');
    const m = overlapMaps(overlap(list), { maxLanes: 8 }).maps[0]!;
    expect(m.regions).toHaveLength(8);
    expect(m.omitted).toBe(4);
    expect(m.lanes).toBe(8);
    const many = Array.from({ length: 10 }, (_, i) => `10.${i}.0.0/16\n10.${i}.1.0/24`).join('\n');
    expect(overlapMaps(overlap(many), { maxMaps: 6 })).toMatchObject({ omittedMaps: 4 });
  });

  it('belowScale flags a tiny subnet in a huge supernet, at /0 and in IPv6', () => {
    const all = { start: 0n, end: 2n ** 32n };
    expect(belowScale({ start: 0n, end: 256n }, all, 600, 3)).toBe(true);
    expect(belowScale({ start: 0n, end: 2n ** 31n }, all, 600, 3)).toBe(false);
    const v6 = { start: 0n, end: 2n ** 128n };
    expect(belowScale({ start: 5n, end: 6n }, v6, 600, 3)).toBe(true);
    expect(belowScale({ start: 0n, end: 2n ** 127n }, v6, 600, 3)).toBe(false);
    expect(belowScale({ start: 0n, end: 1n }, { start: 0n, end: 0n }, 600, 3)).toBe(false);
  });

  it('split: explains cloud and IPv6 minimum subnet sizes without contradicting usable host counts', () => {
    const awsSmall = runNet03(
      { list: '', block: '10.0.0.0/29', hosts: 'app 2' },
      { mode: 'split', splitBy: 'hosts', count: 2, prefix: 24, cloud: 'aws', strictHostBits: false },
    );
    expect(awsSmall.ok).toBe(false);
    if (!awsSmall.ok) {
      expect(awsSmall.diagnostics[0]?.code).toBe('REQUIREMENT_TOO_LARGE');
      expect(awsSmall.diagnostics[0]?.message).toContain('/28');
      expect(awsSmall.diagnostics[0]?.message).toContain('AWS');
      expect(awsSmall.diagnostics[0]?.message).not.toContain('which has 3 usable');
    }

    const v6Small = runNet03(
      { list: '', block: '2001:db8::/80', hosts: 'app 10' },
      { mode: 'split', splitBy: 'hosts', count: 2, prefix: 64, cloud: 'none', strictHostBits: false },
    );
    expect(v6Small.ok).toBe(false);
    if (!v6Small.ok) {
      expect(v6Small.diagnostics[0]?.code).toBe('REQUIREMENT_TOO_LARGE');
      expect(v6Small.diagnostics[0]?.message).toContain('/64');
      expect(v6Small.diagnostics[0]?.message).not.toContain('usable');
    }
  });

  it('splitMap: counts all omitted subnets when the split list is truncated at 1,024', () => {
    const out = split('10.0.0.0/16', { splitBy: 'prefix', prefix: 28 });
    expect(out.subnetCount).toBe('4096');
    expect(out.subnets).toHaveLength(1024);
    expect(out.subnetsTruncated).toBe(true);
    const m = splitMap(out, 256)!;
    expect(m.regions).toHaveLength(256);
    expect(m.omitted).toBe(3840);
    expect(m.omittedCount).toBe('3840');
    expect(m.omittedInTable).toBe(false);
  });
});
