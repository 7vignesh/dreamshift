import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

// A data folder of its own, set before the imports read it: the default one (~/.taskdesk) holds the person's real
// share links, and every test here starts by deleting all shares.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-meshshare-'));
process.env.TASKDESK_DATA = dataDir;
const {
  canAccessShare,
  canManageShare,
  checkPortOwnership,
  createShare,
  deleteShare,
  devShareId,
  endShareConnections,
  forwardHeaders,
  getShare,
  listShares,
  parseProcNetListeners,
  parseShareDeepLink,
  parseShareHost,
  parseSharePath,
  pauseShare,
  proxyShare,
  resetShareCache,
  sendShareNotFound,
  servePhoneShare,
  shareDeepLink,
  shareIdOf,
  shareOriginUrl,
  sharePath,
  shareUpstreamError,
  validSharePort,
} = await import('./meshshare.ts');
const { originAllowed } = await import('./routes/router.ts');

beforeEach(() => {
  resetShareCache();
  for (const s of listShares(null, false)) deleteShare(s.id, null, false, true);
});

after(() => {
  for (const s of listShares(null, false)) deleteShare(s.id, null, false, true);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the shares live in the test data folder, never in the default ~/.taskdesk', () => {
  createShare({ port: 5173, label: 'Vite', owner: 'alice' });
  assert.ok(fs.existsSync(path.join(dataDir, 'mesh-shares.json')));
});

test('port validation rejects privileged and blocked Dreamshift ports', () => {
  assert.equal(validSharePort(5173, [5270, 5272]), true);
  assert.equal(validSharePort(80, [5270]), false);
  assert.equal(validSharePort(5270, [5270, 5272]), false);
  assert.equal(validSharePort(70000), false);
  assert.equal(validSharePort('abc'), false);
});

test('share path, per-share host, origin URL and deep link parsing', () => {
  const id = '0123456789abcdef';
  assert.deepEqual(parseSharePath(`/s/${id}`), { id, rest: '/' });
  assert.deepEqual(parseSharePath(`/s/${id}/app/view`), { id, rest: '/app/view' });
  assert.equal(parseSharePath('/s/bad!id/'), null);
  assert.equal(parseSharePath('/api/mesh'), null);

  assert.equal(parseShareHost(`${id}.share.localhost:5270`, null), id);
  assert.equal(parseShareHost(`${id}.share.taskdesk.mesh.internal`, 'taskdesk.mesh.internal'), id);
  assert.equal(parseShareHost(`${id}.share.taskdesk.mesh.internal`, null), null);
  assert.equal(parseShareHost('taskdesk.localhost:5270', null), null);
  assert.equal(parseShareHost('127.0.0.1:5270', null), null);
  assert.equal(parseShareHost('bad!id.share.localhost:5270', null), null);

  // The desktop app's network proxy names the share in a header (the server's node answers only its own names).
  const mesh = 'taskdesk.mesh.internal';
  assert.equal(shareIdOf(mesh, id, mesh), id);
  assert.equal(shareIdOf(mesh, id.toUpperCase(), mesh), id);
  assert.equal(shareIdOf(`${id}.share.${mesh}`, undefined, mesh), id);
  assert.equal(shareIdOf(mesh, undefined, mesh), null);
  assert.equal(shareIdOf(mesh, 'bad!id', mesh), null);
  assert.equal(shareIdOf(mesh, [id, id], mesh), null);

  assert.equal(shareOriginUrl(id, '127.0.0.1:5270', null), `http://${id}.share.localhost:5270`);
  assert.equal(shareOriginUrl(id, 'localhost:23456', null), `http://${id}.share.localhost:23456`);
  assert.equal(shareOriginUrl(id, 'taskdesk.localhost:5270', null), `http://${id}.share.localhost:5270`);
  assert.equal(shareOriginUrl(id, 'dreamshift.localhost:5270', null), `http://${id}.share.localhost:5270`);
  assert.equal(shareOriginUrl(id, 'taskdesk.mesh.internal', 'taskdesk.mesh.internal'), `http://${id}.share.taskdesk.mesh.internal`);
  assert.equal(shareOriginUrl(id, 'box.example.com', null), null);

  assert.equal(parseShareDeepLink(shareDeepLink(id)), id);
  assert.equal(parseShareDeepLink('taskdesk://join?control=https://example.com'), null);
  assert.equal(sharePath(id), `/s/${id}/`);

  // Share origins are never allowed as Dreamshift's own Origin for /ws or /api.
  assert.equal(originAllowed(`http://${id}.share.localhost:5270`, [], null), false);
  assert.equal(originAllowed(`http://${id}.share.taskdesk.mesh.internal`, ['taskdesk.mesh.internal'], 'taskdesk.mesh.internal'), false);
});

