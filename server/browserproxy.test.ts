// The local proxy (browserproxy.ts) with fake upstreams: a SOCKS5 exit (the VPN default) and an HTTP CONNECT exit
// (careful mode) that both record what they were asked for and then connect to one local origin server. Checks the
// exit per host, the routes file (read again on change, a moved site's open tunnels closed), plain HTTP, local hosts
// direct, a dead exit, the browser host's "proxy" op, and a real Chrome that switches exits without a restart.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { until } from './testuntil.ts';
import { SiteProxy, isLocalHost, proxyPort, splitHostPort } from './browserproxy.ts';
import { browserNetworkArgs, proxyConfig } from './browsernet.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'td-browserproxy-test-'));
const servers: net.Server[] = [];
after(() => {
  for (const s of servers) s.close();
  // Chrome's helpers can still write into its profile for a moment after the kill: retry, and never fail the file on cleanup.
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
});

const listen = (s: net.Server) =>
  new Promise<number>((r) => {
    servers.push(s);
    s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port));
  });

// The origin: answers every request with its Host header (whatever name the client asked for).
const origin = http.createServer((req, res) => {
  const body = `<title>${req.headers.host}</title>origin ${req.method} ${req.url}`;
  res.writeHead(200, { 'content-type': 'text/html', 'content-length': Buffer.byteLength(body) }).end(body);
});
const ORIGIN = await listen(origin);

/** A fake SOCKS5 exit: records the asked host:port, then connects to the origin. */
function fakeSocks() {
  const asked: string[] = [];
  const server = net.createServer((c) => {
    c.on('error', () => {});
    let stage = 0;
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 3) {
        buf = buf.subarray(2 + buf[1]);
        c.write(Buffer.from([5, 0]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3];
        const len = atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + buf[4];
        if (buf.length < 4 + len + 2) return;
        const host = atyp === 3 ? buf.subarray(5, 5 + buf[4]).toString() : atyp === 1 ? [...buf.subarray(4, 8)].join('.') : 'v6';
        const port = buf.readUInt16BE(4 + len);
        asked.push(`${host}:${port}`);
        const rest = buf.subarray(4 + len + 2);
        c.off('data', onData);
        const up = net.connect(ORIGIN, '127.0.0.1', () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (rest.length) up.write(rest);
          c.pipe(up).pipe(c);
        });
        up.on('error', () => c.destroy());
        c.on('close', () => up.destroy());
      }
    };
    c.on('data', onData);
  });
  return { server, asked };
}

/** A fake HTTP exit: CONNECT and plain requests in absolute form; records them, then talks to the origin. */
function fakeHttp() {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(`GET ${req.url}`);
    const u = new URL(req.url ?? '');
    const up = http.request({ host: '127.0.0.1', port: ORIGIN, path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    req.pipe(up);
  });
  server.on('connect', (req: http.IncomingMessage, c: net.Socket, head: Buffer) => {
    asked.push(`CONNECT ${req.url}`);
    c.on('error', () => {});
    const up = net.connect(ORIGIN, '127.0.0.1', () => {
      c.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      c.pipe(up).pipe(c);
    });
    up.on('error', () => c.destroy());
    c.on('close', () => up.destroy());
  });
  return { server, asked };
}

const socks = fakeSocks();
const careful = fakeHttp();
const SOCKS = `socks5://127.0.0.1:${await listen(socks.server)}`;
const CAREFUL = `http://127.0.0.1:${await listen(careful.server)}`;
const ROUTES = path.join(TMP, 'browser', 'site-routes.json');
fs.mkdirSync(path.dirname(ROUTES), { recursive: true });
const writeRoutes = (r: Record<string, string>) => {
  fs.writeFileSync(ROUTES + '.tmp', JSON.stringify(r));
  fs.renameSync(ROUTES + '.tmp', ROUTES);
};

