// This computer as a device on Windows and Linux (devicekey.cjs): the same boxes, codes and texts as the server and the
// Mac (checked against server/sealed.ts, macguardsig.ts and loginsmac.ts, so the two ends cannot drift), the key stores
// (Electron's safeStorage mocked: DPAPI on Windows, the keyring or a 0600 file on Linux), the person's yes (the dialog,
// then Windows Hello where it is set up), and the computer channel's messages (computeragent.cjs). Fake keys only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createECDH, generateKeyPairSync, randomBytes, sign } = require('node:crypto');
const dk = require('./devicekey.cjs');
const computerAgent = require('./computeragent.cjs');
const { until } = require('../server/testuntil.ts');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'td-devicekey-'));
const fakeSafeStorage = ({ available = true, backend = 'gnome_libsecret' } = {}) => ({
  isEncryptionAvailable: () => available,
  getSelectedStorageBackend: () => backend,
  encryptString: (s) => Buffer.from(`enc:${Buffer.from(s).toString('hex')}`),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString(),
});
const key = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return { pub: e.getPublicKey().toString('base64'), priv: e.getPrivateKey() };
};
const guardKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const j = publicKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]).toString('base64');
  return { pub, sign: (text) => sign('sha256', Buffer.from(text, 'utf8'), { key: privateKey, dsaEncoding: 'der' }).toString('base64') };
};
function device(platform, { hello = false, answers = [], backend } = {}) {
  const dir = tmp();
  const asked = [];
  const helloCalls = [];
  const d = dk.createDevice({
    platform,
    host: 'box.local',
    keyStore: dk.createKeyStore({ platform, file: path.join(dir, 'device-key.json'), safeStorage: fakeSafeStorage({ backend }) }),
    presence: dk.createPresence({
      platform,
      dialog: async (o) => {
        asked.push(o);
        if (o.signal) await new Promise((r) => (o.signal.aborted ? r() : answers.length ? r() : o.signal.addEventListener('abort', r)));
        return answers.length ? answers.shift() : false;
      },
      hello: async (mode) => (helloCalls.push(mode), mode === 'check' ? (hello ? 'Available' : 'NotConfiguredForUser') : 'Verified'),
    }),
    pairFile: path.join(dir, 'device-pairing.json'),
  });
  return { d, dir, asked, helloCalls };
}
const askMsg = (pub, person, slug, purpose = 'release', id = 'login_aaaaaaaaaaaa', rev = 1) => ({ id, rev, person, taskTitle: 'Task', reason: 'Why', sites: ['bank.example.com'], items: [{ title: 'Bank', host: 'bank.example.com', vault: 'Bank' }], minutes: 60, sealed: { [slug]: dk.seal(pub, 'tok', dk.aadFor(purpose, person, slug)) }, vaultNames: { [slug]: 'Bank' } });

test('the same boxes, codes and checks as the server and the Mac', async () => {
  const sealed = await import('../server/sealed.ts');
  const sig = await import('../server/macguardsig.ts');
  const k = key();
  const aad = sealed.aadFor('release', 'alice', 'bank');
  assert.deepEqual(dk.aadFor('release', 'alice', 'bank'), aad);
  assert.equal(dk.keyCode(k.pub), sealed.keyCode(k.pub));
  // Sealed on the server, opened here; sealed here, opened on the server.
  assert.equal(dk.open(k.priv, k.pub, sealed.seal(k.pub, 'tok', aad), aad), 'tok');
  assert.equal(sealed.open(k.priv, k.pub, dk.seal(k.pub, 'tok2', aad), aad), 'tok2');
  assert.ok(sealed.isSealed(dk.seal(k.pub, 'x', aad), k.pub));
  // Another purpose does not open (a keep box is never released).
  assert.throws(() => dk.open(k.priv, k.pub, sealed.seal(k.pub, 'tok', sealed.aadFor('keep', 'alice', 'bank')), aad));
  const g = guardKey();
  const nonce = randomBytes(16).toString('base64');
  const macNonce = randomBytes(16).toString('base64');
  assert.equal(dk.pairCommit(g.pub, nonce), sig.pairCommit(g.pub, nonce));
  assert.equal(dk.pairCode(g.pub, k.pub, nonce, macNonce), sig.pairCode(g.pub, k.pub, nonce, macNonce));
  assert.equal(dk.isPairCommit(sig.pairCommit(g.pub, nonce)), true);
  assert.equal(dk.isPairNonce(nonce), true);
  const text = JSON.stringify({ v: 1, kind: 'unpair', mac: 'abc', at: 5 });
  assert.deepEqual(dk.readUnpairOf(g.pub, 'abc', text, g.sign(text)), sig.readUnpairOf(g.pub, 'abc', text, g.sign(text)));
  assert.equal(dk.readUnpairOf(g.pub, 'other', text, g.sign(text)), null);
});

