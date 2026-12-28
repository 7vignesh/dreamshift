// The phone apps' "Create my server" (TAS-291): phoneloader.js runs in a vm like the phones' web view, with the real
// files (cloudcreate, createflow, createdlist, setupwatch, setupclaim, phonesetup) and no Node in reach; the app's side
// is played here: it answers each `request` from a fake Hetzner API and a fake setup relay, keeps what `persist` says
// and draws nothing. Checks the token stays in the Authorization header to the provider only, the records hold no
// token, the setup token is inside the user data, the watcher reads the relay and hands the join code over.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const claim = require('./setupclaim.cjs');
const { until } = require('../server/testuntil.ts');

const FILES = ['phonesetup.cjs', 'cloudcreate.cjs', 'createflow.cjs', 'createdlist.cjs', 'setupwatch.cjs', 'setupclaim.cjs', 'clip.cjs'];
// Made at run time, so the secret scan does not take a made-up token for a real one.
const TOKEN = ['hz', 'fake', 'p'.repeat(40), 'SECRET'].join('');

const price = (location, gross) => ({ location, price_monthly: { net: String(gross / 1.19), gross: String(gross) } });
const LOCATIONS = [{ name: 'fsn1', city: 'Falkenstein', country: 'DE', description: 'Falkenstein DC Park 1' }];
const TYPES = [
  { name: 'cx23', cores: 2, memory: 4, disk: 40, architecture: 'x86', cpu_type: 'shared', locations: [{ name: 'fsn1' }], prices: [price('fsn1', 4.75)] },
  { name: 'cx33', cores: 4, memory: 8, disk: 80, architecture: 'x86', cpu_type: 'shared', locations: [{ name: 'fsn1' }], prices: [price('fsn1', 7.73)] },
];

/**
 * The phone: the web view (a vm with only what a browser has) and the app around it. `name`: the bridge object the app
 * fills (DreamshiftPhone, or TaskdeskPhone as the phone apps still call it); `call`: the name the app answers through.
 */
function phone({ relay, name = 'DreamshiftPhone', call = name }) {
  const seen = [];
  const msgs = [];
  const saved = {};
  const ctx = {
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    AbortSignal,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)),
    clearTimeout,
    console,
    crypto: globalThis.crypto,
    atob,
    btoa,
  };
  ctx.globalThis = ctx;
  ctx[name] = { files: Object.fromEntries(FILES.map((f) => [f, fs.readFileSync(path.join(__dirname, f), 'utf8')])) };
  vm.createContext(ctx);
  // The app's side of the bridge.
  ctx[name].post = (text) => {
    const msg = JSON.parse(text);
    msgs.push(msg);
    if (msg.type === 'persist') saved[msg.key] = msg.value;
    if (msg.type === 'request') {
      seen.push(msg);
      Promise.resolve(answer(msg, relay)).then((r) => ctx[call].receive(JSON.stringify({ type: 'reply', id: msg.id, ...r })));
    }
  };
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'phoneloader.js'), 'utf8'), ctx);
  const send = (m) => ctx[call].receive(JSON.stringify(m));
  const last = (type) => msgs.filter((m) => m.type === type).at(-1);
  return { ctx, seen, msgs, saved, send, last };
}

function answer(msg, relay) {
  const url = new URL(msg.url);
  const json = (status, j) => ({ status, body: JSON.stringify(j) });
  if (url.host === 'api.hetzner.cloud') {
    if (msg.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: { code: 'unauthorized', message: 'unable to authenticate' } });
    const page = (key, list) => json(200, { [key]: list, meta: { pagination: { page: 1, per_page: 50, next_page: null } } });
    if (msg.method === 'GET' && url.pathname === '/v1/locations') return page('locations', LOCATIONS);
    if (msg.method === 'GET' && url.pathname === '/v1/server_types') return page('server_types', TYPES);
    if (msg.method === 'GET' && url.pathname === '/v1/servers') return page('servers', []);
    if (msg.method === 'POST' && url.pathname === '/v1/servers') return json(201, { server: { id: 4711, name: JSON.parse(msg.body).name, status: 'initializing', public_net: { ipv4: { ip: '203.0.113.9' } } } });
    if (msg.method === 'GET' && url.pathname === '/v1/servers/4711') return json(200, { server: { id: 4711, name: 'taskdesk', status: 'running', public_net: { ipv4: { ip: '203.0.113.9' } } } });
    return json(404, { error: { code: 'not_found', message: 'not found' } });
  }
  if (msg.url.startsWith(claim.RELAY)) return relay.get();
  if (url.pathname === '/health') return json(200, { status: 'pass' });
  return { status: 0, error: 'offline' };
}