/** CONNECT through the proxy, then one HTTP request in the tunnel; resolves with the answer and the open socket. */
function viaConnect(port: number, target: string): Promise<{ status: string; body: string; sock: net.Socket }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = '';
    let status = '';
    sock.on('error', reject);
    sock.on('data', (d) => {
      buf += d.toString();
      if (!status) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        status = buf.slice(0, buf.indexOf('\r\n'));
        buf = buf.slice(i + 4);
        if (!/ 200 /.test(status)) return resolve({ status, body: '', sock });
        sock.write(`GET /x HTTP/1.1\r\nHost: ${target.split(':')[0]}\r\n\r\n`);
      }
      const m = /content-length: (\d+)/i.exec(buf);
      const i = buf.indexOf('\r\n\r\n');
      if (m && i >= 0 && buf.length >= i + 4 + Number(m[1])) resolve({ status, body: buf.slice(i + 4), sock });
    });
  });
}

/** A plain HTTP request through the proxy (absolute form, as Chrome sends it). */
function viaPlain(port: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: '127.0.0.1', port, path: url, headers: { host: u.host, 'proxy-connection': 'keep-alive' }, agent: false }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const config = () => ({ fallback: SOCKS, routes: [{ proxy: SOCKS, sites: ['env-routed.test'] }], exits: { careful: CAREFUL }, routesFile: ROUTES });
const waitFor = async (ok: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return ok();
};

test('proxyPort falls back to default ports stripped by WHATWG URL', () => {
  assert.equal(proxyPort(new URL('http://host:80')), 80);
  assert.equal(proxyPort(new URL('https://host:443')), 443);
  assert.equal(proxyPort(new URL('http://host:8080')), 8080);
  assert.equal(proxyPort(new URL('https://host:8443')), 8443);
  assert.equal(proxyPort(new URL('socks5://host:1080')), 1080);
  assert.equal(proxyPort(new URL('socks5://host')), 1080);
});

test('host names, CONNECT targets and local hosts', () => {
  assert.deepEqual(splitHostPort('example.com:443'), { host: 'example.com', port: 443 });
  assert.deepEqual(splitHostPort('[2001:db8::1]:443'), { host: '2001:db8::1', port: 443 });
  assert.equal(splitHostPort('example.com'), null);
  assert.equal(splitHostPort('a b:1'), null);
  assert.equal(splitHostPort('x.com:70000'), null);
  for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.1.1', '100.64.0.11', '172.16.0.0', '172.17.0.2', '172.31.255.255', 'printer.local', '[::1]']) assert.equal(isLocalHost(h), true, h);
  for (const h of ['example.com', '8.8.8.8', '100.63.1.1', '172.15.255.255', '172.32.0.0', '10.example.com']) assert.equal(isLocalHost(h), false, h); // private-scan: allow range boundary
});

test('the exit per host: default, env routes, the routes file (subdomains too), local hosts direct', () => {
  writeRoutes({ 'careful.test': 'careful', 'env-routed.test': 'careful', 'nowhere.test': 'missing-exit' });
  const p = new SiteProxy();
  try {
    p.configure(config());
    assert.equal(p.upstreamFor('example.com'), SOCKS);
    assert.equal(p.upstreamFor('careful.test'), CAREFUL);
    assert.equal(p.upstreamFor('www.careful.test'), CAREFUL);
    assert.equal(p.upstreamFor('a.b.careful.test'), CAREFUL);
    assert.equal(p.upstreamFor('notcareful.test'), SOCKS, 'a suffix that is not a subdomain does not count');
    assert.equal(p.upstreamFor('env-routed.test'), CAREFUL, 'a run-time move wins over the environment');
    assert.equal(p.upstreamFor('nowhere.test'), SOCKS, 'an exit that is not configured has no effect');
    assert.equal(p.upstreamFor('localhost'), '');
    assert.equal(p.upstreamFor('100.64.0.12'), '');
    // Sites on a non-Latin domain: routes name them in Unicode or punycode, Chrome asks for the punycode host.
    writeRoutes({ 'госуслуги.рф': 'careful', 'xn--80abap1arsf.xn--p1ai': 'careful', 'a.xn--': 'careful' });
    p.configure({ ...config(), routes: [{ proxy: CAREFUL, sites: ['*.gov.cn.xn--fiqs8s'] }] });
    assert.equal(p.upstreamFor('www.xn--c1aapkosapc.xn--p1ai'), CAREFUL);
    assert.equal(p.upstreamFor('online.xn--80abap1arsf.xn--p1ai'), CAREFUL);
    assert.equal(p.upstreamFor('www.gov.cn.xn--fiqs8s'), CAREFUL);
    assert.equal(p.upstreamFor('a.xn--'), SOCKS, 'a bad punycode label is left out');
    assert.equal(p.upstreamFor('xn--p1ai'), SOCKS);
    p.configure({ ...config(), fallback: null });
    assert.equal(p.upstreamFor('example.com'), '', 'no default exit: direct');
    p.configure({ ...config(), fallback: 'file:///etc/passwd' });
    assert.equal(p.upstreamFor('example.com'), '', 'a bad proxy URL is left out');
  } finally {
    p.close();
  }
});

