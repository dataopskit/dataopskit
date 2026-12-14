import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { classifyBlock, type AddressType } from './ranges.ts';

export const NET01_MAX_INPUT_BYTES = 1024;

export interface CidrInput {
  cidr: string;
}

export interface CidrOptions {
  // Reserved for future display options (e.g. binary mask view)
  includeBinary?: boolean;
}

export interface CidrOutput {
  inputAddress: string;
  prefixLength: number;
  network: string;
  netmask: string;
  wildcardMask: string;
  firstAddress: string;
  lastAddress: string;
  broadcast: string | null;
  broadcastNote: string;
  totalAddresses: number;
  usableHosts: number;
  usableRange: string;
  binaryNetmask?: string;
  /** Public, private-use or another special-purpose range, from the embedded IANA registry (#161). */
  addressType: AddressType;
  note: string;
}

const IPV4_REGEX = /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/;
const CIDR_REGEX = /^([^/]+)\/(0|[1-9]|[12]\d|3[0-2])$/;

export function ipToText(n: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');
}

export function ipToBinary(n: number): string {
  return [24, 16, 8, 0]
    .map((shift) => (Math.floor(n / 2 ** shift) % 256).toString(2).padStart(8, '0'))
    .join('.');
}

export function parseIpv4(raw: string): { ok: true; value: number } | { ok: false; diagnostic: Diagnostic } {
  if (!IPV4_REGEX.test(raw)) {
    return {
      ok: false,
      diagnostic: {
        level: 'error',
        code: 'INVALID_IPV4_FORMAT',
        path: 'cidr',
        message: 'Enter four decimal octets without leading zeros (for example 10.42.5.17).',
      },
    };
  }
  const parts = raw.split('.').map(Number);
  if (parts.some((octet) => octet > 255)) {
    return {
      ok: false,
      diagnostic: {
        level: 'error',
        code: 'OCTET_OUT_OF_RANGE',
        path: 'cidr',
        message: 'IPv4 octets must be between 0 and 255.',
      },
    };
  }
  const value = parts.reduce((acc, octet) => acc * 256 + octet, 0);
  return { ok: true, value };
}

/**
 * Pure IPv4 CIDR calculation ported from the original single-file prototype.
 * Uses floating-point powers of 2 to avoid signed 32-bit bitwise overflow on /0 and >= 128.0.0.0.
 */
export function calculateIpv4Cidr(input: CidrInput, options: CidrOptions = {}): ToolResult<CidrOutput> {
  const byteLength = new TextEncoder().encode(input.cidr).byteLength;
  if (byteLength > NET01_MAX_INPUT_BYTES) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INPUT_TOO_LARGE',
          path: 'cidr',
          message: `Input exceeds the ${NET01_MAX_INPUT_BYTES}-byte limit.`,
        },
      ],
    };
  }

  const trimmed = input.cidr.trim();
  if (!trimmed) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'EMPTY_INPUT',
          path: 'cidr',
          message: 'Enter an IPv4 CIDR block, for example 10.42.5.17/24.',
        },
      ],
    };
  }

  const match = CIDR_REGEX.exec(trimmed);
  if (!match || !match[1] || !match[2]) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INVALID_CIDR_FORMAT',
          path: 'cidr',
          message: 'Use IPv4/prefix notation with a prefix from 0 to 32 (for example 10.42.5.17/24).',
        },
      ],
    };
  }

  const parsedIp = parseIpv4(match[1]);
  if (!parsedIp.ok) {
    return { ok: false, diagnostics: [parsedIp.diagnostic] };
  }

  const ipNum = parsedIp.value;
  const prefix = Number(match[2]);
  const count = 2 ** (32 - prefix);
  const start = Math.floor(ipNum / count) * count;
  const end = start + count - 1;
  const maskNum = 2 ** 32 - count;
  const wildcardNum = count - 1;

  const isPointToPoint = prefix === 31;
  const isSingleHost = prefix === 32;
  const hasBroadcast = prefix < 31;

  const usableFirst = hasBroadcast ? start + 1 : start;
  const usableLast = hasBroadcast ? end - 1 : end;

  const note = isPointToPoint
    ? 'Assumes RFC 3021 point-to-point semantics (2 usable hosts, no broadcast).'
    : isSingleHost
      ? 'Single host route (/32).'
      : 'Conventional subnet excludes network and broadcast addresses; cloud provider reservations are not deducted.';

  const diagnostics: Diagnostic[] = [];
  if (ipNum !== start) {
    diagnostics.push({
      level: 'info',
      code: 'HOST_BITS_NORMALIZED',
      path: 'cidr',
      message: `Normalized host address ${ipToText(ipNum)}/${prefix} to network address ${ipToText(start)}/${prefix}.`,
    });
  }

  const output: CidrOutput = {
    inputAddress: ipToText(ipNum),
    prefixLength: prefix,
    network: `${ipToText(start)}/${prefix}`,
    netmask: ipToText(maskNum),
    wildcardMask: ipToText(wildcardNum),
    firstAddress: ipToText(start),
    lastAddress: ipToText(end),
    broadcast: hasBroadcast ? ipToText(end) : null,
    broadcastNote: hasBroadcast
      ? ipToText(end)
      : 'Not used for /31 point-to-point or /32 host route',
    totalAddresses: count,
    usableHosts: hasBroadcast ? count - 2 : count,
    usableRange: `${ipToText(usableFirst)} – ${ipToText(usableLast)}`,
    addressType: classifyBlock(start, prefix),
    note,
  };

  if (options.includeBinary) {
    output.binaryNetmask = ipToBinary(maskNum);
  }

  return { ok: true, output, diagnostics };
}