test('the request and its words: the Mac\'s own checks and texts', async () => {
  const mac = await import('../server/loginsmac.ts');
  const k = key();
  const m = { ...askMsg(k.pub, 'alice', 'taxes'), vaultNames: { taxes: 'Holiday photos' } };
  assert.deepEqual(dk.readAsk(m), mac.readAsk(m));
  // A field cut at its limit keeps a whole emoji, the same on both sides.
  const long = { ...m, taskTitle: `${'t'.repeat(119)}📅tail` };
  assert.deepEqual(dk.readAsk(long), mac.readAsk(long), 'the same at the limit');
  assert.equal(dk.readAsk(long).taskTitle, 't'.repeat(119), 'no half of a surrogate pair');
  assert.deepEqual(dk.askText(dk.readAsk(m)), mac.askText(mac.readAsk(m)));
  const card = { ...m, kind: 'card', amount: '12 EUR', submit: true };
  assert.deepEqual(dk.askText(dk.readAsk(card)), mac.askText(mac.readAsk(card)));
  const manual = { ...card, submit: false };
  assert.deepEqual(dk.askText(dk.readAsk(manual)), mac.askText(mac.readAsk(manual)));
  assert.match(dk.askText(dk.readAsk(manual)).info, /^One payment, the agent presses pay\n/);
  const secret = { ...m, kind: 'secret', sites: ['google-work (read and write)'], minutes: 30 };
  assert.deepEqual(dk.askText(dk.readAsk(secret)), mac.askText(mac.readAsk(secret)));
  for (const bad of [{ ...m, id: 'nope' }, { ...m, sealed: {} }, { ...m, vaultNames: {} }, { ...m, sealed: { 'Bad Slug': m.sealed.taxes } }]) assert.equal(dk.readAsk(bad), null);
  const share = { person: 'x', vaults: [{ slug: 'taxes', name: 'Holiday photos', level: 'approval', keepMac: m.sealed.taxes }] };
  assert.deepEqual(dk.readShare(share), mac.readShare(share));
  assert.equal(dk.readShare({ person: 'x', vaults: [{ slug: 'ok', name: 'a', level: 'root', keepMac: m.sealed.taxes }] }), null);
});

test('where the key goes: DPAPI on Windows, the keyring on Linux, else a file only this user reads', () => {
  assert.equal(dk.storeKind('windows', fakeSafeStorage()), 'dpapi');
  for (const b of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) assert.equal(dk.storeKind('linux', fakeSafeStorage({ backend: b })), 'keyring');
  assert.equal(dk.storeKind('linux', fakeSafeStorage({ backend: 'basic_text' })), 'file');
  assert.equal(dk.storeKind('linux', fakeSafeStorage({ available: false })), 'file');
  assert.equal(dk.storeKind('windows', null), 'file');
  for (const [platform, backend, kind] of [['windows', undefined, 'dpapi'], ['linux', 'kwallet5', 'keyring'], ['linux', 'basic_text', 'file']]) {
    const file = path.join(tmp(), 'device-key.json');
    const s = dk.createKeyStore({ platform, file, safeStorage: fakeSafeStorage({ backend }) });
    const pub = s.ensure();
    assert.equal(s.ensure(), pub, 'the same key again');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.store, kind);
    const { priv, publicKey } = s.privateKey();
    assert.equal(publicKey, pub);
    // The private half on disk: encrypted by the store, plain only in the 0600 file.
    assert.equal(saved.secret === priv.toString('base64'), kind === 'file');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  // A key file whose private half is not its public half's opens nothing.
  const file = path.join(tmp(), 'device-key.json');
  const s = dk.createKeyStore({ platform: 'linux', file, safeStorage: fakeSafeStorage({ backend: 'basic_text' }) });
  s.ensure();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...saved, secret: key().priv.toString('base64') }));
  assert.throws(() => s.privateKey(), /does not fit/);
  assert.throws(() => dk.createKeyStore({ platform: 'linux', file: path.join(tmp(), 'none.json'), safeStorage: null }).privateKey(), /no key yet/);
});

