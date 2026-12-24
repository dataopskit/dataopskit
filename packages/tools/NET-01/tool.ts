import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  calculateIpv4Cidr,
  NET01_MAX_INPUT_BYTES,
  type CidrInput,
  type CidrOptions,
  type CidrOutput,
} from './logic.ts';

export const net01InputSchema = z.object({
  cidr: z
    .string()
    .max(NET01_MAX_INPUT_BYTES, `Input exceeds the ${NET01_MAX_INPUT_BYTES}-byte limit.`),
});

export const net01OptionsSchema = z.object({
  includeBinary: z.boolean().optional().default(false),
});

export const net01Tool: ToolDef<CidrInput, CidrOptions, CidrOutput> = {
  id: 'NET-01',
  slug: 'ipv4-cidr-calculator',
  name: 'IPv4 CIDR Calculator',
  summary: 'Calculate network address, subnet mask, wildcard mask, broadcast address, and usable host range for any IPv4 CIDR block (/0 through /32), and whether it is public, private or special-purpose.',
  keywords: ['subnet calculator', 'netmask', 'cidr calculator', 'ip range', 'network mask', 'wildcard mask', 'vpc', 'public or private block', 'allow list'],
  category: 'networking',
  roles: ['P', 'S', 'D'],
  inputs: ['Text'],
  outputs: ['JSON'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: net01InputSchema,
  optionsSchema: net01OptionsSchema,
  limits: {
    maxInputBytes: NET01_MAX_INPUT_BYTES,
    notes: [
      'IPv4 only (/0 through /32). For IPv6, use the CIDR Overlap and Subnet Planner.',
      '/31 uses RFC 3021 point-to-point semantics (2 usable hosts); /32 is a single host route.',
      'Cloud provider subnet reservations (for example AWS VPC’s 5 reserved IPs per subnet) are not deducted from usable hosts.',
      'Leading zeros in octets (such as 010.0.0.1/24) are rejected to avoid octal ambiguity.',
      'Address type comes from the embedded IANA IPv4 Special-Purpose Address Registry snapshot (updated 2025-10-09) plus multicast. Public means outside those ranges, not that a block is allocated or routed.',
    ],
  },
  sample: {
    label: '10.42.5.17/24',
    input: { cidr: '10.42.5.17/24' },
    options: { includeBinary: false },
  },
  related: ['NET-02', 'NET-03', 'CLD-03'],
  async run(input, options) {
    return calculateIpv4Cidr(input, options);
  },
};

export default net01Tool;
