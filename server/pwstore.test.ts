// Dreamshift's own password manager (pwstore.ts): vault levels, sealed fields, the website-login wiring, agent changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH } from 'node:crypto';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pw-'));
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pw-secrets-'));
const sl = await import('./sitelogins.ts');
const sealed = await import('./sealed.ts');
const pw = await import('./pwstore.ts');
const { parseImport } = await import('./pwimport.ts');
const { managerFor, managerOfToken } = await import('./pwmanagers.ts');
const { readLoginToken } = await import('./tokenstore.ts');

const P = 'alice';
const PASSWORD = ['fake', 'pass', 'one', '9'].join('-');
const phone = createECDH('prime256v1');
phone.generateKeys();
const phonePub = phone.getPublicKey().toString('base64');

test('a free vault fills at once: its key is in the service-only store, its items are website logins', async () => {
  const v = pw.createVault(P, { name: 'Agents', level: 'free' });
  assert.equal(v.level, 'free');
  const it = pw.putItem(P, v.slug, { title: 'GitHub', urls: ['https://github.com/login'], username: 'bot@example.com', password: PASSWORD, otp: 'JBSWY3DPEHPK3PXP' });
  // Nothing secret on disk in the clear.
  const raw = fs.readFileSync(path.join(process.env.TASKDESK_DATA!, 'passwords', P, `${v.slug}.json`), 'utf8');
  assert.ok(!raw.includes(PASSWORD) && !raw.includes('bot@example.com'));
  const lv = sl.vaultsOf(P).find((x) => x.slug === v.slug)!;
  assert.equal(lv.manager, 'taskdesk');
  assert.equal(lv.tier, 'free');
  assert.deepEqual(lv.index?.map((m) => [m.title, m.hosts[0], m.user]), [['GitHub', 'github.com', 'bot@example.com']]);
  const token = readLoginToken(P, v.slug)!;
  assert.equal(managerOfToken(token), 'taskdesk');
  const m = await managerFor('taskdesk');
  const got = await m.getItem(token, v.name, it.id);
  assert.deepEqual(got.secrets, { username: 'bot@example.com', password: PASSWORD, otp: 'JBSWY3DPEHPK3PXP' });
  assert.equal(pw.revealItem(P, v.slug, it.id).password, PASSWORD);
  // The current code, never the secret: RFC 6238's SHA-1 vector at 59 s gives …287082 for its 20-byte key; ours is
  // the usual JBSWY3DPEHPK3PXP, so only shape and timing are checked here.
  const c = pw.itemCode(P, v.slug, it.id, 59_000);
  assert.match(c.code, /^\d{6}$/);
  assert.deepEqual([c.left, c.period], [1, 30]);
  assert.ok(!JSON.stringify(c).includes('JBSWY3DPEHPK3PXP'));
  assert.equal(pw.itemCode(P, v.slug, it.id, 60_000).left, 30);
});

test('a vault that asks: the key is only sealed to the phone for release, and what the phone hands back opens it', async () => {
  sl.setPhoneKey(P, phonePub, undefined);
  const v = pw.createVault(P, { name: 'Private', level: 'approval' });
  const it = pw.putItem(P, v.slug, { title: 'Bank', urls: ['bank.example.com'], username: 'alice', password: PASSWORD });
  const card = pw.putItem(P, v.slug, { kind: 'card', title: 'Visa', card: { number: '4111 1111 1111 1111', expMonth: '7', expYear: '29', cvc: '123' } });
  assert.equal(readLoginToken(P, v.slug), null);
  assert.throws(() => pw.revealItem(P, v.slug, it.id), /only opens on your phone/);
  const lv = sl.vaultsOf(P).find((x) => x.slug === v.slug)!;
  assert.equal(lv.tier, 'request');
  // Usernames of vaults that ask stay off the server.
  assert.equal(lv.index?.[0].user, undefined);
  assert.deepEqual(lv.cards?.map((c) => [c.last4, c.exp]), [['1111', '07/2029']]);
  const token = sealed.open(phone.getPrivateKey(), phonePub, lv.sealed!, sealed.aadFor('release', P, v.slug));
  assert.equal(sl.tokenHashOf(token), lv.tokenHash);
  const m = await managerFor('taskdesk');
  assert.equal((await m.getItem(token, v.name, it.id)).secrets.password, PASSWORD);
  assert.equal((await m.getCard(token, v.name, card.id)).secrets?.number, '4111111111111111');
  // The keep copy is the phone's own (a release AAD does not open it).
  const stored = pw.storedVaults(P).find((x) => x.slug === v.slug)!;
  assert.throws(() => sealed.open(phone.getPrivateKey(), phonePub, stored.keep!, sealed.aadFor('release', P, v.slug)));
  assert.equal(sealed.open(phone.getPrivateKey(), phonePub, stored.keep!, sealed.aadFor('keep', P, v.slug)), token);
});

