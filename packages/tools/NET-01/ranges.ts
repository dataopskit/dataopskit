import registry from './registry.json';

/**
 * Special-purpose IPv4 ranges (#161): the embedded IANA IPv4 Special-Purpose Address Registry
 * snapshot plus multicast (RFC 5771). Shared with the IPv4 Address Classifier (NET-02), which
 * imports it from here because NET-02 already depends on this package.
 */
export { registry };

export interface SpecialRange {
  cidr: string;
  name: string;
  category: string;
  rfc: number[];
  globallyReachable: boolean | null;
  /** First address as an unsigned 32-bit number. */
  start: number;
  /** Number of addresses. */
  size: number;
  prefixLength: number;
}

function addressNumber(text: string): number {
  const parts = text.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    throw new Error('Invalid embedded IPv4 registry.');
  }
  return parts.reduce((acc, octet) => acc * 256 + octet, 0);
}

/** Most specific first, so the first range that holds an address is its longest-prefix match. */
export const SPECIAL_RANGES: readonly SpecialRange[] = [
  ...registry.entries,
  { cidr: '224.0.0.0/4', name: 'Multicast', category: 'multicast', rfc: [5771], globallyReachable: null },
]
  .map((entry) => {
    const [address, prefix] = entry.cidr.split('/');
    const prefixLength = Number(prefix);
    return { ...entry, start: addressNumber(address!), size: 2 ** (32 - prefixLength), prefixLength };
  })
  .sort((a, b) => b.prefixLength - a.prefixLength);

export interface ContainedRange {
  cidr: string;
  name: string;
  category: string;
  addresses: number;
}

export interface AddressType {
  /** special: the whole block is inside one special-purpose range. public: it touches none. mixed: both. */
  kind: 'special' | 'public' | 'mixed';
  /** The registry category of the enclosing range, or "public" / "mixed". */
  category: string;
  /** For example "Private-Use", "Public" or "Mixed". */
  name: string;
  /** The most specific special-purpose range that holds the whole block. */
  matchedCidr: string | null;
  rfc: number[];
  /** Special-purpose ranges inside the block, outermost only, in address order. */
  contains: ContainedRange[];
  /** Addresses outside every special-purpose and multicast range. */
  publicAddresses: number;
}

/**
 * Classifies the CIDR block that starts at `start` (already on its network boundary) with
 * `prefix`. Both the block and every registry range are CIDR blocks, so a range either holds the
 * whole block, lies wholly inside it, or doesn't touch it: there are no partial overlaps.
 */
export function classifyBlock(start: number, prefix: number): AddressType {
  const size = 2 ** (32 - prefix);
  const end = start + size;
  const holder = SPECIAL_RANGES.find((r) => r.prefixLength <= prefix && r.start <= start && end <= r.start + r.size);
  const inside = SPECIAL_RANGES.filter((r) => r.prefixLength > prefix && r.start >= start && r.start < end);
  // Keep only the outermost ranges inside the block: 192.0.0.0/24 already covers 192.0.0.0/29.
  const outermost = inside
    .filter((r) => !inside.some((o) => o !== r && o.prefixLength < r.prefixLength && o.start <= r.start && r.start < o.start + o.size))
    .sort((a, b) => a.start - b.start);
  const contains = outermost.map((r) => ({ cidr: r.cidr, name: r.name, category: r.category, addresses: r.size }));
  if (holder) {
    return {
      kind: 'special',
      category: holder.category,
      name: holder.name,
      matchedCidr: holder.cidr,
      rfc: holder.rfc,
      contains,
      publicAddresses: 0,
    };
  }
  const special = outermost.reduce((sum, r) => sum + r.size, 0);
  return {
    kind: contains.length ? 'mixed' : 'public',
    category: contains.length ? 'mixed' : 'public',
    name: contains.length ? 'Mixed' : 'Public',
    matchedCidr: null,
    rfc: [],
    contains,
    publicAddresses: size - special,
  };
}
