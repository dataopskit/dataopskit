import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  classifyIpv4,
  MAX_INPUT_BYTES,
  type ClassifierInput,
  type ClassifierOptions,
  type ClassifierOutput,
} from './logic.ts';
export const net02Tool: ToolDef<
  ClassifierInput,
  ClassifierOptions,
  ClassifierOutput
> = {
  id: 'NET-02',
  slug: 'ipv4-address-classifier',
  name: 'IPv4 Address Classifier',
  summary:
    'Classify private, CGNAT, loopback, link-local and other special IPv4 ranges, with exact matching prefixes and references. No network lookup.',
  keywords: ['private ip', 'rfc 1918', 'ip lookup', 'reserved ip', 'cgnat', 'is this ip private', 'bogon'],
  category: 'networking',
  roles: ['P', 'S', 'D'],
  inputs: ['Text'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: z.object({ address: z.string() }),
  optionsSchema: z.object({}),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      'One strict dotted-quad IPv4 address, up to 1 KiB. No leading zeros, whitespace, CIDR suffixes, ports, host names or IPv6.',
      'Embedded IANA IPv4 Special-Purpose snapshot updated 2025-10-09, checked 2026-12-04, plus multicast /4 from RFC 5771. Longest-prefix exceptions take precedence.',
      'Public means outside this snapshot and multicast range. It is a candidate, not proof of allocation, ownership, a BGP route or actual reachability.',
      'The globally reachable flag follows the registry for special addresses. Ordinary unicast uses a default assumption; deprecated entries and multicast can be unspecified. Multicast group subranges are not enumerated.',
      'No DNS, IP discovery, geolocation, blacklist lookup or live probe. Shared links omit your address unless you opt in.',
    ],
  },
  sample: {
    label: 'CGNAT address',
    input: { address: '100.64.1.20' },
    options: {},
  },
  related: ['NET-01', 'NET-03'],
  async run(input) {
    return classifyIpv4(input);
  },
};