test('a key of another vault, or a made-up one, opens nothing', async () => {
  const m = await managerFor('taskdesk');
  const fake = pw._tokenOf(P, 'agents', createECDH('prime256v1').generateKeys() && Buffer.alloc(32, 7));
  await assert.rejects(m.listItems(fake, 'Agents'), /does not open/);
  const other = readLoginToken(P, 'agents')!;
  assert.throws(() => pw.revealItem(P, 'private', 'x', other), /another vault/);
});

test('levels: up works here, down only with the key', () => {
  const v = pw.createVault(P, { name: 'Moving', level: 'free' });
  pw.setLevel(P, v.slug, 'approval');
  assert.equal(sl.vaultsOf(P).find((x) => x.slug === v.slug)?.tier, 'request');
  assert.equal(readLoginToken(P, v.slug), null);
  assert.throws(() => pw.setLevel(P, v.slug, 'free'), /Only your phone/);
  pw.setLevel(P, v.slug, 'never');
  assert.equal(sl.vaultsOf(P).find((x) => x.slug === v.slug), undefined);
  // The phone hands the key back: down again.
  const keep = pw.storedVaults(P).find((x) => x.slug === v.slug)!.keep!;
  const token = sealed.open(phone.getPrivateKey(), phonePub, keep, sealed.aadFor('keep', P, v.slug));
  pw.setLevel(P, v.slug, 'free', token);
  assert.equal(sl.vaultsOf(P).find((x) => x.slug === v.slug)?.tier, 'free');
  assert.ok(readLoginToken(P, v.slug));
});

test('setLevel preserves the vault card index across tier changes', () => {
  const v = pw.createVault(P, { name: 'CardsMove', level: 'free' });
  pw.putItem(P, v.slug, { kind: 'card', title: 'Amex', card: { number: '4111 1111 1111 4242', expMonth: '8', expYear: '30', cvc: '123' } });
  pw.setLevel(P, v.slug, 'approval');
  assert.deepEqual(sl.vaultsOf(P).find((x) => x.slug === v.slug)?.cards?.map((c) => c.last4), ['4242']);
  pw.setLevel(P, v.slug, 'never');
  const keep = pw.storedVaults(P).find((x) => x.slug === v.slug)!.keep!;
  const token = sealed.open(phone.getPrivateKey(), phonePub, keep, sealed.aadFor('keep', P, v.slug));
  pw.setLevel(P, v.slug, 'approval', token);
  assert.deepEqual(sl.vaultsOf(P).find((x) => x.slug === v.slug)?.cards?.map((c) => c.last4), ['4242']);
});