test('the person\'s yes: the dialog, then Windows Hello where it is set up; Linux has the dialog alone', async () => {
  const calls = [];
  const hello = (state, answer = 'Verified') => async (mode) => (calls.push(mode), mode === 'check' ? state : answer);
  const yes = async () => true;
  const no = async () => false;
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: yes, hello: hello('Available') }).kind(), 'hello');
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: yes, hello: hello('NotConfiguredForUser') }).kind(), 'dialog');
  calls.length = 0;
  assert.equal(await dk.createPresence({ platform: 'linux', dialog: yes, hello: hello('Available') }).kind(), 'dialog');
  assert.deepEqual(calls, [], 'Linux never asks Windows Hello');
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: yes, hello: hello('Available') }).confirm({ title: 't' }), 'yes');
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: yes, hello: hello('Available', 'Canceled') }).confirm({ title: 't' }), 'no');
  // Hello failed without the person's no (busy, an error): not a no, so the request is not denied.
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: yes, hello: hello('Available', 'DeviceBusy') }).confirm({ title: 't' }), 'error');
  calls.length = 0;
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: no, hello: hello('Available') }).confirm({ title: 't' }), 'no');
  assert.deepEqual(calls, [], 'a no in the dialog asks nothing more');
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: yes, hello: hello('DeviceNotPresent') }).confirm({ title: 't' }), 'yes');
  // A key set up with Windows Hello: without Hello now, nothing opens (never the dialog alone).
  assert.equal(await dk.createPresence({ platform: 'windows', dialog: yes, hello: hello('DeviceBusy') }).confirm({ title: 't', need: 'hello' }), 'error');
  // Only settled availability is kept: a busy first check is asked again.
  let state = 'DeviceBusy';
  calls.length = 0;
  const pr = dk.createPresence({ platform: 'windows', dialog: yes, hello: async (mode) => (calls.push(mode), mode === 'check' ? state : 'Verified') });
  assert.equal(await pr.kind(), 'dialog');
  state = 'Available';
  assert.equal(await pr.kind(), 'hello');
  state = 'DeviceBusy';
  assert.equal(await pr.kind(), 'hello', 'Available is kept');
  assert.deepEqual(calls, ['check', 'check']);
  // Windows Hello's script takes the text from the environment (no text of the server becomes code) and runs in
  // Windows PowerShell's WinRT projection.
  const ask = dk.helloScript('ask');
  assert.match(ask, /\$env:TASKDESK_HELLO_TEXT/);
  assert.match(ask, /RequestVerificationAsync/);
  assert.match(dk.helloScript('check'), /CheckAvailabilityAsync/);
  assert.equal(Buffer.from(dk.encodePs('Write-Output 1'), 'base64').toString('utf16le'), 'Write-Output 1');
  // runHello: the first word of the output; the text goes into the environment, never the command line.
  let seen;
  const fake = (bin, args, opts) => {
    seen = { bin, args, env: opts.env };
    const { EventEmitter } = require('node:events');
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.kill = () => {};
    setImmediate(() => (p.stdout.emit('data', Buffer.from('Verified\r\n')), p.emit('close', 0)));
    return p;
  };
  assert.equal(await dk.runHello('ask', 'Dreamshift: login for "; rm -rf /', { spawnImpl: fake }), 'Verified');
  assert.match(seen.bin, /WindowsPowerShell.v1\.0.powershell\.exe$/);
  assert.equal(seen.env.TASKDESK_HELLO_TEXT, 'Dreamshift: login for "; rm -rf /');
  assert.ok(!seen.args.join(' ').includes('rm -rf'));
});

test('a release: the dialog says what opens, a yes opens the box, a no and another purpose open nothing', async () => {
  for (const platform of ['windows', 'linux']) {
    const { d, asked, helloCalls } = device(platform, { hello: platform === 'windows', answers: [true, false, true] });
    const r = await d.register();
    assert.equal(r.ok, true);
    assert.equal(r.host, 'box');
    assert.equal(r.store, platform === 'windows' ? 'dpapi' : 'keyring');
    assert.equal(r.presence, platform === 'windows' ? 'hello' : 'dialog');
    const answer = (m) => new Promise((resolve) => assert.ok(d.ask(m, resolve)));
    assert.deepEqual(await answer(askMsg(r.publicKey, 'alice', 'bank')), { id: 'login_aaaaaaaaaaaa', rev: 1, ok: true, tokens: { bank: 'tok' } });
    assert.equal(asked[0].title, 'Dreamshift: sign you in to bank.example.com?');
    assert.match(asked[0].info, / · Bank$/, 'the dialog names the vault it opens');
    assert.equal((await answer(askMsg(r.publicKey, 'alice', 'bank', 'release', 'login_bbbbbbbbbbbb'))).ok, false);
    // A keep box handed in as a release opens nothing, even after a yes.
    assert.equal((await answer(askMsg(r.publicKey, 'alice', 'bank', 'keep', 'login_cccccccccccc'))).ok, false);
    assert.deepEqual(helloCalls, platform === 'windows' ? ['check', 'ask', 'ask'] : []);
  }
});

