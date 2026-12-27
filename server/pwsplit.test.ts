// Guided split after a password import into a free vault (#927): classifier, batch move, and route permissions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH } from 'node:crypto';
import { classifyItem, suggestProtected } from './pwsplit.ts';
import { aadFor, open, seal } from './sealed.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pwsplit-'));
process.env.TASKDESK_DATA = dir;
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pwsplit-sec-'));
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_BROWSER = 'off';
process.env.TASKDESK_RETRO = 'off';
process.env.TASKDESK_PASSWORD_SYNC = 'off';

const person = (id: string) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: true, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify({ people: [person('alice')] }));

const sl = await import('./sitelogins.ts');
const pw = await import('./pwstore.ts');
const { callApi } = await import('./tools.ts');

const P = 'alice';
const phone = createECDH('prime256v1');
phone.generateKeys();
sl.setPhoneKey(P, phone.getPublicKey().toString('base64'), undefined);

const asPerson = { person: P, actor: { kind: 'person' as const, person: P } };
const asAgent = { person: P, actor: { kind: 'agent' as const, taskId: 't1', person: P } };

test('classifyItem and suggestProtected: cards, banking, and shopping only; ordinary logins untouched', () => {
  assert.equal(classifyItem({ id: '1', kind: 'card', title: 'Visa', hosts: [] }), 'card');
  assert.equal(classifyItem({ id: '2', kind: 'login', title: 'PayPal', hosts: ['www.paypal.com'] }), 'banking');
  assert.equal(classifyItem({ id: '3', kind: 'login', title: 'Main', hosts: ['banking.ing.de'] }), 'banking');
  assert.equal(classifyItem({ id: '4', kind: 'login', title: 'My Local Credit Union', hosts: ['mycu.example.org'] }), 'banking');
  assert.equal(classifyItem({ id: '5', kind: 'login', title: 'Amazon', hosts: ['www.amazon.de'] }), 'shopping');
  assert.equal(classifyItem({ id: '6', kind: 'login', title: 'Zalando', hosts: ['zalando.co.uk'] }), 'shopping');
  assert.equal(classifyItem({ id: '7', kind: 'login', title: 'Sneaker Shop', hosts: ['kicks.example.com'], folder: 'Shopping' }), 'shopping');
  assert.equal(classifyItem({ id: '8', kind: 'login', title: 'GitHub', hosts: ['github.com'] }), null);
  assert.equal(classifyItem({ id: '9', kind: 'login', title: 'Linear', hosts: ['linear.app'] }), null);
  assert.equal(classifyItem({ id: '10', kind: 'note', title: 'Bank PIN note', hosts: [] }), null);
  // A retail brand in a subdomain of another registrable domain is not that store.
  assert.equal(classifyItem({ id: '11', kind: 'login', title: 'Internal app', hosts: ['amazon.internal.example.com'] }), null);
  assert.equal(classifyItem({ id: '12', kind: 'login', title: 'Research', hosts: ['saturn.example.org'] }), null);
  assert.equal(classifyItem({ id: '13', kind: 'login', title: 'Smile', hosts: ['smile.amazon.de'] }), 'shopping');
  assert.equal(classifyItem({ id: '14', kind: 'login', title: 'UK Store', hosts: ['www.amazon.co.uk'] }), 'shopping');
  // German banks by their domain, also a regional member of a banking group; German title words decide nothing.
  assert.equal(classifyItem({ id: '15', kind: 'login', title: 'Home Depot', hosts: ['www.homedepot.com'] }), 'shopping');
  assert.equal(classifyItem({ id: '16', kind: 'login', title: 'Konto', hosts: ['www.sparkasse-hannover.de'] }), 'banking');
  assert.equal(classifyItem({ id: '17', kind: 'login', title: 'Online-Banking', hosts: ['www.volksbank-mittelhessen.de'] }), 'banking');
  assert.equal(classifyItem({ id: '18', kind: 'login', title: 'Steuer Depot Versicherung', hosts: ['portal.example.de'] }), null);

  const s = suggestProtected([
    { id: 's1', kind: 'login', title: 'Amazon', hosts: ['amazon.com'] },
    { id: 'b1', kind: 'login', title: 'Chase', hosts: ['chase.com'] },
    { id: 'c1', kind: 'card', title: 'Amex', hosts: [] },
    { id: 'o1', kind: 'login', title: 'GitHub', hosts: ['github.com'] },
  ]);
  assert.deepEqual(s.map((x) => [x.id, x.category]), [
    ['c1', 'card'],
    ['b1', 'banking'],
    ['s1', 'shopping'],
  ]);
});

