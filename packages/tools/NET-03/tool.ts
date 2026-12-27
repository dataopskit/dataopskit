import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  MAX_BLOCK_CHARS,
  MAX_HOSTS_CHARS,
  MAX_LIST_CHARS,
  MAX_LIST_LINES,
  MAX_SPLIT_COUNT,
  runNet03,
  type Net03Input,
  type Net03Options,
  type Net03Output,
} from './logic.ts';

export const net03InputSchema = z.object({
  list: z.string().max(MAX_LIST_CHARS, `The CIDR list exceeds ${MAX_LIST_CHARS.toLocaleString('en-US')} characters.`),
  block: z.string().max(MAX_BLOCK_CHARS, `The block exceeds ${MAX_BLOCK_CHARS} characters.`),
  hosts: z.string().max(MAX_HOSTS_CHARS, `The host list exceeds ${MAX_HOSTS_CHARS.toLocaleString('en-US')} characters.`),
});

export const net03OptionsSchema = z.object({
  mode: z.enum(['overlap', 'split', 'aggregate']),
  splitBy: z.enum(['count', 'prefix', 'hosts']),
  count: z
    .number({ error: 'Enter the number of subnets.' })
    .int('The number of subnets must be a whole number.')
    .min(1, 'Split into at least 1 subnet.')
    .max(MAX_SPLIT_COUNT, `Split into at most ${MAX_SPLIT_COUNT} subnets.`),
  prefix: z
    .number({ error: 'Enter a subnet prefix length.' })
    .int('The prefix length must be a whole number.')
    .min(0, 'The prefix length must be 0 or more.')
    .max(128, 'The prefix length must be 128 or less.'),
  cloud: z.enum(['none', 'aws', 'azure', 'gcp']),
  strictHostBits: z.boolean(),
});

export const NET03_SAMPLE_LIST = `# CIDR or range, then an optional label
10.0.0.0/16        vpc-prod
10.0.32.0/20       prod-private-a
10.0.40.0/21       prod-private-b
10.1.0.0/16        vpc-staging
10.1.255.0-10.2.0.255  vpn-pool
172.16.0.0/12      corp-network
172.31.0.0/16      default-vpc
192.168.10.0/24    office
10.0.0.0/16        vpc-prod-copy
2001:db8::/48      v6-prod
2001:DB8:0:10::/64 v6-app`;

export const NET03_SAMPLE_HOSTS = `app 4000
data 1000
cache 200
bastion 10`;

export const net03Tool: ToolDef<Net03Input, Net03Options, Net03Output> = {
  id: 'NET-03',
  slug: 'cidr-overlap-subnet-planner',
  name: 'CIDR Overlap and Subnet Planner',
  summary:
    'Find overlapping CIDRs, split a VPC block into subnets by count, prefix or host needs, and aggregate routes. IPv4 and IPv6.',
  keywords: ['vpc planning', 'subnet planner', 'overlapping cidr', 'route aggregation', 'supernet', 'ipv6', 'ip ranges'],
  category: 'networking',
  roles: ['P', 'S', 'D'],
  inputs: ['Text'],
  outputs: ['JSON', 'Text'],
  network: 'assets-only',
  shareInput: 'opt-in',
  status: 'stable',
  inputSchema: net03InputSchema,
  optionsSchema: net03OptionsSchema,
  limits: {
    maxInputBytes: MAX_LIST_CHARS,
    notes: [
      `Lists up to ${MAX_LIST_LINES.toLocaleString('en-US')} lines and ${MAX_LIST_CHARS.toLocaleString('en-US')} characters. The first 1,000 overlapping pairs and 1,024 subnets are listed; the rest are counted.`,
      'Host bits set in a CIDR (10.0.0.1/24) are cleared with a warning, or refused with "Reject host bits". Leading zeros in IPv4 octets are refused.',
      'IPv6 output follows RFC 5952. Zone IDs (%eth0) are refused. IPv4 and IPv6 entries are never compared with each other, including IPv4-mapped IPv6.',
      'Cloud notes deduct reserved addresses (AWS 5, Azure 5, Google Cloud 4 per IPv4 subnet; AWS 5 per IPv6 subnet) and flag sizes a provider does not allow. Quotas and other provider rules are not checked.',
      'Host plans allocate largest first from the start of the block. They do not keep room to grow or follow an existing layout.',
    ],
  },
  sample: {
    label: 'VPC list and host plan',
    input: { list: NET03_SAMPLE_LIST, block: '10.20.0.0/16', hosts: NET03_SAMPLE_HOSTS },
    options: { mode: 'overlap', splitBy: 'hosts', count: 4, prefix: 24, cloud: 'aws', strictHostBits: false },
  },
  related: ['NET-01', 'NET-02'],
  async run(input, options) {
    return runNet03(input, options);
  },
};

export default net03Tool;
