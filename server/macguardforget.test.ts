// "Forget the paired phone" on a single-user server (no people.json, ctx.person null, the server's records under ''):
// the Mac forgets the phone on Touch ID and the server drops its copy of the pairing, the Mac's logins key and its
// pending login dialogs too, as the phone's own unpair route does.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createECDH, generateKeyPairSync } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-guardforget-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.SHELL = '/bin/sh';
process.env.TASKDESK_MAC_GUARD_FILE = path.join(dir, 'mac-guard.json');
process.env.TASKDESK_DESKTOP = 'test';
// The Touch ID helper is there (the Mac's "guard-set" capability); its confirmations are answered by _setConfirm below.
const helper = path.join(dir, 'taskdesk-guard');
fs.writeFileSync(helper, '#!/bin/sh\n', { mode: 0o755 });
process.env.TASKDESK_GUARD_HELPER = helper;
const sock = path.join(dir, 'serve.sock');
process.env.TASKDESK_MAC_CHANNEL_URL = `ws+unix://${sock}:`;

const mc = await import('./macchannel.ts');
const agent = await import('./macagent.ts');
const mac = await import('./macguardmac.ts');
const sig = await import('./macguardsig.ts');
const sl = await import('./sitelogins.ts');
const loginsmac = await import('./loginsmac.ts');
const { SEALED_V } = await import('./sealed.ts');

mc.setWhois(async () => ({ node: { id: 'nMac', name: 'alices-mac' }, os: 'macOS', login: 'alice@taskdesk.invalid' }));
const { markSocketConn } = await import('./routes/router.ts');
const server = http.createServer((_q, r) => r.end());
server.on('connection', markSocketConn);
server.on('upgrade', (req, socket, head) => {
  req.headers['x-forwarded-for'] = '100.64.0.201';
  void mc.handleMacUpgrade(req, socket, head, { person: null, actor: { kind: 'system' } });
});
await new Promise<void>((r) => server.listen(sock, r));
mc.setMacNotify(() => {});
after(() => {
  agent.stopMacAgent();
  server.close();
});

const shown: string[] = [];
mac._setConfirm(async (o) => {
  shown.push(o.title);
  return true;
});

const key = () => {
  const e = createECDH('prime256v1');
  e.generateKeys();
  return e.getPublicKey().toString('base64');
};

test('forget the paired phone on a single-user server drops the pairing and the computer key on the server too', async () => {
  const nonce = Buffer.alloc(16, 3).toString('base64');
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
  mac.pairBegin(sig.pairCommit(pub, nonce), null);
  assert.equal((await mac.pair(pub, async () => true, nonce)).ok, true);
  assert.equal((await mac.setGuardHere(true)).ok, true);
  agent.startMacAgent();
  await until('pending', () => agent.macAgentStatus().state === 'waiting-for-ok');
  mc.answerPairing(null, true);
  await until('connected', () => mc.macConnected(null));
  assert.equal(mc.macGuardOf(null)?.on, true);

  // The server's records for the single person (storage key ''): the phone's pairing and the Mac's logins key.
  const loginsKey = key();
  sl.registerComputerKey('', { publicKey: loginsKey, host: 'alices-mac' });
  sl.notePairing('', { phoneKey: key(), loginsKey, host: 'alices-mac' });
  assert.ok(sl.pairingOf(''));
  assert.equal(sl.overview('').computers.length, 1);

  // A pending website-login request, shown on the Mac: forgetting the phone closes its dialog there too.
  const grant = sl.requestLogin({ person: '', taskId: 't-login', taskTitle: 'T', reason: 'Open the bank site', site: 'bank.example', host: 'bank.example', vaults: ['v'], item: { vault: 'v', id: 'i1', title: 'Bank login' } }).grant;
  const loginsHelper = path.join(dir, 'taskdesk-logins');
  fs.writeFileSync(loginsHelper, '#!/bin/sh\n', { mode: 0o755 });
  process.env.TASKDESK_LOGINS_HELPER = loginsHelper;
  loginsmac._setNotify(() => {});
  loginsmac._setHelper(() => new Promise(() => {}));
  const ask = { t: 'logins-ask', id: grant.id, rev: grant.rev, person: 'local', taskTitle: 'T', reason: 'R', sites: ['bank.example'], items: [], minutes: 30, sealed: { vault1: { v: SEALED_V, epk: 'AAAA', box: 'AAAA', kid: 'k' } }, vaultNames: { vault1: 'Vault' } };
  assert.equal(loginsmac.loginsAskHere(ask, () => {}, () => {}), true);
  assert.equal(loginsmac._state().showing, grant.id, 'the login dialog is open on the Mac');

  const { register } = await import('./routes/mac.ts');
  let handler: ((ctx: never, req: never, res: never, url: URL) => Promise<unknown>) | null = null;
  register({ add: (h: never) => (handler = h) } as never);
  const req = Object.assign(new (await import('node:stream')).PassThrough(), { method: 'POST', url: '/api/mac/guard/forget', headers: { 'content-type': 'application/json' } });
  req.end('{}');
  let status = 0;
  const res = { writeHead: (s: number) => ((status = s), res), setHeader: () => {}, end: () => {}, statusCode: 0 };
  await handler!({ person: null, actor: { kind: 'system' } } as never, req as never, res as never, new URL('http://x/api/mac/guard/forget'));
  assert.equal(status || res.statusCode, 200);
  assert.ok(shown.some((t) => /forget the paired phone/.test(t)), 'the Mac was asked (Touch ID there)');
  assert.equal(sl.pairingOf(''), undefined, 'the server drops its copy of the phone pairing');
  assert.equal(sl.overview('').computers.length, 0, 'the Mac logins key and its sealed copies go too');
  await until('the login dialog closed on the Mac', () => loginsmac._state().showing === null && loginsmac._state().queue.length === 0);
});