test('moveItems moves selected items to a protected vault, preserves history, and removes them cleanly from the free vault', () => {
  const free = pw.createVault(P, { name: 'Imported', level: 'free' });
  const prot = pw.createVault(P, { name: 'Protected', level: 'approval' });
  const gh = pw.putItem(P, free.slug, { title: 'GitHub', urls: ['https://github.com'], username: 'a', password: ['p', '1'].join('-') });
  const bank = pw.putItem(P, free.slug, { title: 'Chase', urls: ['https://chase.com'], username: 'a', password: ['p', '2', 'old'].join('-') });
  pw.putItem(P, free.slug, { id: bank.id, password: ['p', '2', 'new'].join('-') });
  const shop = pw.putItem(P, free.slug, { title: 'Amazon', urls: ['https://www.amazon.de'], username: 'a', password: ['p', '3'].join('-') });

  const sug = pw.splitSuggestionsOf(P, free.slug);
  assert.deepEqual(sug.map((x) => x.id), [bank.id, shop.id]);
  assert.deepEqual(pw.splitSuggestionsOf(P, prot.slug), []);

  const res = pw.moveItems(P, free.slug, [bank.id, shop.id, 'missing-id'], prot.slug);
  assert.deepEqual(res, { moved: 2, missing: 1 });
  // Moved items are completely removed from the free vault (no archived server-readable copy) and now live in the protected vault.
  assert.deepEqual(pw.itemsOf(P, free.slug).map((i) => i.id), [gh.id]);
  assert.throws(() => pw.revealItem(P, free.slug, bank.id), /No such item/);
  assert.deepEqual(pw.splitSuggestionsOf(P, free.slug), []);
  assert.deepEqual(pw.itemsOf(P, prot.slug).map((i) => i.title), ['Amazon', 'Chase']);

  // Password history is re-sealed and preserved on the moved item in the protected vault.
  const movedChaseView = pw.itemsOf(P, prot.slug).find((i) => i.title === 'Chase')!;
  assert.equal(movedChaseView.versions, 1);
  const protStored = pw.storedVaults(P).find((v) => v.slug === prot.slug)!;
  const movedChase = protStored.items.find((i) => i.id === movedChaseView.id)!;
  const protToken = open(phone.getPrivateKey(), phone.getPublicKey().toString('base64'), protStored.keep!, aadFor('keep', P, prot.slug));
  const { priv: protPriv } = pw._keyOfToken(protToken);
  assert.equal(open(protPriv, protStored.publicKey, movedChase.fields.password!, pw.fieldAad(P, prot.slug, movedChase.id, 'password')), 'p-2-new');
  assert.equal(open(protPriv, protStored.publicKey, movedChase.history![0].fields.password!, pw.fieldAad(P, prot.slug, movedChase.id, 'password')), 'p-2-old');

  // Cannot move out of a protected vault on the server.
  assert.throws(() => pw.moveItems(P, prot.slug, [pw.itemsOf(P, prot.slug)[0].id], free.slug), /only opens on your phone or computer/);
});

