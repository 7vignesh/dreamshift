// Icons of catalog entries from outside Dreamshift (MCP Registry and team manifests, docs/connectors-catalog.md):
// the service fetches each once and serves it from /connector-icons/<sha256 of the URL>.<png|svg>, so the apps never
// load a third party's address themselves. Only an address the catalog named is ever fetched (`iconPath` allows it:
// the registry index and the team manifests the kit lists), https only, every hop's address public (no loopback,
// private, link-local or CGNAT range: the service must not become a way into the server's own network), at most
// 256 KB, png, svg, webp or jpeg (the bytes must look like one). SVG goes out with a CSP that forbids everything but
// inline styles, so a script in it never runs. Cached on disk under <data>/connector-icons; a failed fetch is not
// tried again for an hour.
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import type http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR } from './store.ts';
import { DIST } from './routes/router.ts';

export const ICON_PREFIX = '/connector-icons/';
export const ICON_MAX = 256 * 1024;
const ICON_DIR = () => path.join(DATA_DIR, 'connector-icons');
const TYPES: Record<string, string> = { 'image/png': 'png', 'image/svg+xml': 'svg', 'image/webp': 'webp', 'image/jpeg': 'jpg' };
const EXT_TYPE: Record<string, string> = { png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp', jpg: 'image/jpeg' };
/** SVG: no script, no outside loads; inline styles only (many icons use a <style>). */
export const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const FAILED_MS = 60 * 60_000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 15_000;

/** Icon addresses the catalog named, by hash: the only ones ever fetched. */
const allowed = new Map<string, string>();
const failedUntil = new Map<string, number>();
const inflight = new Map<string, Promise<{ file: string; type: string }>>();

export const iconHash = (url: string) => createHash('sha256').update(url).digest('hex');

/** A built-in manifest's icon file (web/public/connectors/). */
const BUILTIN_FILE = /^[a-z0-9][a-z0-9._-]{0,80}\.(svg|png|webp|jpe?g)$/i;

/**
 * Where the apps load a manifest's icon: a built-in file at /connectors/<file>, an https address at
 * /connector-icons/<hash>.<svg|png> (which allows that address to be fetched), else null.
 */
export function iconPath(icon: unknown): string | null {
  if (typeof icon !== 'string' || !icon) return null;
  if (BUILTIN_FILE.test(icon)) return `/connectors/${icon}`;
  if (icon.length > 2000 || !icon.startsWith('https://')) return null;
  let u: URL;
  try {
    u = new URL(icon);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const hash = iconHash(icon);
  if (allowed.size >= 100_000 && !allowed.has(hash)) allowed.clear();
  allowed.set(hash, icon);
  return `${ICON_PREFIX}${hash}.${/\.svg$/i.test(u.pathname) ? 'svg' : 'png'}`;
}

/** Tests: forget the allowed addresses and the failures. */
export function resetIcons() {
  allowed.clear();
  failedUntil.clear();
  inflight.clear();
}

// --- Which addresses may be reached ------------------------------------------------------------------------------

const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  // ::/96, as netaddr.ts: the unspecified address, ::1, and the deprecated IPv4-compatible ::a.b.c.d (::127.0.0.1
  // reaches this machine on Linux).
  ['::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
  ['100::', 64],
] as const)
  blocked.addSubnet(a, p, 'ipv6');

/** The IPv4 address inside an IPv6 one that carries one (::ffff:a.b.c.d, NAT64 64:ff9b::/96, 6to4 2002::/16). */
function embeddedV4(ip: string): string | null {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) return m[1];
  const words = expand6(ip);
  if (!words) return null;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  // ::ffff:0a00:0001 written in hex
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) return v4(words[6], words[7]);
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((w) => w === 0)) return v4(words[6], words[7]);
  if (words[0] === 0x2002) return v4(words[1], words[2]);
  return null;
}

function expand6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const o = dotted[1].split('.').map(Number);
    s = s.slice(0, -dotted[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail, ...rest] = s.split('::');
  if (rest.length) return null;
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - h.length - t.length;
  if (fill < 0) return null;
  const words = [...h, ...Array(fill).fill('0'), ...t].map((w) => parseInt(w, 16));
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null;
}

/** Whether an address is one the service must never fetch from: private, loopback, link-local, CGNAT, multicast,
 *  documentation or unspecified, also when it hides in an IPv6 form. Anything that is not an IP address counts. */
export function privateAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family !== 6) return true;
  const v4 = embeddedV4(ip);
  if (v4) return privateAddress(v4);
  return blocked.check(ip, 'ipv6');
}

// --- Fetching ----------------------------------------------------------------------------------------------------

export type IconResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: AsyncIterable<Buffer>; close: () => void };
export type IconDeps = {
  /** Every address of a host name. */
  resolve: (host: string) => Promise<{ address: string; family: number }[]>;
  /** One GET of `url`, connected to exactly `address` (no lookup of its own), without following redirects. */
  get: (url: URL, address: { address: string; family: number }) => Promise<IconResponse>;
};

const defaultDeps: IconDeps = {
  resolve: (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
  get: (url, addr) =>
    new Promise((resolve, reject) => {
      const req = https.request(
        url,
        {
          method: 'GET',
          headers: { accept: 'image/png,image/svg+xml,image/webp,image/jpeg', 'user-agent': 'Dreamshift' },
          timeout: TIMEOUT_MS,
          // The address checked above, never a second lookup (a name that answers differently the next time).
          lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [addr]) : cb(null, addr.address, addr.family))) as unknown as typeof dns.lookup,
        },
        (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res, close: () => res.destroy() }),
      );
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', reject);
      req.end();
    }),
};