test('scoping: owner only vs named people in multiplayer, and delete permissions', () => {
  const own = createShare({ port: 5173, label: 'Vite', owner: 'alice' });
  assert.equal(canAccessShare(own, 'alice', true), true);
  assert.equal(canAccessShare(own, 'bob', true), false);
  assert.equal(canAccessShare(own, null, true), false);
  assert.equal(canAccessShare(own, null, false), true);

  const shared = createShare({ port: 5173, label: 'Vite shared', owner: 'alice', people: ['bob', 'alice'] });
  assert.equal(shared.id, own.id, 'reuses share on same owner+port');
  assert.deepEqual(shared.people, ['bob']);
  assert.equal(canAccessShare(shared, 'bob', true), true);
  assert.equal(canAccessShare(shared, 'carol', true), false);
  assert.deepEqual(listShares('bob', true).map((s) => s.id), [shared.id]);
  assert.deepEqual(listShares('carol', true), []);

  assert.equal(canManageShare(shared, 'bob', true, false), false);
  assert.equal(deleteShare(shared.id, 'bob', true, false), 'forbidden');
  assert.equal(deleteShare(shared.id, 'alice', true, false), 'deleted');
  assert.equal(getShare(shared.id), undefined);
});

test('multiplayer port ownership parses /proc/net/tcp and blocks ports owned by another uid', () => {
  // 5173 = 0x1435, 5270 = 0x1496
  const sampleV4 = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1004        0 12345',
    '   1: 00000000:1496 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12346',
    '   2: 0100007F:1435 0100007F:9999 01 00000000:00000000 00:00000000 00000000  1005        0 12347',
  ].join('\n');
  assert.deepEqual(parseProcNetListeners(sampleV4, 5173, false), [1004]);
  assert.deepEqual(parseProcNetListeners(sampleV4, 5270, false), [0]);
  assert.deepEqual(parseProcNetListeners(sampleV4, 9999, false), []);

  assert.equal(checkPortOwnership(5173, 'alice', true, { ownerUid: 1004, uids: [1004] }), 'ok');
  assert.equal(checkPortOwnership(5173, 'bob', true, { ownerUid: 1005, uids: [1004] }), 'forbidden');
  assert.equal(checkPortOwnership(5173, 'alice', true, { ownerUid: 1004, uids: [] }), 'ok');
  assert.equal(checkPortOwnership(5173, 'alice', true, { ownerUid: 1004, uids: [], requireListening: true }), 'not_listening');
  assert.equal(checkPortOwnership(5173, '', true, { ownerUid: 1004, uids: [1004] }), 'forbidden');
  assert.equal(checkPortOwnership(5173, 'alice', false, { ownerUid: null, uids: [0] }), 'ok');
});

test('forwardHeaders strips Dreamshift credentials, forwarded headers, and hop-by-hop headers', () => {
  const h = forwardHeaders(
    {
      authorization: 'Bearer secret',
      cookie: 'session=abc',
      'x-taskdesk': '1',
      'x-taskdesk-net': 'proxy-secret',
      'x-taskdesk-mcp': 'mcp-secret',
      'tailscale-user-login': 'alice@taskdesk.invalid',
      'tailscale-caps': 'all',
      'x-forwarded-host': 'taskdesk.mesh.internal',
      accept: 'text/html',
      connection: 'keep-alive, x-custom-hop',
      'x-custom-hop': 'drop-me',
    },
    5173,
  );
  assert.equal(h.authorization, undefined);
  assert.equal(h.cookie, undefined);
  assert.equal(h['x-taskdesk'], undefined);
  assert.equal(h['x-taskdesk-net'], undefined);
  assert.equal(h['x-taskdesk-mcp'], undefined);
  assert.equal(h['tailscale-user-login'], undefined);
  assert.equal(h['tailscale-caps'], undefined);
  assert.equal(h['x-forwarded-host'], undefined);
  assert.equal(h.connection, undefined);
  assert.equal(h['x-custom-hop'], undefined);
  assert.equal(h.accept, 'text/html');
  assert.equal(h.host, '127.0.0.1:5173');
});

