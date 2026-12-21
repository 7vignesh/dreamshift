const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const claim = require('./setupclaim.cjs');
const { createWatcher, stunCheck, healthCheck, joinsAtOnce, joinIsSetups } = require('./setupwatch.cjs');
const { until } = require('../server/testuntil.ts');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('the watcher reads the relay, opens each report, checks the firewall and hands the invite link over once', async () => {
  const token = await claim.makeToken();
  const t = claim.parseToken(token);
  const keys = await claim.deriveKeys(t.key);
  let stored = null;
  const fakeFetch = async (url) => {
    assert.equal(url, `https://relay.example.com/v1/s/${t.id}`);
    return stored ? new Response(JSON.stringify({ sealed: stored, at: 1 }), { status: 200 }) : new Response('{}', { status: 404 });
  };
  const views = [];
  const joins = [];
  let now = 1_000_000;
  const w = createWatcher({ token, relay: 'https://relay.example.com/v1/', intervalMs: 5, firewallEveryMs: 0, onView: (v) => views.push(v), onJoin: (c) => joins.push(c), deps: { fetch: fakeFetch, now: () => now, health: async () => false, stun: async () => true } }).start();
  await wait(20);
  assert.equal(views.at(-1).phase, 'waiting');
  const state = { v: 1, id: t.id, seq: 1, steps: [{ id: 'network', status: 'running', since: now - 120_000 }], server: { meshHost: 'h.example.com', provider: 'aws' } };
  stored = await claim.seal(state, keys);
  await wait(40);
  const v = views.at(-1);
  assert.equal(v.phase, 'running');
  assert.deepEqual({ tcp: v.checks.tcp, udp: v.checks.udp }, { tcp: 'fail', udp: 'ok' });
  assert.equal(v.fix.name, 'AWS');
  const code = 'taskdesk://join?control=https%3A%2F%2Fh.example.com&target=taskdesk.mesh.internal%3A80&key=hskey-auth-0123456789';
  stored = await claim.seal({ ...state, seq: 2, join: { code, until: now + 60_000 } }, keys);
  await wait(40);
  assert.deepEqual(joins, [code]);
  // A report of another token's key is refused, the last good one stays.
  const other = claim.parseToken(await claim.makeToken());
  stored = await claim.seal({ ...state, id: t.id }, await claim.deriveKeys(other.key));
  await wait(30);
  assert.match(views.at(-1).error, /does not open/);
  assert.equal(views.at(-1).phase, 'ready');
  w.stop();
  now += 1;
});

test('the watcher: no join for another host, a stale report is ignored, a 404 after a report ends it, probes only the pinned host', async () => {
  const token = await claim.makeToken();
  const t = claim.parseToken(token);
  const keys = await claim.deriveKeys(t.key);
  let stored = null;
  let status = 200;
  const fakeFetch = async () => (status === 404 || !stored ? new Response('{}', { status: 404 }) : new Response(JSON.stringify({ sealed: stored }), { status: 200 }));
  const probed = [];
  const joins = [];
  const ends = [];
  const now = 1_000_000;
  const w = createWatcher({ token, relay: 'https://relay.example.com/v1', intervalMs: 5, firewallEveryMs: 0, onJoin: (c) => joins.push(c), onEnd: (e) => ends.push(e), deps: { fetch: fakeFetch, now: () => now, health: async (h) => (probed.push(h), false), stun: async () => false } }).start();
  const server = { meshHost: 'h.example.com', ip: '192.0.2.10' };
  const code = (host) => `taskdesk://join?control=https%3A%2F%2F${host}&target=t&key=k`;
  stored = await claim.seal({ v: 1, id: t.id, seq: 5, steps: [{ id: 'network', status: 'running', since: now - 120_000 }], server }, keys);
  await wait(30);
  stored = await claim.seal({ v: 1, id: t.id, seq: 6, steps: [], server, join: { code: code('evil.example.com'), until: now + 60_000 } }, keys);
  await wait(30);
  assert.deepEqual(joins, [], 'a code for another control host is never handed over');
  stored = await claim.seal({ v: 1, id: t.id, seq: 4, steps: [], server, join: { code: code('h.example.com'), until: now + 60_000 } }, keys);
  await wait(30);
  assert.deepEqual(joins, [], 'an older report is ignored');
  assert.ok(probed.length > 0 && probed.every((h) => h === 'h.example.com'));
  status = 404;
  await wait(30);
  assert.deepEqual(ends, ['gone']);
  assert.equal(w.ended, 'gone');
  // After the end it stays stopped: a code that shows up later is never joined.
  status = 200;
  stored = await claim.seal({ v: 1, id: t.id, seq: 9, steps: [], server, join: { code: code('h.example.com'), until: now + 60_000 } }, keys);
  await wait(30);
  assert.deepEqual(joins, []);
  w.stop();
});

