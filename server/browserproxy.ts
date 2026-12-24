// The server browser's local proxy: Chrome gets one fixed `--proxy-server=http://127.0.0.1:<port>` and this proxy picks
// the exit per host (browsernet.ts has the settings). Before it, Chrome had the routes as a PAC script fixed at
// launch, so moving a site to another exit (careful mode) meant a Chrome restart: every tab reloaded and typed input
// was lost. Now a move only changes this table: the proxy reads `<data>/browser/site-routes.json` again when it
// changes and closes the open tunnels of a moved site, so Chrome connects again through the new exit.
//
// It speaks what Chrome sends to an HTTP proxy: CONNECT host:port (https, wss) and plain requests in absolute form
// (http). Upstreams: socks5:// (host names go to the proxy, so DNS takes the exit's way too), http:// and https://
// proxies (CONNECT), or direct. Loopback, the Dreamshift network and .local always go direct (Chrome's bypass list keeps them
// away from here anyway).
//
// It runs in the browser host (browserhost.ts: it lives as long as the Chromes that use it, through service restarts)
// or, without a host (a Mac, a test instance), in the service. Like the host it imports nothing from server/.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { relayStatus } from './relaystatus.ts';
import { domainToASCII } from 'node:url';

export type ProxyConfig = {
  /** The default exit (null: direct). */
  fallback: string | null;
  /** Sites with their own exit from the environment (TASKDESK_BROWSER_PROXY_ROUTES / _PROXY_SITES). */
  routes: { proxy: string; sites: string[] }[];
  /** Named exits sites can be moved to at run time (TASKDESK_BROWSER_EXITS). */
  exits: Record<string, string>;
  /** `<data>/browser/site-routes.json`: site → exit name, read again on every change. */
  routesFile?: string | null;
};

// An upstream may carry a login (`user:pass@`, URL-encoded): the residential IP set up in the app (homeip.ts) is a residential
// or ISP proxy with one. It only ever lives here and in the service's own file; logs and status show it without.
const PROXY = /^(socks5|socks5h|http|https):\/\/([A-Za-z0-9._~%-]+:[A-Za-z0-9._~%-]+@)?[A-Za-z0-9.-]+:\d{1,5}$/;
const CONNECT_TIMEOUT_MS = 20_000;
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** An upstream as logs and status may show it: without its login. */
export function shownVia(via: string): string {
  return via.replace(/\/\/[^/@]*@/, '//');
}

/** The Basic login of an upstream URL, or null. */
function loginOf(p: URL): { user: string; pass: string } | null {
  if (!p.username) return null;
  return { user: decodeURIComponent(p.username), pass: decodeURIComponent(p.password) };
}

/** Hosts that never take an exit: loopback, private and Dreamshift network (100.64.0.0/10) addresses and *.local (same as the old PAC). */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h.endsWith('.local')) return true;
  if (!net.isIPv4(h)) return false;
  return /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
}

/** A site's host name: two labels or more, the last of letters or punycode (xn--p1ai is .рф, xn--fiqs8s .中国). */
const SITE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9]([a-z0-9-]{0,57}[a-z0-9])?)$/;

/** A lower-case host name as Chrome sends it, or null (an IP, localhost, one label). One typed in Unicode
 *  (сбербанк.рф) becomes its punycode (xn--80abap1arsf.xn--p1ai). Shared with browsernet.ts and sensitive.ts. */
export function siteHost(h: string): string | null {
  const a = /[^\x00-\x7f]/.test(h) ? domainToASCII(h) : h;
  return SITE.test(a) ? a : null;
}

/** A host name as a site key (lower case, no leading www. or dot), or null. */
function siteKey(s: string): string | null {
  return siteHost(String(s ?? '').trim().toLowerCase().replace(/^\*?\./, '').replace(/^www\./, ''));
}

type Tunnel = { host: string; via: string; close: () => void };

export class SiteProxy {
  private cfg: ProxyConfig = { fallback: null, routes: [], exits: {} };
  /** site → upstream ('' = direct), most specific match wins. */
  private table = new Map<string, string>();
  private readonly tunnels = new Set<Tunnel>();
  private server: http.Server | null = null;
  private watched: string | null = null;
  private readonly log: (s: string) => void;
  port = 0;