test('forwardHeaders passes on only the app\'s own cookies, never Dreamshift\'s or the bearer token', () => {
  const inHeaders = { authorization: 'Bearer secret', cookie: 'sess=1; X-Taskdesk-Net=s3cret; tds_0123456789abcdef=x' };
  assert.equal(forwardHeaders(inHeaders, 5173).cookie, undefined);
  assert.equal(forwardHeaders(inHeaders, 5173, { cookies: true }).cookie, 'sess=1');
  assert.equal(forwardHeaders(inHeaders, 5173, { upgrade: true, cookies: true }).cookie, 'sess=1');
  assert.equal(forwardHeaders(inHeaders, 5173, { cookies: true }).authorization, undefined);
  assert.equal(forwardHeaders({ cookie: 'X-Taskdesk-Net=s3cret' }, 5173, { cookies: true }).cookie, undefined);
});

test('a share app gets its own cookies back on its origin, host-only; the same-origin fallback drops cookies and other origin-wide headers', async () => {
  const upstream = http.createServer((req, res) => {
    res.setHeader('set-cookie', ['sess=new; Path=/; Domain=share.localhost; HttpOnly', 'wide=1; domain=.localhost']);
    res.setHeader('clear-site-data', '"*"');
    res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
    res.setHeader('alt-svc', 'h3=":443"');
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`cookie=${req.headers.cookie ?? 'none'} auth=${req.headers.authorization ?? 'none'}`);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const share = createShare({ port: (upstream.address() as { port: number }).port, owner: 'td-alice' });
  const front = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (parseShareHost(req.headers.host || '', null) === share.id) return proxyShare(req, res, share, u.pathname, u.search);
    proxyShare(req, res, share, parseSharePath(u.pathname)!.rest, u.search, { prefix: true, sandbox: true });
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  const fport = (front.address() as { port: number }).port;
  const get = (p: string, host: string) =>
    new Promise<{ body: string; setCookie?: string[]; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const headers = { host, cookie: 'sess=abc; X-Taskdesk-Net=s3cret', authorization: 'Bearer secret' };
      http
        .get({ host: '127.0.0.1', port: fport, path: p, headers }, (res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => resolve({ body: b, setCookie: res.headers['set-cookie'], headers: res.headers }));
        })
        .on('error', reject);
    });
  try {
    const own = await get('/', `${share.id}.share.localhost:${fport}`);
    assert.equal(own.body, 'cookie=sess=abc auth=none');
    // Without Domain the browser keeps them for this share's origin alone: never Dreamshift's, never another share's.
    assert.deepEqual(own.setCookie, ['sess=new; Path=/; HttpOnly', 'wide=1']);
    const fallback = await get(`/s/${share.id}/`, `127.0.0.1:${fport}`);
    assert.equal(fallback.body, 'cookie=none auth=none');
    assert.equal(fallback.setCookie, undefined);
    // Nor anything else that would act on Dreamshift's whole origin: its stored data, HSTS, another way to reach it.
    for (const h of ['clear-site-data', 'strict-transport-security', 'alt-svc']) assert.equal(fallback.headers[h], undefined, h);
    // The app's own origin keeps them: they act on that share alone there.
    assert.equal(own.headers['clear-site-data'], '"*"');
  } finally {
    front.close();
    upstream.close();
  }
});

test('servePhoneShare passes the app\'s own cookies on to the app, and still never the bearer token', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`cookie=${req.headers.cookie ?? 'none'} auth=${req.headers.authorization ?? 'none'}`);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const port = (upstream.address() as { port: number }).port;
  const share = createShare({ port, owner: 'td-alice', people: [] });
  const front = http.createServer((req, res) => servePhoneShare(req, res, new URL(req.url ?? '/', 'http://x'), 'td-alice', false));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  const fport = (front.address() as { port: number }).port;
  try {
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: fport, path: `/s/${share.id}/app`, headers: { cookie: 'sess=abc', authorization: 'Bearer secret' } }, (res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => resolve(b));
        })
        .on('error', reject);
    });
    assert.equal(body, 'cookie=sess=abc auth=none');
  } finally {
    front.close();
    upstream.close();
  }
});