test('the watcher: a report naming another server ends it as tampered; a plain-http relay is refused', async () => {
  const token = await claim.makeToken();
  const t = claim.parseToken(token);
  const keys = await claim.deriveKeys(t.key);
  let stored = await claim.seal({ v: 1, id: t.id, seq: 1, steps: [], server: { meshHost: 'h.example.com' } }, keys);
  const ends = [];
  const w = createWatcher({ token, relay: 'https://relay.example.com/v1', intervalMs: 5, onEnd: (e) => ends.push(e), deps: { fetch: async () => new Response(JSON.stringify({ sealed: stored }), { status: 200 }), health: async () => false, stun: async () => false } }).start();
  await wait(20);
  stored = await claim.seal({ v: 1, id: t.id, seq: 2, steps: [], server: { meshHost: 'evil.example.com' } }, keys);
  await wait(30);
  assert.deepEqual(ends, ['tampered']);
  w.stop();
  const views = [];
  let fetched = 0;
  const bad = createWatcher({ token, relay: 'http://relay.example.com/v1', onView: (v) => views.push(v), deps: { fetch: async () => (fetched++, new Response('{}', { status: 404 })) } }).start();
  await wait(20);
  assert.equal(fetched, 0);
  assert.match(views.at(-1).error, /https/);
  bad.stop();
});

test('the watcher probes the fallback host and accepts its invite link', async () => {
  const token = await claim.makeToken();
  const t = claim.parseToken(token);
  const keys = await claim.deriveKeys(t.key);
  const ip = '203.0.113.10';
  const sslip = '203-0-113-10.sslip.io';
  const nip = '203.0.113.10.nip.io';
  const now = 1_000_000;
  const state = (seq, meshHost, join) => ({ v: 1, id: t.id, seq, steps: [{ id: 'network', status: 'running', since: now - 120_000 }], server: { meshHost, ip }, join });
  let stored = await claim.seal(state(1, sslip), keys);
  const probed = [];
  const joins = [];
  const ends = [];
  const w = createWatcher({ token, relay: 'https://relay.example.com/v1', intervalMs: 5, firewallEveryMs: 0, expect: { ip }, onJoin: (code) => joins.push(code), onEnd: (end) => ends.push(end), deps: {
    fetch: async () => new Response(JSON.stringify({ sealed: stored }), { status: 200 }),
    now: () => now,
    health: async (host) => (probed.push(host), true),
    stun: async () => true,
  } }).start();
  try {
    await until('initial sslip.io probe', () => probed.includes(sslip));
    const code = `taskdesk://join?control=https%3A%2F%2F${nip}&target=t&key=k`;
    stored = await claim.seal(state(2, nip, { code, until: now + 60_000 }), keys);
    await until('fallback nip.io probe and join', () => probed.includes(nip) && joins.length === 1);
    assert.deepEqual(joins, [code]);
    assert.deepEqual(ends, []);
    assert.equal(w.view().server.meshHost, nip);
  } finally {
    w.stop();
  }
});

test('STUN check:an answer from a STUN server is UDP that works; silence is not', async () => {
  const srv = dgram.createSocket('udp4');
  await new Promise((r) => srv.bind(0, '127.0.0.1', r));
  srv.on('message', (msg, rinfo) => {
    const ans = Buffer.alloc(32);
    ans.writeUInt16BE(0x0101, 0);
    ans.writeUInt16BE(12, 2);
    ans.writeUInt32BE(0x2112a442, 4);
    msg.copy(ans, 8, 8, 20);
    ans.writeUInt16BE(0x0020, 20);
    ans.writeUInt16BE(8, 22);
    ans[25] = 1;
    ans.writeUInt16BE(rinfo.port ^ 0x2112, 26);
    srv.send(ans, rinfo.port, rinfo.address);
  });
  assert.equal(await stunCheck('127.0.0.1', { port: srv.address().port, timeoutMs: 300 }), true);
  srv.close();
  const quiet = dgram.createSocket('udp4');
  await new Promise((r) => quiet.bind(0, '127.0.0.1', r));
  assert.equal(await stunCheck('127.0.0.1', { port: quiet.address().port, timeoutMs: 50, tries: 2 }), false);
  quiet.close();
});

test('health check: only Headscale’s {"status":"pass"} counts', async () => {
  assert.equal(await healthCheck('h.example.com', { fetchImpl: async () => new Response('{"status":"pass"}', { status: 200 }) }), true);
  assert.equal(await healthCheck('h.example.com', { fetchImpl: async () => new Response('{"status":"fail"}', { status: 500 }) }), false);
  assert.equal(await healthCheck('h.example.com', { fetchImpl: async () => new Response('<html>', { status: 200 }) }), false);
  assert.equal(await healthCheck('h.example.com', { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), false);
});

test('a server Dreamshift created joins at once; a linked or hand-made setup asks', () => {
  const view = { server: { ip: '203.0.113.9' }, join: { code: 'taskdesk://join?x' } };
  assert.equal(joinsAtOnce({ provider: 'hetzner', ip: '203.0.113.9' }, view), true);
  // No server made here (a link, the steps, a coding agent): the question stays.
  assert.equal(joinsAtOnce(null, view), false);
  assert.equal(joinsAtOnce({ provider: 'hetzner', ip: '' }, view), false);
  // A report from another address than the provider named, or no invite link yet.
  assert.equal(joinsAtOnce({ provider: 'hetzner', ip: '203.0.113.10' }, view), false);
  assert.equal(joinsAtOnce({ provider: 'hetzner', ip: '203.0.113.9' }, { server: { ip: '203.0.113.9' } }), false);
});

test("a join is the setup's own only for the server its watcher pinned", () => {
  const view = { server: { meshHost: '203-0-113-7.sslip.io' } };
  const link = (control) => `taskdesk://join?control=${encodeURIComponent(control)}&target=t&key=k`;
  assert.equal(joinIsSetups(view, link('https://203-0-113-7.sslip.io')), true);
  // A teammate's invite link while the created server still installs: that server stays in the setup.
  assert.equal(joinIsSetups(view, link('https://team.example.com')), false);
});
