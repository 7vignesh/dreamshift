// Addresses that are this machine or a network behind it (loopback, private, CGNAT/the Dreamshift network, link-local, multicast):
// a request the service makes for a person must not reach them (email.ts's mail servers, a custom speech address).
import net from 'node:net';

type Range = readonly [string, number];

// The internal ranges: this machine and the networks behind it.
const V4: ReadonlyArray<Range> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
];
const V6: ReadonlyArray<Range> = [
  ['::', 96], // the unspecified address, ::1 and the deprecated IPv4-compatible ::a.b.c.d (::7f00:1)
  ['64:ff9b:1::', 48], // NAT64 for a local network (RFC 8215)
  ['2001::', 32], // Teredo: an IPv4 address tunnelled inside
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10], // site-local, deprecated
  ['ff00::', 8],
];

/**
 * A check for the internal ranges plus `extra` ones (connectoricons.ts adds the documentation ranges). Node's
 * BlockList reads every spelling of an address (0:0:0:0:0:0:0:1 is ::1) and checks an IPv4-mapped one (::ffff:7f00:1,
 * ::ffff:127.0.0.1) against the IPv4 ranges. IPv6 prefixes with an IPv4 address inside, which a gateway or the system
 * may reach as that IPv4 address, get every IPv4 range too: the IPv4-translated ::ffff:0:a.b.c.d (RFC 6145), the
 * well-known NAT64 prefix 64:ff9b::a.b.c.d (RFC 6052) and 6to4 2002:aabb:ccdd:: (RFC 3056).
 */
export function addressCheck(extra: { v4?: ReadonlyArray<Range>; v6?: ReadonlyArray<Range> } = {}): (ip: string) => boolean {
  const list = new net.BlockList();
  const v4 = [...V4, ...(extra.v4 ?? [])];
  for (const [a, n] of v4) list.addSubnet(a, n, 'ipv4');
  for (const [a, n] of [...V6, ...(extra.v6 ?? [])]) list.addSubnet(a, n, 'ipv6');
  const hex = (n: number) => n.toString(16);
  for (const [a, n] of v4) {
    const [b0, b1, b2, b3] = a.split('.').map(Number);
    const hi = hex((b0 << 8) | b1);
    const lo = hex((b2 << 8) | b3);
    list.addSubnet(`::ffff:0:${hi}:${lo}`, 96 + n, 'ipv6');
    list.addSubnet(`64:ff9b::${hi}:${lo}`, 96 + n, 'ipv6');
    list.addSubnet(`2002:${hi}:${lo}::`, 16 + n, 'ipv6');
  }
  return (ip) => (net.isIPv4(ip) ? list.check(ip, 'ipv4') : net.isIPv6(ip) && list.check(ip, 'ipv6'));
}

export const internalAddress = addressCheck();
