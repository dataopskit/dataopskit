import type { ToolResult } from '@dataopskit/core';
import { parseIpv4, ipToText, ipToBinary } from '@dataopskit/tool-net-01/logic';
import registry from './registry.json';

export const MAX_INPUT_BYTES = 1024;
export const REGISTRY_SOURCE = registry.source;
export const REGISTRY_UPDATED = registry.registryUpdated;
export const REGISTRY_CHECKED = registry.checkedOn;
export interface ClassifierInput {
  address: string;
}
export type ClassifierOptions = Record<string, never>;
export interface ClassifierOutput {
  address: string;
  category: string;
  scope: string;
  matchedCidr: string | null;
  rfc: number[];
  globallyReachable: boolean | null;
  reachabilityBasis:
    | 'iana-snapshot'
    | 'multicast-group-dependent'
    | 'ordinary-unicast-assumption';
  unsignedInteger: number;
  hex: string;
  binary: string;
  registryUpdated: string;
  checkedOn: string;
  note: string;
}
const ranges = [
  ...registry.entries,
  {
    cidr: '224.0.0.0/4',
    name: 'Multicast',
    category: 'multicast',
    rfc: [5771],
    globallyReachable: null,
  },
]
  .map((entry) => {
    const [address, prefix] = entry.cidr.split('/');
    const parsed = parseIpv4(address!);
    if (!parsed.ok) throw new Error('Invalid embedded IPv4 registry.');
    const prefixLength = Number(prefix);
    return {
      ...entry,
      start: parsed.value,
      size: 2 ** (32 - prefixLength),
      prefixLength,
    };
  })
  .sort((a, b) => b.prefixLength - a.prefixLength);
const error = (
  code: string,
  message: string,
): ToolResult<ClassifierOutput> => ({
  ok: false,
  diagnostics: [{ level: 'error', code, message, path: 'address' }],
});

/** Fixed-size longest-prefix lookup. No DNS, geolocation, discovery, network probing or host I/O. */
export function classifyIpv4(
  input: ClassifierInput,
): ToolResult<ClassifierOutput> {
  const raw = input.address;
  if (
    raw.length > MAX_INPUT_BYTES ||
    new TextEncoder().encode(raw).byteLength > MAX_INPUT_BYTES
  )
    return error('INPUT_LIMIT', 'Input exceeds 1 KiB of UTF-8 text.');
  if (!raw)
    return error(
      'EMPTY_INPUT',
      'Enter one IPv4 address or select Try a sample.',
    );
  if (raw !== raw.trim())
    return error(
      'WHITESPACE_NOT_ALLOWED',
      'Remove leading or trailing whitespace. Enter one dotted-quad address only.',
    );
  if (raw.includes('/'))
    return error(
      'CIDR_NOT_ADDRESS',
      'Enter an address without a /prefix. Use the IPv4 CIDR Calculator for subnet calculations.',
    );
  if (raw.includes(':'))
    return error(
      'IPV6_UNSUPPORTED',
      'This classifier accepts IPv4 only. IPv6 and port suffixes are not supported.',
    );
  const parsed = parseIpv4(raw);
  if (!parsed.ok)
    return {
      ok: false,
      diagnostics: [{ ...parsed.diagnostic, path: 'address' }],
    };
  const n = parsed.value;
  const match = ranges.find((r) => n >= r.start && n < r.start + r.size);
  const category = match?.category ?? 'public';
  const multicast = category === 'multicast';
  const notes = [
    match
      ? 'The most specific matching prefix takes precedence.'
      : 'Outside the embedded special-purpose and multicast ranges: a public unicast candidate, not proof of allocation or a working route.',
  ];
  if (category === 'shared')
    notes.push('CGNAT shared address space is not RFC 1918 private-use space.');
  if (category === 'deprecated')
    notes.push(
      'IANA leaves the forwarding flags blank for this deprecated allocation; global eligibility is unspecified.',
    );
  if (multicast)
    notes.push(
      'Multicast scope depends on the group. It is not ordinary public unicast; no single global flag applies to the entire /4.',
    );
  if (raw === '169.254.169.254')
    notes.push(
      'This link-local address is used by instance metadata services such as AWS EC2 IMDS. This tool does not contact it or identify your cloud provider.',
    );
  notes.push(
    'Global forwarding eligibility is a registry property or a default-unicast assumption, not a live reachability, ownership, allocation or security check.',
  );
  return {
    ok: true,
    diagnostics: [],
    output: {
      address: ipToText(n),
      category,
      scope: match?.name ?? 'Public unicast candidate',
      matchedCidr: match?.cidr ?? null,
      rfc: match?.rfc ?? [791],
      globallyReachable: match ? match.globallyReachable : true,
      reachabilityBasis: multicast
        ? 'multicast-group-dependent'
        : match
          ? 'iana-snapshot'
          : 'ordinary-unicast-assumption',
      unsignedInteger: n,
      hex: '0x' + n.toString(16).padStart(8, '0').toUpperCase(),
      binary: ipToBinary(n),
      registryUpdated: REGISTRY_UPDATED,
      checkedOn: REGISTRY_CHECKED,
      note: notes.join(' '),
    },
  };
}