test('one dialog at a time; a dismiss closes it, a newer revision replaces it', async () => {
  const { d, asked } = device('linux');
  const { publicKey } = await d.register();
  const answers = [];
  d.ask(askMsg(publicKey, 'alice', 'bank', 'release', 'login_aaaaaaaaaaaa'), (a) => answers.push(a));
  d.ask(askMsg(publicKey, 'alice', 'bank', 'release', 'login_bbbbbbbbbbbb'), (a) => answers.push(a));
  await until('the first dialog', () => asked.length === 1);
  assert.deepEqual(d._state(), { queue: ['login_bbbbbbbbbbbb'], showing: 'login_aaaaaaaaaaaa' });
  // The same revision again: nothing new.
  d.ask(askMsg(publicKey, 'alice', 'bank', 'release', 'login_aaaaaaaaaaaa'), (a) => answers.push(a));
  d.dismiss('login_aaaaaaaaaaaa');
  await until('the second dialog', () => asked.length === 2);
  assert.ok(asked[0].signal.aborted);
  // A newer revision of the one shown replaces it.
  d.ask(askMsg(publicKey, 'alice', 'bank', 'release', 'login_bbbbbbbbbbbb', 2), (a) => answers.push(a));
  await until('the newer revision', () => asked.length === 3);
  assert.ok(asked[1].signal.aborted);
  d.dismiss('login_bbbbbbbbbbbb');
  await until('all closed', () => d._state().showing === null);
  // Dismissed requests send no answer (the server closed them).
  assert.deepEqual(answers, []);
});

test('the computer channel: a computer with a device key says so and answers the Mac\'s messages', async () => {
  class FakeWs {
    static last = null;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this.l = {};
      FakeWs.last = this;
    }
    addEventListener(t, fn) {
      (this.l[t] ??= []).push(fn);
    }
    send(s) {
      this.sent.push(JSON.parse(s));
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
    emit(t, data) {
      for (const fn of this.l[t] ?? []) fn(data === undefined ? {} : { data: JSON.stringify(data) });
    }
  }
  const { d } = device('windows', { answers: [true, true] });
  const agent = computerAgent.createAgent({ server: 'http://127.0.0.1:9', platform: 'windows', WebSocketImpl: FakeWs, device: d });
  agent.start();
  const ws = FakeWs.last;
  ws.emit('open');
  const hello = ws.sent[0];
  for (const c of dk.DEVICE_CAPS) assert.ok(hello.caps.includes(c), c);
  assert.deepEqual(hello.guard, { on: false, paired: false, mac: d.guardInfo().mac, grants: [] });
  // Before the server's OK nothing of the device answers.
  ws.emit('message', { t: 'logins-key', id: 'k0' });
  assert.equal(ws.sent.length, 1);
  ws.emit('message', { t: 'ready' });
  ws.emit('message', { t: 'logins-key', id: 'k1' });
  const reg = await until('the key', () => ws.sent.find((m) => m.id === 'k1'));
  assert.equal(reg.t, 'guard-result');
  assert.equal(reg.ok, true);
  // Pairing: the phone's commitment, then its key and nonce; the code is confirmed here and the hello's guard says it.
  const g = guardKey();
  const nonce = randomBytes(16).toString('base64');
  ws.emit('message', { t: 'guard-pair-begin', id: 'p1', commit: dk.pairCommit(g.pub, nonce) });
  const begin = ws.sent.find((m) => m.id === 'p1');
  assert.equal(begin.loginsKey, reg.publicKey);
  ws.emit('message', { t: 'guard-pair', id: 'p2', publicKey: g.pub, nonce });
  const paired = await until('paired', () => ws.sent.find((m) => m.id === 'p2'));
  assert.equal(paired.code, dk.pairCode(g.pub, reg.publicKey, nonce, begin.macNonce));
  assert.equal(paired.guard.paired, true);
  // A release goes back as logins-local.
  ws.emit('message', { t: 'logins-ask', ...askMsg(reg.publicKey, 'alice', 'bank') });
  const local = await until('the approval', () => ws.sent.find((m) => m.t === 'logins-local'), 3000, { detail: () => JSON.stringify(ws.sent.map((m) => [m.t, m.id, m.ok, m.error])) });
  assert.deepEqual(local.tokens, { bank: 'tok' });
  // The phone's signed unpair.
  const text = JSON.stringify({ v: 1, kind: 'unpair', mac: d.guardInfo().mac, at: Date.now() });
  ws.emit('message', { t: 'guard-unpair', id: 'u1', text, signature: g.sign(text) });
  assert.equal(ws.sent.find((m) => m.id === 'u1').guard.paired, false);
  agent.stop();
  // Without a device key: none of these caps, no guard.
  const plain = computerAgent.helloOf({ platform: 'linux', agent: 'a' });
  assert.equal(plain.caps.some((c) => dk.DEVICE_CAPS.includes(c)), false);
  assert.equal(plain.guard, undefined);
});

