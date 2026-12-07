# NET-03 spec: CIDR overlap and VPC subnet planner

Issue #110.

## Modes

| Mode | Input | Output |
|---|---|---|
| Overlap | A list: one CIDR, range (`first-last`) or address per line, optional label | Every overlapping pair (duplicate, containment or partial), with the shared range and its size |
| Split | One block, and N, a target prefix, or host counts | Subnets (aligned, largest first for host counts), usable hosts, and the unused space as the fewest CIDRs |
| Aggregate | A list, as for overlap | The fewest CIDRs that cover exactly the input addresses, per IP version |

## Rules

- Maths is BigInt on 32-bit (IPv4) and 128-bit (IPv6) integers. No floating point.
- IPv4 parsing reuses NET-01's `parseIpv4` (four decimal octets, no leading zeros).
- IPv6 parsing follows RFC 4291 §2.2: `::` once, 1 to 4 hex digits per group, an embedded dotted IPv4 address only as the last 32 bits. Zone IDs (`%eth0`) and brackets are refused with a message.
- IPv6 output follows RFC 5952 §4, and IPv4-mapped addresses use the mixed notation of §5 (`::ffff:192.0.2.1`). Python's `ipaddress` module is the test oracle (`fixtures/golden.py`).
- Host bits set (`10.0.0.1/24`) are cleared with a warning, or refused when "Reject host bits" is on.
- IPv4 and IPv6 entries are never compared with each other.
- Any invalid line fails the run and every invalid line is reported with its number (first 50, then a count).
- Limits: 2,000 lines and 100,000 characters per list, 256 characters per line, 256 host lines, N ≤ 1,024. The first 1,000 pairs and 1,024 subnets are listed; the totals are always exact.

## Usable hosts

| Model | IPv4 | IPv6 |
|---|---|---|
| None | Size − 2; /31 = 2 (RFC 3021); /32 = 1 | Size |
| AWS | Size − 5; subnets /16 to /28 | Size − 5; subnets /44 to /64 in steps of 4 |
| Azure | Size − 5; smallest subnet /29 | Size (reservations not modeled); subnets exactly /64 |
| Google Cloud | Size − 4 (primary ranges); /4 to /29 | Size (reservations not modeled); subnets /64 |

Host plans pick, for each count, the longest prefix whose usable hosts reach it, capped at the provider's smallest subnet, and at /64 for IPv6. Sizes outside a provider's range produce a warning, not an error.

## Sources (checked 2026-12-05)

- **AWS**, [Subnet CIDR blocks](https://docs.aws.amazon.com/vpc/latest/userguide/subnet-sizing.html): "The first four IP addresses and the last IP address in each subnet CIDR block are not available for your use", the same for IPv6 subnets. IPv4 subnets are between /28 and /16. IPv6 subnet netmasks are "between /44 and /64 in increments of /4".
- **Azure**, [Virtual Network FAQ](https://learn.microsoft.com/en-us/azure/virtual-network/virtual-networks-faq): Azure reserves the first four addresses and the last address in each subnet. The smallest IPv4 subnet is /29 and the largest /2. IPv6 subnets must be exactly /64.
- **Google Cloud**, [Subnets](https://cloud.google.com/vpc/docs/subnets): Google Cloud uses the first two and last two addresses of each primary IPv4 range. The minimum range is eight addresses (/29), and the shortest mask is /4. Secondary ranges reserve no addresses. IPv6 subnet ranges are /64.

## Unverified or not modeled

- Whether Azure and Google Cloud reserve addresses inside IPv6 subnets: the pages above don't say for Azure; Google Cloud reserves the first and last /96 of an internal /64 for system use, which this tool does not deduct.
- Google Cloud's recommended maximum of /8 per subnet is not flagged; only the /4 hard limit is.
- Azure's largest IPv4 subnet (/2) is quoted from the FAQ and not enforced.
- Secondary ranges (Google Cloud), quotas, AWS Local Zones and other provider-specific rules are not checked.