test('proxyShare forwards on isolated origin without prefix and sandboxes same-origin fallback', async () => {
  const seen: { path?: string; auth?: string } = {};
  const upstream = http.createServer((req, res) => {
    seen.path = req.url;
    seen.auth = req.headers.authorization;
    if (req.url === '/redir') {
      res.writeHead(302, { location: '/next' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`hello ${req.url}`);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;

  const share = createShare({ port: upPort, label: 'Demo', owner: 'alice' });

  const front = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const hostId = parseShareHost(req.headers.host || '', null);
    if (hostId === share.id) {
      proxyShare(req, res, share, u.pathname, u.search, { prefix: false });
      return;
    }
    const parsed = parseSharePath(u.pathname);
    if (!parsed) return res.writeHead(404).end();
    proxyShare(req, res, share, parsed.rest, u.search, { prefix: true, sandbox: true });
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  const frontPort = (front.address() as { port: number }).port;

  const reqWithHost = (reqPath: string, headers: Record<string, string>) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const r = http.request({ hostname: '127.0.0.1', port: frontPort, path: reqPath, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      r.end();
    });

  try {
    // Per-share origin: serves at root `/`, preserves `/next` redirects, no sandbox header needed.
    const rIso = await reqWithHost('/api/tasks?x=1', {
      host: `${share.id}.share.localhost:${frontPort}`,
      authorization: 'Bearer should-not-leak',
    });
    assert.equal(rIso.status, 200);
    assert.equal(rIso.body, 'hello /api/tasks?x=1');
    assert.equal(seen.auth, undefined, 'Dreamshift authorization header must not leak upstream');
    assert.equal(rIso.headers['content-security-policy'], undefined);

    const rIsoRedir = await reqWithHost('/redir', { host: `${share.id}.share.localhost:${frontPort}` });
    assert.equal(rIsoRedir.status, 302);
    assert.equal(rIsoRedir.headers.location, '/next');

    // Same-origin fallback `/s/<id>/`: rewrites redirects and applies strict CSP sandbox without allow-same-origin.
    const rFb = await fetch(`http://127.0.0.1:${frontPort}/s/${share.id}/hello?x=1`, {
      headers: { authorization: 'Bearer should-not-leak' },
    });
    assert.equal(rFb.status, 200);
    assert.equal(await rFb.text(), 'hello /hello?x=1');
    assert.equal(rFb.headers.get('content-security-policy'), 'sandbox allow-forms allow-scripts');

    const rFbRedir = await fetch(`http://127.0.0.1:${frontPort}/s/${share.id}/redir`, { redirect: 'manual' });
    assert.equal(rFbRedir.status, 302);
    assert.equal(rFbRedir.headers.get('location'), `/s/${share.id}/next`);
  } finally {
    front.close();
    upstream.close();
  }
});

test('proxyShare: a redirect to the app\'s own loopback address stays in the share, every other address is left alone', async () => {
  let location = '';
  const upstream = http.createServer((_req, res) => void res.writeHead(307, { location }).end());
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const port = (upstream.address() as { port: number }).port;
  const share = createShare({ port, label: 'FastAPI', owner: 'alice' });
  const front = http.createServer((req, res) => proxyShare(req, res, share, '/items', '', { prefix: req.url === '/prefixed' }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  const through = async (to: string, page = '/') => {
    location = to;
    const res = await fetch(`http://127.0.0.1:${(front.address() as { port: number }).port}${page}`, { redirect: 'manual' });
    return res.headers.get('location');
  };
  try {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) assert.equal(await through(`http://${host}:${port}/items/?q=1#top`), '/items/?q=1#top');
    assert.equal(await through(`http://127.0.0.1:${port}/items/`, '/prefixed'), `/s/${share.id}/items/`);
    for (const other of ['https://login.example.com/start', `http://127.0.0.1:${port + 1}/`, `http://127.0.0.1:${port}//example.com/`, 'next?x=1']) {
      assert.equal(await through(other), other);
    }
  } finally {
    front.close();
    upstream.close();
  }
});

test('deep link: taskdesk://netshare/<id>, the older taskdesk://share/<id> still reads, the share extension\'s does not', () => {
  const id = '0123456789abcdef';
  assert.equal(shareDeepLink(id), `taskdesk://netshare/${id}`);
  assert.equal(parseShareDeepLink(`taskdesk://share/${id}`), id);
  assert.equal(parseShareDeepLink('taskdesk://share?id=7D9F3A2E-1C4B-4E8A-9F00-123456789ABC'), null);
  // The new name's links are the same links (web/deeplink.ts); made links stay taskdesk:// for now.
  assert.equal(parseShareDeepLink(`dreamshift://netshare/${id}`), id);
  assert.equal(parseShareDeepLink(`DreamShift://share/${id}`), id);
  assert.equal(parseShareDeepLink('dreamshift://share?id=7D9F3A2E-1C4B-4E8A-9F00-123456789ABC'), null);
  assert.ok(shareDeepLink(id).startsWith('taskdesk://netshare/'));
});

test('servePhoneShare: the page at its root for the people who may open it, 404 and 403 otherwise', async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/go') return void res.writeHead(302, { location: '/login' }).end();
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`page ${req.url} auth=${req.headers.authorization ?? 'none'}`);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const port = (upstream.address() as { port: number }).port;
  const share = createShare({ port, owner: 'td-alice', people: [] });
  const front = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    servePhoneShare(req, res, url, String(req.headers['x-person'] ?? ''), req.headers['x-multi'] === '1');
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  const fport = (front.address() as { port: number }).port;
  const get = (p: string, person: string, multi = false) =>
    new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: fport, path: p, headers: { 'x-person': person, 'x-multi': multi ? '1' : '0', authorization: 'Bearer secret' } }, (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body, location: res.headers.location }));
        })
        .on('error', reject);
    });
  try {
    const ok = await get(`/s/${share.id}/x?y=1`, 'td-alice');
    assert.equal(ok.status, 200);
    assert.equal(ok.body, 'page /x?y=1 auth=none', 'the bearer token never reaches the page');
    const redir = await get(`/s/${share.id}/go`, 'td-alice');
    assert.equal(redir.location, '/login', 'redirects stay at the root of the app\'s own origin');
    // A shared server: only the owner and the people named on the share.
    assert.equal((await get(`/s/${share.id}/`, 'td-bob', true)).status, 403);
    assert.equal((await get('/s/aaaaaaaaaaaaaaaa/', 'td-alice')).status, 404);
  } finally {
    front.close();
    upstream.close();
  }
});

