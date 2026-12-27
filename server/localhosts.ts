// The person's own machine and networks, as the server browser sees them: loopback, the private IPv4 ranges,
// 100.64.0.0/10 (CGNAT, the Dreamshift network), localhost and every name under .localhost (RFC 6761), and .local (mDNS).
// Such a host never takes an exit. The local proxy asks isLocalHost (browserproxy.ts); a PAC script (browsernet.ts
// routedPac) gets the same rule as text from localPacFunction, both made from the lists below, so a range added here
// counts in both. nearHost (providers.ts) and ownHost (siteblock.ts) build on isLocalHost and add their own extras.
// Pure and without imports from server/: it runs in the browser host too (browserproxy.ts).

/** The local IPv4 ranges: [first address, prefix length]. */
const LOCAL_V4: ReadonlyArray<readonly [string, number]> = [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
];
/** Names that are local themselves, and the endings under which every name is. */
const LOCAL_NAMES = ['localhost', '::1'];
const LOCAL_ENDINGS = ['.localhost', '.local'];

/** One part of a dotted IPv4 address as the URL parser and net.isIPv4 write it: 0 to 255, no leading zero. */
const OCTET = /^(0|[1-9]\d{0,2})$/;

/** a.b.c.d as a number, or null when it is no IPv4 address. */
function v4Number(h: string): number | null {
  const p = h.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const x of p) {
    if (!OCTET.test(x) || Number(x) > 255) return null;
    n = n * 256 + Number(x);
  }
  return n;
}

/** Each range as [the address's number divided by 2^(32 - length), length]: an address is in it when its own number
 *  divided the same way (rounded down) is the first. */
const RANGES = LOCAL_V4.map(([a, len]) => [Math.floor(v4Number(a)! / 2 ** (32 - len)), len] as const);

/** Whether a host (as in a URL, IPv6 in brackets or not, any case) is the person's own machine or network. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (LOCAL_NAMES.includes(h) || LOCAL_ENDINGS.some((e) => h.endsWith(e))) return true;
  const n = v4Number(h);
  return n !== null && RANGES.some(([first, len]) => Math.floor(n / 2 ** (32 - len)) === first);
}

/** isLocalHost as a function `isLocal(host)` of a PAC script (plain ES5, the names and ranges written in). */
export function localPacFunction(): string {
  return [
    'function isLocal(host) {',
    '  var h = host.toLowerCase().replace(/^\\[|\\]$/g, "");',
    `  var names = ${JSON.stringify(LOCAL_NAMES)}, endings = ${JSON.stringify(LOCAL_ENDINGS)}, ranges = ${JSON.stringify(RANGES)};`,
    '  var i;',
    '  for (i = 0; i < names.length; i++) if (h === names[i]) return true;',
    '  for (i = 0; i < endings.length; i++) if (dnsDomainIs(h, endings[i])) return true;',
    '  var p = h.split(".");',
    '  if (p.length !== 4) return false;',
    '  var n = 0;',
    `  for (i = 0; i < 4; i++) { if (!/${OCTET.source}/.test(p[i]) || +p[i] > 255) return false; n = n * 256 + +p[i]; }`,
    '  for (i = 0; i < ranges.length; i++) if (Math.floor(n / Math.pow(2, 32 - ranges[i][1])) === ranges[i][0]) return true;',
    '  return false;',
    '}',
  ].join('\n');
}