test('agent changes: create with a generated password, an edit keeps the history, a delete archives', () => {
  const made = pw.agentChange(P, { op: 'create', vault: 'agents', fields: { url: 'https://app.example.com/signup', username: 'bot', generate: true } });
  assert.match(made.text, /new strong password/);
  const first = pw.revealItem(P, 'agents', made.item).password!;
  assert.ok(first.length >= 24);
  pw.agentChange(P, { op: 'edit', vault: 'agents', item_id: made.item, fields: { password: PASSWORD } });
  assert.equal(pw.revealItem(P, 'agents', made.item).password, PASSWORD);
  const stored = pw.storedVaults(P).find((x) => x.slug === 'agents')!.items.find((i) => i.id === made.item)!;
  assert.equal(stored.history?.length, 1);
  assert.throws(() => pw.agentChange(P, { op: 'delete', vault: 'agents', item_id: made.item, archive: false }), /for good/);
  pw.agentChange(P, { op: 'delete', vault: 'agents', item_id: made.item });
  assert.ok(!sl.vaultsOf(P).find((x) => x.slug === 'agents')!.index!.some((m) => m.id === made.item));
  assert.ok(pw.restoreItem(P, 'agents', made.item));
  // Out of a protected vault: only the person.
  const bank = pw.storedVaults(P).find((x) => x.slug === 'private')!.items[0];
  assert.throws(() => pw.agentChange(P, { op: 'move', vault: 'private', item_id: bank.id, to: 'agents' }), /Only the person/);
});

test('an import updates the same item instead of adding it twice', () => {
  const v = pw.createVault(P, { name: 'Imported', level: 'free' });
  const items = [{ kind: 'login' as const, title: 'Shop', urls: ['https://shop.example.com'], username: 'alice', password: 'one' }];
  assert.deepEqual(pw.importItems(P, v.slug, items, 'chrome-csv'), { added: 1, updated: 0, failed: 0 });
  assert.deepEqual(pw.importItems(P, v.slug, [{ ...items[0], password: 'two' }], 'chrome-csv'), { added: 0, updated: 1, failed: 0 });
  const it = pw.itemsOf(P, v.slug)[0];
  assert.equal(pw.revealItem(P, v.slug, it.id).password, 'two');
});

test('a name a connected vault uses already is refused', () => {
  sl.putVault(P, { name: 'Work', account: 'x', tier: 'free', token: `ops_${'W'.repeat(60)}` });
  assert.throws(() => pw.createVault(P, { name: 'Work', level: 'free' }), /connected vault/);
});

test("another manager's vault never takes a Dreamshift vault's name, and the Dreamshift vault keeps working", () => {
  const v = pw.createVault(P, { name: 'Shared', level: 'free' });
  assert.throws(() => sl.putVault(P, { name: 'Shared', account: 'x', tier: 'free', token: `ops_${'S'.repeat(60)}` }), /already set up/);
  assert.equal(sl.vaultsOf(P).find((x) => x.slug === v.slug)?.manager, 'taskdesk');
  assert.ok(readLoginToken(P, v.slug));
});

test('agents: never the site, the title or an empty field of a saved login; the original stays in the history', () => {
  const v = pw.createVault(P, { name: 'Guarded', level: 'free' });
  const made = pw.agentChange(P, { op: 'create', vault: v.slug, fields: { url: 'https://bank.example', title: 'Bank', username: 'alice', password: PASSWORD } });
  assert.throws(() => pw.agentChange(P, { op: 'edit', vault: v.slug, item_id: made.item, fields: { url: 'https://evil.example' } }), /website or the title/);
  assert.throws(() => pw.agentChange(P, { op: 'edit', vault: v.slug, item_id: made.item, fields: { title: 'Other' } }), /website or the title/);
  assert.throws(() => pw.agentChange(P, { op: 'edit', vault: v.slug, item_id: made.item, fields: { otp: '' } }), /empties a field/);
  assert.deepEqual(pw.itemsOf(P, v.slug)[0].urls, ['https://bank.example']);
  const original = pw.storedVaults(P).find((x) => x.slug === v.slug)!.items[0].fields.password;
  for (let i = 0; i < 12; i++) pw.agentChange(P, { op: 'edit', vault: v.slug, item_id: made.item, fields: { generate: true } });
  const stored = pw.storedVaults(P).find((x) => x.slug === v.slug)!.items[0];
  assert.equal(stored.history?.length, 10);
  assert.deepEqual(stored.history!.at(-1)!.fields.password, original, 'the password from before the first change is still there');
});