  constructor(log: (s: string) => void = () => {}) {
    this.log = log;
  }

  /** New settings (the service sends them at each start and after a route change); re-reads the routes file. */
  configure(cfg: ProxyConfig): number {
    this.cfg = {
      fallback: cfg.fallback && PROXY.test(cfg.fallback) ? cfg.fallback : null,
      routes: (cfg.routes ?? []).filter((r) => r && PROXY.test(r.proxy) && Array.isArray(r.sites)),
      exits: Object.fromEntries(Object.entries(cfg.exits ?? {}).filter(([k, v]) => /^[a-z][a-z0-9-]{0,30}$/.test(k) && PROXY.test(v))),
      routesFile: cfg.routesFile || null,
    };
    this.watch(this.cfg.routesFile ?? null);
    return this.reload();
  }

  /** Builds the table again (settings plus the routes file) and closes tunnels whose exit changed. Returns how many. */
  reload(): number {
    const table = new Map<string, string>();
    for (const r of this.cfg.routes) for (const s of r.sites) {
      const k = siteKey(s);
      if (k) table.set(k, r.proxy);
    }
    // A site moved at run time wins over the same site in the environment's routes.
    for (const [s, exit] of Object.entries(readRoutes(this.cfg.routesFile ?? null))) {
      const proxy = this.cfg.exits[exit];
      if (proxy) table.set(s, proxy);
    }
    this.table = table;
    let closed = 0;
    for (const t of [...this.tunnels]) {
      if (this.upstreamFor(t.host) === t.via) continue;
      t.close();
      this.tunnels.delete(t);
      closed++;
    }
    if (closed) this.log(`routes changed: closed ${closed} open connection(s) so they reconnect through the new exit`);
    return closed;
  }