test('CONNECT goes through the right exit with the host name (DNS at the exit), plain HTTP too', async () => {
  writeRoutes({ 'careful.test': 'careful' });
  const p = new SiteProxy();
  const port = await p.listen();
  p.configure(config());
  try {
    const a = await viaConnect(port, 'vpn.test:443');
    assert.match(a.status, / 200 /);
    assert.match(a.body, /origin GET \/x/);
    assert.ok(socks.asked.includes('vpn.test:443'), 'the SOCKS exit got the name, not an address');
    a.sock.destroy();

    const b = await viaConnect(port, 'www.careful.test:443');
    assert.match(b.status, / 200 /);
    assert.ok(careful.asked.includes('CONNECT www.careful.test:443'));
    b.sock.destroy();

    const c = await viaPlain(port, 'http://plain.test/page?q=1');
    assert.equal(c.status, 200);
    assert.match(c.body, /origin GET \/page\?q=1/);
    assert.ok(socks.asked.includes('plain.test:80'));

    const d = await viaPlain(port, 'http://careful.test/form');
    assert.equal(d.status, 200);
    assert.ok(careful.asked.includes('GET http://careful.test/form'), 'an HTTP exit gets the absolute form');

    // Local hosts go direct: straight to the origin.
    const before = socks.asked.length + careful.asked.length;
    const e = await viaPlain(port, `http://127.0.0.1:${ORIGIN}/local`);
    assert.match(e.body, /origin GET \/local/);
    assert.equal(socks.asked.length + careful.asked.length, before);
  } finally {
    p.close();
  }
});

test('a moved site: the file is read again by itself and its open tunnels close; others stay', async () => {
  writeRoutes({});
  const p = new SiteProxy();
  const port = await p.listen();
  p.configure(config());
  try {
    const moved = await viaConnect(port, 'shop.test:443');
    const other = await viaConnect(port, 'other.test:443');
    assert.deepEqual(
      p.open().map((t) => [t.host, t.via]).sort(),
      [
        ['other.test', SOCKS],
        ['shop.test', SOCKS],
      ],
    );
    const closed = new Promise((r) => moved.sock.once('close', r));
    writeRoutes({ 'shop.test': 'careful' });
    assert.ok(await waitFor(() => p.upstreamFor('shop.test') === CAREFUL), 'the proxy saw the file change');
    await closed;
    assert.equal(other.sock.destroyed, false, 'a tunnel of another site stays open');
    assert.deepEqual(p.open().map((t) => t.host), ['other.test']);
    // Chrome connects again: now through the careful exit.
    const again = await viaConnect(port, 'shop.test:443');
    assert.match(again.status, / 200 /);
    assert.ok(careful.asked.includes('CONNECT shop.test:443'));
    // And back to the default, by an explicit reload this time (the service sends the settings after a move).
    writeRoutes({});
    const n = p.configure(config());
    assert.equal(n, 1, 'the careful tunnel closed');
    other.sock.destroy();
    again.sock.destroy();
  } finally {
    p.close();
  }
});

