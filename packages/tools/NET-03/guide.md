## How to use

1. Choose a **Task**: find overlaps in a list, split a block into subnets, or aggregate a list into the fewest CIDRs.
2. Paste your CIDRs, one per line. A line can be a CIDR (`10.0.0.0/16`), a range (`10.0.0.5-10.0.0.20`) or a single address, with an optional label before or after it (`vpc-prod 10.0.0.0/16`, `staging = "10.1.0.0/16"`). IPv4 and IPv6 can be mixed. `#` starts a comment. To split, enter one block and choose how to divide it.
3. The result updates once you stop typing. **Find overlaps**, **Plan subnets** or **Aggregate CIDRs** (or Ctrl+Enter in a text box) runs at once. Invalid lines are listed with their line numbers, and nothing is computed until they are fixed.
4. Read the map. Overlap results get one strip per group of overlapping entries, drawn to scale within that group, with shared addresses hatched. A split gets one strip of the block: subnets in color, unused space dashed. Hover, or focus a strip and use the arrow keys, to read each block and highlight its table row; select an unused range, or press `Enter` on it, to copy it. Blocks too small to see are drawn 3 px wide, and the map says so.
5. Copy the result as text or JSON. Share links keep the task and settings; your CIDRs are only included if you tick **Include my input in link**.

## Worked examples

### 1. Check VPC ranges before peering
- **Input:** `10.0.0.0/16 vpc-prod`, `10.0.40.0/21 prod-private-b`, `10.1.0.0/16 vpc-staging`, `10.1.255.0-10.2.0.255 vpn-pool`
- **Result:** line 1 contains line 2, and the VPN pool partly overlaps `vpc-staging` on `10.1.255.0/24` (256 addresses). Peering `vpc-prod` with `vpc-staging` is fine; routing the VPN pool is not.

### 2. Plan subnets by host count on AWS
- **Input:** block `10.20.0.0/16`, hosts `app 4000`, `data 1000`, `cache 200`, `bastion 10`, reserved addresses **AWS**.
- **Result:** `10.20.0.0/20` (4,091 usable), `10.20.16.0/22` (1,019), `10.20.20.0/24` (251) and `10.20.21.0/28` (11). The rest of the block is listed as unused CIDRs, from `10.20.21.16/28` to `10.20.128.0/17`.

### 3. Summarize a route list
- **Input:** `10.0.0.0/25`, `10.0.0.128/25`, `10.0.1.0/24`, `192.168.1.1-192.168.1.6`
- **Result:** `10.0.0.0/23`, then `192.168.1.1/32`, `192.168.1.2/31`, `192.168.1.4/31`, `192.168.1.6/32`. The output covers exactly the input addresses: a range that does not start and end on a block boundary needs several CIDRs.

## Gotchas

- **Two CIDR blocks never partly overlap.** Either they are disjoint or one contains the other. A partial overlap needs a range that is not one CIDR, such as a DHCP or VPN pool written as `first-last`.
- **Host bits:** `10.0.0.1/24` is read as `10.0.0.0/24` with a warning. Tick **Reject host bits** to treat it as an error, which catches typos in route tables and Terraform.
- **Adjacent is not overlapping.** `10.0.0.0/25` and `10.0.0.128/25` touch but share no address; aggregation merges them into `10.0.0.0/24`.
- **Split into N:** if N is not a power of two, each subnet is the next size down (3 subnets of a /16 are /18s) and the leftover quarter is shown as unused.
- **Cloud reservations:** AWS and Azure reserve the first four and the last address of every IPv4 subnet, and Google Cloud reserves four in a primary range. With a provider selected, small host counts round up to its smallest subnet (/28 on AWS, /29 on Azure and Google Cloud), and sizes it doesn't allow are flagged.
- **IPv6:** output is canonical (RFC 5952): lower case, no leading zeros, `::` for the longest run of zero groups. Host plans use /64 subnets, because SLAAC needs a 64-bit interface ID. Zone IDs such as `fe80::1%eth0` are refused.

## FAQ

**Does this tool send my IP ranges anywhere?**
No. Parsing and all maths run in your browser, with BigInt arithmetic and no lookups. You can check in DevTools → Network, or use **Make available offline** and disconnect.

**Why are IPv4 and IPv6 entries never compared?**
They are different address spaces. An IPv4-mapped address such as `::ffff:10.0.0.1` is an IPv6 address and is only compared with other IPv6 entries.

**How are host counts placed?**
Largest first, from the start of the block. Each subnet gets the smallest power-of-two block whose usable hosts reach the count, so every subnet stays aligned and the unused space comes out as few CIDRs as possible. The plan doesn't leave growth room between subnets: add it to your counts, or split by prefix instead.

**What counts as usable?**
With no provider selected, an IPv4 subnet loses its network and broadcast addresses, except /31 (2 usable, RFC 3021) and /32 (1). IPv6 counts every address. With a provider selected, its reserved addresses are deducted instead.

## Related tools

Open the [IPv4 CIDR Calculator](/tools/ipv4-cidr-calculator/) for the mask, wildcard and host range of one block, and the [IPv4 Address Classifier](/tools/ipv4-address-classifier/) to see whether an address is private, CGNAT or reserved.

## Sources

- [AWS VPC subnet sizing](https://docs.aws.amazon.com/vpc/latest/userguide/subnet-sizing.html)
- [Azure Virtual Network FAQ](https://learn.microsoft.com/en-us/azure/virtual-network/virtual-networks-faq)
- [Google Cloud subnets](https://cloud.google.com/vpc/docs/subnets)
- [RFC 5952: IPv6 text representation](https://www.rfc-editor.org/rfc/rfc5952) and [RFC 3021: /31 point-to-point links](https://www.rfc-editor.org/rfc/rfc3021)
