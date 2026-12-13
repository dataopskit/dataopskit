## How to use

1. Enter an IPv4 address and prefix length in CIDR notation (for example `10.42.5.17/24`), or click **Try a sample**.
2. Optionally toggle **Show binary netmask** to inspect the 32-bit mask boundary.
3. The result updates once you stop typing; **Calculate locally** (or `Enter`) runs at once. The result leads with **Network**, **Usable hosts** (with the **Usable range** under the count) and **Full block range**, which also includes the network and broadcast addresses; the netmask, wildcard mask and broadcast address follow.
4. Read **Address type**: **Public**, a special-purpose range such as **Private-Use (RFC 1918)**, or **Mixed** when the block covers both, with the special-purpose ranges inside it listed.
5. Read **Address bits**: the network bits are filled, the host bits are not. Select a bit (or move with the arrow keys and press `Enter`) to end the prefix there and recalculate. The strip under it shows how many addresses are network, usable and broadcast.
6. Copy the JSON summary or share the tool link (inputs are excluded from shared links by default). Opening a shared link fills the form; select **Calculate locally** to run it.

## Worked examples

### 1. Normalizing a host IP inside a `/24` subnet
- **Input:** `10.42.5.17/24`
- **Network:** `10.42.5.0/24` (the host bits `.17` are masked to `.0`, and a note beside the network says so)
- **Netmask / Wildcard:** `255.255.255.0` / `0.0.0.255`
- **Usable range:** `10.42.5.1 – 10.42.5.254` (`254` conventional usable hosts out of `256` total addresses)
- **Full block range:** `10.42.5.0 – 10.42.5.255` (all `256` addresses, network and broadcast included)

### 2. Point-to-point router link (`/31`, RFC 3021)
- **Input:** `192.168.10.2/31`
- **Total / Usable hosts:** `2` / `2` (`192.168.10.2 – 192.168.10.3`)
- **Broadcast:** Not used for `/31` point-to-point links.

### 3. A block that is partly private (`10.0.0.0/7`)
- **Input:** `10.0.0.0/7`
- **Address type:** **Mixed**: `16,777,216` public addresses (`11.0.0.0 – 11.255.255.255`), and `10.0.0.0/8` Private-Use.

### 4. Single host route (`/32`)
- **Input:** `203.0.113.42/32`
- **Netmask:** `255.255.255.255`
- **Total / Usable hosts:** `1` / `1` (`203.0.113.42 – 203.0.113.42`) — used for firewall allowlists, bastion rules, and loopback interfaces.

## Common gotchas

- **Cloud VPC reservations are higher than RFC defaults:** AWS, Azure, and GCP reserve additional addresses inside every subnet (for example, AWS reserves 5 IPs per subnet: `.0`, `.1`, `.2`, `.3`, and `.255`, leaving 251 usable IPs in a `/24` instead of 254). Subtract your provider's reservations when sizing subnets.
- **Leading zeros are rejected:** Values like `010.0.0.1/24` are rejected because some legacy parsers interpret leading zeros as octal (`010` = `8`).
- **Private addresses in an allow list:** private-use (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) and CGNAT (`100.64.0.0/10`) addresses aren't routed on the public internet ([RFC 1918 §3](https://www.rfc-editor.org/rfc/rfc1918#section-3), [RFC 6598](https://www.rfc-editor.org/rfc/rfc6598)). A service reached over the internet, such as a Snowflake account, sees the public address your network's traffic leaves from, so allowing the `10.x` address your laptop shows doesn't let you in. Snowflake accepts any valid IPv4 address or range in a `TYPE = IPV4` network rule; private ranges matter there for traffic over private connectivity, such as AWS PrivateLink ([Snowflake network rules](https://docs.snowflake.com/en/user-guide/network-rules)). Its docs also note that `0.0.0.0/0` covers every public and private IPv4 range ([network policies](https://docs.snowflake.com/en/user-guide/network-policies)).
- **Host bits in CIDR blocks:** Passing a host IP such as `192.168.1.130/25` is accepted and normalized to the enclosing network (`192.168.1.128/25`), which is handy when checking which subnet a pod or EC2 private IP belongs to.

## FAQ

**Does this tool send my IP addresses anywhere?**
No. All calculations run in pure TypeScript inside your browser. You can verify this in DevTools → Network or by using **Make available offline** and disconnecting from the internet.

**Why does `/31` show 2 usable hosts instead of 0?**
Per RFC 3021, `/31` subnets are standard for point-to-point router and transit links where neither a network address nor a directed broadcast address is needed.

**What about IPv6 or checking overlapping VPC CIDRs?**
This calculator handles one IPv4 CIDR block at a time. To check IPv4 and IPv6 lists for overlaps, or to split a block into subnets, use the [CIDR Overlap and Subnet Planner](/tools/cidr-overlap-subnet-planner/).