test('proxyShare: an upstream that breaks after the header breaks the response, it does not end cleanly', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('partial', () => req.socket.destroy());
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const share = createShare({ port: (upstream.address() as { port: number }).port, label: 'Stream', owner: 'alice' });
  const front = http.createServer((req, res) => proxyShare(req, res, share, '/', '', { prefix: false }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(front.address() as { port: number }).port}/`);
    assert.equal(res.status, 200);
    await assert.rejects(res.text());
  } finally {
    front.close();
    upstream.close();
  }
});

test('an open stream through a share ends when the share is deleted or its person is removed', async () => {
  const streams: http.ServerResponse[] = [];
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: hello\n\n');
    streams.push(res);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const port = (upstream.address() as { port: number }).port;
  const front = http.createServer((req, res) => proxyShare(req, res, getShare(req.headers['x-share'] as string)!, '/', '', { prefix: false, person: req.headers['x-person'] as string }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  // Opens a stream and waits for its first event; `ended` resolves once the stream ends, `next` with its next event.
  const open = (share: string, person: string) =>
    new Promise<{ ended: Promise<void>; next: () => Promise<void> }>((ready) =>
      http.get({ host: '127.0.0.1', port: (front.address() as { port: number }).port, headers: { 'x-share': share, 'x-person': person } }, (res) => {
        const ended = new Promise<void>((done) => res.on('close', done));
        res.on('error', () => {});
        res.once('data', () => ready({ ended, next: () => new Promise<void>((got) => res.once('data', () => got())) }));
      }),
    );
  try {
    // Two shares of the same port need two owners (one person's second share of a port is the same share).
    const a = createShare({ port, label: 'A', owner: 'alice', people: ['bob'] });
    const b = createShare({ port, label: 'B', owner: 'carol', people: ['alice', 'bob'] });
    assert.notEqual(a.id, b.id);
    const aliceOnA = (await open(a.id, 'alice')).ended;
    const bobOnB = (await open(b.id, 'bob')).ended;
    const aliceOnB = await open(b.id, 'alice');
    assert.equal(deleteShare(a.id, 'alice', true), 'deleted');
    await aliceOnA;
    endShareConnections({ person: 'bob' });
    await bobOnB;
    // Another person on a share that stays keeps their stream: its next event still arrives.
    const more = aliceOnB.next();
    for (const r of streams) if (!r.destroyed) r.write('data: more\n\n');
    await more;
    endShareConnections({ id: b.id });
    await aliceOnB.ended;
  } finally {
    front.closeAllConnections();
    front.close();
    upstream.closeAllConnections();
    upstream.close();
  }
});

test('a share answers although the service is busy for a moment while it connects', async () => {
  const { proxyShare } = await import('./meshshare.ts');
  const upstream = http.createServer((_req, res) => res.end('app page'));
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const share = { id: 'abcdefabcdefabcdefabcdefabcdefab', port: (upstream.address() as { port: number }).port, label: 'Dev', owner: 'alice', people: [], createdAt: 1 };
  const front = http.createServer((req, res) => {
    proxyShare(req, res, share, '/');
    for (const end = performance.now() + 400; performance.now() < end; );
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(front.address() as { port: number }).port}/`);
    assert.equal(`${res.status} ${await res.text()}`, '200 app page');
  } finally {
    front.close();
    upstream.close();
  }
});

