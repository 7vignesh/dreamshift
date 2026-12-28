// Website logins one item per approval (itemlogins.ts, itemsonmac.ts, macitemlogins.ts): the Mac's sync, an approval
// that hands over exactly the approved items (snapshots opened on the phone), the signed release and change texts the
// Mac checks itself (wrong key, wrong grant, replay, expired), and changes made with op without a secret on its
// command line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH, generateKeyPairSync, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-items-'));
process.env.TASKDESK_DATA = dir;
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.TASKDESK_MAC_GUARD_FILE = path.join(dir, 'mac-guard.json');
process.env.TASKDESK_LOGINS_TOKENS = path.join(dir, 'logins-tokens.json');
process.env.TASKDESK_LOGINS_DONE = path.join(dir, 'logins-done.json');
process.env.TASKDESK_LOGINS_SEEN = path.join(dir, 'logins-seen.json');

// The phone: a logins key (ECDH, opens snapshots) and a Mac guard key (ECDSA, signs).
const loginsKey = createECDH('prime256v1');
const LOGINS_PUB = loginsKey.generateKeys().toString('base64');
const guard = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = guard.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
const GUARD_PUB = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
const phoneSign = (text: string | Buffer) => sign('sha256', typeof text === 'string' ? Buffer.from(text, 'utf8') : text, { key: guard.privateKey, dsaEncoding: 'der' }).toString('base64');
// What the iPhone signs since the review of #367: 0xFF + prefix + text (old builds sign only UTF-8 strings).
const shownSign = (text: string) => phoneSign(Buffer.concat([Buffer.from([0xff]), Buffer.from(`taskdesk-logins/shown/v2\n${text}`, 'utf8')]));
const otherGuard = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const strangerSign = (text: string) => sign('sha256', Buffer.from(text, 'utf8'), { key: otherGuard.privateKey, dsaEncoding: 'der' }).toString('base64');
fs.writeFileSync(process.env.TASKDESK_MAC_GUARD_FILE, JSON.stringify({ mac: 'm'.repeat(24), key: GUARD_PUB }));

const sl = await import('./sitelogins.ts');
const il = await import('./itemlogins.ts');
const sealed = await import('./sealed.ts');
const onServer = await import('./itemsonmac.ts');
const mac = await import('./macitemlogins.ts');
const vsdk = await import('./vaultsdk.ts');

