// Remote images of mail in the Inbox load through Dreamshift, like Gmail's image proxy (docs/inbox.md, "Reading mail"):
// the sender never sees the person's address, browser or cookies; the fetches come from this server. The browser
// caches each proxied image, but the mail's CSS can still ask for a different image on hover, on opening the quoted
// text or at another width, so a sender can learn when the mail was opened and roughly what was done with it, as
// with Gmail's proxy. Tracking pixels are dropped before that (web/MailBody.tsx).
//
// Only addresses found in a mail the person opened are fetched: the mail route signs each one for that person
// (`imageLinks`), and `/mailimg/<sig>/<address>` serves only a valid signature (an open proxy on the person's
// Dreamshift address would let any website make this server fetch for it). The fetch reaches only public internet
// addresses (never this server, its network or the Dreamshift network, also not through a redirect or a DNS answer), takes
// only raster images (no SVG: it could run script when opened on its own) up to MAX_BYTES, and sends no cookie and
// no referrer. At most MAX_ACTIVE fetches run at once (PER_PERSON per person), each ends after DEADLINE in all and
// when the browser goes away, so a mail full of slow images cannot hold the server's sockets or memory.
import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { internalAddress } from './netaddr.ts';

export const MAIL_IMG = '/mailimg/';
export const MAX_BYTES = 8 * 1024 * 1024;
const MAX_LINKS = 300;
const MAX_REDIRECTS = 4;
const DEADLINE = 15_000;
const MAX_ACTIVE = 16;
const PER_PERSON = 6;
const PORTS = new Set(['', '80', '443', '8080', '8443']);
const TYPES = /^image\/(png|jpe?g|pjpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/;

// A new key per start: links of an older start simply load no more (the thread view reads the mail again).
const KEY = crypto.randomBytes(32);
const sig = (person: string | null, address: string) => crypto.createHmac('sha256', KEY).update(`${person ?? ''}\n${address}`).digest('base64url').slice(0, 27);

/** The proxied address of one image for this person. */
export function imagePath(person: string | null, address: string): string {
  return `${MAIL_IMG}${sig(person, address)}/${Buffer.from(address, 'utf8').toString('base64url')}`;
}

/** The address a path stands for, when its signature is this person's; else null. */
export function checkPath(person: string | null, path: string): string | null {
  const m = /^\/mailimg\/([\w-]{27})\/([\w-]+)$/.exec(path);
  if (!m) return null;
  let address: string;
  try {
    address = Buffer.from(m[2], 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const want = Buffer.from(sig(person, address));
  const got = Buffer.from(m[1]);
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? address : null;
}

// Every special-purpose range (IANA registries) and this machine's own addresses: never a place to fetch from.
// Two lists: a BlockList checks an IPv4 address against IPv6 rules too (as ::ffff:a.b.c.d, inside ::/8).
const RESERVED = new net.BlockList();
const RESERVED6 = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) RESERVED.addSubnet(a, n, 'ipv4'); // private-scan: allow IANA special-purpose ranges, not hosts
for (const [a, n] of [['::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) RESERVED6.addSubnet(a, n, 'ipv6');
let own = { at: 0, set: new Set<string>() };
/** This machine's own addresses (also public ones: a connection to them stays on this machine, past the firewall). */
function ownAddresses(): Set<string> {
  if (Date.now() - own.at > 60_000) {
    const set = new Set<string>();
    for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) set.add(i.address.toLowerCase().replace(/%.*$/, ''));
    own = { at: Date.now(), set };
  }
  return own.set;
}

/** Whether an address must not be fetched: a special-purpose range (also inside an IPv4-mapped IPv6 address) or this
 *  machine's own. */
export function blocked(ip: string): boolean {
  const x = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (internalAddress(x) || ownAddresses().has(x)) return true;
  if (net.isIPv4(x)) return RESERVED.check(x, 'ipv4');
  if (!net.isIPv6(x)) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (mapped) return true;
  return RESERVED6.check(x, 'ipv6');
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', '#38': '&', '#x26': '&', '#39': "'", '#34': '"' };
const unentity = (s: string) => s.replace(/&(amp|quot|apos|lt|gt|#38|#x26|#39|#34);/gi, (_, e: string) => ENTITIES[e.toLowerCase()] ?? _);

/** URLs from an HTML `srcset` value, keeping commas inside CDN paths (e.g. `w_400,q_80/hero.jpg 400w`). */
function srcsetUrls(value: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i])) i++;
    if (i >= value.length) break;
    const start = i;
    while (i < value.length && !/\s/.test(value[i])) i++;
    const token = value.slice(start, i);
    const url = token.replace(/,+$/, '');
    if (url) out.push(url);
    if (url !== token) continue;
    while (i < value.length && value[i] !== ',') i++;
    if (i < value.length) i++;
  }
  return out;
}

/** Every http(s) image address in a mail's HTML (src, srcset, background, CSS url()), as the page's DOM reads it
 *  (entities decoded), each with its signed path; one without a scheme (`//cdn…`) is https. Pure but for the key; tested. */
export function imageLinks(person: string | null, html: string): Record<string, string> {
  const found = new Set<string>();
  const add = (raw: string) => {
    const a = unentity(raw.trim());
    if (/^(https?:)?\/\//i.test(a) && a.length <= 4000) found.add(a);
  };
  html = html.replace(/<!--[\s\S]*?-->/g, ''); // never what a comment holds
  for (const m of html.matchAll(/\b(?:src|background|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) add(m[1] ?? m[2] ?? m[3] ?? '');
  for (const m of html.matchAll(/\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) for (const u of srcsetUrls(m[1] ?? m[2] ?? '')) add(u);
  for (const m of html.matchAll(/url\(\s*(?:&quot;|&#34;|&apos;|&#39;|["'])?\s*((?:https?:)?\/\/[^)"'\s]+?)\s*(?:&quot;|&#34;|&apos;|&#39;|["'])?\s*\)/gi)) add(m[1]);
  const out: Record<string, string> = {};
  for (const a of [...found].slice(0, MAX_LINKS)) out[a] = imagePath(person, a.startsWith('//') ? `https:${a}` : a);
  return out;
}

/** Whether an address may be fetched: http(s), a usual port, no user info, and a host that is not an internal address. */
export function fetchable(address: string): URL | null {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || !PORTS.has(u.port)) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && blocked(host)) return null;
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) return null;
  return u;
}

/** DNS for the fetch itself: every answer is checked, and the connection goes to a checked address (no rebinding). */
export const safeLookup: net.LookupFunction = (host, opts, cb) => {
  dns.lookup(host, { all: true }, (err, all) => {
    if (err) return (cb as (e: Error) => void)(err);
    if (!all.length || all.some((a) => blocked(a.address))) return (cb as (e: Error) => void)(Object.assign(new Error('internal address'), { code: 'EINTERNAL' }));
    if ((opts as dns.LookupOptions).all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, all);
    cb(null, all[0].address, all[0].family);
  });
};

type Got = { status: number; type: string; body: Buffer } | { status: number; error: string };

// Fresh agents, never the global one: with NODE_USE_ENV_PROXY the global agent would go through a proxy, and the
// checked DNS answer would then be the proxy's, not the image host's.
const AGENTS = { http: new http.Agent({ keepAlive: false }), https: new https.Agent({ keepAlive: false }) };

/** Fetches one image (redirects checked again each), at most MAX_BYTES, all within DEADLINE (or until `signal`). */
export async function fetchImage(address: string, signal: AbortSignal = AbortSignal.timeout(DEADLINE), hops = 0): Promise<Got> {
  const u = fetchable(address);
  if (!u) return { status: 403, error: 'not a public address' };
  if (signal.aborted) return { status: 504, error: 'too slow' };
  return new Promise<Got>((resolve) => {
    const mod = u.protocol === 'https:' ? https : http;
    let done = false;
    const end = (g: Got) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', stop);
      resolve(g);
    };
    const req = mod.get(
      u,
      {
        agent: u.protocol === 'https:' ? AGENTS.https : AGENTS.http,
        lookup: safeLookup,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; TaskdeskImageProxy/1.0)', accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8', 'accept-encoding': 'identity' },
      },
      (r: IncomingMessage) => {
        const code = r.statusCode ?? 0;
        if (code >= 300 && code < 400 && r.headers.location) {
          r.destroy();
          if (hops >= MAX_REDIRECTS) return end({ status: 502, error: 'too many redirects' });
          let next: string;
          try {
            next = new URL(r.headers.location, u).toString();
          } catch {
            return end({ status: 502, error: 'bad redirect' });
          }
          return void fetchImage(next, signal, hops + 1).then(end);
        }
        const type = String(r.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (code !== 200 || !TYPES.test(type)) {
          r.destroy();
          return end({ status: code === 200 ? 415 : 502, error: `not an image (${code} ${type || 'no type'})` });
        }
        if (Number(r.headers['content-length'] ?? 0) > MAX_BYTES) {
          r.destroy();
          return end({ status: 413, error: 'too big' });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        r.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) {
            chunks.length = 0;
            r.destroy();
            end({ status: 413, error: 'too big' });
          } else chunks.push(c);
        });
        r.on('end', () => end({ status: 200, type, body: Buffer.concat(chunks) }));
        r.on('error', () => end({ status: 502, error: 'read failed' }));
        // Closed without an end (the host hung up, or our abort): nothing is kept.
        r.on('close', () => (chunks.length = 0, end({ status: signal.aborted ? 504 : 502, error: 'closed' })));
      },
    );
    const stop = () => (req.destroy(new Error('aborted')), end({ status: 504, error: 'too slow' }));
    signal.addEventListener('abort', stop, { once: true });
    req.on('error', (e: Error & { code?: string }) => end({ status: e.code === 'EINTERNAL' ? 403 : signal.aborted ? 504 : 502, error: e.code === 'EINTERNAL' ? 'not a public address' : 'fetch failed' }));
  });
}

// How many fetches run, in all and per person; the rest wait their turn (or give up when the browser goes away).
let active = 0;
const perPerson = new Map<string, number>();
const waiting: (() => void)[] = [];
async function slot(person: string, gone: AbortSignal): Promise<(() => void) | null> {
  while (active >= MAX_ACTIVE || (perPerson.get(person) ?? 0) >= PER_PERSON) {
    if (gone.aborted) return null;
    await new Promise<void>((r) => {
      waiting.push(r);
      gone.addEventListener('abort', () => r(), { once: true });
    });
  }
  active++;
  perPerson.set(person, (perPerson.get(person) ?? 0) + 1);
  return () => {
    active--;
    const n = (perPerson.get(person) ?? 1) - 1;
    if (n > 0) perPerson.set(person, n);
    else perPerson.delete(person);
    for (const w of waiting.splice(0)) w();
  };
}
export const proxyLoad = () => ({ active, waiting: waiting.length });

/** GET /mailimg/<sig>/<address>: the image, or an empty answer with a status (the mail shows a gap, never an error page). */
export async function serveMailImage(person: string | null, req: IncomingMessage, res: ServerResponse, path: string, fetcher = fetchImage) {
  if (req.method !== 'GET') return void res.writeHead(405).end();
  const address = checkPath(person, path);
  if (!address) return void res.writeHead(403).end();
  // The browser went away (scrolled past, closed the mail): its fetch stops, waiting or not.
  const gone = new AbortController();
  res.on('close', () => !res.writableFinished && gone.abort());
  const free = await slot(person ?? '', gone.signal);
  if (!free) return;
  let got: Got;
  try {
    got = await fetcher(address, AbortSignal.any([gone.signal, AbortSignal.timeout(DEADLINE)]));
  } finally {
    free();
  }
  if (gone.signal.aborted) return;
  if (!('body' in got)) return void res.writeHead(got.status, { 'cache-control': 'private, max-age=600' }).end();
  res.writeHead(200, {
    'content-type': got.type,
    'content-length': got.body.length,
    'cache-control': 'private, max-age=86400',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'referrer-policy': 'no-referrer',
  });
  res.end(got.body);
}