  /** The upstream for a host: a proxy URL, or '' for direct. */
  upstreamFor(host: string): string {
    const h = host.toLowerCase().replace(/\.$/, '');
    if (isLocalHost(h) || net.isIP(h.replace(/^\[|\]$/g, ''))) return isLocalHost(h) ? '' : (this.cfg.fallback ?? '');
    const labels = h.split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const p = this.table.get(labels.slice(i).join('.'));
      if (p !== undefined) return p;
    }
    return this.cfg.fallback ?? '';
  }

  /** Open connections now (host and upstream), for tests and status. */
  open(): { host: string; via: string }[] {
    return [...this.tunnels].map(({ host, via }) => ({ host, via: shownVia(via) }));
  }

  /** Listens on 127.0.0.1 (port 0: a free one) once; returns the port. */
  listen(port = 0): Promise<number> {
    if (this.server) return Promise.resolve(this.port);
    const server = http.createServer((req, res) => void this.plain(req, res));
    this.server = server;
    server.on('connect', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => void this.connect(req, sock, head));
    server.on('upgrade', (_req, sock: net.Socket) => {
      sock.on('error', () => {}); // a client that drops before the refusal is read would end the process
      sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    server.on('clientError', (_e, sock: net.Socket) => sock.destroy());
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.port = (server.address() as net.AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  close() {
    this.watch(null);
    for (const t of this.tunnels) t.close();
    this.tunnels.clear();
    this.server?.close();
    this.server = null;
  }

  private watch(file: string | null) {
    if (file === this.watched) return;
    if (this.watched) fs.unwatchFile(this.watched, this.onStat);
    this.dirWatch?.close();
    this.dirWatch = null;
    this.watched = file;
    if (!file) return;
    // inotify on the folder sees the file replaced by a rename at once (saveSiteRoute writes it that way); the stat
    // poll is the fallback where that is missing (a folder made later, a file system without events).
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const name = path.basename(file);
      this.dirWatch = fs.watch(path.dirname(file), { persistent: false }, (_e, f) => {
        if (!f || f === name) this.reload();
      });
      this.dirWatch.on('error', () => {});
    } catch {
      this.dirWatch = null;
    }
    fs.watchFile(file, { interval: 500, persistent: false }, this.onStat);
  }

  private dirWatch: fs.FSWatcher | null = null;
  private readonly onStat = () => this.reload();

  private async connect(req: http.IncomingMessage, client: net.Socket, head: Buffer) {
    client.on('error', () => {});
    const target = splitHostPort(req.url ?? '');
    if (!target) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const via = this.upstreamFor(target.host);
    let up: net.Socket;
    try {
      up = await openUpstream(via, target.host, target.port);
    } catch (e) {
      this.log(`CONNECT ${target.host}:${target.port} via ${shownVia(via) || 'direct'}: ${(e as Error).message}`);
      return void client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
    if (client.destroyed) return void up.destroy();
    const t: Tunnel = { host: target.host, via, close: () => (client.destroy(), up.destroy()) };
    // The route may have changed while this one connected: then it goes at once and Chrome tries again.
    if (this.upstreamFor(target.host) !== via) return t.close();
    this.tunnels.add(t);
    const done = () => {
      this.tunnels.delete(t);
      t.close();
    };
    up.on('error', done);
    up.on('close', done);
    client.on('close', done);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
  }

  private async plain(req: http.IncomingMessage, res: http.ServerResponse) {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
      if (url.protocol !== 'http:') throw new Error('not http');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || 80);
    const via = this.upstreamFor(host);
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && v !== undefined) headers[k] = v;
    headers.connection = 'close';
    let sock: net.Socket;
    let path = url.pathname + url.search;
    try {
      if (/^https?:/.test(via)) {
        // An HTTP proxy takes the request in absolute form on its own connection.
        const p = new URL(via);
        sock = await dial(p.hostname, proxyPort(p), p.protocol === 'https:');
        path = url.href;
        const login = loginOf(p);
        if (login) headers['proxy-authorization'] = basic(login);
      } else sock = await openUpstream(via, host, port);
    } catch (e) {
      this.log(`GET ${host}:${port} via ${shownVia(via) || 'direct'}: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(502).end();
      return;
    }
    const t: Tunnel = { host, via, close: () => (sock.destroy(), req.socket.destroy()) };
    this.tunnels.add(t);
    const done = () => this.tunnels.delete(t);
    sock.on('close', done);
    const upReq = http.request({ createConnection: () => (process.nextTick(() => sock.resume()), sock), method: req.method, path, headers, setHost: false });
    upReq.on('response', (up) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) if (!HOP.has(k) && v !== undefined) out[k] = v;
      // Node writes the standard reason phrase: the site's own one may hold bytes writeHead refuses (it throws, and the process ends).
      res.writeHead(relayStatus(up.statusCode), out);
      up.pipe(res);
    });
    upReq.on('error', () => {
      done();
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    res.on('close', () => {
      done();
      sock.destroy();
    });
    req.pipe(upReq);
  }
}

/** site → exit name from the routes file (invalid entries and a missing file: nothing). */
function readRoutes(file: string | null): Record<string, string> {
  if (!file) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw ?? {})) {
      const s = siteKey(k);
      if (s && typeof v === 'string' && v) out[s] = v.toLowerCase();
    }
    return out;
  } catch {
    return {};
  }
}

/** "host:port" or "[v6]:port" of a CONNECT line. */
export function splitHostPort(s: string): { host: string; port: number } | null {
  const m = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})$/.exec(s) ?? /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(s);
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1].toLowerCase(), port } : null;
}

/** A TCP (or TLS) connection, with a timeout. */
function dial(host: string, port: number, secure = false): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock: net.Socket = secure ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host }) : net.connect({ host, port });
    const t = setTimeout(() => {
      sock.destroy();
      reject(new Error('connect timed out'));
    }, CONNECT_TIMEOUT_MS);
    sock.once(secure ? 'secureConnect' : 'connect', () => {
      clearTimeout(t);
      sock.removeListener('error', fail);
      // Errors later show as 'close' to whoever uses the socket; without a listener one would end the process.
      sock.on('error', () => {});
      resolve(sock);
    });
    const fail = (e: Error) => {
      clearTimeout(t);
      reject(e);
    };
    sock.once('error', fail);
  });
}

/** Reads from a socket until `enough` says how many bytes the answer has; puts the rest back. */
function readAnswer(sock: net.Socket, enough: (b: Buffer) => number | null): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => finish(new Error('the proxy did not answer')), CONNECT_TIMEOUT_MS);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const n = enough(buf);
      if (n === null) {
        if (buf.length > 65_536) finish(new Error('the proxy answer is too long'));
        return;
      }
      finish(null, n);
    };
    const onEnd = () => finish(new Error('the proxy closed the connection'));
    const finish = (e: Error | null, n = 0) => {
      clearTimeout(t);
      sock.removeListener('data', onData);
      sock.removeListener('error', onEnd);
      sock.removeListener('close', onEnd);
      if (e) {
        sock.destroy();
        return reject(e);
      }
      sock.pause();
      if (buf.length > n) sock.unshift(buf.subarray(n));
      resolve(buf.subarray(0, n));
    };
    sock.on('data', onData);
    sock.once('error', onEnd);
    sock.once('close', onEnd);
    // An earlier answer left it paused (so nothing after the answer is lost before the caller reads on).
    sock.resume();
  });
}

/** Upstream proxy port: WHATWG URL strips default ports (80 for http:, 443 for https:), leaving p.port empty. */
export function proxyPort(p: URL): number {
  return Number(p.port) || (p.protocol === 'https:' ? 443 : p.protocol === 'http:' ? 80 : 1080);
}

/** A connection to host:port through an upstream ('' = direct). */
export async function openUpstream(via: string, host: string, port: number): Promise<net.Socket> {
  if (!via) return dial(host, port);
  const p = new URL(via);
  const pport = proxyPort(p);
  if (p.protocol === 'socks5:' || p.protocol === 'socks5h:') {
    const sock = await dial(p.hostname, pport);
    const login = loginOf(p);
    // Offer "no login", and "user/password" (RFC 1929) when the URL has one.
    sock.write(Buffer.from(login ? [5, 2, 0, 2] : [5, 1, 0]));
    const hello = await readAnswer(sock, (b) => (b.length >= 2 ? 2 : null));
    if (hello[0] !== 5 || (hello[1] !== 0 && !(login && hello[1] === 2))) {
      sock.destroy();
      throw new Error(login ? 'the SOCKS proxy refused the login method' : 'the SOCKS proxy wants a login');
    }
    if (hello[1] === 2 && login) {
      const u = Buffer.from(login.user);
      const pw = Buffer.from(login.pass);
      sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([pw.length]), pw]));
      const auth = await readAnswer(sock, (b) => (b.length >= 2 ? 2 : null));
      if (auth[1] !== 0) {
        sock.destroy();
        throw new Error('the SOCKS proxy refused the login');
      }
    }
    const ip = net.isIP(host);
    const addr =
      ip === 4
        ? Buffer.from([1, ...host.split('.').map(Number)])
        : ip === 6
          ? Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
          : Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host)]);
    sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]));
    const ans = await readAnswer(sock, (b) => {
      if (b.length < 5) return null;
      const len = b[3] === 1 ? 4 : b[3] === 4 ? 16 : b[3] === 3 ? 1 + b[4] : -1;
      if (len < 0) return b.length;
      return b.length >= 4 + len + 2 ? 4 + len + 2 : null;
    });
    if (ans[0] !== 5 || ans[1] !== 0) {
      sock.destroy();
      throw new Error(`the SOCKS proxy refused (code ${ans[1]})`);
    }
    return sock;
  }
  const sock = await dial(p.hostname, pport, p.protocol === 'https:');
  const target = net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  const login = loginOf(p);
  sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${login ? `Proxy-Authorization: ${basic(login)}\r\n` : ''}\r\n`);
  const ans = await readAnswer(sock, (b) => {
    const i = b.indexOf('\r\n\r\n');
    return i < 0 ? null : i + 4;
  });
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(ans.toString('latin1'))?.[1];
  if (status !== '200') {
    sock.destroy();
    throw new Error(`the proxy answered ${status ?? 'something else'}`);
  }
  return sock;
}

function basic(l: { user: string; pass: string }): string {
  return `Basic ${Buffer.from(`${l.user}:${l.pass}`).toString('base64')}`;
}

function ipv6Bytes(ip: string): Buffer {
  const [a, b = ''] = ip.split('::');
  const left = a ? a.split(':') : [];
  const right = b ? b.split(':') : [];
  const parts = ip.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  const out = Buffer.alloc(16);
  parts.forEach((h, i) => out.writeUInt16BE(parseInt(h || '0', 16), i * 2));
  return out;
}