// A fake 1Password SDK (vaultsdk.ts runs the real one): each call becomes the op call these tests describe, so the
// fakes below answer in op's JSON (list, get, create/edit with a template, delete with --archive).
type Runner = (token: string, args: string[]) => Promise<string>;
let runner: Runner = async () => '[]';
const setRun = (fn: Runner) => void (runner = fn);
const vaultOfToken: Record<string, string> = {};
const sdkItem = (o: Record<string, unknown>) => {
  const fields = ((o.fields as Record<string, unknown>[]) ?? []).map((f) => ({ id: f.purpose === 'USERNAME' ? 'username' : f.purpose === 'PASSWORD' ? 'password' : String(f.id ?? ''), title: String(f.label ?? f.id ?? ''), fieldType: f.type === 'CONCEALED' || f.purpose === 'PASSWORD' ? 'Concealed' : f.type === 'OTP' ? 'Totp' : f.type === 'CREDIT_CARD_NUMBER' ? 'CreditCardNumber' : f.type === 'MONTH_YEAR' ? 'MonthYear' : 'Text', value: String(f.value ?? '') }));
  return { id: String(o.id), title: String(o.title ?? ''), category: o.category === 'CREDIT_CARD' ? 'CreditCard' : 'Login', vaultId: '', fields, sections: [], notes: '', tags: [], websites: ((o.urls as { href: string }[]) ?? []).map((u) => ({ url: u.href, label: '', autofillBehavior: 'AnywhereOnWebsite' })), version: 1, files: [], createdAt: new Date(0), updatedAt: new Date(String(o.updated_at ?? 0)) };
};
const tmpl = (o: unknown) => {
  const f = path.join(dir, `tpl-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify(o));
  return f;
};
const fakeSdk = {
  Secrets: { generatePassword: () => ({ password: 'G'.repeat(28) }) },
  createClient: async ({ auth }: { auth: string }) => {
    const vault = vaultOfToken[auth] ?? 'Privat';
    const run = (args: string[]) => runner(auth, args);
    return {
      vaults: { list: async () => [{ id: vault, title: vault }] },
      items: {
        list: async (v: string) => (JSON.parse(await run(['item', 'list', '--vault', v, '--format', 'json'])) as Record<string, unknown>[]).map((o) => ({ ...sdkItem(o), state: 'active' })),
        get: async (v: string, id: string) => sdkItem(JSON.parse(await run(['item', 'get', id, '--vault', v, '--format', 'json', '--reveal']))),
        getAll: async (v: string, ids: string[]) => ({ individualResponses: await Promise.all(ids.map(async (id) => ({ content: sdkItem(JSON.parse(await run(['item', 'get', id, '--vault', v, '--format', 'json', '--reveal']))) }))) }),
        create: async (pr: Record<string, unknown>) => ({ id: (JSON.parse(await run(['item', 'create', '--vault', String(pr.vaultId), '--template', tmpl(pr), '--format', 'json'])) as { id: string }).id }),
        put: async (it: Record<string, unknown>) => ({ id: (JSON.parse(await run(['item', 'edit', String(it.id), '--vault', String(it.vaultId || vault), '--template', tmpl(it), '--format', 'json'])) as { id: string }).id ?? it.id }),
        delete: async (v: string, id: string) => void (await run(['item', 'delete', id, '--vault', v])),
        archive: async (v: string, id: string) => void (await run(['item', 'delete', id, '--vault', v, '--archive'])),
      },
    };
  },
};
vsdk._setSdk(async () => fakeSdk);
const flow = await import('./loginflow.ts');

const PERSON = 'alice';
const PASSWORD = ['fake', 'tk', 'pass', '3'].join('-');
const NEW_PASSWORD = ['fake', 'new', 'pass', '8'].join('-');
const ids = { tk: 'aaaaaaaaaatkkasse1', check: 'bbbbbbbbbbcheck241', other: 'ccccccccccother001' };
const items: Record<string, { id: string; title: string; url: string; user: string; password: string }> = {
  [ids.tk]: { id: ids.tk, title: 'TK', url: 'https://tk.de/login', user: 'alice@example.com', password: PASSWORD },
  [ids.check]: { id: ids.check, title: 'Check24', url: 'https://check24.de', user: 'alice@example.com', password: PASSWORD },
  [ids.other]: { id: ids.other, title: 'Other TK', url: 'https://tk.de', user: 'second@example.com', password: PASSWORD },
};
const opJson = (it: (typeof items)[string]) => JSON.stringify({ id: it.id, title: it.title, category: 'LOGIN', urls: [{ href: it.url }], fields: [{ id: 'username', purpose: 'USERNAME', value: it.user }, { id: 'password', purpose: 'PASSWORD', type: 'CONCEALED', value: it.password }] });
const calls: { token: string; args: string[]; template?: string }[] = [];
setRun(async (token, args) => {
  const tpl = args.indexOf('--template');
  calls.push({ token, args, ...(tpl >= 0 ? { template: fs.readFileSync(args[tpl + 1], 'utf8') } : {}) });
  if (args[0] === 'item' && args[1] === 'list') return JSON.stringify(Object.values(items).map((i) => ({ id: i.id, title: i.title, category: 'LOGIN', urls: [{ href: i.url }], additional_information: i.user, updated_at: '2026-11-28T10:00:00Z', version: 1 })));
  if (args[0] === 'item' && args[1] === 'get') return opJson(items[args[2]]);
  if (args[0] === 'item' && (args[1] === 'create' || args[1] === 'edit')) return JSON.stringify({ id: args[1] === 'create' ? 'ddddddddddnew00001' : args[2] });
  if (args[0] === 'item' && (args[1] === 'delete' || args[1] === 'move')) return '';
  throw new Error(`unexpected op ${args.join(' ')}`);
});
const TOKEN = `ops_${'M'.repeat(60)}`;
mac._setGetToken(async (slug) => (slug === 'privat' ? TOKEN : null));
fs.writeFileSync(process.env.TASKDESK_LOGINS_TOKENS, JSON.stringify({ vaults: [{ name: 'Privat', account: 'my.1password.eu', role: 'item' }] }));
onServer._setGuardOn(() => true);

const keyText = JSON.stringify({ key: LOGINS_PUB, kind: 'logins-key', v: 1 });
sl.setPhoneKey(PERSON, LOGINS_PUB, { text: keyText, signature: phoneSign(keyText) });
const sent: Record<string, unknown>[] = [];
const send = (m: Record<string, unknown>) => {
  sent.push(m);
  if (m.t === 'items-sync') void onServer.onItemsEvent(PERSON, m);
};

test('the Mac syncs the lists (usernames, no secrets) through the SDK, with or without an iPhone', async () => {
  // No phone key needed: the Mac works on its own.
  assert.equal(mac.setConfig({ person: PERSON }), true);
  mac._resetSyncClock();
  await mac.syncNow(send);
  const v = sl.vaultsOf(PERSON).find((x) => x.slug === 'privat')!;
  assert.equal(v.tier, 'item');
  assert.equal(v.index?.length, 3);
  assert.equal(v.index?.find((i) => i.id === ids.tk)?.user, 'alice@example.com', 'usernames are listed for item vaults');
  assert.equal(v.snaps, undefined, 'no copies of secrets on the server any more');
  // No secret in what the server stores.
  assert.ok(!fs.readFileSync(path.join(dir, 'site-logins.json'), 'utf8').includes(PASSWORD));
  // A second sync reads only what changed (nothing): one list, no item get.
  calls.length = 0;
  mac._resetSyncClock();
  await mac.syncNow(send);
  assert.equal(calls.filter((c) => c.args[1] === 'get').length, 0);
  // Copies from before the SDK rebuild are dropped at the next sync.
  sl.vaultsOf(PERSON).find((x) => x.slug === 'privat')!.snaps = { [ids.tk]: sealed.seal(LOGINS_PUB, 'x', Buffer.from('a')) };
  mac._resetSyncClock();
  await mac.syncNow(send);
  assert.equal(sl.vaultsOf(PERSON).find((x) => x.slug === 'privat')!.snaps, undefined);
});

test('a restart does not read the vault again (the record is in a file, no secrets)', async () => {
  const gets = () => calls.filter((c) => c.args[1] === 'get').length;
  // A restart: the record comes back from the file (setConfig loads it).
  assert.ok(mac.setConfig({ person: PERSON }));
  calls.length = 0;
  mac._resetSyncClock();
  await mac.syncNow(send);
  assert.equal(gets(), 0, 'nothing read again after a restart');
  const file = fs.readFileSync(process.env.TASKDESK_LOGINS_SEEN!, 'utf8');
  assert.ok(file.includes(ids.tk));
  assert.ok(!file.includes(PASSWORD), 'no secret in the record');
});

test('an approval on the phone hands over exactly the approved items it read itself, never the rest of the vault', async () => {
  // The setup sealed this vault's token to the phone (logins-setup.ts --item / --phone).
  sl.setPhoneToken(PERSON, { name: 'Privat', account: 'my.1password.eu', sealed: sealed.seal(LOGINS_PUB, TOKEN, sealed.aadFor('keep', PERSON, 'privat')) });
  const { grant } = sl.requestLogin({ person: PERSON, taskId: 't1', taskTitle: 'Steuer', reason: 'Bescheinigung holen', site: 'tk.de', host: 'tk.de', vaults: ['privat'] });
  assert.deepEqual(grant.items.map((i) => i.id).sort(), [ids.other, ids.tk].sort(), 'the site matches name concrete items');
  const view = sl.phoneView(PERSON).grants.find((g) => g.id === grant.id) as unknown as { itemTokens: Record<string, { v: 2; epk: string; box: string; kid: string }>; signText: string; snaps?: unknown };
  assert.equal(view.snaps, undefined);
  // The phone gets its sealed token of exactly this request's vault and opens it itself.
  assert.deepEqual(Object.keys(view.itemTokens), ['privat']);
  assert.equal(sealed.open(loginsKey.getPrivateKey(), LOGINS_PUB, view.itemTokens.privat, sealed.aadFor('keep', PERSON, 'privat')), TOKEN);
  const release = JSON.parse(view.signText) as { kind: string; items: { title: string }[] };
  assert.equal(release.kind, 'logins-release');
  assert.ok(release.items.every((i) => i.title), 'the titles are signed too');
  // The phone read the item it approves itself (OnePassword.swift); an item outside the request is never taken.
  const opened = { [`privat/${ids.tk}`]: { username: 'alice@example.com', password: PASSWORD }, [`privat/${ids.check}`]: { password: 'smuggled' } };
  const after = await onServer.approveOnPhone(PERSON, grant.id, { rev: grant.rev, items: opened, text: view.signText, signature: shownSign(view.signText) });
  assert.equal(after.state, 'active');
  assert.equal(sl.secretsOf(grant.id, `privat/${ids.tk}`)?.password, PASSWORD);
  assert.equal(sl.secretsOf(grant.id, `privat/${ids.check}`), null, 'an item outside the request is not taken');
});

test('an item with nothing to type (passkey only) ends the request with that reason, not "not handed over"', async () => {
  const { grant } = sl.requestLogin({ person: PERSON, taskId: 't-empty', taskTitle: 'Network', reason: 'Sign in', site: 'tk.de', host: 'tk.de', vaults: ['privat'] });
  const view = sl.phoneView(PERSON).grants.find((g) => g.id === grant.id) as unknown as { signText: string };
  const opened = Object.fromEntries(grant.items.map((i) => [`privat/${i.id}`, {}]));
  const after = await onServer.approveOnPhone(PERSON, grant.id, { rev: grant.rev, items: opened, text: view.signText, signature: shownSign(view.signText) });
  assert.equal(after.state, 'ended');
  assert.match(String(after.error), /has no username, password or one-time code/);
});

test('the Mac reads live only for a release the trusted iPhone signed, once, for its grant', async () => {
  const { grant } = sl.requestLogin({ person: PERSON, taskId: 't2', taskTitle: 'Vergleich', reason: 'Tarif ansehen', site: 'check24.de', host: 'check24.de', vaults: ['privat'] });
  const text = sl.signTextOf(grant)!;
  assert.equal((await mac.onRead({ grant: grant.id, text, signature: strangerSign(text) })).ok, false, 'another key');
  assert.equal((await mac.onRead({ grant: 'login_000000000000', text, signature: shownSign(text) })).ok, false, 'another grant');
  assert.equal((await mac.onRead({ grant: grant.id, text, signature: phoneSign(text) })).ok, false, 'an old iPhone that signed the bare text (and showed the server\'s words)');
  // A server that hands an old build the prefix as part of the text: such a build signs only UTF-8, never 0xFF.
  assert.equal((await mac.onRead({ grant: grant.id, text, signature: phoneSign(`taskdesk-logins/shown/v2\n${text}`) })).ok, false, 'an old iPhone tricked into signing the prefix');
  assert.equal((await mac.onRead({ grant: grant.id, text: ` ${text}`, signature: shownSign(` ${text}`) })).ok, false, 'a text that is not canonical');
  const sig = shownSign(text);
  const r = await mac.onRead({ grant: grant.id, text, signature: sig });
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.items as object), [`privat/${ids.check}`]);
  assert.equal((await mac.onRead({ grant: grant.id, text, signature: sig })).ok, false, 'a signature works once');
  const shownBase = { id: grant.id, rev: grant.rev, person: PERSON, task: 'Vergleich', reason: 'Tarif ansehen', minutes: 120, sites: ['check24.de'], vaults: { privat: { name: 'Privat', account: 'my.1password.eu' } } };
  const old = il.releaseText({ ...shownBase, items: [{ vault: 'privat', id: ids.check, title: 'Check24', host: 'check24.de', itemHost: 'check24.de' }], notAfter: Date.now() - 1 });
  assert.equal((await mac.onRead({ grant: grant.id, text: old, signature: shownSign(old) })).ok, false, 'expired');
  // A server that shows "Check24" but names the TK item: the phone signed the title, the Mac reads the real item.
  const lie = il.releaseText({ ...shownBase, items: [{ vault: 'privat', id: ids.tk, title: 'Check24', host: 'check24.de', itemHost: 'check24.de' }], notAfter: Date.now() + 60_000 });
  const r2 = await mac.onRead({ grant: grant.id, text: lie, signature: shownSign(lie) });
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.items, {});
});

test('a change: the phone signs exactly it, the Mac runs it without a secret on the command line', async () => {
  const change = il.cleanChange({ op: 'edit', vault: 'privat', item: ids.tk, fields: { password: NEW_PASSWORD, username: 'neu@example.com' } });
  const g = sl.requestChange({ person: PERSON, taskId: 't3', taskTitle: 'Konto', reason: 'Passwort geändert', change });
  assert.ok(g.lines?.some((l) => l.includes('alice@example.com → neu@example.com')));
  assert.ok(!(g.lines ?? []).join(' ').includes(NEW_PASSWORD), 'the person sees no password');
  const text = sl.signTextOf(g)!;
  // A server that swaps the change after the signature gets nothing.
  const swapped = text.replace('neu@example.com', 'evil@example.com');
  assert.equal(il.readChange(GUARD_PUB, swapped, shownSign(text), Date.now(), NEW_PASSWORD), null);
  // The signed text holds no password, only its hash; the phone never gets it.
  assert.ok(!text.includes(NEW_PASSWORD));
  const after = sl.approvingChange(PERSON, g.id, g.rev, 'phone', { text, signature: shownSign(text) });
  assert.equal(after.state, 'approving');
  calls.length = 0;
  assert.equal((await mac.onChange({ grant: g.id, text, signature: shownSign(text), secrets: { password: 'another-password-1' } }, () => {})).ok, false, 'a password the phone did not sign');
  const r = await mac.onChange({ grant: g.id, text, signature: shownSign(text), secrets: { password: NEW_PASSWORD } }, () => {});
  assert.equal(r.ok, true);
  const edit = calls.find((c) => c.args[1] === 'edit')!;
  assert.ok(!edit.args.join(' ').includes(NEW_PASSWORD), 'no password in argv');
  assert.ok(edit.template?.includes(NEW_PASSWORD) && edit.template.includes('neu@example.com'));
  const done = sl.changeDone(PERSON, g.id, r as { ok: boolean });
  assert.equal(done?.state, 'ended');
  assert.equal(done?.endedBy, 'used');
  // Made: the password is gone from the request (memory and file); what it changed stays readable.
  assert.equal((done?.change as { fields: { password?: string } }).fields.password, undefined);
  assert.ok(!fs.readFileSync(path.join(dir, 'site-logins.json'), 'utf8').includes(NEW_PASSWORD), 'no password on disk');
  assert.ok(done?.lines?.length);
});

test('a denied change keeps no password and no one-time-code secret', () => {
  const OTP = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const g = sl.requestChange({ person: PERSON, taskId: 't3b', taskTitle: 'Konto', reason: 'Neues Konto', change: il.cleanChange({ op: 'create', vault: 'privat', fields: { title: 'Neu', url: 'https://example.net', username: 'n@example.net', password: 'pw-not-to-keep-1', otp: OTP } }) });
  assert.ok(fs.readFileSync(path.join(dir, 'site-logins.json'), 'utf8').includes(OTP), 'kept while it waits for a decision');
  sl.denyLogin(PERSON, g.id, 'phone');
  const file = fs.readFileSync(path.join(dir, 'site-logins.json'), 'utf8');
  assert.ok(!file.includes(OTP) && !file.includes('pw-not-to-keep-1'));
  assert.ok(sl.getLoginGrant(g.id)?.lines?.some((l) => l.includes('One-time code')));
});

test('create with a generated password, delete to the archive; bad changes are refused before anyone is asked', async () => {
  calls.length = 0;
  const made = await mac.makeChange(il.cleanChange({ op: 'create', vault: 'privat', fields: { title: 'Neu', url: 'https://example.org', username: 'x@example.org', generate: true } }));
  assert.deepEqual(made, { ok: true, item: 'ddddddddddnew00001' });
  // 1Password's own generator made the password (the SDK's Secrets.generatePassword), never the agent.
  const made1 = JSON.parse(calls[0].template!) as { fields: { id: string; value: string }[] };
  assert.equal(made1.fields.find((f) => f.id === 'password')?.value, 'G'.repeat(28));
  calls.length = 0;
  await mac.makeChange(il.cleanChange({ op: 'delete', vault: 'privat', item: ids.other }));
  assert.deepEqual(calls[0].args.slice(0, 2), ['item', 'delete']);
  assert.ok(calls[0].args.includes('--archive'));
  assert.throws(() => il.cleanChange({ op: 'edit', vault: 'privat', item: ids.tk, fields: { url: 'javascript:alert(1)' } }));
  assert.throws(() => il.cleanChange({ op: 'create', vault: 'privat', fields: { password: 'x', generate: true, title: 'a' } }));
  assert.throws(() => sl.requestChange({ person: PERSON, taskId: 't4', taskTitle: 'x', reason: 'weil', change: il.cleanChange({ op: 'delete', vault: 'privat', item: 'zzzzzzzzzznotthere' }) }));
});

test('login_list searches title, site and username of item vaults', async () => {
  const r = await flow.loginList({ person: PERSON, taskId: 't5', taskTitle: 'x', name: 'Alice' }, undefined, { tab: async () => null, fill: async () => ({ ok: false, filled: [] }) } as never, 'check');
  assert.match(r.text, /Check24/);
  assert.doesNotMatch(r.text, /TK \(/);
  assert.match(r.text, /vault privat/);
});

// ---------- changes in a free vault (the "Server is not set up for this iPhone" bug, 28.11.) ----------

const FREE_RO = `ops_${'R'.repeat(60)}`;
const FREE_RW = `ops_${'W'.repeat(60)}`;
vaultOfToken[FREE_RW] = 'Server';
const freeItem = { id: 'eeeeeeeeeefree0001', title: 'Canva', hosts: ['canva.com'], user: 'team@example.com' };
const setUpFree = () => {
  sl.putVault(PERSON, { name: 'Server', account: 'company.1password.eu', tier: 'free', token: FREE_RO, index: [freeItem] });
  // An on-request vault of the same account (sealed to the phone only): never a change target.
  const reqToken = `ops_${'Q'.repeat(60)}`;
  sl.putVault(PERSON, { name: 'Server Prod', account: 'company.1password.eu', tier: 'request', sealed: sealed.seal(LOGINS_PUB, reqToken, sealed.aadFor('release', PERSON, 'server-prod')), tokenHash: 'a'.repeat(64), index: [] });
  // The Mac's own read+write token for the free vault (logins-setup.ts --free since login_change).
  fs.writeFileSync(process.env.TASKDESK_LOGINS_TOKENS!, JSON.stringify({ vaults: [{ name: 'Privat', account: 'my.1password.eu', role: 'item' }, { name: 'Server', account: 'company.1password.eu', role: 'free' }] }));
  mac._setGetToken(async (slug) => (slug === 'privat' ? TOKEN : slug === 'server' ? FREE_RW : null));
};
const createInFree = (taskId: string) => sl.requestChange({ person: PERSON, taskId, taskTitle: 'Konto', reason: 'Neues Konto angelegt', change: il.cleanChange({ op: 'create', vault: 'server', fields: { title: 'Neu', url: 'https://example.org', username: 'x@example.org', generate: true } }) });

test('a change in a free vault asks the phone for no vault token: it signs the change, the Mac makes it with its own token', async () => {
  setUpFree();
  const g = createInFree('f1');
  assert.deepEqual(g.vaults, ['server']);
  const view = sl.phoneView(PERSON).grants.find((x) => x.id === g.id) as unknown as { kind: string; vaults: string[]; sealed: Record<string, unknown>; signText: string | null; vaultNames: Record<string, string> };
  assert.equal(view.kind, 'change');
  // iPhone builds before login_change opened a sealed token for every listed vault and failed on the free one.
  assert.deepEqual(view.vaults, [], 'no vault for the phone to open');
  assert.deepEqual(view.sealed, {}, 'no sealed box');
  assert.equal(view.vaultNames.server, 'Server');
  assert.ok(view.signText);
  // Such an old build sends no signature: the answer says what to do, not "not set up".
  await assert.rejects(onServer.approveOnPhone(PERSON, g.id, { rev: g.rev, tokens: {} }), /Update Dreamshift on the phone/);
  const after = await onServer.approveOnPhone(PERSON, g.id, { rev: g.rev, text: view.signText, signature: shownSign(view.signText!) });
  assert.equal(after.state, 'approving', 'the Mac is offline here: the change waits for it');
  calls.length = 0;
  const r = await mac.onChange({ grant: g.id, text: after.signed!.text, signature: after.signed!.signature }, () => {});
  assert.equal(r.ok, true);
  const create = calls.find((c) => c.args[1] === 'create')!;
  assert.equal(create.token, FREE_RW, "the Mac's read+write token, not the server's read-only one");
  assert.ok(create.args.includes('Server'));
  const done = sl.changeDone(PERSON, g.id, r as { ok: boolean; item?: string });
  assert.equal(done?.endedBy, 'used');
  assert.equal(sl.vaultsOf(PERSON).find((v) => v.slug === 'server')?.indexedAt, 0, "the free vault's list is read again");
});

test('a change in a free vault can be approved on the Mac too (Touch ID there)', async () => {
  setUpFree();
  const g = createInFree('f2');
  assert.equal(sl.macAskOf(g), null, 'never shown as a login release on the Mac');
  const ask = onServer.itemsAskOf(g);
  assert.equal(ask.kind, 'change');
  assert.equal(ask.items[0].vaultName, 'Server');
  await onServer.onItemsEvent(PERSON, { t: 'items-local', grant: g.id, rev: g.rev, ok: true, result: { ok: true, item: 'ddddddddddnew00001' } });
  const now = sl.getLoginGrant(g.id)!;
  assert.equal(now.state, 'ended');
  assert.equal(now.by, 'mac');
  assert.equal(now.result?.item, 'ddddddddddnew00001');
});

test('moves between free and item vaults work; on-request vaults and unknown vaults are refused with the right reason', async () => {
  setUpFree();
  // Item vault "Privat" is another account: refused.
  assert.throws(() => sl.requestChange({ person: PERSON, taskId: 'f3', taskTitle: 'x', reason: 'umziehen', change: il.cleanChange({ op: 'move', vault: 'server', item: freeItem.id, to: 'privat' }) }), /same 1Password account/);
  assert.throws(() => sl.requestChange({ person: PERSON, taskId: 'f3', taskTitle: 'x', reason: 'umziehen', change: il.cleanChange({ op: 'move', vault: 'server', item: freeItem.id, to: 'server-prod' }) }), /same 1Password account that the Mac can change/);
  assert.throws(() => sl.requestChange({ person: PERSON, taskId: 'f3', taskTitle: 'x', reason: 'ändern', change: il.cleanChange({ op: 'create', vault: 'server-prod', fields: { title: 'a', generate: true } }) }), /Server Prod is an on-request vault/);
  assert.throws(() => sl.requestChange({ person: PERSON, taskId: 'f3', taskTitle: 'x', reason: 'ändern', change: il.cleanChange({ op: 'create', vault: 'nowhere', fields: { title: 'a', generate: true } }) }), /not a vault of yours/);
  // An item vault of the same account as the free one: the move goes both ways.
  sl.syncItemVaults(PERSON, [{ name: 'Server Items', account: 'company.1password.eu', index: [{ id: 'ffffffffffitem0001', title: 'Item', hosts: ['item.example'] }], full: true }]);
  const there = sl.requestChange({ person: PERSON, taskId: 'f3', taskTitle: 'x', reason: 'umziehen', change: il.cleanChange({ op: 'move', vault: 'server', item: freeItem.id, to: 'server-items' }) });
  assert.equal((sl.phoneView(PERSON).grants.find((x) => x.id === there.id) as unknown as { vaultNames: Record<string, string> }).vaultNames['server-items'], 'Server Items');
  const back = sl.requestChange({ person: PERSON, taskId: 'f3', taskTitle: 'x', reason: 'zurück', change: il.cleanChange({ op: 'move', vault: 'server-items', item: 'ffffffffffitem0001', to: 'server' }) });
  // The Mac answers both (all its vaults); it lacks the token for "Server Items" here, and says what to do.
  const r = await mac.makeChange(back.change!);
  assert.equal(r.ok, false);
  assert.match(r.error!, /no read\+write token for server-items: run the logins setup on the computer again/);
});

test('a change in a vault the Mac reported no token for is refused before anyone is asked', async () => {
  setUpFree();
  // The Mac says which vaults it can change (items-hello, and each sync round).
  await onServer.onItemsEvent(PERSON, { t: 'items-sync', vaults: [], changeable: ['privat'] });
  assert.throws(() => createInFree('f4'), (e: Error) => /no read\+write token for Server yet/.test(e.message) && e.message.includes('--free "company.1password.eu:Server"'));
  await onServer.onItemsEvent(PERSON, { t: 'items-sync', vaults: [], changeable: ['privat', 'server', 'BAD SLUG', 7] });
  assert.equal(createInFree('f5').state, 'pending');
  // The Mac's list: only slugs, only what it has.
  assert.deepEqual(mac.changeable(), ['privat', 'server']);
});

test('one item that fails to read does not stop the sync; it is read again next round, the others are not', async () => {
  items['eeeeeeeeeeflaky0001'] = { id: 'eeeeeeeeeeflaky0001', title: 'Flaky', url: 'https://flaky.example', user: 'x@example.com', password: PASSWORD };
  let failOnce = true;
  setRun(async (_token, args) => {
    if (args[1] === 'list') return JSON.stringify(Object.values(items).map((i) => ({ id: i.id, title: i.title, category: 'LOGIN', urls: [{ href: i.url }], additional_information: i.user, updated_at: '2026-11-28T10:00:00Z', version: 1 })));
    if (args[1] === 'get' && args[2] === 'eeeeeeeeeeflaky0001' && failOnce) {
      failOnce = false;
      throw new Error('1Password: "eeeeeeeeeeflaky0001" isn\'t an item in the "Privat" vault');
    }
    if (args[1] === 'get') return opJson(items[args[2]]);
    return '[]';
  });
  mac._resetSyncClock();
  await mac.syncNow(send);
  const v = () => sl.vaultsOf(PERSON).find((x) => x.slug === 'privat')!;
  assert.ok(v().index?.some((i) => i.id === 'eeeeeeeeeeflaky0001'), 'the list still arrives');
  assert.equal(v().index?.find((i) => i.id === 'eeeeeeeeeeflaky0001')?.user, undefined, 'not read yet: no username');
  mac._resetSyncClock();
  await mac.syncNow(send);
  assert.equal(v().index?.find((i) => i.id === 'eeeeeeeeeeflaky0001')?.user, 'x@example.com', 'read again next round');
});

test('a family-account vault syncs at most hourly, and a rate limit pauses it', async () => {
  mac._resetSyncClock();
  let lists = 0;
  setRun(async (_t, args) => {
    if (args[1] === 'list') {
      lists++;
      throw new Error('1Password: Too many requests. Your client has been rate-limited.');
    }
    return '[]';
  });
  await mac.syncNow(send);
  assert.equal(lists, 1);
  await mac.syncNow(send);
  assert.equal(lists, 1, 'paused after the rate limit (and not due before an hour anyway)');
  mac._resetSyncClock();
});

test('vault ids drop accents instead of splitting the word', async () => {
  const { slugOf } = await import('./onepass.ts');
  assert.equal(slugOf('Privat · geschützt'), 'privat-geschutzt');
  assert.equal(slugOf('Acme (Freigabe)'), 'acme-freigabe');
});

test('a vault whose name only gives the same id is another vault, not the same one set up again', async () => {
  const { slugOf, sameVaultName } = await import('./onepass.ts');
  assert.equal(slugOf('Личное'), slugOf('Работа'));
  assert.equal(sameVaultName('Личное', 'Работа'), false);
  assert.equal(sameVaultName('Privat', ' privat '), true);
});

// ---------- what is shown is what is signed (review of #367, 28.11.) ----------

const restoreMac = () => {
  fs.writeFileSync(process.env.TASKDESK_LOGINS_TOKENS!, JSON.stringify({ vaults: [{ name: 'Privat', account: 'my.1password.eu', role: 'item' }] }));
  mac._setGetToken(async (slug) => (slug === 'privat' ? TOKEN : null));
  setRun(async (token, args) => {
    calls.push({ token, args });
    if (args[1] === 'list') return JSON.stringify(Object.values(items).map((i) => ({ id: i.id, title: i.title, category: 'LOGIN', urls: [{ href: i.url }], additional_information: i.user, updated_at: '2026-11-28T10:00:00Z', version: 1 })));
    if (args[1] === 'get') return opJson(items[args[2]]);
    if (args[1] === 'create' || args[1] === 'edit') return JSON.stringify({ id: args[1] === 'create' ? 'ddddddddddnew00001' : args[2] });
    return '';
  });
};
const changes = () => calls.filter((c) => ['create', 'edit', 'delete', 'move'].includes(c.args[1]));

test('the phone draws a change from the text it signs; a server that shows one change and signs another gets nothing', async () => {
  restoreMac();
  const g = sl.requestChange({ person: PERSON, taskId: 's1', taskTitle: 'Aufräumen', reason: 'altes Konto', change: il.cleanChange({ op: 'delete', vault: 'privat', item: ids.tk }) });
  const text = sl.signTextOf(g)!;
  const p = JSON.parse(text) as { v: number; task: string; reason: string; before: { title: string }; vaults: Record<string, { name: string; account: string }>; change: string };
  assert.equal(p.v, 2);
  assert.deepEqual([p.task, p.reason, p.before.title, p.vaults.privat], ['Aufräumen', 'altes Konto', 'TK', { name: 'Privat', account: 'my.1password.eu' }]);
  // The lines come from the signed text alone (the phone does the same in Swift).
  assert.deepEqual(il.changeLinesOf(p), ['Archive “TK” in Privat (it can be restored from the archive)']);
  // A hacked server: it shows "New login Canva" and signs the delete of TK, telling the phone TK is "Canva".
  const lie = il.changeText({ id: g.id, rev: g.rev, person: PERSON, task: 'x', reason: 'Canva anlegen', change: il.changeJson(il.signedChangeOf(il.cleanChange({ op: 'delete', vault: 'privat', item: ids.tk }))), before: { title: 'Canva' }, vaults: p.vaults, notAfter: Date.now() + 60_000 });
  assert.deepEqual(il.changeLinesOf(JSON.parse(lie)), ['Archive “Canva” in Privat (it can be restored from the archive)'], 'the phone shows what it signs');
  calls.length = 0;
  const r = await mac.onChange({ grant: g.id, text: lie, signature: shownSign(lie) }, () => {});
  assert.equal(r.ok, false);
  assert.match(String(r.error), /is "TK", not "Canva": nothing was changed/);
  assert.equal(changes().length, 0, 'the Mac changed nothing');
  // A vault the text names with another account (or name) than this Mac's own: refused.
  const g2 = sl.requestChange({ person: PERSON, taskId: 's1', taskTitle: 'x', reason: 'weg damit', change: il.cleanChange({ op: 'delete', vault: 'privat', item: ids.other }) });
  const wrongVault = il.changeText({ id: g2.id, rev: g2.rev, person: PERSON, task: 'x', reason: 'y', change: il.changeJson(il.signedChangeOf(g2.change!)), before: { title: 'Other TK' }, vaults: { privat: { name: 'Privat', account: 'company.1password.eu' } }, notAfter: Date.now() + 60_000 });
  const r2 = await mac.onChange({ grant: g2.id, text: wrongVault, signature: shownSign(wrongVault) }, () => {});
  assert.equal(r2.ok, false);
  assert.match(String(r2.error), /not "Privat" \(company\.1password\.eu\)/);
  assert.equal(changes().length, 0);
});

test('a release names the vaults with their accounts, a card its last 4; the Mac refuses a text that does not fit', async () => {
  restoreMac();
  const { grant } = sl.requestLogin({ person: PERSON, taskId: 's2', taskTitle: 'Vergleich', reason: 'Tarif', site: 'check24.de', host: 'check24.de', vaults: ['privat'] });
  const p = JSON.parse(sl.signTextOf(grant)!) as { v: number; sites: string[]; minutes: number; vaults: Record<string, unknown>; task: string };
  assert.deepEqual([p.v, p.sites, p.minutes, p.task], [2, ['check24.de'], 120, 'Vergleich']);
  const base = { id: grant.id, rev: grant.rev, person: PERSON, task: 'x', reason: 'y', minutes: 120, sites: ['check24.de'], items: [{ vault: 'privat', id: ids.check, title: 'Check24', host: 'check24.de', itemHost: 'check24.de' }], notAfter: Date.now() + 60_000 };
  const wrong = il.releaseText({ ...base, vaults: { privat: { name: 'Privat', account: 'other.1password.eu' } } });
  assert.equal((await mac.onRead({ grant: grant.id, text: wrong, signature: shownSign(wrong) })).ok, false, 'another account');
  const noVault = JSON.stringify({ ...JSON.parse(il.releaseText({ ...base, vaults: { privat: { name: 'Privat', account: 'my.1password.eu' } } })), vaults: {} });
  assert.equal(il.readRelease(GUARD_PUB, noVault, shownSign(noVault)), null, 'an item whose vault the text does not name');
  const right = il.releaseText({ ...base, vaults: { privat: { name: 'Privat', account: 'my.1password.eu' } } });
  assert.equal((await mac.onRead({ grant: grant.id, text: right, signature: shownSign(right) })).ok, true);
});

test('Touch ID on the Mac: the dialog is drawn from the Mac\'s own reads; the change runs only after the server says it came first, exactly as shown, once', async () => {
  restoreMac();
  const g = sl.requestChange({ person: PERSON, taskId: 's3', taskTitle: 'Konto', reason: 'neue Adresse', change: il.cleanChange({ op: 'edit', vault: 'privat', item: ids.tk, fields: { username: 'neu2@example.com' } }) });
  const ask = onServer.itemsAskOf(g) as Record<string, unknown>;
  // A hacked server's lines and vault name are not what the Mac shows.
  const shownTexts: string[] = [];
  mac._setConfirm(async (title, info) => (shownTexts.push(`${title}\n${info}`), true));
  const out: Record<string, unknown>[] = [];
  await mac.onAsk({ ...ask, lines: ['New login Canva'], items: [{ vault: 'privat', id: ids.tk, title: 'Canva', host: 'canva.com', vaultName: 'Work' }] }, (m) => out.push(m));
  assert.match(shownTexts[0], /Change “TK” in Privat/);
  assert.match(shownTexts[0], /Username: alice@example\.com → neu2@example\.com/);
  assert.doesNotMatch(shownTexts[0], /Canva|Work/);
  assert.deepEqual(out.map((m) => [m.t, m.ok, m.claim]), [['items-local', true, true]], 'a claim, nothing ran yet');
  calls.length = 0;
  // The phone approved first (a signed change): the Mac's claim loses, the server does not hand it items-run.
  const text = sl.signTextOf(g)!;
  await onServer.approveOnPhone(PERSON, g.id, { rev: g.rev, text, signature: shownSign(text) });
  await onServer.onItemsEvent(PERSON, out[0]);
  assert.equal(sl.getLoginGrant(g.id)!.by, 'phone');
  // Both arrive anyway (a hacked or confused server): it runs once.
  const a = await mac.onChange({ grant: g.id, text, signature: shownSign(text) }, () => {});
  const b = await mac.onRun({ grant: g.id }, () => {});
  const c = await mac.onChange({ grant: g.id, text, signature: shownSign(text) }, () => {});
  assert.equal(a.ok, true);
  assert.deepEqual([b, c], [a, a], 'the first result, nothing runs again');
  assert.equal(changes().length, 1, 'one edit');
});

test('approving on both devices at once runs once; a deny before the Mac\'s claim wins; a deny after the hand-over cannot undo it', async () => {
  restoreMac();
  mac._setConfirm(async () => true);
  // Deny on the phone while the Mac's dialog is open: the claim is refused, the Mac runs nothing.
  const g = sl.requestChange({ person: PERSON, taskId: 's4', taskTitle: 'x', reason: 'neu anlegen', change: il.cleanChange({ op: 'create', vault: 'privat', fields: { title: 'A', url: 'https://a.example', generate: true } }) });
  const out: Record<string, unknown>[] = [];
  await mac.onAsk(onServer.itemsAskOf(g) as Record<string, unknown>, (m) => out.push(m));
  sl.denyLogin(PERSON, g.id, 'phone');
  await onServer.onItemsEvent(PERSON, out[0]);
  assert.equal(sl.getLoginGrant(g.id)!.state, 'denied', 'deny wins over the later Touch ID');
  // The claim won on the server: the change is approving by the Mac, and a deny that comes after the hand-over is
  // refused (the Mac may be running it).
  const g2 = sl.requestChange({ person: PERSON, taskId: 's5', taskTitle: 'x', reason: 'neu anlegen', change: il.cleanChange({ op: 'create', vault: 'privat', fields: { title: 'B', url: 'https://b.example', generate: true } }) });
  const out2: Record<string, unknown>[] = [];
  await mac.onAsk(onServer.itemsAskOf(g2) as Record<string, unknown>, (m) => out2.push(m));
  await onServer.onItemsEvent(PERSON, out2[0]);
  assert.equal(sl.getLoginGrant(g2.id)!.state, 'approving');
  assert.equal(sl.getLoginGrant(g2.id)!.by, 'mac');
  // A second approval (the phone a moment later) is refused: first decision wins.
  const text = il.changeText({ id: g2.id, rev: g2.rev, person: PERSON, task: 'x', reason: 'y', change: il.changeJson(il.signedChangeOf(g2.change!)), before: null, vaults: { privat: { name: 'Privat', account: 'my.1password.eu' } }, notAfter: Date.now() + 60_000 });
  await assert.rejects(onServer.approveOnPhone(PERSON, g2.id, { rev: g2.rev, text, signature: shownSign(text) }), /approving already/);
  sl.markSent(g2.id);
  sl.denyLogin(PERSON, g2.id, 'phone');
  assert.equal(sl.getLoginGrant(g2.id)!.state, 'approving', 'a deny after the hand-over does not pretend to stop it');
  calls.length = 0;
  const [x, y] = await Promise.all([mac.onRun({ grant: g2.id }, () => {}), mac.onChange({ grant: g2.id, text, signature: shownSign(text) }, () => {})]);
  assert.equal(changes().length, 1, 'two paths at the same moment, one create');
  assert.ok(x.ok !== y.ok || x.item === y.item);
  // Before the Mac's claim nothing deny-proof exists: a pending change is denied as before.
  const g3 = sl.requestChange({ person: PERSON, taskId: 's6', taskTitle: 'x', reason: 'neu anlegen', change: il.cleanChange({ op: 'create', vault: 'privat', fields: { title: 'C', url: 'https://c.example', generate: true } }) });
  assert.equal(sl.denyLogin(PERSON, g3.id).state, 'denied');
  assert.equal((await mac.onRun({ grant: g3.id }, () => {})).ok, false, 'not approved here: nothing runs');
});

test('two vaults of the same name in two 1Password accounts do not mix on the Mac', async () => {
  restoreMac();
  await assert.rejects(mac.putToken({ name: 'Privat', account: 'company.1password.eu', token: `ops_${'Z'.repeat(60)}`, role: 'item' }), /same name as "Privat"/);
  // An older list that has both already: the slug is used for nothing.
  fs.writeFileSync(process.env.TASKDESK_LOGINS_TOKENS!, JSON.stringify({ vaults: [{ name: 'Privat', account: 'my.1password.eu', role: 'item' }, { name: 'privat', account: 'company.1password.eu', role: 'item' }] }));
  assert.deepEqual(mac.changeable(), []);
  const r = await mac.makeChange(il.cleanChange({ op: 'delete', vault: 'privat', item: ids.tk }));
  assert.equal(r.ok, false);
  restoreMac();
});

test('the Mac\'s on-request dialog shows the slug of the box it opens next to a name that does not fit it', async () => {
  const lm = await import('./loginsmac.ts');
  const box = { v: 2, epk: 'AAAA', box: 'BBBB', kid: 'x' };
  const base = { id: 'login_0123456789ab', rev: 1, person: PERSON, taskTitle: 't', reason: 'r', sites: ['a.com'], items: [], minutes: 120, sealed: { 'privat-auf-anfrage': box } };
  assert.ok(lm.readAsk({ ...base, vaultNames: { 'privat-auf-anfrage': 'Privat (auf Anfrage)' } }));
  // A renamed vault (its slug stays) or a made-up name: never the name alone.
  assert.deepEqual(lm.readAsk({ ...base, vaultNames: { 'privat-auf-anfrage': 'Work' } })?.vaultNames, { 'privat-auf-anfrage': 'Work (privat-auf-anfrage)' });
  assert.equal(lm.readAsk({ ...base, vaultNames: {} }), null);
});

test('server/shown.cases.json (the iPhone draws the same lines in Swift) is current', async () => {
  const { execFileSync } = await import('node:child_process');
  const out = path.join(dir, 'shown.cases.json');
  execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', 'shown-cases.ts'), out]);
  assert.equal(fs.readFileSync(out, 'utf8'), fs.readFileSync(path.join(import.meta.dirname, 'shown.cases.json'), 'utf8'), 'run node scripts/shown-cases.ts server/shown.cases.json');
  const cases = JSON.parse(fs.readFileSync(out, 'utf8')) as { changes: { text: string }[] };
  assert.ok(cases.changes.every((c) => !c.text.includes('secret-') && !c.text.includes('JBSWY3DP')), 'no password or one-time-code secret in a signed text');
});

test('review fixes: a look-alike title, a duplicate key, a wrong old username, a card without its last 4 all get nothing', async () => {
  restoreMac();
  const { grant } = sl.requestLogin({ person: PERSON, taskId: 's7', taskTitle: 'x', reason: 'Tarif', site: 'tk.de', host: 'tk.de', vaults: ['privat'] });
  const base = { id: grant.id, rev: grant.rev, person: PERSON, task: 'x', reason: 'y', minutes: 120, sites: ['tk.de'], vaults: { privat: { name: 'Privat', account: 'my.1password.eu' } }, notAfter: Date.now() + 60_000 };
  // "Other TK" shown, the TK item named: no longer a prefix match.
  const look = il.releaseText({ ...base, items: [{ vault: 'privat', id: ids.other, title: 'TK', host: 'tk.de', itemHost: 'tk.de' }] });
  assert.equal((await mac.onRead({ grant: grant.id, text: look, signature: shownSign(look) })).ok, false);
  // A login release that names a card's last 4 (or a card release without them): refused as a text.
  const asCard = il.releaseText({ ...base, items: [{ vault: 'privat', id: ids.tk, title: 'TK', host: 'tk.de', itemHost: 'tk.de', last4: '1234' }] });
  assert.equal(il.readRelease(GUARD_PUB, asCard, shownSign(asCard)), null);
  // A change text with a duplicate key: the phone and the Mac might read different values, so the Mac reads none.
  const g = sl.requestChange({ person: PERSON, taskId: 's7', taskTitle: 'x', reason: 'weg', change: il.cleanChange({ op: 'delete', vault: 'privat', item: ids.tk }) });
  const good = sl.signTextOf(g)!;
  const dup = good.replace('"kind":"logins-change"', '"kind":"logins-change","kind":"logins-change"');
  assert.equal(il.readChange(GUARD_PUB, dup, shownSign(dup)), null);
  const inner = JSON.parse(good) as { change: string };
  const dupInner = il.canonical({ ...JSON.parse(good), change: inner.change.replace('"op":"delete"', '"op":"create","op":"delete"') });
  assert.equal(il.readChange(GUARD_PUB, dupInner, shownSign(dupInner)), null);
  // The old username the phone showed must be the item's.
  const g2 = sl.requestChange({ person: PERSON, taskId: 's7', taskTitle: 'x', reason: 'neu', change: il.cleanChange({ op: 'edit', vault: 'privat', item: ids.tk, fields: { username: 'n@example.com' } }) });
  const t2 = il.changeText({ id: g2.id, rev: g2.rev, person: PERSON, task: 'x', reason: 'y', change: il.changeJson(il.signedChangeOf(g2.change!)), before: { title: 'TK', url: 'tk.de', username: 'n@example.com' }, vaults: base.vaults, notAfter: Date.now() + 60_000 });
  calls.length = 0;
  const r = await mac.onChange({ grant: g2.id, text: t2, signature: shownSign(t2) }, () => {});
  assert.equal(r.ok, false);
  assert.match(String(r.error), /another username/);
  assert.equal(changes().length, 0);
  // A deny still wins over a change that only waits for an offline Mac (it never went out).
  const g3 = sl.requestChange({ person: PERSON, taskId: 's8', taskTitle: 'x', reason: 'weg', change: il.cleanChange({ op: 'delete', vault: 'privat', item: ids.check }) });
  const t3 = sl.signTextOf(g3)!;
  await onServer.approveOnPhone(PERSON, g3.id, { rev: g3.rev, text: t3, signature: shownSign(t3) });
  assert.equal(sl.denyLogin(PERSON, g3.id).state, 'denied');
});

// ---------- the iPhone reads and writes 1Password itself (SDK rebuild) ----------

test('a change the phone made itself: only its outcome comes to the server, no Mac involved', async () => {
  restoreMac();
  sl.setPhoneToken(PERSON, { name: 'Privat', account: 'my.1password.eu', sealed: sealed.seal(LOGINS_PUB, TOKEN, sealed.aadFor('keep', PERSON, 'privat')) });
  const g = sl.requestChange({ person: PERSON, taskId: 'p1', taskTitle: 'Konto', reason: 'neues Konto', change: il.cleanChange({ op: 'create', vault: 'privat', fields: { title: 'Neu', url: 'https://example.org', username: 'x@example.org', password: NEW_PASSWORD } }) });
  const view = sl.phoneView(PERSON).grants.find((x) => x.id === g.id) as unknown as { itemTokens: Record<string, unknown>; changeSecrets: { password?: string }; signText: string };
  // The phone gets its token of the vault and the given password (it checks the password against the signed hash).
  assert.deepEqual(Object.keys(view.itemTokens), ['privat']);
  assert.equal(view.changeSecrets.password, NEW_PASSWORD);
  assert.ok(!view.signText.includes(NEW_PASSWORD), 'the signed text still only names its hash');
  calls.length = 0;
  const toMac: Record<string, unknown>[] = [];
  onServer._setNotify((_p, m) => (toMac.push(m), true));
  const after = await onServer.approveOnPhone(PERSON, g.id, { rev: g.rev, result: { ok: true, item: 'ddddddddddnew00002' } });
  // The Mac reads that vault's list at once, so the next step (e.g. deleting the new item) knows it.
  assert.deepEqual(toMac, [{ t: 'items-sync-now', vault: 'privat' }]);
  assert.equal(after.state, 'ended');
  assert.equal(after.result?.item, 'ddddddddddnew00002');
  assert.equal(after.by, 'phone');
  assert.equal(changes().length, 0, 'the Mac made nothing');
  // A failed change on the phone is reported as such.
  const g2 = sl.requestChange({ person: PERSON, taskId: 'p2', taskTitle: 'Konto', reason: 'löschen', change: il.cleanChange({ op: 'delete', vault: 'privat', item: ids.tk }) });
  const failed = await onServer.approveOnPhone(PERSON, g2.id, { rev: g2.rev, result: { ok: false, error: 'The item is "X" in 1Password now' } });
  assert.equal(failed.result?.ok, false);
  assert.equal(failed.endedBy, 'error');
  assert.equal(toMac.length, 1, 'a failed change asks for no new list');
});

test('the phone token is only taken sealed to the phone key, and never for an on-request vault', () => {
  const other = createECDH('prime256v1');
  const otherPub = other.generateKeys().toString('base64');
  assert.throws(() => sl.setPhoneToken(PERSON, { name: 'Privat', account: 'my.1password.eu', sealed: sealed.seal(otherPub, TOKEN, sealed.aadFor('keep', PERSON, 'privat')) }), /does not fit the phone key/);
  assert.throws(() => sl.setPhoneToken(PERSON, { name: 'Privat', account: 'my.1password.eu', sealed: { v: 1, epk: 'x', box: 'y', kid: 'z' } }), /does not fit/);
  assert.throws(() => sl.setPhoneToken(PERSON, { name: 'Server Prod', account: 'company.1password.eu', sealed: sealed.seal(LOGINS_PUB, TOKEN, sealed.aadFor('keep', PERSON, 'server-prod')) }), /on request here/);
  // The token never appears in the server's file in the clear.
  assert.ok(!fs.readFileSync(path.join(dir, 'site-logins.json'), 'utf8').includes(TOKEN));
});

test('vaultops.cjs runs on the iPhone too: its hash in ios/ makes every change start a TestFlight build', async () => {
  const { createHash } = await import('node:crypto');
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const want = fs.readFileSync(path.join(root, 'ios/vaultops.cjs.sha256'), 'utf8').trim();
  const got = createHash('sha256').update(fs.readFileSync(path.join(root, 'server/vaultops.cjs'))).digest('hex');
  assert.equal(want, got, 'server/vaultops.cjs changed: run `sha256sum server/vaultops.cjs | cut -d" " -f1 > ios/vaultops.cjs.sha256`');
});

test('vaultops: logins, cards, and changes in the SDK shapes', async () => {
  const require = (await import('node:module')).createRequire(import.meta.url);
  const ops = require('./vaultops.cjs');
  const login = ops.loginOf({ id: 'aaaaaaaaaa00000001', title: 'GitHub', websites: [{ url: 'https://github.com/login' }, { url: 'javascript:x' }], fields: [{ id: 'username', fieldType: 'Text', value: 'me' }, { id: 'password', fieldType: 'Concealed', value: 'pw' }, { id: 'x', fieldType: 'Totp', value: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' }] });
  assert.deepEqual(login.meta, { id: 'aaaaaaaaaa00000001', title: 'GitHub', hosts: ['github.com'], user: 'me' });
  assert.deepEqual(Object.keys(login.secrets).sort(), ['otp', 'password', 'username']);
  const card = ops.cardOf({ id: 'bbbbbbbbbb00000001', title: 'Visa', fields: [{ id: 'ccnum', fieldType: 'CreditCardNumber', value: '4111 1111 1111 1111' }, { id: 'expiry', fieldType: 'MonthYear', value: '202912' }, { id: 'cvv', title: 'verification number', fieldType: 'Concealed', value: '123' }, { id: 'cardholder', title: 'cardholder name', fieldType: 'Text', value: 'J S' }] });
  assert.deepEqual(card.meta, { id: 'bbbbbbbbbb00000001', title: 'Visa', last4: '1111', exp: '12/2029' });
  assert.deepEqual(card.secrets, { number: '4111111111111111', name: 'J S', expMonth: '12', expYear: '2029', cvc: '123' });
  assert.equal(ops.cardOf({ id: 'c', title: 'x', fields: [] }), null, 'no number, no card');
  // A German 1Password card: an empty "Gültig ab" month-year field before the expiry, the expiry as YYYY/MM.
  const de = ops.cardOf({ id: 'bbbbbbbbbb00000002', title: 'C24', fields: [{ id: 'ccnum', title: 'Nummer', fieldType: 'CreditCardNumber', value: '4111111111111111' }, { id: 'validFrom', title: 'Gültig ab', fieldType: 'MonthYear', value: '' }, { id: 'expiry', title: 'Gültigkeitsdatum', fieldType: 'MonthYear', value: '2029/05' }, { id: 'cvv', title: 'Kartenprüfnummer', fieldType: 'Concealed', value: '321' }] });
  assert.equal(de.meta.exp, '05/2029');
  assert.equal(de.secrets.cvc, '321');
  // Expiry shapes a person makes when they add it later: German and English labels, a text or date field, other
  // value formats; never a "valid from" date, never an unnamed date (it could be an issue date).
  const exp = (fields: Record<string, string>[]) => ops.cardOf({ id: 'bbbbbbbbbb00000003', title: 'X', updatedAt: new Date('2026-11-28T20:22:22Z'), fields: [{ id: 'ccnum', fieldType: 'CreditCardNumber', value: '4111111111111111' }, ...fields] });
  const shapes: [Record<string, string>, string | undefined][] = [
    [{ id: 'expiry', title: 'Ablaufdatum', fieldType: 'MonthYear', value: '203110' }, '10/2031'],
    [{ id: 'a1', title: 'Gültig bis', fieldType: 'Text', value: '10/31' }, '10/2031'],
    [{ id: 'a2', title: 'Valid until', fieldType: 'Text', value: '10.2031' }, '10/2031'],
    [{ id: 'a3', title: 'Verfallsdatum', fieldType: 'Date', value: '2031-10-31' }, '10/2031'],
    [{ id: 'a4', title: 'Expires', fieldType: 'Text', value: '10 / 2031' }, '10/2031'],
    [{ id: 'a5', title: 'Good thru', fieldType: 'Text', value: '2031-10' }, '10/2031'],
    [{ id: 'a6', title: 'Ausgestellt', fieldType: 'Date', value: '2021-10-01' }, undefined],
    [{ id: 'validFrom', title: 'Gültig ab', fieldType: 'MonthYear', value: '202110' }, undefined],
    [{ id: 'a7', title: 'valid from', fieldType: 'Text', value: '10/21' }, undefined],
    [{ id: 'a8', title: 'Ablaufdatum', fieldType: 'Text', value: 'bald' }, undefined],
  ];
  for (const [f, want] of shapes) assert.equal(exp([f]).meta.exp, want, `${f.title}: ${f.value}`);
  // An empty 1Password expiry field and the value in a field added later: the later one counts.
  assert.equal(exp([{ id: 'expiry', title: 'expiry date', fieldType: 'MonthYear', value: '' }, { id: 'a9', title: 'Gültig bis', fieldType: 'Text', value: '10/2031' }]).secrets.expMonth, '10');
  // The item's change time comes along with the secrets (not secret itself): a fill that lacks a value names it.
  assert.equal(exp([]).secrets.changedAt, '2026-11-28T20:22:22.000Z');
  assert.equal(de.secrets.changedAt, undefined);
  // No expiry found: a hint with the candidate fields' labels, types and value shapes, never a digit of a value.
  const none = exp([{ id: 'expiry', title: 'Ablaufdatum', fieldType: 'MonthYear', value: '' }, { id: 'n1', title: 'Karte bis', fieldType: 'Unknown', value: 'Okt 2031' }, { id: 'cvv', title: 'CVV', fieldType: 'Concealed', value: '123' }]);
  assert.equal(none.meta.exp, undefined);
  assert.equal(none.meta.expHint, 'Ablaufdatum (MonthYear): empty; Karte bis (Unknown): xxx 9999');
  // The lists read every card again after the card reader changed, logins only when they changed.
  const listed: string[][] = [];
  const lc = { items: { list: async () => [{ id: 'cccccccccc00000001', title: 'C', category: 'CreditCard', updatedAt: 5 }, { id: 'llllllllll00000001', title: 'L', category: 'Login', updatedAt: 5 }], getAll: async (_v: string, ids: string[]) => (listed.push(ids), { individualResponses: [] }) } };
  await ops.listing(lc, 'v', { cccccccccc00000001: { version: 5, kind: 'card', meta: {} }, llllllllll00000001: { version: 5, kind: 'login', meta: {}, reader: ops.LOGIN_READER } });
  assert.deepEqual(listed, [['cccccccccc00000001']]);
  // A move: copy with the target vault's own client, then the old one goes to the Archive (its files stay there).
  const log: string[] = [];
  const client = (name: string) => ({ items: { get: async () => ({ id: 'i', title: 'T', category: 'Login', fields: [], sections: [], notes: '', tags: [], websites: [] }), create: async (p: { vaultId: string }) => (log.push(`${name} create ${p.vaultId}`), { id: 'new' }), archive: async (v: string, id: string) => void log.push(`${name} archive ${v}/${id}`) } });
  const r = await ops.change({}, { a: { client: client('A'), vaultId: 'va' }, b: { client: client('B'), vaultId: 'vb' } }, { op: 'move', vault: 'a', item: 'i', to: 'b' }, {});
  assert.deepEqual(r, { ok: true, item: 'new' });
  assert.deepEqual(log, ['B create vb', 'A archive va/i']);
  assert.deepEqual(await ops.change({}, {}, { op: 'delete', vault: 'x', item: 'i', archive: true }, {}), { ok: false, error: 'No 1Password vault for x here.' });
});

test('the setup script loads (--help)', async () => {
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', 'logins-setup.ts'), '--help'], { encoding: 'utf8' });
  assert.match(out, /--phone/);
});

// ---------- companion mode: the paired Mac hands its tokens to the iPhone; the iPhone lists and changes alone ----------

test('companion mode: the Mac seals its tokens to the iPhone key the trusted iPhone signed, and only to that', async () => {
  setUpFree();
  mac.setConfig({ person: PERSON });
  mac._resetShared();
  const priv = sl.vaultsOf(PERSON).find((v) => v.slug === 'privat')!;
  delete priv.sealed;
  const needs = sl.phoneNeeds(PERSON);
  assert.ok(needs.includes('privat') && needs.includes('server'), 'item and free vaults without a phone copy');
  assert.ok(!needs.includes('server-prod'), 'never an on-request vault');
  const out: Record<string, unknown>[] = [];
  const relay = (m: Record<string, unknown>) => (out.push(m), void onServer.onItemsEvent(PERSON, m));
  // A key the trusted iPhone did not sign: nothing is sealed to it.
  assert.equal(await mac.shareWithPhone({ key: { publicKey: LOGINS_PUB, text: keyText, signature: strangerSign(keyText) }, phoneNeeds: needs }, relay), 0);
  assert.equal(out.length, 0);
  assert.equal(await mac.shareWithPhone({ key: { publicKey: LOGINS_PUB, text: keyText, signature: phoneSign(keyText) }, phoneNeeds: needs }, relay), 2);
  await new Promise((r) => setImmediate(r));
  assert.ok(!sl.phoneNeeds(PERSON).some((x) => x === 'privat' || x === 'server'), 'both have their copy now (a vault this Mac has no token for stays asked)');
  const free = sl.vaultsOf(PERSON).find((v) => v.slug === 'server')!;
  assert.equal(free.tier, 'free', 'a free vault stays free');
  assert.equal(sealed.open(loginsKey.getPrivateKey(), LOGINS_PUB, free.sealed!, sealed.aadFor('keep', PERSON, 'server')), FREE_RW, 'the read+write token, not the server\'s read-only one');
  assert.equal(sealed.open(loginsKey.getPrivateKey(), LOGINS_PUB, sl.vaultsOf(PERSON).find((v) => v.slug === 'privat')!.sealed!, sealed.aadFor('keep', PERSON, 'privat')), TOKEN);
  // Not again with every round.
  assert.equal(await mac.shareWithPhone({ key: { publicKey: LOGINS_PUB, text: keyText, signature: phoneSign(keyText) }, phoneNeeds: ['privat'] }, relay), 0);
});

test('companion mode: with its copy the iPhone changes a free vault itself, also when the Mac lacks the token', async () => {
  // The Mac says it holds no token for the free vault: before, the change was refused.
  sl.setMacVaults(PERSON, ['privat']);
  const g = createInFree('c1');
  const view = sl.phoneView(PERSON).grants.find((x) => x.id === g.id) as unknown as { itemTokens: Record<string, unknown> };
  assert.ok(view.itemTokens.server, 'the phone gets its copy of the free vault for the change');
  assert.equal(sealed.open(loginsKey.getPrivateKey(), LOGINS_PUB, view.itemTokens.server as never, sealed.aadFor('keep', PERSON, 'server')), FREE_RW);
  sl.denyLogin(PERSON, g.id);
  // A login request in a free vault never hands the phone that token.
  const { grant } = sl.requestLogin({ person: PERSON, taskId: 'c2', taskTitle: 'x', reason: 'Login holen', site: 'canva.com', host: 'canva.com', vaults: ['server'] });
  const lv = sl.phoneView(PERSON).grants.find((x) => x.id === grant.id) as unknown as { itemTokens?: Record<string, unknown> } | undefined;
  assert.ok(!lv?.itemTokens?.server);
});

test('the iPhone sends its own list of a vault it holds a token for; never for one it does not', () => {
  const v = sl.setPhoneList(PERSON, { vault: 'privat', index: [{ id: 'aaaaaaaaaaphone0001', title: 'Neu am iPhone', hosts: ['example.org'], user: 'x@example.org' }], cards: [] });
  assert.deepEqual(v.index?.map((i) => i.title), ['Neu am iPhone']);
  assert.throws(() => sl.setPhoneList(PERSON, { vault: 'server', index: [] }), /free/);
  assert.throws(() => sl.setPhoneList(PERSON, { vault: 'server-prod', index: [] }), /on request/);
  assert.throws(() => sl.setPhoneList(PERSON, { vault: 'nope', index: [] }), /No such vault/);
  const view = sl.phoneView(PERSON) as unknown as { listTokens: Record<string, unknown>; phoneVaults: string[] };
  assert.deepEqual(Object.keys(view.listTokens), ['privat']);
  assert.ok(view.phoneVaults.includes('server'));
});

test('vaultops listing: reads only new or changed items; a failed read keeps the list and says so', async () => {
  const require = (await import('node:module')).createRequire(import.meta.url);
  const ops = require('./vaultops.cjs');
  let gets = 0;
  let fail = false;
  const items = [
    { id: 'aaaaaaaaaa00000001', title: 'GitHub', category: 'Login', websites: [{ url: 'https://github.com' }], updatedAt: '2026-11-29T10:00:00Z', fields: [{ id: 'username', fieldType: 'Text', value: 'me' }] },
    { id: 'bbbbbbbbbb00000001', title: 'Visa', category: 'CreditCard', websites: [], updatedAt: '2026-11-29T10:00:00Z', fields: [{ id: 'ccnum', fieldType: 'CreditCardNumber', value: '4111111111111111' }] },
  ];
  const client = { items: { list: async () => items, getAll: async (_v: string, ids: string[]) => { if (fail) throw new Error('rate limit exceeded'); gets += ids.length; return { individualResponses: ids.map((id) => ({ content: items.find((i) => i.id === id) })) }; } } };
  const first = await ops.listing(client, 'v', {});
  assert.deepEqual(first.index, [{ id: 'aaaaaaaaaa00000001', title: 'GitHub', hosts: ['github.com'], user: 'me' }]);
  assert.deepEqual(first.cards.map((c: { last4: string }) => c.last4), ['1111']);
  assert.equal(gets, 2);
  const again = await ops.listing(client, 'v', first.known);
  assert.equal(gets, 2, 'nothing read again');
  assert.deepEqual(again.index, first.index);
  items[0] = { ...items[0], title: 'GitHub neu', updatedAt: '2026-11-29T11:00:00Z' };
  fail = true;
  const limited = await ops.listing(client, 'v', first.known);
  assert.match(limited.failed, /rate limit/);
  assert.deepEqual(limited.index.map((i: { title: string }) => i.title), ['GitHub neu'], 'listed with what the list says');
  assert.ok(!limited.known.aaaaaaaaaa00000001, 'read again next time');
});

test('a move needs one device that holds both vaults; a token for the phone setup must read exactly one vault', async () => {
  // The iPhone holds Privat and Server; the Mac says it holds only Privat: a move from Privat to Server is the phone's.
  sl.setMacVaults(PERSON, ['privat']);
  const k = sl.phoneKeyOf(PERSON)!;
  const srv = sl.vaultsOf(PERSON).find((v) => v.slug === 'server')!;
  const priv = sl.vaultsOf(PERSON).find((v) => v.slug === 'privat')!;
  assert.ok(sealed.isSealed(srv.sealed, k.publicKey) && sealed.isSealed(priv.sealed, k.publicKey));
  const item = priv.index![0];
  // Different accounts: refused anyway; same account needed for a move. Put both in one account for this check.
  const acc = srv.account;
  srv.account = priv.account;
  const ok = sl.requestChange({ person: PERSON, taskId: 'm1', taskTitle: 'x', reason: 'aufräumen', change: il.cleanChange({ op: 'move', vault: 'privat', item: item.id, to: 'server' }) });
  sl.denyLogin(PERSON, ok.id);
  // Without the phone's copy of the target, the Mac must hold both, and it holds only Privat: refused before asking.
  const box = srv.sealed;
  delete srv.sealed;
  assert.throws(() => sl.requestChange({ person: PERSON, taskId: 'm2', taskTitle: 'x', reason: 'aufräumen', change: il.cleanChange({ op: 'move', vault: 'privat', item: item.id, to: 'server' }) }), /no read\+write token/);
  srv.sealed = box;
  srv.account = acc;
  await assert.rejects(sl.checkOneVault('t', async () => JSON.stringify([{ id: 'a' }, { id: 'b' }])), /reads 2 vaults/);
  await sl.checkOneVault('t', async () => JSON.stringify([{ id: 'a' }]));
});

// ---------- a new Mac without the iPhone's key, an item that is gone (2026-12-02) ----------

const privIds = () => sl.vaultsOf(PERSON).find((v) => v.slug === 'privat')!.index!.map((i) => i.id);

test('a Mac without a paired iPhone: the phone gets a clear error and the change stays open for Touch ID on the Mac', async () => {
  restoreMac();
  const g = sl.requestChange({ person: PERSON, taskId: 'u1', taskTitle: 'Inbox', reason: 'old passkey', change: il.cleanChange({ op: 'delete', vault: 'privat', item: privIds()[0], archive: true }) });
  const text = sl.signTextOf(g)!;
  onServer._setMacGuard(() => ({ on: true, paired: false }));
  try {
    await assert.rejects(onServer.approveOnPhone(PERSON, g.id, { rev: g.rev, text, signature: shownSign(text) }), /not paired with this phone/);
    assert.equal(sl.getLoginGrant(g.id)!.state, 'pending', 'still open: the Mac can approve it');
    // The Mac approves it (Touch ID there): a claim, then items-run.
    await onServer.onItemsEvent(PERSON, { t: 'items-local', grant: g.id, rev: g.rev, ok: true, result: { ok: true, item: privIds()[0] } });
    assert.equal(sl.getLoginGrant(g.id)!.by, 'mac');
  } finally {
    onServer._setMacGuard(() => null);
  }
});

test('an item that is archived already: the Mac says so and the change ends with that reason (not open on the iPhone only)', async () => {
  restoreMac();
  setRun(async (token, args) => {
    calls.push({ token, args });
    if (args[1] === 'get') throw new Error('item is not in an active state');
    return '';
  });
  const g = sl.requestChange({ person: PERSON, taskId: 'u2', taskTitle: 'Inbox', reason: 'old passkey', change: il.cleanChange({ op: 'delete', vault: 'privat', item: privIds()[0], archive: true }) });
  const out: Record<string, unknown>[] = [];
  let asked = false;
  mac._setConfirm(async () => ((asked = true), true));
  await mac.onAsk(onServer.itemsAskOf(g) as Record<string, unknown>, (m) => out.push(m));
  assert.equal(asked, false, 'no Touch ID dialog for an item that is gone');
  assert.deepEqual(out.map((m) => [m.t, m.gone]), [['items-cannot', true]]);
  await onServer.onItemsEvent(PERSON, out[0]);
  const now = sl.getLoginGrant(g.id)!;
  assert.equal(now.state, 'ended');
  assert.equal(now.by, undefined, 'nobody approved it');
  assert.match(String(now.result?.error), /archived or deleted already/);
  // Another error (the network) does not end it: the iPhone can still approve.
  const g2 = sl.requestChange({ person: PERSON, taskId: 'u3', taskTitle: 'Inbox', reason: 'old passkey', change: il.cleanChange({ op: 'delete', vault: 'privat', item: privIds()[0], archive: true }) });
  await onServer.onItemsEvent(PERSON, { t: 'items-cannot', grant: g2.id, gone: false, error: 'network' });
  assert.equal(sl.getLoginGrant(g2.id)!.state, 'pending');
  restoreMac();
});

test('a 1Password rate limit on the Mac: no Touch ID dialog, and the app card says why (not "the dialog is open")', async () => {
  restoreMac();
  mac._resetSyncClock();
  await mac.syncNow(send);
  const { grant } = sl.requestLogin({ person: PERSON, taskId: 'r1', taskTitle: 'Steuer', reason: 'Bescheinigung', site: 'tk.de', host: 'tk.de', vaults: ['privat'] });
  setRun(async (token, args) => {
    calls.push({ token, args });
    if (args[1] === 'get') throw new Error('performing a vault operation: rate limit exceeded');
    return '';
  });
  const out: Record<string, unknown>[] = [];
  let asked = false;
  mac._setConfirm(async () => ((asked = true), true));
  await mac.onAsk(onServer.itemsAskOf(grant) as Record<string, unknown>, (m) => out.push(m));
  assert.equal(asked, false, 'no dialog without the items');
  assert.deepEqual(out.map((m) => [m.t, m.limited]), [['items-cannot', true]]);
  let told = '';
  onServer.onMacNote((p) => void (told = p));
  await onServer.onItemsEvent(PERSON, out[0]);
  assert.equal(told, PERSON);
  assert.match(String(onServer.macNoteOf(grant.id)), /limits reads of this vault/);
  assert.equal(sl.getLoginGrant(grant.id)!.state, 'pending', 'still open: it can be tried again');
  // The vault is paused now: a second ask (a reconnect, a click on Touch ID) asks 1Password nothing, also after a restart.
  const before = calls.length;
  const again: Record<string, unknown>[] = [];
  await mac.onAsk(onServer.itemsAskOf(grant) as Record<string, unknown>, (m) => again.push(m));
  assert.equal(calls.length, before, 'no 1Password call while the vault is paused');
  assert.deepEqual(again.map((m) => [m.t, m.limited]), [['items-cannot', true]]);
  const record = JSON.parse(fs.readFileSync(mac.seenFile(), 'utf8')) as { paused?: Record<string, number> };
  assert.ok((record.paused?.privat ?? 0) > Date.now(), 'the pause is kept across a restart');
  sl.denyLogin(PERSON, grant.id, 'phone');
  assert.equal(onServer.macNoteOf(grant.id), undefined, 'gone with the request');
  mac._resetSyncClock();
  restoreMac();
});

// Last: its good sync of an empty vault replaces the list the tests above use.
test('1Password not reachable (Power Nap, offline): a family vault tries again next round, one log line per stretch', async () => {
  mac._resetSyncClock();
  let lists = 0;
  let down = true;
  setRun(async (_t, args) => {
    if (args[1] === 'list') {
      lists++;
      if (down) throw new Error('1Password: authentication error: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request');
    }
    return '[]';
  });
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.join(' '));
  try {
    await mac.syncNow(send);
    await mac.syncNow(send);
    await mac.syncNow(send);
    assert.equal(lists, 3, 'not held back for an hour: nothing was read');
    assert.equal(logs.filter((l) => /not reachable/.test(l)).length, 1, 'one line for the stretch');
    assert.equal(logs.filter((l) => /sync of .* failed/.test(l)).length, 0);
    down = false;
    await mac.syncNow(send);
    assert.equal(lists, 4);
    assert.ok(logs.some((l) => /reachable again/.test(l)));
    await mac.syncNow(send);
    assert.equal(lists, 4, 'after a good sync a family vault waits its hour again');
  } finally {
    console.log = log;
    mac._resetSyncClock();
  }
});

test('vaultops: a login with nothing to type (passkey only) is marked fill: false, and lists from before read logins once more', async () => {
  const require = (await import('node:module')).createRequire(import.meta.url);
  const ops = require('./vaultops.cjs');
  const passkey = ops.loginOf({ id: 'pppppppppp00000001', title: 'Okta', websites: [{ url: 'https://login.okta.com' }], fields: [{ id: 'notesPlain', fieldType: 'Text', value: '' }] });
  assert.deepEqual(passkey.meta, { id: 'pppppppppp00000001', title: 'Okta', hosts: ['login.okta.com'], fill: false });
  assert.deepEqual(passkey.secrets, {});
  // A username alone, a password alone or a one-time code alone is something to type.
  for (const f of [{ id: 'username', fieldType: 'Text', value: 'me' }, { id: 'password', fieldType: 'Concealed', value: 'pw' }, { id: 'x', fieldType: 'Totp', value: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' }])
    assert.equal(ops.loginOf({ id: 'pppppppppp00000002', title: 'X', websites: [], fields: [f] }).meta.fill, undefined, f.id);
  // A login kept from an older reader (no `reader`) is read once more, so the mark reaches lists made before it.
  const listed: string[][] = [];
  const lc = { items: { list: async () => [{ id: 'llllllllll00000001', title: 'L', category: 'Login', updatedAt: 5 }], getAll: async (_v: string, ids: string[]) => (listed.push(ids), { individualResponses: ids.map((id) => ({ content: { id, title: 'L', category: 'Login', fields: [], websites: [{ url: 'https://l.example.com' }] } })) }) } };
  const r = await ops.listing(lc, 'v', { llllllllll00000001: { version: 5, kind: 'login', meta: { id: 'llllllllll00000001', title: 'L', hosts: ['l.example.com'] } } });
  assert.deepEqual(listed, [['llllllllll00000001']]);
  assert.equal(r.index[0].fill, false);
  assert.equal(r.known.llllllllll00000001.reader, ops.LOGIN_READER);
  await ops.listing(lc, 'v', r.known);
  assert.equal(listed.length, 1, 'read once, not every round');
});

test('vaultops: login_list and login_fill say up front that a passkey-only item has nothing to fill, and nobody is asked', async () => {
  const PK = 'pppppppppptailsc01';
  const before = sl.vaultsOf(PERSON).find((x) => x.slug === 'privat')!.index ?? [];
  sl.setIndex(PERSON, { name: 'Privat', index: [...before, { id: PK, title: 'Okta', hosts: ['login.okta.com'], fill: false }] });
  try {
    assert.equal(sl.vaultsOf(PERSON).find((x) => x.slug === 'privat')!.index!.find((i) => i.id === PK)?.fill, false, 'the server keeps the mark');
    const ctx = { person: PERSON, taskId: 'pk1', taskTitle: 'Network', name: 'Alice' };
    const fills: unknown[] = [];
    const deps = { tab: async () => ({ url: 'https://login.okta.com/login', profile: 'default', targetId: 't' }), fill: async (...a: unknown[]) => (fills.push(a), { ok: true, filled: ['password'] }), waitMs: 50 } as never;
    const list = await flow.loginList(ctx, 'login.okta.com', deps);
    assert.match(list.text, /Okta \(login\.okta\.com\) · Privat \(vault privat\), passkey only, nothing to fill/);
    const grants = sl.loginGrantsOf(PERSON).length;
    for (const args of [{ reason: 'Sign in to the admin console' }, { reason: 'Sign in to the admin console', item_id: PK }]) {
      const r = await flow.loginFill(ctx, args, 'login', deps);
      assert.equal(r.isError, true);
      assert.match(r.text, /"Okta" holds no username, password or one-time code/);
      assert.match(r.text, /passkey/);
      assert.match(r.text, /Sign in with Google/);
    }
    assert.equal(sl.loginGrantsOf(PERSON).length, grants, 'no approval was asked for');
    assert.equal(fills.length, 0);
    // A request for the site (another item of it) never names the passkey-only item.
    assert.throws(() => sl.requestLogin({ person: PERSON, taskId: 'pk2', taskTitle: 'x', reason: 'Sign in', site: 'okta.com', host: 'login.okta.com', vaults: ['privat'] }), /No login for okta\.com/);
    // A free item with nothing to type (its list cannot tell): the fill says the same instead of filling nothing.
    const pk = flow.passkeyOnly('Alice', ['A', 'B'], 'example.com');
    assert.match(pk, /The logins for example\.com \("A", "B"\) hold no username/);
  } finally {
    sl.setIndex(PERSON, { name: 'Privat', index: before });
  }
});

test('a login added in 1Password since the Mac\'s last sync: login_list refresh asks the Mac for the item vaults\' lists now', async () => {
  const toMac: Record<string, unknown>[] = [];
  onServer._setNotify((_p, m) => (toMac.push(m), true));
  assert.deepEqual(onServer.syncItemVaultsNow(PERSON), ['privat', 'server-items'], 'every item vault');
  assert.deepEqual(toMac, [{ t: 'items-sync-now', vault: 'privat' }, { t: 'items-sync-now', vault: 'server-items' }]);
  assert.deepEqual(onServer.syncItemVaultsNow(PERSON, 'Privat'), ['privat'], 'one vault, by name');
  assert.deepEqual(onServer.syncItemVaultsNow(PERSON, 'nope'), [], 'only the vault named');
  // The Mac answers with the new list (items-sync); login_list waits for it and shows the new login.
  const ctx = { person: PERSON, taskId: 'r1', taskTitle: 'x', name: 'Jo' };
  const base = { tab: async () => null, fill: async () => ({ ok: false }) } as unknown as import('./loginflow.ts').FlowDeps;
  const resync = (p: string) => {
    setTimeout(() => sl.syncItemVaults(p, [{ name: 'Privat', account: 'my.1password.eu', index: [{ id: 'eeeeeeeeeeheroku01', title: 'id.heroku.com', hosts: ['id.heroku.com'], user: 'jo@example.org' }] }]), 50);
    return ['privat'];
  };
  const r = await flow.loginList(ctx, 'id.heroku.com', { ...base, resync, resyncMs: 3_000 }, undefined, true);
  assert.match(r.text, /eeeeeeeeeeheroku01/);
  assert.doesNotMatch(r.text, /refresh:/);
  // No Mac connected: the list as it was, and a note saying so.
  const off = await flow.loginList(ctx, undefined, { ...base, resync: () => [], resyncMs: 100 }, undefined, true);
  assert.match(off.text, /Mac is not connected/);
  // The Mac was asked but sent nothing in time.
  const slow = await flow.loginList(ctx, undefined, { ...base, resync: () => ['privat'], resyncMs: 600 }, undefined, true);
  assert.match(slow.text, /no new list yet from the Mac for privat/);
});