test('history: a value the person set is never pushed out by agent changes', () => {
  const v = pw.createVault(P, { name: 'Person first', level: 'free' });
  const it = pw.putItem(P, v.slug, { kind: 'login', title: 'Mail', urls: ['https://mail.example'], password: 'first' });
  pw.putItem(P, v.slug, { id: it.id, password: PASSWORD }); // the person's own change: the value in real use
  const mine = pw.storedVaults(P).find((x) => x.slug === v.slug)!.items[0].fields.password;
  for (let i = 0; i < 15; i++) pw.agentChange(P, { op: 'edit', vault: v.slug, item_id: it.id, fields: { generate: true } });
  const h = pw.storedVaults(P).find((x) => x.slug === v.slug)!.items[0].history!;
  assert.equal(h.length, 10);
  assert.ok(h.some((e) => !e.agent && JSON.stringify(e.fields.password) === JSON.stringify(mine)), "the person's value stays");
  assert.equal(h.filter((e) => !e.agent).length, 2, 'both values the person set stay');
  assert.deepEqual(pw.trimHistory([{ agent: true }, {}, { agent: true }, {}], 2), [{}, {}]);
});

test("an agent's import only adds: an item already there stays as it is", () => {
  const v = pw.createVault(P, { name: 'Agent import', level: 'free' });
  const items = [{ kind: 'login' as const, title: 'Shop', urls: ['https://shop.example.com'], username: 'alice', password: 'one' }];
  pw.importItems(P, v.slug, items, 'chrome-csv');
  assert.deepEqual(pw.importItems(P, v.slug, [{ ...items[0], password: 'two' }], 'chrome-csv', true), { added: 0, updated: 0, failed: 0, kept: 1 });
  assert.equal(pw.revealItem(P, v.slug, pw.itemsOf(P, v.slug)[0].id).password, 'one');
});

test("the Mac's item-vault sync never takes a Dreamshift vault's name", () => {
  pw.createVault(P, { name: 'Family', level: 'never' });
  assert.ok(!sl.vaultsOf(P).some((x) => x.slug === 'family'), 'a never vault is not a website-login vault');
  sl.syncItemVaults(P, [{ name: 'Family', account: 'x', index: [] }]);
  assert.ok(!sl.vaultsOf(P).some((x) => x.slug === 'family' && x.tier === 'item'));
});

test('generated passwords have every kind of character', () => {
  for (let i = 0; i < 20; i++) {
    const s = pw.generatePassword(16);
    assert.equal(s.length, 16);
    assert.match(s, /[a-z]/);
    assert.match(s, /[A-Z]/);
    assert.match(s, /[0-9]/);
  }
});