test('the loader gives the files what they need of Node: base64 and hex Buffers, random bytes', () => {
  const p = phone({ relay: { get: () => ({ status: 404, body: '' }) } });
  const cc = p.ctx.DreamshiftPhone.require('cloudcreate.cjs');
  assert.match(cc.newRequestId(), /^[0-9a-f]{16}$/);
  assert.equal(p.msgs[0].type, 'ready');
  // Vultr and Akamai send the user data base64 encoded: the same bytes as Node's Buffer.
  const { Buffer: B } = p.ctx.DreamshiftPhone.node;
  for (const text of ['#cloud-config\nwrite_files: [äöü ✓]\n', '', 'a', 'ab', 'abc']) {
    const b64 = B.from(text, 'utf8').toString('base64');
    assert.equal(b64, Buffer.from(text, 'utf8').toString('base64'));
    assert.equal(B.from(b64, 'base64').toString('utf8'), text);
  }
  assert.equal(B.from('00ff10', 'hex').toString('hex'), '00ff10');
  assert.equal(B.from(Uint8Array.from([0xfb, 0xff, 0x00, 0xfe])).toString('base64url'), '-_8A_g');
  assert.deepEqual(Array.from(B.from('-_8A_g', 'base64url')), [0xfb, 0xff, 0x00, 0xfe]);
  assert.match(cc.randomPassword(), /^Td-[A-Za-z0-9_-]{32}-9a$/);
  assert.equal(p.ctx.DreamshiftPhone.node.crypto.randomBytes(8).length, 8);
});

test('the bridge answers under both names: DreamshiftPhone and its old name TaskdeskPhone (kept until 2027-06-30)', () => {
  const relay = { get: () => ({ status: 404, body: '' }) };
  for (const [name, call] of [['DreamshiftPhone', 'TaskdeskPhone'], ['TaskdeskPhone', 'TaskdeskPhone'], ['TaskdeskPhone', 'DreamshiftPhone']]) {
    const p = phone({ relay, name, call });
    assert.equal(p.ctx.DreamshiftPhone, p.ctx.TaskdeskPhone, `${name}: one object under both names`);
    assert.equal(p.msgs[0].type, 'ready', name);
    assert.match(p.ctx.TaskdeskPhone.require('cloudcreate.cjs').newRequestId(), /^[0-9a-f]{16}$/);
    p.send({ type: 'start', saved: {}, tz: 'Europe/Berlin', channel: 'beta', raw: { provider: 'hetzner' } });
    assert.equal(p.last('model').model.step, 'token', `${name} filled, answered through ${call}`);
    p.send({ type: 'stop' });
  }
});

test('files under the new name and the post of an older app under the old one end up on the one bridge object', () => {
  const sent = [];
  const ctx = { TextEncoder, TextDecoder, crypto: globalThis.crypto, console };
  ctx.globalThis = ctx;
  ctx.DreamshiftPhone = { files: { 'a.cjs': 'module.exports = 1;' } };
  ctx.TaskdeskPhone = { files: { 'b.cjs': 'module.exports = 2;' }, post: (t) => sent.push(JSON.parse(t).type) };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'phoneloader.js'), 'utf8'), ctx);
  assert.equal(ctx.TaskdeskPhone, ctx.DreamshiftPhone);
  assert.deepEqual([ctx.DreamshiftPhone.require('a.cjs'), ctx.DreamshiftPhone.require('b.cjs')], [1, 2]);
  assert.deepEqual(sent, ['ready']);
});

test('Hetzner from the phone: token only to the provider, nothing kept with it, the setup watched to its join code', async (tt) => {
  let report = null;
  const relay = { get: () => (report ? { status: 200, body: JSON.stringify({ sealed: report }) } : { status: 404, body: '' }) };
  const p = phone({ relay });
  tt.after(() => p.send({ type: 'stop' }));
  p.send({ type: 'start', saved: {}, tz: 'Europe/Berlin', channel: 'beta', raw: { provider: 'hetzner' } });
  assert.equal(p.last('model').model.step, 'token');
  p.send({ type: 'act', action: 'token', token: TOKEN });
  await until('the plan', () => p.last('model')?.model.step === 'plan', 5000);
  const plan = p.last('model').model;
  assert.equal(plan.region, 'fsn1');
  assert.ok(plan.price.includes('7.73') || plan.price.includes('4.75'), plan.price);
  assert.ok(!JSON.stringify(p.msgs).includes('SECRET') || p.msgs.every((m) => m.type === 'request' || !JSON.stringify(m).includes('SECRET')), 'no token in a model');
  p.send({ type: 'act', action: 'create' });
  await until('the server made and the setup watched', () => p.saved.setup && p.last('watch'), 5000);
  // The token went only to the provider's API, only in its header.
  for (const r of p.seen) {
    const has = JSON.stringify(r).includes('SECRET');
    if (has) assert.equal(new URL(r.url).host, 'api.hetzner.cloud');
    if (has) assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
    if (new URL(r.url).host === 'api.hetzner.cloud') assert.ok(!String(r.body || '').includes('SECRET'));
  }
  // What the app keeps holds no token; the setup token is in the user data the provider got.
  assert.ok(!JSON.stringify(p.saved).includes('SECRET'));
  const made = JSON.parse(p.seen.find((r) => r.method === 'POST' && r.url.endsWith('/v1/servers')).body);
  assert.ok(made.user_data.includes(`TASKDESK_CLAIM=${p.saved.setup.claim}`));
  assert.ok(made.user_data.includes('TASKDESK_UPDATE_CHANNEL=beta'));
  assert.deepEqual(p.saved.setup.server, { provider: 'hetzner', id: '4711', name: 'dreamshift', ip: '203.0.113.9', consoleUrl: 'https://console.hetzner.com/projects' });
  assert.deepEqual(p.saved.created.map((e) => [e.provider, e.id]), [['hetzner', '4711']]);
  assert.equal(p.saved.pending, null);
  assert.equal(p.last('watch').view.phase, 'waiting');

  // The server reports its join code: the phone gets it with the network's host.
  const t = claim.parseToken(p.saved.setup.claim);
  const keys = await claim.deriveKeys(t.key, t.id);
  const host = '203-0-113-9.sslip.io';
  const code = `taskdesk://join?control=${encodeURIComponent(`https://${host}`)}&target=taskdesk%3A80&key=${'k'.repeat(48)}`;
  report = await claim.seal({ v: 1, id: t.id, seq: 3, server: { ip: '203.0.113.9', meshHost: host, provider: 'hetzner' }, steps: [{ id: 'join', status: 'done' }], join: { code, until: Date.now() + 600_000 } }, keys);
  await until('the join code', () => p.last('join'), 5000);
  // A server this flow created joins at once (`auto`): the person already chose it and paid for it.
  assert.deepEqual({ ...p.last('join') }, { type: 'join', code, control: host, ip: '203.0.113.9', auto: true });

  // Joined: the setup and the server leave the lists.
  p.send({ type: 'forget', joined: true });
  assert.equal(p.saved.setup, null);
  assert.deepEqual(p.saved.created, []);
  p.send({ type: 'stop' });
});

