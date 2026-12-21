## How to classify an IPv4 address

1. Enter one dotted-quad IPv4 address, such as `100.64.1.20`, or choose **Try a sample**.
2. The result updates once you stop typing; **Classify IPv4** (or `Enter`) runs at once. Read the purpose and the most specific matching CIDR block.
3. Inspect the global forwarding flag, its basis, and the RFC references. These are classification rules, not a connectivity test.
4. Copy JSON if useful. Clear removes this tool's input and result. Share links exclude the address unless explicitly enabled.

## Worked examples

- `100.64.1.20` matches `100.64.0.0/10`, shared address space used for CGNAT, not one of the RFC 1918 private-use blocks.
- `192.0.0.9` matches its specific `/32` protocol-anycast assignment. Its IANA global flag is true even though the encompassing `192.0.0.0/24` row is false. Longest-prefix matching handles the exception.
- `255.255.255.255` matches the limited-broadcast `/32`, rather than the encompassing reserved `240.0.0.0/4`.

These examples and the embedded entries come from the [IANA IPv4 Special-Purpose Address Registry](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml), whose last-updated date is 2025-10-09, checked 2026-12-04. The snapshot includes all 26 CIDR blocks in that registry, splitting the two NAT64 discovery addresses into separate entries. Its source CSV URL and SHA-256 are recorded in `registry.json`.

## Range families and gotchas

The lookup distinguishes private-use, shared, loopback, link-local, documentation, benchmarking, protocol assignments, this-network/this-host, reserved, broadcast and special anycast assignments. It supplements the special-purpose table with multicast `224.0.0.0/4` from [RFC 5771](https://www.rfc-editor.org/rfc/rfc5771). Multicast has group-dependent scope; the tool does not enumerate its more specific group assignments.

`0.0.0.0/8` is “this network”; the more specific `0.0.0.0/32` is “this host on this network.” The deprecated `192.88.99.0/24` row has blank global flags in IANA, so this tool returns **Unspecified**, not a guessed boolean. Its `192.88.99.2/32` exception remains separate.

`169.254.169.254` is link-local and is used by metadata services such as [AWS EC2 IMDS](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instancedata-data-retrieval.html). Seeing the address does not identify your cloud provider, and this tool never contacts it.

“Public unicast candidate” means outside the snapshot and multicast block. It does not prove allocation, ownership, a working BGP route, reachability or safety. Its global flag uses the ordinary-unicast assumption, explicitly identified in the output. For special-purpose entries the flag follows IANA; deprecated entries and multicast return `null` when a single flag is unspecified. IANA itself cautions that its entries do not guarantee routability in any particular network.

## Limits and privacy

One strict IPv4 address, up to 1 KiB of UTF-8 text. Leading zeros (`010.0.0.1`), leading/trailing whitespace, CIDR prefixes, port suffixes, host names and IPv6 are refused. Use decimal octets from 0 through 255.

This is a fixed-size local table lookup. There is no DNS, geolocation, blacklist lookup, public-IP discovery or live probe. The registry is embedded and may need future updates; it is never downloaded by the tool at runtime. If you choose a paste suggestion that opens this tool, the browser stores the text in this tab until the tool reads it. The tool discards transfers older than 60 seconds. Opt-in sharing puts the address in a URL fragment visible to anyone with the link; opening the link fills the form without running it.

## FAQ

**Is a non-RFC1918 address necessarily public?**
No. CGNAT, loopback, documentation, multicast and other special purposes are distinct from private-use space.

**Does “globally reachable: true” mean I can connect to the address?**
No. It describes registry forwarding eligibility or the stated default-unicast assumption. Routes, allocation, firewalls and host state are not tested.

**Can I use this offline?**
Select **Make available offline**, wait for **Ready**, then disconnect. The embedded table and conversion logic work locally.

## Related tools

Open the [IPv4 CIDR Calculator](/tools/ipv4-cidr-calculator/) for network and broadcast addresses, subnet masks and host ranges.