test('shareUpstreamError distinguishes closed ports, timeouts, and invalid HTTP responses', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5412'), { code: 'ECONNREFUSED' });
  assert.deepEqual(shareUpstreamError(5412, refused), {
    status: 502,
    kind: 'not_listening',
    message: 'Nothing is listening on port 5412.',
  });

  const timedOut = new Error('Upstream timed out');
  assert.deepEqual(shareUpstreamError(5412, timedOut), {
    status: 504,
    kind: 'timeout',
    message: 'Port 5412 did not answer in time.',
  });

  const badHttp = Object.assign(new Error("Parse Error: Content-Length can't be present with Transfer-Encoding"), {
    code: 'HPE_INVALID_CONTENT_LENGTH',
  });
  const got = shareUpstreamError(5412, badHttp);
  assert.equal(got.status, 502);
  assert.equal(got.kind, 'upstream');
  assert.match(got.message, /HPE_INVALID_CONTENT_LENGTH/);
  assert.match(got.message, /Transfer-Encoding/);
});

test('proxyShare reports malformed HTTP responses as upstream errors instead of nothing listening', async () => {
  const badUpstream = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n5\r\nhello\r\n0\r\n\r\n');
    });
  });
  await new Promise<void>((r) => badUpstream.listen(0, '127.0.0.1', r));
  const badPort = (badUpstream.address() as { port: number }).port;
  const share = createShare({ port: badPort, label: 'Malformed', owner: 'alice' });
  const front = http.createServer((req, res) => proxyShare(req, res, share, '/', '', { prefix: false }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(front.address() as { port: number }).port}/`);
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('x-taskdesk-share-error'), 'upstream');
    const body = await res.text();
    assert.match(body, /HPE_INVALID_CONTENT_LENGTH/);
    assert.doesNotMatch(body, /Nothing is listening/);
  } finally {
    front.close();
    badUpstream.close();
  }
});

test('proxyShare: the time limit is for the app\'s first answer, a stream that goes quiet later stays open', async (t) => {
  const request = http.request;
  // The real request with 250 ms instead of 30 s.
  t.mock.method(http, 'request', (opts: http.RequestOptions, cb: (res: http.IncomingMessage) => void) => request({ ...opts, timeout: 250 }, cb));
  const upstream = http.createServer((req, res) => {
    if (req.url === '/silent') return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\n\n');
    setTimeout(() => res.end('data: 2\n\n'), 1000);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const share = createShare({ port: (upstream.address() as { port: number }).port, label: 'Events', owner: 'alice' });
  const front = http.createServer((req, res) => proxyShare(req, res, share, req.url || '/', '', { prefix: false }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(front.address() as { port: number }).port}`;
  try {
    const silent = await fetch(`${base}/silent`);
    assert.equal(silent.status, 504);
    assert.equal(silent.headers.get('x-taskdesk-share-error'), 'timeout');
    const events = await fetch(`${base}/events`);
    assert.equal(events.status, 200);
    assert.equal(await events.text(), 'data: 1\n\ndata: 2\n\n');
  } finally {
    front.close();
    upstream.close();
  }
});