test('POST /api/passwords/import suggests sensitive items; move-many validates before creating a vault and re-import does not restore moved items', async () => {
  const free = pw.createVault(P, { name: 'All logins', level: 'free' });
  const csv = [
    'name,url,username,password',
    'GitHub,https://github.com,alice,pass-one',
    'PayPal,https://paypal.com,alice,pass-two',
    'Amazon,https://amazon.com,alice,pass-three',
  ].join('\n');
  const imp = await callApi(asPerson, 'POST', '/api/passwords/import', {
    slug: free.slug,
    fileName: 'chrome.csv',
    data: Buffer.from(csv).toString('base64'),
  });
  assert.equal(imp.status, 200);
  const suggestions = (imp.body as { suggestions: { id: string; title: string; category: string }[] }).suggestions;
  assert.deepEqual(suggestions.map((x) => [x.title, x.category]), [
    ['PayPal', 'banking'],
    ['Amazon', 'shopping'],
  ]);

  // Agents cannot move items or change levels.
  const denied = await callApi(asAgent, 'POST', '/api/passwords/move-many', {
    slug: free.slug,
    ids: suggestions.map((s) => s.id),
    newVault: { name: 'Banking', level: 'approval' },
  });
  assert.equal(denied.status, 403);

  // Person cannot create a "free" vault via move-many's newVault.
  const badLevel = await callApi(asPerson, 'POST', '/api/passwords/move-many', {
    slug: free.slug,
    ids: suggestions.map((s) => s.id),
    newVault: { name: 'Wrong', level: 'free' },
  });
  assert.equal(badLevel.status, 400);

  // Invalid move request (empty ids) must not create an empty vault, so a retry with the same name succeeds.
  const emptyIds = await callApi(asPerson, 'POST', '/api/passwords/move-many', {
    slug: free.slug,
    ids: [],
    newVault: { name: 'Banking & Shopping', level: 'approval' },
  });
  assert.equal(emptyIds.status, 400);
  assert.equal(pw.storedVaults(P).some((v) => v.name === 'Banking & Shopping'), false);

  // Person creates a protected vault and moves all suggested items in one confirmed step.
  const ok = await callApi(asPerson, 'POST', '/api/passwords/move-many', {
    slug: free.slug,
    ids: suggestions.map((s) => s.id),
    newVault: { name: 'Banking & Shopping', level: 'approval' },
  });
  assert.equal(ok.status, 200);
  const body = ok.body as { moved: number; vault: { slug: string; name: string; level: string } };
  assert.equal(body.moved, 2);
  assert.equal(body.vault.level, 'approval');
  assert.deepEqual(pw.itemsOf(P, free.slug).map((i) => i.title), ['GitHub']);
  assert.deepEqual(pw.itemsOf(P, body.vault.slug).map((i) => i.title), ['Amazon', 'PayPal']);

  // Importing the same export again skips moved items via movedSources and never brings them (or their secrets) back into the free vault.
  const reimp = await callApi(asPerson, 'POST', '/api/passwords/import', {
    slug: free.slug,
    fileName: 'chrome.csv',
    data: Buffer.from(csv).toString('base64'),
  });
  assert.equal(reimp.status, 200);
  const reimpBody = reimp.body as { added: number; updated: number; failed: number; suggestions?: unknown[] };
  assert.equal(reimpBody.added, 0);
  assert.equal(reimpBody.updated, 1);
  assert.equal(reimpBody.failed, 0);
  assert.equal(reimpBody.suggestions, undefined);
  assert.deepEqual(pw.itemsOf(P, free.slug).map((i) => i.title), ['GitHub']);
});

test('move-many with newVault never deletes the destination vault after source items were removed if publishIndex(src) fails', async () => {
  const src = pw.createVault(P, { name: 'Free With Index Fault', level: 'free' });
  const bank = pw.putItem(P, src.slug, {
    title: 'Primary Bank',
    urls: ['https://bank.example'],
    username: 'alice',
    password: ['bank', 'secret', 'pw'].join('-'),
  });

  // Simulate an I/O failure writing the derived site-logins index (site-logins.json.tmp) AFTER both vaults are written:
  // `newVault.level === 'never'` skips site-logins during createVault and publishIndex(dst), so write(dst) and write(src)
  // both succeed before publishIndex(src) throws EISDIR.
  const indexTmp = path.join(dir, 'site-logins.json.tmp');
  fs.mkdirSync(indexTmp);
  let res: { status: number; body: unknown };
  try {
    res = await callApi(asPerson, 'POST', '/api/passwords/move-many', {
      slug: src.slug,
      ids: [bank.id],
      newVault: { name: 'Protected Bank Vault', level: 'never' },
    });
  } finally {
    fs.rmSync(indexTmp, { recursive: true, force: true });
  }

  // The moved bank login must NEVER be lost from both vaults.
  const dstVault = pw.storedVaults(P).find((v) => v.name === 'Protected Bank Vault');
  const stillInSrc = pw.itemsOf(P, src.slug).some((i) => i.title === 'Primary Bank');
  const inDst = dstVault ? pw.itemsOf(P, dstVault.slug).some((i) => i.title === 'Primary Bank') : false;

  assert.ok(stillInSrc || inDst, 'moved credential must exist in either source or destination vault, never destroyed from both');
  assert.equal(res.status, 200, 'move-many must succeed once both vaults are durably written even if derived index publish fails');
  assert.equal(inDst, true, 'moved credential must be preserved in the new destination vault');
  assert.equal(stillInSrc, false, 'moved credential was removed from source vault');
});