test('the phone reads and changes a vault itself: its keep copy opens the key, it seals the fields, nothing in the clear', () => {
  sl.setPhoneKey(P, phonePub, undefined);
  const v = pw.createVault(P, { name: 'Phone only', level: 'never' });
  const it = pw.putItem(P, v.slug, { title: 'Router', urls: ['https://router.example.com'], username: 'admin', password: PASSWORD });
  const shown = pw.phoneVaultsOf(P).find((x) => x.slug === v.slug)!;
  // What the phone does (ios PasswordVaults.swift): the keep box → the vault token → its private key → the fields.
  const token = sealed.open(phone.getPrivateKey(), phonePub, shown.keep!, sealed.aadFor('keep', P, v.slug));
  const priv = Buffer.from(JSON.parse(Buffer.from(token.slice(4), 'base64url').toString('utf8')).k, 'base64url');
  const item = shown.items.find((i) => i.id === it.id)!;
  assert.equal(sealed.open(priv, shown.publicKey, item.fields.password!, pw.fieldAad(P, v.slug, it.id, 'password')), PASSWORD);
  // A change sealed on the phone: the server stores the box, keeps the old one in the history.
  const NEW = ['new', 'pass', 'two', '7'].join('-');
  const made = pw.putSealedItem(P, v.slug, { id: it.id, title: 'Router 2', fields: { password: sealed.seal(shown.publicKey, NEW, pw.fieldAad(P, v.slug, it.id, 'password')), username: null } });
  assert.equal(made.title, 'Router 2');
  assert.equal(made.fields.username, undefined);
  assert.equal(made.history?.length, 1);
  assert.equal(sealed.open(priv, shown.publicKey, made.fields.password!, pw.fieldAad(P, v.slug, it.id, 'password')), NEW);
  // A new item from the phone comes with its own id (the AAD names it); a box for another key is refused.
  const id = 'abcdefghijklmnopqrstuvwxyz';
  const added = pw.putSealedItem(P, v.slug, { id, title: 'NAS', urls: ['nas.example.com'], fields: { password: sealed.seal(shown.publicKey, NEW, pw.fieldAad(P, v.slug, id, 'password')) } });
  assert.equal(added.id, id);
  assert.deepEqual(added.hosts, ['nas.example.com']);
  // A login the phone saved from another app (Android autofill, Credential Manager): the app stays in `urls` so the
  // phone fills it again, but it is never a host (agents match hosts only); a malformed app address is dropped.
  const appId = 'zyxwvutsrqponmlkjihgfedcba';
  const fromApp = pw.putSealedItem(P, v.slug, { id: appId, kind: 'login', title: 'Example app', urls: ['androidapp://com.example.app', 'androidapp://not a package', 'https://app.example.com'], fields: { username: sealed.seal(shown.publicKey, 'casey', pw.fieldAad(P, v.slug, appId, 'username')), password: sealed.seal(shown.publicKey, NEW, pw.fieldAad(P, v.slug, appId, 'password')) } });
  assert.deepEqual(fromApp.urls, ['androidapp://com.example.app', 'https://app.example.com']);
  assert.deepEqual(fromApp.hosts, ['app.example.com']);
  assert.equal(sealed.open(priv, shown.publicKey, fromApp.fields.username!, pw.fieldAad(P, v.slug, appId, 'username')), 'casey');
  assert.equal(pw.appUrl('ANDROIDAPP://com.example.app/'), 'androidapp://com.example.app');
  assert.throws(() => pw.putSealedItem(P, v.slug, { id: it.id, fields: { password: sealed.seal(phonePub, NEW, pw.fieldAad(P, v.slug, it.id, 'password')) } }), /not sealed to this vault/);
  // Down to free only with the key the phone opened.
  assert.throws(() => pw.setLevel(P, v.slug, 'free'), /Only your phone/);
  assert.equal(pw.setLevel(P, v.slug, 'free', token).level, 'free');
  assert.equal(pw.revealItem(P, v.slug, it.id).password, NEW);
  // The cases the iPhone's own tests open with CryptoKit (ios/DreamshiftTests/PasswordVaultTests.swift).
});

test('pwfield.cases.json (opened by the iPhone tests): the keep box gives the token, its key opens the field', () => {
  const file = path.join(import.meta.dirname, 'pwfield.cases.json');
  if (!fs.existsSync(file)) {
    // Made once (then fixed, like sealed.cases.json): a vault of its own, read the phone's way.
    const Q = 'casey';
    sl.setPhoneKey(Q, phonePub, undefined);
    const v = pw.createVault(Q, { name: 'Cases', level: 'approval' });
    const it = pw.putItem(Q, v.slug, { title: 'Example', urls: ['https://example.com'], username: 'casey', password: PASSWORD });
    const shown = pw.phoneVaultsOf(Q).find((x) => x.slug === v.slug)!;
    const item = shown.items.find((i) => i.id === it.id)!;
    const cases = { person: Q, vault: v.slug, item: it.id, field: 'password', plain: PASSWORD, publicKey: shown.publicKey, phonePrivate: phone.getPrivateKey().toString('base64'), phonePublic: phonePub, keep: shown.keep, sealed: item.fields.password };
    fs.writeFileSync(file, `${JSON.stringify(cases, null, 2)}\n`);
  }
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const token = sealed.open(Buffer.from(c.phonePrivate, 'base64'), c.phonePublic, c.keep, sealed.aadFor('keep', c.person, c.vault));
  assert.match(token, /^tdv_/);
  const priv = Buffer.from(JSON.parse(Buffer.from(token.slice(4), 'base64url').toString('utf8')).k, 'base64url');
  assert.equal(sealed.open(priv, c.publicKey, c.sealed, pw.fieldAad(c.person, c.vault, c.item, c.field)), c.plain);
});

