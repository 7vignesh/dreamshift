import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProviderAccountSharing, pickCredential } from './providersharing.ts';

const admin = { id: 'alice', admin: true };
const bob = { id: 'bob', admin: false };
const carol = { id: 'carol', admin: false };
const people = [admin, bob, carol];
const fixture = (t: { after(f: () => void): void }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sharing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'accounts.json');
};

test('private by default, named recipient, revocation, company owner auto-sharing, and explicit everyone grant', (t) => {
  const file = fixture(t);
  const registry = new ProviderAccountSharing(file);
  registry.observe('codex', admin.id, 'alice@example.com');
  registry.observe('codex', bob.id, 'bob@example.com');
  const account = registry.list('codex', admin, people).find((a) => a.source === admin.id)!;
  // A new account is its person's own: nobody else sees or uses it until an admin shares it.
  assert.equal(account.owner, admin.id);
  assert.deepEqual(account.sharedWith, []);
  assert.deepEqual(registry.list('codex', bob, people).map((a) => a.source), ['bob']);
  assert.deepEqual(registry.list('codex', carol, people).map((a) => a.source), []);
  assert.deepEqual(registry.list('codex', { id: 'outsider', admin: true }, people), []);
  assert.throws(() => registry.change('codex', account.id, bob, people, { sharedWith: ['*'] }), /admin/);
  registry.change('codex', account.id, admin, people, { owner: 'company', sharedWith: [bob.id] });
  assert.equal(new ProviderAccountSharing(file).list('codex', bob, people).find((a) => a.source === admin.id)?.email, 'alice@example.com');
  assert.deepEqual(registry.list('codex', carol, people).map((a) => a.source), []);
  registry.change('codex', account.id, admin, people, { owner: admin.id, sharedWith: [] });
  assert.deepEqual(registry.list('codex', bob, people).map((a) => a.source), ['bob']);
  // Switching owner back to company when sharedWith is empty shares with everyone automatically.
  registry.change('codex', account.id, admin, people, { owner: 'company' });
  assert.deepEqual(registry.list('codex', carol, people).map((a) => a.source), ['alice']);
  // An admin's company-wide sharing stays: it is a choice, not the old default.
  assert.deepEqual(new ProviderAccountSharing(file).list('codex', carol, people).map((a) => a.source), ['alice']);
  registry.change('codex', account.id, admin, people, { sharedWith: [] });
  assert.deepEqual(registry.list('codex', carol, people).map((a) => a.source), []);
});

test('accounts that were shared with everyone by the old default become private to their person', (t) => {
  const file = fixture(t);
  const raw = (owner: string, sharedWith: string[], extra: Record<string, unknown> = {}) => ({ id: randomUUID(), provider: 'codex', owner, sharedWith, ...extra });
  const old = [
    { ...raw('company', ['*']), source: 'bob', email: 'bob@example.com' }, // the old default
    { ...raw('company', ['*']), provider: 'openrouter', source: 'carol' }, // the old default of a key provider
    { ...raw('company', [bob.id]), source: 'alice' }, // an admin named a person: kept
    { ...raw(carol.id, ['*']), provider: 'antigravity', source: 'carol' }, // owner and everyone set by an admin: kept
    { ...raw('company', ['*'], { chosen: true }), provider: 'antigravity', source: 'alice' }, // shared by an admin since this rule: kept
  ];
  fs.writeFileSync(file, JSON.stringify(old));
  const registry = new ProviderAccountSharing(file);
  const bobs = registry.list('codex', admin, people).find((a) => a.source === bob.id)!;
  assert.equal(bobs.owner, bob.id);
  assert.deepEqual(bobs.sharedWith, []);
  assert.equal(bobs.email, 'bob@example.com');
  assert.equal(bobs.id, old[0].id, 'the account keeps its id, so the person\'s order and pin still find it');
  assert.deepEqual(registry.list('codex', carol, people).map((a) => a.source), []);
  assert.deepEqual(registry.list('codex', bob, people).map((a) => a.source).sort(), ['alice', 'bob']);
  const carols = registry.list('openrouter', admin, people)[0];
  assert.equal(carols.owner, carol.id);
  assert.deepEqual(carols.sharedWith, []);
  assert.deepEqual(registry.list('openrouter', bob, people), []);
  assert.deepEqual(registry.list('antigravity', bob, people).map((a) => [a.source, a.owner, a.sharedWith]).sort(), [['alice', 'company', ['*']], ['carol', 'carol', ['*']]]);
  // Written once, and the marker never reaches a client.
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { source: string; provider: string; owner: string; sharedWith: string[] }[];
  assert.deepEqual(saved.filter((e) => e.provider !== 'antigravity').map((e) => [e.provider, e.source, e.owner, e.sharedWith]),
    [['codex', 'bob', 'bob', []], ['openrouter', 'carol', 'carol', []], ['codex', 'alice', 'company', ['bob']]]);
  assert.ok(registry.list('antigravity', admin, people).every((a) => !('chosen' in a)));
  // The person signing in again with another email keeps the now private account private.
  registry.observe('codex', bob.id, 'bob2@example.com');
  const again = registry.list('codex', admin, people).find((a) => a.source === bob.id)!;
  assert.equal(again.owner, bob.id);
  assert.deepEqual(again.sharedWith, []);
});

