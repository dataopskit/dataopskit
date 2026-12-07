"""Golden fixtures for NET-03, computed with Python's ipaddress module as an independent oracle.

Run from this folder: python3 -I golden.py > golden.json
Seeded, so the output only changes if this script or Python's ipaddress behavior changes.
"""
import ipaddress
import json
import random
import sys

rng = random.Random(20261205)


def rand_net(version):
    bits = 32 if version == 4 else 128
    # Bias toward a shared base so overlaps happen.
    base = int(ipaddress.ip_address('10.0.0.0' if version == 4 else '2001:db8::'))
    span = 20 if version == 4 else 72
    addr = base + rng.getrandbits(span)
    prefix = rng.randint(bits - span, bits)
    return ipaddress.ip_network((addr, prefix), strict=False)


# 1. Canonical IPv6 text (RFC 5952): compressed forms of varied group patterns.
ipv6_inputs = [
    '2001:0DB8:0000:0000:0000:0000:0000:0001', '2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1',
    '0:0:0:0:0:0:0:0', '0:0:0:0:0:0:0:1', '1:0:0:0:0:0:0:0', '2001:db8:0:1:1:1:1:1',
    'fe80:0:0:0:0:0:0:1', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db8:0:0:1:0:0:0',
    '0:0:1:0:0:0:1:0', '::ffff:192.0.2.1', '::192.0.2.1', '64:ff9b::192.0.2.33',
    '2001:DB8:AAAA:BBBB:CCCC:DDDD:EEEE:FFFF', '1::', '::1:2:3:4:5:6:7', '1:2:3:4:5:6:7::',
]
for _ in range(40):
    groups = [rng.choice([0, 0, 0, rng.getrandbits(16), rng.getrandbits(4)]) for _ in range(8)]
    ipv6_inputs.append(':'.join(f'{g:x}' for g in groups))
ipv6 = [{'input': s, 'canonical': str(ipaddress.IPv6Address(s))} for s in ipv6_inputs]

# 2. Range to CIDRs, including non-aligned ranges and the full space.
ranges = []
for version, bits in ((4, 32), (6, 128)):
    fixed = [(0, 2**bits - 1), (1, 2**bits - 2), (0, 0), (2**bits - 1, 2**bits - 1)]
    for _ in range(40):
        a = rng.getrandbits(bits if rng.random() < 0.3 else 24)
        b = a + rng.getrandbits(rng.randint(0, 20))
        fixed.append((a, min(b, 2**bits - 1)))
    for a, b in fixed:
        first, last = ipaddress.ip_address(a) if version == 4 else ipaddress.IPv6Address(a), \
            ipaddress.ip_address(b) if version == 4 else ipaddress.IPv6Address(b)
        ranges.append({
            'family': version,
            'first': str(first),
            'last': str(last),
            'cidrs': [str(n) for n in ipaddress.summarize_address_range(first, last)],
        })

# 3. Aggregation (collapse) and overlap of random CIDR lists, mixed IPv4 and IPv6.
lists = []
for _ in range(30):
    nets = [rand_net(rng.choice((4, 4, 6))) for _ in range(rng.randint(1, 25))]
    v4 = [n for n in nets if n.version == 4]
    v6 = [n for n in nets if n.version == 6]
    pairs = []
    for i in range(len(nets)):
        for j in range(i + 1, len(nets)):
            a, b = nets[i], nets[j]
            if a.version != b.version or not a.overlaps(b):
                continue
            relation = 'duplicate' if a == b else 'a-contains-b' if b.subnet_of(a) else 'b-contains-a'
            pairs.append({'a': i + 1, 'b': j + 1, 'relation': relation})
    lists.append({
        'lines': [str(n) for n in nets],
        'ipv4': [str(n) for n in ipaddress.collapse_addresses(v4)],
        'ipv6': [str(n) for n in ipaddress.collapse_addresses(v6)],
        'pairs': pairs,
    })

json.dump({'python': sys.version.split()[0], 'ipv6': ipv6, 'ranges': ranges, 'lists': lists}, sys.stdout, indent=1)
print()