test('a setup the app kept is watched again at start; only https goes out', async (tt) => {
  const token = await claim.makeToken();
  const p = phone({ relay: { get: () => ({ status: 404, body: '' }) } });
  tt.after(() => p.send({ type: 'stop' }));
  p.send({ type: 'start', saved: { setup: { claim: token, server: { provider: 'hetzner', id: '1', ip: '203.0.113.9' } }, created: [] }, tz: 'UTC' });
  await until('the relay asked', () => p.seen.some((r) => r.url.startsWith(claim.RELAY)), 5000);
  assert.equal(p.last('state').state.watching, true);
  const { fetchVia } = require('./phonesetup.cjs');
  await assert.rejects(fetchVia(async () => ({ status: 200, body: '' }))('http://api.hetzner.cloud/v1/locations'), /https/);
  p.send({ type: 'stop' });
});

test('another hosting company, one command or a coding agent: one setup token watched, its texts for every way', async (tt) => {
  const p = phone({ relay: { get: () => ({ status: 404, body: '' }) } });
  tt.after(() => p.send({ type: 'stop' }));
  p.send({ type: 'start', saved: {}, tz: 'UTC', channel: 'beta' });
  p.send({ type: 'setupStart' });
  await until('the texts', () => p.last('texts') && p.saved.setup, 5000);
  const { texts } = p.last('texts');
  const token = p.saved.setup.claim;
  assert.equal(p.saved.setup.server, null);
  // The same texts as the desktop wizard's (electron/main.cjs tourSetupModel), for this token.
  assert.equal(texts.line, claim.oneLine(token, 'beta'));
  assert.equal(texts.prompt, claim.anyPrompt(token, 'beta'));
  assert.deepEqual(texts.providers.map((x) => x.id), claim.CREATE.map((x) => x.id));
  const hostinger = texts.providers.find((x) => x.id === 'hostinger');
  assert.equal(hostinger.userData, claim.pasteFor(token, 'hostinger', 'beta'));
  assert.deepEqual(hostinger.steps, claim.createSteps('hostinger'));
  assert.ok(texts.providers.find((x) => x.id === 'lightsail').prompt.includes('AWS Lightsail'));
  await until('the relay asked', () => p.seen.some((r) => r.url.startsWith(claim.RELAY)), 5000);
  // Asked again (Back and on): the same token, no second setup.
  p.send({ type: 'setupStart' });
  await until('the texts again', () => p.msgs.filter((m) => m.type === 'texts').length === 2, 5000);
  assert.equal(p.saved.setup.claim, token);
  // A fresh start with the kept setup (no server yet): watched again, its texts at once.
  const q = phone({ relay: { get: () => ({ status: 404, body: '' }) } });
  tt.after(() => q.send({ type: 'stop' }));
  q.send({ type: 'start', saved: { setup: p.saved.setup, created: [] }, tz: 'UTC', channel: 'beta' });
  assert.equal(q.last('texts').texts.line, claim.oneLine(token, 'beta'));
});

test('the phone engine speaks as a phone: Vultr’s key help asks for Any IPv4', (tt) => {
  const p = phone({ relay: { get: () => ({ status: 404, body: '' }) } });
  tt.after(() => p.send({ type: 'stop' }));
  p.send({ type: 'start', saved: {}, tz: 'UTC', raw: { provider: 'vultr' } });
  const m = p.last('model').model;
  assert.equal(m.step, 'token');
  assert.match(m.tokenHelp, /Any IPv4/);
  assert.doesNotMatch(m.tokenHelp, /computer/);
});