test('only boxes for this computer\'s key are shown; a locked keyring or an absent Hello answers nothing', async () => {
  const { d, asked } = device('windows', { answers: [true, true] });
  await d.register();
  const other = key();
  // A request for another computer's key (a Mac set up before): no dialog, no answer.
  assert.equal(d.ask(askMsg(other.pub, 'alice', 'bank'), () => assert.fail('answered')), false);
  assert.equal(asked.length, 0);
  // The key cannot be read now (the keyring is locked): no answer, not a no.
  const dir = tmp();
  const broken = { ...fakeSafeStorage(), decryptString: () => { throw new Error('keyring locked'); } };
  const answers = [];
  const d2 = dk.createDevice({ platform: 'linux', host: 'h', keyStore: dk.createKeyStore({ platform: 'linux', file: path.join(dir, 'k.json'), safeStorage: broken }), presence: dk.createPresence({ platform: 'linux', dialog: async () => true }), pairFile: path.join(dir, 'p.json') });
  const r = await d2.register();
  assert.ok(d2.ask(askMsg(r.publicKey, 'alice', 'bank'), (a) => answers.push(a)));
  await until('the dialog is done', () => d2._state().showing === null);
  assert.deepEqual(answers, []);
  // Set up with Windows Hello, Hello away now: no answer.
  const dir3 = tmp();
  let hello = 'Available';
  const answers3 = [];
  const d3 = dk.createDevice({ platform: 'windows', host: 'h', keyStore: dk.createKeyStore({ platform: 'windows', file: path.join(dir3, 'k.json'), safeStorage: fakeSafeStorage() }), presence: dk.createPresence({ platform: 'windows', dialog: async () => true, hello: async (mode) => (mode === 'check' ? hello : 'Verified') }), pairFile: path.join(dir3, 'p.json') });
  const r3 = await d3.register();
  assert.equal(r3.presence, 'hello');
  hello = 'DeviceBusy';
  const d3b = dk.createDevice({ platform: 'windows', host: 'h', keyStore: dk.createKeyStore({ platform: 'windows', file: path.join(dir3, 'k.json'), safeStorage: fakeSafeStorage() }), presence: dk.createPresence({ platform: 'windows', dialog: async () => true, hello: async (mode) => (mode === 'check' ? hello : 'Verified') }), pairFile: path.join(dir3, 'p.json') });
  assert.ok(d3b.ask(askMsg(r3.publicKey, 'alice', 'bank'), (a) => answers3.push(a)));
  await until('the dialog is done', () => d3b._state().showing === null);
  assert.deepEqual(answers3, []);
});