test('company-wide sharing an admin chooses survives a restart and a new sign-in of its person', (t) => {
  const file = fixture(t);
  const registry = new ProviderAccountSharing(file);
  registry.observe('codex', bob.id, 'bob@example.com');
  const id = registry.list('codex', admin, people)[0].id;
  registry.change('codex', id, admin, people, { owner: 'company', sharedWith: ['*'] });
  registry.observe('codex', bob.id, 'bob2@example.com');
  const after = new ProviderAccountSharing(file).list('codex', carol, people);
  assert.equal(after.length, 1);
  assert.equal(after[0].owner, 'company');
  assert.deepEqual(after[0].sharedWith, ['*']);
});

test('grants stay bound to the exact provider and preserve sharing when email is learned later', (t) => {
  const registry = new ProviderAccountSharing(fixture(t));
  registry.observe('antigravity-2', admin.id);
  const current = () => registry.list('antigravity-2', admin, people)[0];
  const id = current().id;
  registry.change('antigravity-2', id, admin, people, { owner: admin.id, sharedWith: ['bob'] });
  // Learning the email later (or missing it on a later check, or different casing) updates in place and keeps sharing intact.
  registry.observe('antigravity-2', admin.id, 'first@example.com');
  assert.equal(current().id, id);
  assert.equal(current().email, 'first@example.com');
  assert.deepEqual(current().sharedWith, ['bob']);
  registry.observe('antigravity-2', admin.id, ' First@Example.COM ');
  assert.equal(current().id, id);
  assert.equal(current().owner, admin.id);
  assert.deepEqual(current().sharedWith, ['bob']);
  registry.observe('antigravity-2', admin.id);
  assert.equal(current().id, id);
  assert.equal(current().email, 'first@example.com');
  assert.throws(() => registry.change('antigravity', id, admin, people, { sharedWith: ['*'] }));
  assert.throws(() => registry.change('antigravity-2', id, admin, people, { owner: 'company', sharedWith: ['unknown'] }));
  assert.equal(current().owner, admin.id);
  // A different email replaces the grant with a new id, keeping the owner and grants the admin set.
  registry.observe('antigravity-2', admin.id, 'second@example.com');
  assert.notEqual(current().id, id);
  assert.equal(current().owner, admin.id);
  assert.deepEqual(current().sharedWith, ['bob']);
  assert.throws(() => registry.change('antigravity-2', id, admin, people, { sharedWith: ['*'] }));
  registry.forget('antigravity-2');
  assert.deepEqual(registry.list('antigravity-2', admin, people), []);
});

test('a member selects a granted company account with their preferred order and available fallbacks', async (t) => {
  const registry = new ProviderAccountSharing(fixture(t));
  registry.observe('codex', admin.id, 'company@example.com');
  registry.observe('codex', bob.id, 'bob@example.com');
  const [company, own] = registry.list('codex', admin, people);
  registry.change('codex', company.id, admin, people, { owner: 'company', sharedWith: ['bob'] });
  registry.change('codex', own.id, admin, people, { owner: 'bob', sharedWith: [] });
  const choose = (order: string[], pin: string | null, skip?: string) =>
    registry.select('codex', bob, () => people, order, pin, async (a) => a.id !== skip);
  assert.equal((await choose([], null))?.id, own.id);
  assert.equal((await choose([company.id], null))?.id, company.id);
  assert.equal((await choose([company.id], own.id))?.id, own.id);
  assert.equal((await choose([company.id], null, company.id))?.id, own.id);
  assert.equal(await registry.select('codex', admin, () => people, [], company.id, async () => true), null, 'admin may manage but cannot borrow an account without a grant');
  const afterRevocation = await registry.select('codex', bob, () => people, [], company.id, async (a) => {
    if (a.id === company.id) registry.change('codex', company.id, admin, people, { sharedWith: [] });
    return true;
  });
  assert.equal(afterRevocation?.id, own.id);
  assert.equal((await choose([company.id], company.id))?.id, own.id);
  // orderedFor returns usable grants in preference order (shared only when member has no own grant)
  assert.deepEqual(registry.orderedFor('codex', carol, people).map((a) => a.id), []);
  registry.change('codex', company.id, admin, people, { sharedWith: ['carol'] });
  assert.deepEqual(registry.orderedFor('codex', carol, people).map((a) => a.source), [admin.id]);
});

test('pickCredential: the first grant with room, else the first; one block does not drop the other record', () => {
  assert.equal(pickCredential([]), null);
  const grants = [{ source: 'janik' }, { source: 'tim' }];
  assert.equal(pickCredential(grants)?.source, 'janik');
  assert.equal(pickCredential(grants, (g) => g.source === 'janik')?.source, 'tim');
  assert.equal(pickCredential(grants, () => true)?.source, 'janik');
});