test('proxyShare reports closed ports with x-taskdesk-share-error: not_listening', async () => {
  const tmp = net.createServer();
  await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', r));
  const deadPort = (tmp.address() as { port: number }).port;
  await new Promise<void>((r) => tmp.close(() => r()));
  const share = createShare({ port: deadPort, label: 'Stopped', owner: 'alice' });
  const front = http.createServer((req, res) => proxyShare(req, res, share, '/', '', { prefix: false }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(front.address() as { port: number }).port}/`);
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('x-taskdesk-share-error'), 'not_listening');
    assert.equal(await res.text(), `Nothing is listening on port ${deadPort}.`);
  } finally {
    front.close();
  }
});

test('proxyShare reaches a server that listens only on ::1 (Vite, recent Node)', async () => {
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => res.end(req.method === 'POST' && req.url === '/v6' && body === 'hi' ? 'got it' : 'wrong request'));
  });
  await new Promise<void>((r) => upstream.listen(0, '::1', r));
  const share = createShare({ port: (upstream.address() as { port: number }).port, label: 'Vite', owner: 'alice' });
  const front = http.createServer((req, res) => proxyShare(req, res, share, req.url || '/', '', { prefix: false }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(front.address() as { port: number }).port}/v6`, { method: 'POST', body: 'hi' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'got it');
  } finally {
    front.close();
    upstream.close();
  }
});

test('paused shares refuse proxying even when another server listens on the port, and resume on createShare', async () => {
  const upstream = http.createServer((_req, res) => res.writeHead(200).end('other-app'));
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;
  const id = devShareId('alice', 'task1', 'web');
  const share = createShare({ id, port: upPort, label: 'web', owner: 'alice', task: 'task1', devServer: 'web' });
  assert.equal(share.id, id);
  assert.equal(pauseShare(id), true);
  assert.equal(getShare(id)?.paused, true);

  const front = http.createServer((req, res) => proxyShare(req, res, getShare(id)!, '/', '', { prefix: false }));
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  try {
    const frontPort = (front.address() as { port: number }).port;
    const pausedRes = await fetch(`http://127.0.0.1:${frontPort}/`);
    assert.equal(pausedRes.status, 502);
    assert.equal(pausedRes.headers.get('x-taskdesk-share-error'), 'not_listening');

    // Restarting clears paused and updates port in place under the same ID.
    const resumed = createShare({ id, port: upPort, label: 'web', owner: 'alice', task: 'task1', devServer: 'web' });
    assert.equal(resumed.id, id);
    assert.equal(resumed.paused, undefined);
    const liveRes = await fetch(`http://127.0.0.1:${frontPort}/`);
    assert.equal(liveRes.status, 200);
    assert.equal(await liveRes.text(), 'other-app');
  } finally {
    front.close();
    upstream.close();
  }
});

test('sendShareNotFound tags 404 with x-taskdesk-share-error: not_found and returns HTML for browsers', async () => {
  const srv = http.createServer((req, res) => sendShareNotFound(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = (srv.address() as { port: number }).port;
    const plain = await fetch(`http://127.0.0.1:${port}/`, { headers: { accept: 'text/plain' } });
    assert.equal(plain.status, 404);
    assert.equal(plain.headers.get('x-taskdesk-share-error'), 'not_found');
    assert.equal(await plain.text(), 'Share link not found.');

    const html = await fetch(`http://127.0.0.1:${port}/`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    assert.equal(html.status, 404);
    assert.equal(html.headers.get('x-taskdesk-share-error'), 'not_found');
    assert.match(html.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await html.text(), /data-dreamshift-share-error="not_found"/);
  } finally {
    srv.close();
  }
});

test('createShare keeps a long label whole at 120 characters', () => {
  const share = createShare({ port: 5173, label: `${'l'.repeat(119)}\u{1F600}tail`, owner: 'alice' });
  assert.equal(share.label, 'l'.repeat(119));
});