// ---------------------------------------------------------------------------------------------
// Bitmask view (#139): the 32 bits of an address, split at the prefix, for the bit strip.
// ---------------------------------------------------------------------------------------------

export interface MaskBit {
  /** 0-based position from the left (most significant bit). */
  index: number;
  value: 0 | 1;
  /** True for the first `prefix` bits: the network part. */
  network: boolean;
}

export interface MaskOctet {
  index: number;
  value: number;
  bits: MaskBit[];
}

export type AddressPartKind = 'network' | 'usable' | 'broadcast' | 'host';

export interface AddressPart {
  kind: AddressPartKind;
  label: string;
  /** Addresses in this part. */
  count: number;
  first: string;
  last: string;
}

export interface BitmaskView {
  prefix: number;
  bits: MaskBit[];
  octets: MaskOctet[];
  /** How the block's addresses divide, in address order. Counts always add up to 2^(32 - prefix). */
  parts: AddressPart[];
}

/**
 * The bits of `address` (dotted IPv4) with the first `prefix` marked as network, and the block's
 * network, usable and broadcast addresses. /31 is a point-to-point pair (RFC 3021) and /32 a single
 * host, so both have no network or broadcast address of their own. Returns null for bad input.
 */
export function bitmaskView(address: string, prefix: number): BitmaskView | null {
  const parsed = parseIpv4(address);
  if (!parsed.ok || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const n = parsed.value;
  const bits: MaskBit[] = [];
  for (let i = 0; i < 32; i++) {
    bits.push({ index: i, value: (Math.floor(n / 2 ** (31 - i)) % 2) as 0 | 1, network: i < prefix });
  }
  const octets: MaskOctet[] = [0, 1, 2, 3].map((o) => ({
    index: o,
    value: Math.floor(n / 2 ** (24 - o * 8)) % 256,
    bits: bits.slice(o * 8, o * 8 + 8),
  }));
  const count = 2 ** (32 - prefix);
  const start = Math.floor(n / count) * count;
  const end = start + count - 1;
  const part = (kind: AddressPartKind, label: string, first: number, last: number): AddressPart => ({
    kind,
    label,
    count: last - first + 1,
    first: ipToText(first),
    last: ipToText(last),
  });
  const parts =
    prefix === 32
      ? [part('host', 'Host', start, end)]
      : prefix === 31
        ? [part('usable', 'Usable (point-to-point)', start, end)]
        : [part('network', 'Network', start, start), part('usable', 'Usable', start + 1, end - 1), part('broadcast', 'Broadcast', end, end)];
  return { prefix, bits, octets, parts };
}