test('a dead exit: 502, and the proxy keeps working', async () => {
  const dead = net.createServer();
  const deadPort = await listen(dead);
  dead.close();
  const p = new SiteProxy();
  const port = await p.listen();
  p.configure({ fallback: `socks5://127.0.0.1:${deadPort}`, routes: [], exits: {}, routesFile: null });
  try {
    const a = await viaConnect(port, 'x.test:443');
    assert.match(a.status, / 502 /);
    a.sock.destroy();
    const b = await viaPlain(port, 'http://x.test/');
    assert.equal(b.status, 502);
    p.configure({ fallback: SOCKS, routes: [], exits: {}, routesFile: null });
    const c = await viaConnect(port, 'x.test:443');
    assert.match(c.status, / 200 /);
    c.sock.destroy();
    // Not a proxy request at all: refused.
    const d = await new Promise<number>((r) => http.get({ host: '127.0.0.1', port, path: '/' }, (res) => (res.resume(), r(res.statusCode ?? 0))));
    assert.equal(d, 400);
  } finally {
    p.close();
  }
});

test('browsernet: the proxy settings and the fixed Chrome flag', () => {
  assert.equal(proxyConfig({}), null, 'nothing set: no local proxy');
  const env = { TASKDESK_DATA: TMP, TASKDESK_BROWSER_PROXY: SOCKS, TASKDESK_BROWSER_EXITS: `careful=${CAREFUL}` };
  assert.deepEqual(proxyConfig(env), { fallback: SOCKS, routes: [], exits: { careful: CAREFUL }, routesFile: ROUTES });
  assert.deepEqual(proxyConfig({ TASKDESK_DATA: TMP, TASKDESK_BROWSER_PROXY: SOCKS, TASKDESK_BROWSER_PROXY_SITES: 'a.test' })?.routes, [{ proxy: SOCKS, sites: ['a.test'] }]);
  assert.equal(proxyConfig({ TASKDESK_DATA: TMP, TASKDESK_BROWSER_PROXY: SOCKS, TASKDESK_BROWSER_PROXY_SITES: 'a.test' })?.fallback, null, 'only the listed sites take the proxy');
  assert.ok(proxyConfig({ TASKDESK_DATA: TMP, TASKDESK_BROWSER_EXITS: `careful=${CAREFUL}` }), 'exits alone: the proxy runs, so a move needs no restart');
  const a = browserNetworkArgs(env, { 'careful.test': 'careful' }, 41234);
  assert.equal(a[0], '--proxy-server=http://127.0.0.1:41234');
  assert.match(a[1], /^--proxy-bypass-list=.*100\.64\.0\.0\/10/);
  assert.equal(a.some((x) => x.startsWith('--proxy-pac-url')), false, 'no PAC: nothing in the flags changes with the routes');
  assert.deepEqual(browserNetworkArgs(env, {}, 41234).slice(0, 2), a.slice(0, 2));
  assert.match(browserNetworkArgs(env, { 'careful.test': 'careful' }, null)[0], /^--proxy-pac-url=/, 'without the local proxy: the PAC as before');
});

test('the browser host runs the proxy: "proxy" op, same port on every call, new settings at once', async () => {
  const { startHost } = await import('./browserhost.ts');
  const sock = path.join(TMP, 'host.sock');
  const host = startHost(sock);
  const call = (req: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const c = net.connect(sock, () => c.write(JSON.stringify(req) + '\n'));
      let buf = '';
      c.on('data', (d) => {
        buf += d;
        if (buf.includes('\n')) {
          c.destroy();
          resolve(JSON.parse(buf.slice(0, buf.indexOf('\n'))));
        }
      });
      c.on('error', reject);
    });
  try {
    await waitFor(() => fs.existsSync(sock));
    writeRoutes({});
    const a = await call({ op: 'proxy', config: config() });
    assert.equal(a.ok, true);
    assert.equal(typeof a.port, 'number');
    assert.equal(host.proxy()?.upstreamFor('shop.test'), SOCKS);
    writeRoutes({ 'shop.test': 'careful' });
    const b = await call({ op: 'proxy', config: config() });
    assert.equal(b.port, a.port, 'the port stays: Chrome\'s flag never changes');
    assert.equal(host.proxy()?.upstreamFor('shop.test'), CAREFUL);
    assert.equal((await call({ op: 'proxy' })).ok, false);
    const r = await viaConnect(a.port as number, 'shop.test:443');
    assert.match(r.status, / 200 /);
    r.sock.destroy();
  } finally {
    host.proxy()?.close();
    host.server.close();
  }
});