test('moveItem removes the source item completely when moving, and keeps it when copying', () => {
  const free = pw.createVault(P, { name: 'Move Free', level: 'free' });
  const prot = pw.createVault(P, { name: 'Move Protected', level: 'approval' });
  const moved = pw.putItem(P, free.slug, {
    title: 'Bank',
    urls: ['https://bank.example'],
    username: 'alice',
    password: ['bank', 'pw'].join('-'),
  });
  const copied = pw.putItem(P, free.slug, {
    title: 'Keep',
    urls: ['https://keep.example'],
    username: 'alice',
    password: ['keep', 'pw'].join('-'),
  });

  pw.moveItem(P, free.slug, moved.id, prot.slug);
  const freeAfterMove = pw.storedVaults(P).find((v) => v.slug === free.slug)!;
  assert.equal(freeAfterMove.items.some((i) => i.id === moved.id), false);
  assert.throws(() => pw.revealItem(P, free.slug, moved.id), /No such item/);
  assert.equal(pw.itemsOf(P, prot.slug).some((i) => i.title === 'Bank'), true);

  pw.moveItem(P, free.slug, copied.id, prot.slug, true);
  const freeAfterCopy = pw.storedVaults(P).find((v) => v.slug === free.slug)!;
  assert.equal(freeAfterCopy.items.some((i) => i.id === copied.id), true);
  assert.equal(pw.revealItem(P, free.slug, copied.id).password, 'keep-pw');
});

test('a vault that only a replaced phone opened takes nothing more: a move keeps the original', () => {
  const key = () => {
    const e = createECDH('prime256v1');
    e.generateKeys();
    return e.getPublicKey().toString('base64');
  };
  const Q = 'gus';
  const login = { title: 'Bank', urls: ['https://bank.example'], username: 'gus', password: ['only', 'copy'].join('-') };
  sl.setPhoneKey(Q, key(), undefined);
  const old = pw.createVault(Q, { name: 'Old', level: 'approval' });
  const free = pw.createVault(Q, { name: 'Main', level: 'free' });
  const before = pw.putItem(Q, old.slug, { title: 'Before', urls: ['https://shop.example'], password: 'old' });
  sl.setPhoneKey(Q, key(), undefined, true);
  pw.resealForPhone(Q);
  const it = pw.putItem(Q, free.slug, login);
  const refused = /None of your devices opens Old/;
  assert.throws(() => pw.moveItem(Q, free.slug, it.id, old.slug), refused);
  assert.throws(() => pw.moveItems(Q, free.slug, [it.id], old.slug), refused);
  assert.throws(() => pw.putItem(Q, old.slug, login), refused);
  assert.throws(() => pw.putSealedItem(Q, old.slug, { title: 'From the phone' }), refused);
  // A new value for an item already there, sealed on the phone, is refused too; its title still changes.
  assert.throws(() => pw.putSealedItem(Q, old.slug, { id: before.id, fields: { password: seal(old.publicKey, 'new', Buffer.from('x')) } }), refused);
  assert.equal(pw.putSealedItem(Q, old.slug, { id: before.id, title: 'Renamed' }).title, 'Renamed');
  assert.throws(() => pw.importItems(Q, old.slug, [{ kind: 'login', title: 'Bank', urls: [], password: 'x' }], 'csv'), refused);
  assert.equal(pw.revealItem(Q, free.slug, it.id).password, 'only-copy');
  assert.deepEqual(pw.itemsOf(Q, old.slug).map((i) => i.id), [before.id]);
  // A vault made now opens on the new phone.
  pw.moveItem(Q, free.slug, it.id, pw.createVault(Q, { name: 'New', level: 'approval' }).slug);
  assert.equal(pw.itemsOf(Q, free.slug).length, 0);
});

test('moveItem keeps a moved login out of the vault it left when the same export is imported again', () => {
  const free = pw.createVault(P, { name: 'Reimport Free', level: 'free' });
  const prot = pw.createVault(P, { name: 'Reimport Protected', level: 'approval' });
  const exported = [{ kind: 'login' as const, title: 'Bank', urls: ['https://bank.example'], username: 'alice', password: ['bank', 'pw'].join('-') }];
  pw.importItems(P, free.slug, exported, 'csv');
  const bank = pw.itemsOf(P, free.slug).find((i) => i.title === 'Bank')!;
  pw.moveItem(P, free.slug, bank.id, prot.slug);
  const again = pw.importItems(P, free.slug, exported, 'csv');
  assert.equal(again.added, 0);
  assert.equal(pw.itemsOf(P, free.slug).some((i) => i.title === 'Bank'), false);
  assert.equal(pw.itemsOf(P, prot.slug).filter((i) => i.title === 'Bank').length, 1);
});