test('a computer that holds a key asks for every task, also when the server says "without asking"', async () => {
  class FakeWs {
    static last = null;
    constructor() {
      this.readyState = 1;
      this.sent = [];
      this.l = {};
      FakeWs.last = this;
    }
    addEventListener(t, fn) {
      (this.l[t] ??= []).push(fn);
    }
    send(s) {
      this.sent.push(JSON.parse(s));
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
    emit(t, data) {
      for (const fn of this.l[t] ?? []) fn(data === undefined ? {} : { data: JSON.stringify(data) });
    }
  }
  const { d } = device('linux');
  const asked = [];
  const agent = computerAgent.createAgent({ server: 'http://127.0.0.1:9', platform: 'linux', WebSocketImpl: FakeWs, device: d, confirm: async (q) => (asked.push(q.task.id), false) });
  agent.start();
  const ws = FakeWs.last;
  ws.emit('open');
  ws.emit('message', { t: 'ready' });
  // No key yet: the server's "without asking" holds.
  ws.emit('message', { t: 'run', id: 'j1', command: 'echo before', task: { id: 't1', title: 'x' }, auto: true });
  const before = await until('the first result', () => ws.sent.find((m) => m.t === 'result' && m.id === 'j1'));
  assert.equal(before.exitCode, 0);
  assert.deepEqual(asked, []);
  // With a key: the person is asked, whatever the server says.
  await d.register();
  ws.emit('message', { t: 'run', id: 'j2', command: 'echo after', task: { id: 't2', title: 'y' }, auto: true });
  const after = await until('the second result', () => ws.sent.find((m) => m.t === 'result' && m.id === 'j2'));
  assert.deepEqual(asked, ['t2']);
  assert.equal(after.exitCode, null);
  assert.match(after.error, /did not allow/);
  agent.stop();
});

test('Linux: the keyring that answers on D-Bus is named for Electron, whatever the desktop; none: the file', () => {
  const pick = (desktop, names, extra = {}) => dk.pickPasswordStore({ env: { XDG_CURRENT_DESKTOP: desktop, ...extra.env }, argv: extra.argv ?? ['taskdesk'], names: names && new Set(names) });
  const SS = 'org.freedesktop.secrets';
  // Desktops Electron does not know (or an unset one): a Secret Service provider, GNOME Keyring or KeePassXC alike.
  for (const d of ['Hyprland', 'sway', 'i3', 'XFCE', '', undefined]) assert.equal(pick(d, [SS, 'org.freedesktop.DBus']), 'gnome-libsecret', String(d));
  // GNOME: the same as Electron's own choice.
  assert.equal(pick('ubuntu:GNOME', [SS]), 'gnome-libsecret');
  // KWallet alone: 6 before 5.
  assert.equal(pick('sway', ['org.kde.kwalletd6', 'org.kde.kwalletd5']), 'kwallet6');
  assert.equal(pick('i3', ['org.kde.kwalletd5']), 'kwallet5');
  // The order: a Secret Service first.
  assert.equal(pick('Hyprland', ['org.kde.kwalletd6', SS]), 'gnome-libsecret');
  // KDE: Electron's choice stays (a key it kept in KWallet stays readable).
  assert.equal(pick('KDE', [SS, 'org.kde.kwalletd6']), null);
  // None answers, or nothing known: Electron's choice (basic_text), so the key goes into the file.
  assert.equal(pick('Hyprland', ['org.freedesktop.DBus']), null);
  assert.equal(pick('Hyprland', null), null);
  // The person's own choice wins.
  assert.equal(pick('Hyprland', [SS], { argv: ['taskdesk', '--password-store=basic'] }), null);
  assert.equal(pick('Hyprland', [SS], { env: { TASKDESK_PASSWORD_STORE: 'kwallet6' } }), 'kwallet6');
  // What safeStorage then says decides the store.
  assert.equal(dk.storeKind('linux', fakeSafeStorage({ backend: 'gnome_libsecret' })), 'keyring');
  assert.equal(dk.storeKind('linux', fakeSafeStorage({ backend: 'kwallet6' })), 'keyring');
  assert.equal(dk.storeKind('linux', fakeSafeStorage({ backend: 'basic_text' })), 'file');
});

test('Linux: the bus names come from dbus-send, or gdbus where it is missing; running and activatable both count', () => {
  const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
  const calls = [];
  const dbusSend = (bin, args) => {
    calls.push(`${bin} ${args.at(-1)}`);
    if (bin !== 'dbus-send') return { status: 1, stdout: '' };
    return args.at(-1).endsWith('ListNames') ? { status: 0, stdout: 'method return\n   array [\n      string "org.freedesktop.DBus"\n      string ":1.2"\n   ]\n' } : { status: 0, stdout: '   array [\n      string "org.freedesktop.secrets"\n   ]\n' };
  };
  const names = dk.busNames({ spawnSyncImpl: dbusSend, env });
  assert.ok(names.has('org.freedesktop.secrets'), 'activatable (GNOME Keyring starts on first use)');
  assert.ok(names.has('org.freedesktop.DBus'));
  // No dbus-send: gdbus's own output form.
  const gdbus = (bin, args) => (bin === 'gdbus' ? { status: 0, stdout: args.at(-1).endsWith('ListNames') ? "(['org.freedesktop.DBus', 'org.kde.kwalletd6'],)\n" : '([],)\n' } : (() => { throw new Error('ENOENT'); })());
  assert.ok(dk.busNames({ spawnSyncImpl: gdbus, env }).has('org.kde.kwalletd6'));
  // Neither tool, or no session bus: nothing known.
  assert.equal(dk.busNames({ spawnSyncImpl: () => ({ status: 127, stdout: '' }), env }), null);
  assert.equal(dk.busNames({ spawnSyncImpl: dbusSend, env: {} }), null);
});

test('Windows Hello comes to the front: the app window first, its handle to the prompt', async () => {
  const order = [];
  const seen = [];
  const pr = dk.createPresence({
    platform: 'windows',
    dialog: async () => (order.push('dialog'), true),
    front: () => (order.push('front'), '132456'),
    hello: async (mode, _text, o) => (mode === 'check' ? 'Available' : (order.push('hello'), seen.push(o.hwnd), 'Verified')),
  });
  assert.equal(await pr.confirm({ title: 't' }), 'yes');
  assert.deepEqual(order, ['dialog', 'front', 'hello']);
  assert.deepEqual(seen, ['132456']);
  // A front that fails still asks Hello (without a handle).
  const pr2 = dk.createPresence({ platform: 'windows', dialog: async () => true, front: () => { throw new Error('gone'); }, hello: async (mode, _t, o) => (mode === 'check' ? 'Available' : (seen.push(o.hwnd), 'Verified')) });
  assert.equal(await pr2.confirm({ title: 't' }), 'yes');
  assert.equal(seen.at(-1), null);
  // runHello: the handle goes in the environment (digits only), and the script asks for that window's prompt.
  const envs = [];
  const fake = (_bin, _args, opts) => {
    envs.push(opts.env);
    const { EventEmitter } = require('node:events');
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.kill = () => {};
    setImmediate(() => (p.stdout.emit('data', Buffer.from('Verified\r\n')), p.emit('close', 0)));
    return p;
  };
  await dk.runHello('ask', 'x', { spawnImpl: fake, hwnd: '132456' });
  await dk.runHello('ask', 'x', { spawnImpl: fake, hwnd: '13; rm' });
  await dk.runHello('ask', 'x', { spawnImpl: fake });
  assert.deepEqual(envs.map((e) => e.TASKDESK_HELLO_HWND), ['132456', undefined, undefined]);
  const script = dk.helloScript('ask');
  assert.match(script, /RequestVerificationForWindowAsync/);
  assert.match(script, /39E050C3-4E74-441A-8DC0-B81104DF949C/);
  // Without the interop (or a handle), the plain call as before.
  assert.match(script, /\$v::RequestVerificationAsync/);
  assert.doesNotMatch(dk.helloScript('check'), /ForWindow/);
});

test('a sealed connector: the computer claims, refreshes the sign-in itself and hands over only the access token; again when asked; nothing after the end', async () => {
  const cm = require('./connmint.cjs');
  const calls = [];
  const fakeFetch = async (url, init) => {
    const b = new URLSearchParams(init.body);
    calls.push({ url, rt: b.get('refresh_token') });
    // The provider rotates the refresh token at every refresh.
    return { ok: true, status: 200, json: async () => ({ access_token: `AT-${calls.length}`, expires_in: 3600, refresh_token: `RT-${calls.length + 1}` }) };
  };
  const dir = tmp();
  const asked = [];
  const d = dk.createDevice({
    platform: 'linux',
    host: 'box',
    keyStore: dk.createKeyStore({ platform: 'linux', file: path.join(dir, 'k.json'), safeStorage: fakeSafeStorage() }),
    presence: dk.createPresence({ platform: 'linux', dialog: async (o) => (asked.push(o), true) }),
    pairFile: path.join(dir, 'p.json'),
    fetch: fakeFetch,
    // Before CLAIM_MINT_COMPAT_UNTIL: a server whose claim brings no sign-in gets the rotated token in the clear files too.
    now: () => Date.parse('2027-01-01T00:00:00Z'),
  });
  const reg = await d.register();
  // The vault "Connector sign-ins": its key only in this computer's keep box.
  const v = key();
  const vk = Buffer.alloc(32);
  v.priv.copy(vk, 32 - v.priv.length);
  const token = `tdv_${Buffer.from(JSON.stringify({ p: 'alice', v: 'connector-sign-ins', k: vk.toString('base64url') })).toString('base64url')}`;
  const item = 'a'.repeat(26);
  const google = (rt) => JSON.stringify({ token: 'AT-0', refresh_token: rt, client_id: 'cid' });
  const bundle = { v: 1, def: 'abcd1234', files: [{ env: 'WORKSPACE_MCP_CREDENTIALS_DIR', name: 'alice@example.com.json', content: google('RT-1') }], mint: { kind: 'oauth', tokenUrl: 'https://login.provider.example/token', clientId: 'cid', refreshToken: 'RT-1', account: 'alice@example.com' } };
  const ask = (id) => ({ id, rev: 1, person: 'alice', taskTitle: 'Mail triage', reason: 'search_mail', sites: ['gmail (read only)'], items: [], minutes: 30, sealed: {}, vaultNames: {}, kind: 'secret', mint: { vault: 'connector-sign-ins', item, name: 'gmail sign-in', box: dk.seal(v.pub, JSON.stringify(bundle), cm.fieldAad('alice', 'connector-sign-ins', item, 'value')), keep: dk.seal(reg.publicKey, token, dk.aadFor('keep', 'alice', 'connector-sign-ins')) } });
  const sent = [];
  const send = (m) => sent.push(m);
  // Another computer's keep box: not shown here.
  const other = key();
  const foreign = ask('login_bbbbbbbbbbbb');
  foreign.mint.keep = dk.seal(other.pub, token, dk.aadFor('keep', 'alice', 'connector-sign-ins'));
  assert.equal(d.ask(foreign, () => assert.fail('answered'), send), false);
  // Ours: the dialog says the computer refreshes it itself, then the claim goes out before any refresh.
  assert.ok(d.ask(ask('login_aaaaaaaaaaaa'), () => assert.fail('a plain answer'), send));
  const claim = await until('the claim', () => sent.find((m) => m.t === 'logins-claim'));
  assert.match(asked[0].info, /refreshes the sign-in itself/);
  assert.deepEqual(claim, { t: 'logins-claim', id: 'login_aaaaaaaaaaaa', rev: 1 });
  assert.equal(calls.length, 0, 'nothing refreshed before the claim');
  assert.ok(d.mintMessage({ t: 'logins-claimed', id: 'login_aaaaaaaaaaaa', ok: true }, send));
  const local = await until('the answer', () => sent.find((m) => m.t === 'logins-local'));
  assert.equal(local.mint.minted.accessToken, 'AT-1');
  assert.equal(local.mint.minted.account, 'alice@example.com');
  assert.equal(local.mint.def, 'abcd1234');
  assert.deepEqual(calls, [{ url: 'https://login.provider.example/token', rt: 'RT-1' }]);
  // The rotated refresh token is sealed again to the vault, for every device.
  const again = JSON.parse(dk.open(vk, v.pub, local.mint.resealed, cm.fieldAad('alice', 'connector-sign-ins', item, 'value')));
  assert.equal(again.mint.refreshToken, 'RT-2');
  // The claim brought no sign-in (an older server, which writes the bundle back as it came): the token file too.
  assert.equal(JSON.parse(again.files[0].content).refresh_token, 'RT-2');
  assert.ok(!JSON.stringify(local).includes('RT-'), 'no refresh token in the clear');
  // Later in the approval: a new access token with the newest refresh token.
  d.mintMessage({ t: 'logins-remint', id: 'login_aaaaaaaaaaaa' }, send);
  const re = await until('the refresh', () => sent.find((m) => m.t === 'logins-minted'));
  assert.equal(re.minted.accessToken, 'AT-2');
  assert.equal(calls[1].rt, 'RT-2');
  // It rotated again: the same choice as at the approval, the token file follows.
  const again2 = JSON.parse(dk.open(vk, v.pub, re.resealed, cm.fieldAad('alice', 'connector-sign-ins', item, 'value')));
  assert.equal(again2.mint.refreshToken, 'RT-3');
  assert.equal(JSON.parse(again2.files[0].content).refresh_token, 'RT-3');
  // The end: it holds nothing; a late ask gets an empty answer and nothing is refreshed.
  d.mintMessage({ t: 'logins-forget', id: 'login_aaaaaaaaaaaa' }, send);
  d.mintMessage({ t: 'logins-remint', id: 'login_aaaaaaaaaaaa' }, send);
  const empty = await until('the empty answer', () => sent.filter((m) => m.t === 'logins-minted')[1]);
  assert.equal(empty.minted, undefined);
  assert.equal(calls.length, 2);
  // Approved on another device first: the claim is refused and nothing is refreshed or answered.
  assert.ok(d.ask(ask('login_cccccccccccc'), () => assert.fail('answered'), send));
  await until('the second claim', () => sent.find((m) => m.t === 'logins-claim' && m.id === 'login_cccccccccccc'));
  d.mintMessage({ t: 'logins-claimed', id: 'login_cccccccccccc', ok: false, error: 'Approved on another device.' }, send);
  await until('dialog closes after refused claim', () => d._state().showing === null);
  assert.equal(sent.filter((m) => m.t === 'logins-local').length, 1);
  assert.equal(calls.length, 2);
  assert.ok(dk.DEVICE_CAPS.includes('logins-mint'));
});