// A real Chrome: one launch, a site moved between exits, the next load takes the new exit.
const { findChrome } = await import('./browser.ts');
const BIN = findChrome();
test('Chrome switches a site to another exit without a restart', { skip: BIN ? false : 'no Chrome or Chromium on this machine', timeout: 120_000 }, async () => {
  writeRoutes({});
  const p = new SiteProxy();
  const port = await p.listen();
  p.configure(config());
  const dir = fs.mkdtempSync(path.join(TMP, 'chrome-'));
  const env = { TASKDESK_DATA: TMP, TASKDESK_BROWSER_PROXY: SOCKS, TASKDESK_BROWSER_EXITS: `careful=${CAREFUL}` };
  const chrome = spawn(BIN!, ['--headless=new', '--no-sandbox', `--user-data-dir=${dir}`, '--no-first-run', '--remote-debugging-port=0', ...browserNetworkArgs(env, {}, port), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  const exited = new Promise((r) => chrome.once('exit', r));
  try {
    let err = '';
    chrome.stderr!.on('data', (d) => (err += d));
    assert.ok(await waitFor(() => /DevTools listening on ws:\/\/[^/]+:(\d+)/.test(err), 60_000), `Chrome started (its output: ${err.slice(-800) || 'none'})`);
    const devtools = /DevTools listening on ws:\/\/[^/]+:(\d+)/.exec(err)![1];
    const open = async (url: string) => {
      const r = await fetch(`http://127.0.0.1:${devtools}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
      return ((await r.json()) as { id: string }).id;
    };
    await open('http://shop.test/one');
    assert.ok(await waitFor(() => socks.asked.includes('shop.test:80'), 15_000), 'first load through the SOCKS exit');
    writeRoutes({ 'shop.test': 'careful' });
    assert.ok(await waitFor(() => p.upstreamFor('shop.test') === CAREFUL));
    await open('http://shop.test/two');
    assert.ok(await waitFor(() => careful.asked.includes('GET http://shop.test/two'), 15_000), 'the next load took the careful exit, same Chrome');
    assert.equal(chrome.exitCode, null, 'Chrome never restarted');
  } finally {
    // The whole process group (its helpers too), then wait for it, so nothing writes into the profile any more.
    try {
      process.kill(-chrome.pid!, 'SIGKILL');
    } catch {
      chrome.kill('SIGKILL');
    }
    await exited;
    p.close();
  }
});

test('a site whose status line has control characters: the answer goes through with the standard reason phrase', async () => {
  const raw = net.createServer((c) => {
    c.on('error', () => {});
    c.once('data', () => c.end('HTTP/1.1 200 O\x01K\r\ncontent-length: 5\r\nconnection: close\r\n\r\nhello'));
  });
  const rawPort = await listen(raw);
  const p = new SiteProxy();
  const port = await p.listen();
  p.configure({ fallback: SOCKS, routes: [], exits: {}, routesFile: null });
  try {
    // Before the fix writeHead threw and nothing answered: give up after a while instead of hanging.
    const a = await Promise.race([viaPlain(port, `http://127.0.0.1:${rawPort}/`), new Promise<never>((_, no) => setTimeout(() => no(new Error('no answer from the proxy')), 5_000).unref())]);
    assert.equal(a.status, 200);
    assert.equal(a.body, 'hello');
    // Still serving after it.
    const b = await viaPlain(port, 'http://x.test/');
    assert.equal(b.status, 200);
  } finally {
    p.close();
  }
});

test('an upgrade client that drops before reading the refusal does not end the process', async () => {
  const proxy = new SiteProxy();
  const port = await proxy.listen();
  const server = (proxy as unknown as { server: http.Server }).server;
  let held: import('node:stream').Duplex | undefined;
  server.on('upgrade', (_req, sock) => (held = sock));
  const c = net.connect(port, '127.0.0.1', () => c.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
  c.on('error', () => {});
  await until('the refusal is written', () => held?.writableEnded, 5_000);
  c.resetAndDestroy();
  await until('the proxy sees the reset', () => held?.destroyed, 5_000);
  server.closeAllConnections();
  server.close();
});