export class IconRefused extends Error {}

/** Fetches an icon: https only on every hop, public addresses only, image types only, at most ICON_MAX bytes. */
export async function fetchIcon(start: string, deps: IconDeps = defaultDeps): Promise<{ type: string; body: Buffer }> {
  let url = new URL(start);
  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'https:' || url.username || url.password) throw new IconRefused('not an https address');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await deps.resolve(host);
    if (!addrs.length) throw new IconRefused('no address');
    if (addrs.some((a) => privateAddress(a.address))) throw new IconRefused('a private address');
    const res = await deps.get(url, addrs[0]);
    if (res.status >= 300 && res.status < 400) {
      res.close();
      const to = res.headers.location;
      if (typeof to !== 'string' || hop >= MAX_REDIRECTS) throw new IconRefused('too many redirects');
      url = new URL(to, url);
      continue;
    }
    if (res.status !== 200) {
      res.close();
      throw new IconRefused(`status ${res.status}`);
    }
    const type = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!TYPES[type]) {
      res.close();
      throw new IconRefused(`not an image (${type || 'no type'})`);
    }
    if (Number(res.headers['content-length'] ?? 0) > ICON_MAX) {
      res.close();
      throw new IconRefused('too big');
    }
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of res.body) {
      n += c.length;
      if (n > ICON_MAX) {
        res.close();
        throw new IconRefused('too big');
      }
      chunks.push(c);
    }
    const body = Buffer.concat(chunks);
    if (!looksLike(type, body)) throw new IconRefused(`not a ${TYPES[type]}`);
    return { type, body };
  }
}

/** The bytes are the type the server named. */
function looksLike(type: string, b: Buffer): boolean {
  if (type === 'image/png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8;
  if (type === 'image/webp') return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
  return /<svg[\s>]/i.test(b.subarray(0, 4096).toString('utf8'));
}

// --- Serving -----------------------------------------------------------------------------------------------------

function cached(hash: string): { file: string; type: string } | null {
  for (const [ext, type] of Object.entries(EXT_TYPE)) {
    const file = path.join(ICON_DIR(), `${hash}.${ext}`);
    if (fs.existsSync(file)) return { file, type };
  }
  return null;
}

async function obtain(hash: string, deps: IconDeps): Promise<{ file: string; type: string } | null> {
  const have = cached(hash);
  if (have) return have;
  const url = allowed.get(hash);
  if (!url) return null;
  if ((failedUntil.get(hash) ?? 0) > Date.now()) throw new IconRefused('failed a short while ago');
  let run = inflight.get(hash);
  if (!run) {
    run = (async () => {
      try {
        const { type, body } = await fetchIcon(url, deps);
        await fs.promises.mkdir(ICON_DIR(), { recursive: true });
        const file = path.join(ICON_DIR(), `${hash}.${TYPES[type]}`);
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, file);
        return { file, type };
      } catch (e) {
        failedUntil.set(hash, Date.now() + FAILED_MS);
        throw e;
      } finally {
        inflight.delete(hash);
      }
    })();
    inflight.set(hash, run);
  }
  return run;
}

/** GET /connector-icons/<hash>.<ext>: the icon, from the disk cache or fetched once. 404 for an address the catalog
 *  never named, 502 when it could not be fetched (or was refused). */
export async function serveIcon(res: http.ServerResponse, pathname: string, deps: IconDeps = defaultDeps): Promise<void> {
  const m = /^\/connector-icons\/([0-9a-f]{64})\.(png|svg|webp|jpg)$/.exec(pathname);
  const head = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (!m) {
    res.writeHead(404, head).end();
    return;
  }
  let got: { file: string; type: string } | null;
  try {
    got = await obtain(m[1], deps);
  } catch (e) {
    if (!(e instanceof IconRefused)) console.log(`[connector-icons] ${m[1].slice(0, 12)}: ${(e as Error).message}`);
    res.writeHead(502, head).end();
    return;
  }
  if (!got) {
    res.writeHead(404, head).end();
    return;
  }
  res.writeHead(200, {
    'content-type': got.type,
    'cache-control': 'public, max-age=86400',
    'x-content-type-options': 'nosniff',
    'content-security-policy': SVG_CSP,
    'cross-origin-resource-policy': 'same-site',
  });
  fs.createReadStream(got.file).on('error', () => res.destroy()).pipe(res);
}

/** GET /connectors/<file> on the phone listener (the web port serves it from dist/ like every web file): a built-in
 *  manifest's icon, the same address the catalog names on every app. */
export function serveBuiltinIcon(res: http.ServerResponse, pathname: string): void {
  const m = /^\/connectors\/([a-z0-9][a-z0-9._-]{0,80}\.(svg|png|webp|jpe?g))$/i.exec(pathname);
  const file = m ? path.join(DIST, 'connectors', m[1]) : '';
  if (!m || !fs.existsSync(file)) {
    res.writeHead(404, { 'cache-control': 'no-store' }).end();
    return;
  }
  const ext = m[2].toLowerCase() === 'jpeg' ? 'jpg' : m[2].toLowerCase();
  res.writeHead(200, { 'content-type': EXT_TYPE[ext], 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': SVG_CSP });
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}