test('a vault key with a leading zero byte still opens (node drops it in getPrivateKey)', () => {
  let e = createECDH('prime256v1');
  e.generateKeys();
  while (e.getPrivateKey().length === 32) {
    e = createECDH('prime256v1');
    e.generateKeys();
  }
  const v = pw.createVault(P, { name: 'Leading zero', level: 'free' });
  const file = path.join(process.env.TASKDESK_DATA!, 'passwords', P, `${v.slug}.json`);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.publicKey = e.getPublicKey().toString('base64');
  fs.writeFileSync(file, JSON.stringify(stored));
  // An old token with 31 bytes and a new one with 32 both open it.
  const short = 'tdv_' + Buffer.from(JSON.stringify({ p: P, v: v.slug, k: e.getPrivateKey().toString('base64url') })).toString('base64url');
  assert.equal(pw._keyOfToken(short).priv.length, 32);
  const padded = pw._tokenOf(P, v.slug, e.getPrivateKey());
  assert.equal(Buffer.from(JSON.parse(Buffer.from(padded.slice(4), 'base64url').toString()).k, 'base64url').length, 32);
  assert.equal(pw._keyOfToken(padded).vault.slug, v.slug);
});

test('overviewOf: a keep vault sealed to the old phone key is not on the new phone', () => {
  const Q = 'dana';
  const gen = () => { const e = createECDH('prime256v1'); e.generateKeys(); return e.getPublicKey().toString('base64'); };
  sl.setPhoneKey(Q, gen(), undefined);
  const bank = pw.createVault(Q, { name: 'Bank', level: 'approval' });
  sl.setPhoneKey(Q, gen(), undefined, true);
  pw.resealForPhone(Q);
  assert.equal(pw.overviewOf(Q).find((v) => v.slug === bank.slug)!.onPhone, false);
});

test('entries in one file sharing a source key all arrive and re-importing adds no copies', () => {
  const v = pw.createVault(P, { name: 'Alike', level: 'free' });
  const items = [
    { kind: 'login' as const, title: 'App', urls: ['https://app.example.com'], username: 'alice', password: 'pass-1' },
    { kind: 'login' as const, title: 'App', urls: ['https://app.example.com'], username: 'alice', password: 'pass-2' },
  ];
  assert.equal(pw.importItems(P, v.slug, items, 'chrome-csv').added, 2);
  assert.deepEqual(pw.itemsOf(P, v.slug).map((it) => pw.revealItem(P, v.slug, it.id).password).sort(), ['pass-1', 'pass-2']);
  assert.equal(pw.importItems(P, v.slug, items, 'chrome-csv').added, 0);
  assert.equal(pw.itemsOf(P, v.slug).length, 2);
});

test('re-import and move keep fields the source lacks, while manual clear removes them', () => {
  const added = { otp: 'JBSWY3DPEHPK3PXP', notes: 'recovery 1111' };
  const items = [{ kind: 'login' as const, title: 'Shop', urls: [], username: 'alice', password: 'one' }];
  const v = pw.createVault(P, { name: 'Import again', level: 'free' });
  pw.importItems(P, v.slug, items, 'chrome-csv');
  const id = pw.itemsOf(P, v.slug)[0].id;
  pw.putItem(P, v.slug, { id, ...added, urls: ['https://shop.example.com'], folder: 'Work' });
  pw.importItems(P, v.slug, [{ ...items[0], password: 'two' }], 'chrome-csv');
  assert.deepEqual(pw.revealItem(P, v.slug, id), { username: 'alice', password: 'two', ...added });
  assert.deepEqual([pw.itemsOf(P, v.slug)[0].urls, pw.itemsOf(P, v.slug)[0].folder], [['https://shop.example.com'], 'Work']);
  pw.putItem(P, v.slug, { id, notes: '' });
  assert.equal(pw.revealItem(P, v.slug, id).notes, undefined);
});

test('keep in sync: a password changed in Dreamshift stays until that field changes in the connected vault', async () => {
  const { _setManager } = await import('./pwmanagers.ts');
  const meta = { id: 'a'.repeat(26), title: 'Shop', hosts: ['shop.example.com'] };
  const secrets: Record<string, string> = { username: 'ann', password: 'old' };
  _setManager('onepassword', { id: 'onepassword', label: '1Password', listItems: async () => [meta], getItem: async () => ({ meta, secrets: { ...secrets } }), listCards: async () => [], getCard: async () => ({ meta: null, secrets: null }) } as never);
  try {
    sl.putVault(P, { name: 'Connected', account: 'x', tier: 'free', token: `ops_${'C'.repeat(60)}` });
    const v = pw.createVault(P, { name: 'Synced', level: 'free' });
    await pw.copyConnected(P, 'connected', v.slug, true);
    const id = pw.itemsOf(P, v.slug)[0].id;
    pw.agentChange(P, { op: 'edit', vault: v.slug, item_id: id, fields: { password: 'new-at-the-site' } });
    const sync = async (hours: number) => {
      assert.equal(await pw.syncDue(Date.now() + hours * 3600_000), 1);
      return pw.revealItem(P, v.slug, id).password;
    };
    assert.equal(await sync(7), 'new-at-the-site');
    assert.equal(pw.itemsOf(P, v.slug)[0].versions, 1);
    secrets.otp = 'JBSWY3DPEHPK3PXP';
    assert.equal(await sync(14), 'new-at-the-site');
    secrets.password = 'newer';
    assert.equal(await sync(21), 'newer');
  } finally {
    _setManager('onepassword', null);
  }
});

test('import: a card with a short number (a library card, the last 4 digits) is kept, not dropped', () => {
  const file = JSON.stringify({ encrypted: false, folders: [], items: [
    { id: 'c1', type: 3, name: 'Visa', notes: null, fields: [], card: { cardholderName: 'Ann', number: '4111111111111111', expMonth: '4', expYear: '2029', code: '123' } },
    { id: 'c2', type: 3, name: 'Library card', notes: 'PIN 2468', fields: [], card: { cardholderName: 'Ann', number: '29876543', expMonth: null, expYear: null, code: null } },
  ] });
  const r = parseImport('bitwarden_export.json', Buffer.from(file));
  const v = pw.createVault('', { name: 'Imported', level: 'free' });
  const done = pw.importItems('', v.slug, r.items, r.format);
  const lib = pw.itemsOf('', v.slug).find((i) => i.title === 'Library card');
  assert.ok(lib, `the Library card is gone: ${JSON.stringify(done)}`);
  assert.equal(lib.kind, 'note');
  assert.equal(pw.itemsOf('', v.slug).find((i) => i.title === 'Visa')?.kind, 'card');
  const s = JSON.stringify(pw.revealItem('', v.slug, lib.id));
  assert.ok(s.includes('29876543') && s.includes('PIN 2468'), s);
  assert.equal(done.failed, 0);
  assert.deepEqual(pw.importItems('', v.slug, r.items, r.format), { added: 0, updated: 2, failed: 0 });
});

test('cleanPasskey keeps a long user name and display name whole at 200 characters', () => {
  const b64 = (n: number, ch: string) => Buffer.alloc(n, ch).toString('base64url');
  const p = pw.cleanPasskey({
    v: 1,
    rpId: 'example.com',
    credentialId: b64(16, 'c'),
    userHandle: b64(1, 'u'),
    userName: `${'a'.repeat(199)}\u{1F600}tail`,
    userDisplayName: `${'d'.repeat(199)}\u{1F600}tail`,
    key: b64(32, 'k'),
    alg: -7,
    createdAt: 1,
  });
  assert.equal(p.userName, 'a'.repeat(199));
  assert.equal(p.userDisplayName, 'd'.repeat(199));
});
