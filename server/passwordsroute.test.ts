// Settings › Passwords and keys' API (routes/passwords.ts) for the setup agent: on a yes on its card it makes the person's first
// vault itself (no UI needed), but what removes or weakens one stays the person's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-pwroute-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_SECRETS_DIR = path.join(dir, 'secrets');
process.env.TASKDESK_MODE = 'server';
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { getSettings } = await import('./settings.ts');
const { SETUP_ITEMS } = await import('./setupitems.ts');

const agent: import('./ctx.ts').Ctx = { ...LOCAL_CTX, via: 'task-1' };

test('the setup agent turns Passwords on and makes the first vault, at the picked level, through the API alone', async () => {
  assert.equal((await callApi(agent, 'POST', '/api/settings', { features: { passwords: true } })).status, 200);
  assert.equal(getSettings(null).features.passwords, true);
  // The card's level comes from `phone`: without the phone app a vault that asks cannot be made (the call says so).
  const before = (await callApi(agent, 'GET', '/api/passwords')).body as { available: boolean; phone: boolean; vaults: unknown[] };
  assert.equal(before.available, true);
  assert.equal(before.phone, false);
  const asks = await callApi(agent, 'POST', '/api/passwords/vault', { name: 'Cards', level: 'approval' });
  assert.equal(asks.status, 400);
  assert.match(String((asks.body as { error: string }).error), /phone/);
  // The person picked "Fills at once" on the card.
  const made = await callApi(agent, 'POST', '/api/passwords/vault', { name: 'Agents', level: 'free' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const slug = (made.body as { vault: { slug: string; level: string } }).vault.slug;
  assert.equal((made.body as { vault: { level: string } }).vault.level, 'free');
  const page = (await callApi(agent, 'GET', '/api/passwords')).body as { vaults: { slug: string }[] };
  assert.deepEqual(page.vaults.map((v) => v.slug), [slug]);
  // It adds into it...
  assert.equal((await callApi(agent, 'POST', '/api/passwords/item', { slug, title: 'Example', urls: ['https://example.com'], username: 'bot@example.com', password: 'x-1-y-2-z-3' })).status, 200);
  // ...but deleting, renaming, a lower level and revealing stay the person's.
  for (const [what, body] of [['delete-vault', { slug }], ['rename', { slug, name: 'Mine' }], ['level', { slug, level: 'free' }], ['reveal', { slug, id: 'x' }]] as const)
    assert.equal((await callApi(agent, 'POST', `/api/passwords/${what}`, body)).status, 403, what);
});

test("an agent makes only the first vault; more are the person's", async () => {
  const again = await callApi(agent, 'POST', '/api/passwords/vault', { name: 'More', level: 'free' });
  assert.equal(again.status, 403);
  assert.match(String((again.body as { error: string }).error), /vault already \(Agents\)/);
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/passwords/vault', { name: 'Mine', level: 'free' })).status, 200);
  assert.equal((await callApi(agent, 'POST', '/api/passwords/vault', { name: 'Third', level: 'free' })).status, 403);
});

test('the setup step lets the person pick the level, asks for a small export and trashes it after the import', () => {
  const how = SETUP_ITEMS.find((i) => i.id === 'logins')!.agent.how;
  assert.match(how, /ask_user/);
  assert.match(how, /GET \/api\/passwords`: `phone`/);
  assert.match(how, /"Asks you each time \(Recommended\)" \(level "approval"/);
  assert.match(how, /"Fills at once" \(level "free"/);
  assert.match(how, /never level free without their pick/);
  assert.match(how, /Why the phone app comes up/);
  assert.match(how, /Each option gets a `description` of one whole sentence/);
  assert.match(how, /only the logins agents need/);
  assert.match(how, /POST \/api\/settings` with `\{features: \{passwords: true\}\}/);
  assert.match(how, /POST \/api\/passwords\/vault/);
  assert.match(how, /\{slug, macPath, deleteAfter: true\}/);
  assert.ok(SETUP_ITEMS.find((i) => i.id === 'logins')!.manual.steps.some((s) => s.includes('always listed')));
});

test('deleteAfter only touches a file on the computer: an uploaded file has nothing to trash', async () => {
  const csv = Buffer.from('name,url,username,password\nShop,https://shop.example.com,demo@example.com,demo-Pass-1\n').toString('base64');
  const r = await callApi(agent, 'POST', '/api/passwords/import', { slug: 'agents', fileName: 'chrome.csv', data: csv, format: 'chrome-csv', deleteAfter: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((r.body as { added: number }).added, 1);
  assert.equal((r.body as { trashed?: boolean }).trashed, undefined);
});

test('deleteAfter trashes the export only when the import left nothing out (here a Bitwarden passkey)', async () => {
  const mc = await import('./macchannel.ts');
  // A paired computer on the channel: it answers the read with the export and counts moves to the Trash.
  let file = '';
  let moved = 0;
  const node = { id: 'nMac', name: 'anns-mac', platform: 'mac' as const };
  const procs = new Map();
  const send = (raw: string) => {
    const m = JSON.parse(raw) as { t: string; id: string; script: string };
    if (m.t !== 'spawn') return;
    const trash = m.script.includes('.Trash');
    if (trash) moved++;
    setImmediate(() => {
      if (!trash) procs.get(m.id).stdout.write(file);
      procs.get(m.id).finish(0, null);
    });
  };
  const conn = { ws: { readyState: 1, OPEN: 1, send }, person: null, node, host: node.name, version: '1', agent: null, ready: true, procs, since: Date.now(), info: { caps: ['spawn'], home: null } };
  fs.writeFileSync(path.join(dir, 'data', 'mac.json'), JSON.stringify({ multi: true, all: { '': [{ ...node, pairedAt: Date.now() }] }, primary: { '': node.id } }));
  mc._test.conns.set('', new Map([[node.id, conn as never]]));
  mc.setMacAuto(null, true);
  const run = async (id: string, passkeys: object[]) => {
    file = JSON.stringify({ encrypted: false, folders: [], items: [{ id, type: 1, name: id, login: { username: 'demo', password: 'demo-Pass-1', fido2Credentials: passkeys } }] });
    const r = await callApi(agent, 'POST', '/api/passwords/import', { slug: 'agents', macPath: '~/bitwarden_export.json', deleteAfter: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { added: number; trashed: boolean; warnings: string[] };
  };
  const kept = await run('withKey', [{ rpId: 'example.com', keyValue: 'fake-key' }]);
  assert.deepEqual([kept.added, kept.trashed, moved], [1, false, 0]);
  assert.match(kept.warnings.join(), /1 item came in without its passkey/);
  const gone = await run('plain', []);
  assert.deepEqual([gone.added, gone.trashed, moved, gone.warnings], [1, true, 1, []]);
  mc._test.conns.delete('');
  mc.setMacAuto(null, false);
});

test("an item from the API never gets a name Dreamshift keeps for itself: a connector's sign-in, its own services, the kit's own keys", async () => {
  const { findSecret, allSecrets, CRED_SERVICE } = await import('./secrets.ts');
  const { putItem } = await import('./pwstore.ts');
  const reserved = [
    { name: 'gmail', service: CRED_SERVICE },
    { name: 'gmail', service: ` ${CRED_SERVICE} ` },
    { name: 'acct', service: 'taskdesk-accounts' },
    { name: 'TASKDESK_KIT_GATEWAY_TOKEN', service: 'taskdesk' },
    { name: 'GITHUB_APP_TOKEN' },
  ];
  for (const ctx of [agent, LOCAL_CTX]) {
    for (const secret of reserved) {
      const r = await callApi(ctx, 'POST', '/api/passwords/item', { slug: 'agents', kind: 'secret', title: 'x', value: '{"logins":{"accessToken":"planted"}}', secret });
      assert.equal(r.status, 400, `${ctx.via ?? 'person'} ${JSON.stringify(secret)}: ${JSON.stringify(r.body)}`);
      assert.match(String((r.body as { error: string }).error), /Dreamshift keeps them|Dreamshift's own|the kit's own/);
    }
  }
  assert.equal(findSecret('', 'gmail', CRED_SERVICE), null, 'nothing planted for the connector');
  // The person cannot turn an item into one later either.
  const ok = await callApi(LOCAL_CTX, 'POST', '/api/passwords/item', { slug: 'agents', kind: 'secret', title: 'Linear', value: 'lin_api_example', secret: { name: 'LINEAR_API_KEY' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const id = (ok.body as { item: { id: string } }).item.id;
  const turn = await callApi(LOCAL_CTX, 'POST', '/api/passwords/item', { slug: 'agents', id, secret: { name: 'gmail', service: CRED_SERVICE } });
  assert.equal(turn.status, 400);
  assert.deepEqual(allSecrets('').map((f) => `${f.item.secret!.service}/${f.item.secret!.name}`), ['taskdesk/LINEAR_API_KEY']);
  // Dreamshift itself still writes a connector's sign-in (connseal.ts).
  putItem('', 'agents', { kind: 'secret', title: 'gmail sign-in', value: '{}', secret: { name: 'gmail', service: CRED_SERVICE } }, undefined, Date.now(), true);
  assert.equal(findSecret('', 'gmail', CRED_SERVICE)?.item.title, 'gmail sign-in');
  assert.throws(() => putItem('', 'agents', { kind: 'secret', title: 'again', value: '{}', secret: { name: 'gmail', service: CRED_SERVICE } }), /Dreamshift keeps them/);
});

test("a vault's Rename, Delete vault and its archive from the phone app: the person's own calls, the archive through the phone's vault calls", async () => {
  const http = await import('node:http');
  const { allowed, vaultRoute } = await import('./mobile.ts');
  const made = await callApi(LOCAL_CTX, 'POST', '/api/passwords/vault', { name: 'Phone vault', level: 'free' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const slug = (made.body as { vault: { slug: string } }).vault.slug;
  // The phone listener lets these two through; the route acts on the person's own vaults.
  assert.ok(allowed('POST', ['api', 'passwords', 'rename']) && allowed('POST', ['api', 'passwords', 'delete-vault']));
  const renamed = await callApi(LOCAL_CTX, 'POST', '/api/passwords/rename', { slug, name: 'Renamed on the phone' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual((renamed.body as { vault: { slug: string; name: string } }).vault, { slug, name: 'Renamed on the phone', level: 'free' });
  // Two items: one goes to the archive and comes back, the other goes for good.
  const add = async (title: string) => ((await callApi(LOCAL_CTX, 'POST', '/api/passwords/item', { slug, title, urls: ['https://example.com'], username: 'a@example.com', password: 'x-1-y-2-z-3' })).body as { item: { id: string } }).item.id;
  const keep = await add('Keep');
  const drop = await add('Drop');
  const phone = (rest: string[], body: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      const srv = http.createServer((req, r) => void vaultRoute(LOCAL_CTX, req, r, 'POST', ['api', 'vault', ...rest]));
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as { port: number }).port;
        const req = http.request({ port, method: 'POST', host: '127.0.0.1', headers: { 'content-type': 'application/json' } }, (r) => {
          let b = '';
          r.on('data', (c) => (b += c));
          r.on('end', () => (srv.close(), resolve({ status: r.statusCode ?? 0, body: JSON.parse(b) })));
        });
        req.end(JSON.stringify(body));
      });
    });
  const items = async () => ((await callApi(LOCAL_CTX, 'GET', `/api/passwords/${slug}/items`)).body as { items: { id: string; archived: boolean }[] }).items;
  for (const id of [keep, drop]) assert.equal((await phone(['passwords', 'delete'], { vault: slug, id })).body.ok, true);
  assert.deepEqual((await items()).map((i) => i.archived), [true, true]);
  assert.equal((await phone(['passwords', 'restore'], { vault: slug, id: keep })).body.ok, true);
  assert.equal((await phone(['passwords', 'delete'], { vault: slug, id: drop, archive: false })).body.ok, true);
  assert.deepEqual((await items()).map((i) => [i.id, i.archived]), [[keep, false]]);
  // Delete vault: it is gone with every item.
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/passwords/delete-vault', { slug })).status, 200);
  const page = (await callApi(LOCAL_CTX, 'GET', '/api/passwords')).body as { vaults: { slug: string }[] };
  assert.ok(!page.vaults.some((v) => v.slug === slug));
});

test("Move to a protected vault… from the phone app: the suggestions (not the item list) and move-many", async () => {
  const { allowed } = await import('./mobile.ts');
  const from = ((await callApi(LOCAL_CTX, 'POST', '/api/passwords/vault', { name: 'Imported', level: 'free' })).body as { vault: { slug: string } }).vault.slug;
  const to = ((await callApi(LOCAL_CTX, 'POST', '/api/passwords/vault', { name: 'Later protected', level: 'free' })).body as { vault: { slug: string } }).vault.slug;
  const card = ((await callApi(LOCAL_CTX, 'POST', '/api/passwords/item', { slug: from, kind: 'card', title: 'Visa', card: { number: '4242424242424242', expMonth: '12', expYear: '2030' } })).body as { item: { id: string } }).item.id;
  await callApi(LOCAL_CTX, 'POST', '/api/passwords/item', { slug: from, title: 'Blog', urls: ['https://blog.example.com'], username: 'me', password: 'x-1-y-2-z-3' });
  assert.ok(allowed('GET', ['api', 'passwords', from, 'suggestions']) && allowed('POST', ['api', 'passwords', 'move-many']));
  assert.equal(allowed('GET', ['api', 'passwords', from, 'items']), false);
  const s = (await callApi(LOCAL_CTX, 'GET', `/api/passwords/${from}/suggestions`)).body as { suggestions: { id: string; category: string }[] };
  assert.deepEqual(s.suggestions.map((x) => [x.id, x.category]), [[card, 'card']]);
  const moved = await callApi(LOCAL_CTX, 'POST', '/api/passwords/move-many', { slug: from, ids: [card], to });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal((moved.body as { moved: number }).moved, 1);
  assert.deepEqual(((await callApi(LOCAL_CTX, 'GET', `/api/passwords/${from}/suggestions`)).body as { suggestions: unknown[] }).suggestions, []);
});

test('the one-time switch to the bound key: GET /api/passwords/switch says the phone, whether the device is known, and the computers', async () => {
  const r = await callApi(LOCAL_CTX, 'GET', '/api/passwords/switch');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // In process there is no device to tell (no socket); no computer is set up here.
  assert.deepEqual(r.body, { phone: false, viewer: false, computers: [] });
  const page = (await callApi(LOCAL_CTX, 'GET', '/api/passwords')).body as { viewer: boolean; computers: unknown[] };
  assert.equal(page.viewer, false);
  assert.deepEqual(page.computers, []);
});

test('an agent asking to reveal a card is pointed to card_fill; any other reveal names the fill tools', async () => {
  const { putItem } = await import('./pwstore.ts');
  const card = putItem('', 'agents', { kind: 'card', title: 'Company card', card: { number: '4242424242424242', expMonth: '12', expYear: '2027', cvc: '737' } });
  const r = await callApi(agent, 'POST', '/api/passwords/reveal', { slug: 'agents', id: card.id });
  assert.equal(r.status, 403);
  assert.match(String((r.body as { error: string }).error), /Pay with card_fill/);
  assert.doesNotMatch(JSON.stringify(r.body), /4242|737/);
  const other = await callApi(agent, 'POST', '/api/passwords/reveal', { slug: 'agents', id: 'nope' });
  assert.equal(other.status, 403);
  assert.match(String((other.body as { error: string }).error), /login_fill.*card_fill/);
  // The person still reveals it.
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/passwords/reveal', { slug: 'agents', id: card.id })).status, 200);
});

test('an agent reads the step-by-step guides for connecting a password manager', async () => {
  const page = (await callApi(agent, 'GET', '/api/passwords')).body as { connectGuides: { rules: string[]; managers: { manager: string; steps: string[] }[] } };
  assert.ok(page.connectGuides.rules.length);
  assert.deepEqual(page.connectGuides.managers.map((m) => m.manager).sort(), ['bitwarden', 'keepassxc', 'onepassword']);
});

test("removing a connected vault never takes a Dreamshift vault of the same name with it (the Mac's 1Password setup)", async () => {
  const items = ((await callApi(LOCAL_CTX, 'GET', '/api/passwords/agents/items')).body as { items: { id: string; title: string }[] }).items;
  const id = items.find((i) => i.title === 'Example')!.id;
  const r = await callApi(LOCAL_CTX, 'POST', '/api/site-logins/remove', { slug: 'agents', keepOnComputer: true });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  const shown = await callApi(LOCAL_CTX, 'POST', '/api/passwords/reveal', { slug: 'agents', id });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
});

test('delete-item, restore-item, move and stop-sync broadcast site-logins when they change a vault', async () => {
  const { onChange } = await import('./store.ts');
  const seen: string[] = [];
  const off = onChange((msg) => {
    if ((msg as { type?: string }).type === 'site-logins') seen.push('hit');
  });
  try {
    const made = await callApi(LOCAL_CTX, 'POST', '/api/passwords/vault', { name: 'Sync target', level: 'free' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const dst = (made.body as { vault: { slug: string } }).vault.slug;
    const item = await callApi(LOCAL_CTX, 'POST', '/api/passwords/item', { slug: 'agents', title: 'Moved login', urls: ['https://moved.example.com'], username: 'u', password: 'p-1-q-2-r-3' });
    assert.equal(item.status, 200, JSON.stringify(item.body));
    const id = (item.body as { item: { id: string } }).item.id;

    const check = async (label: string, path: string, body: Record<string, unknown>, expectHit = true) => {
      seen.length = 0;
      const r = await callApi(LOCAL_CTX, 'POST', path, body);
      assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body)}`);
      assert.equal(seen.length > 0, expectHit, `${label}: expected site-logins broadcast=${expectHit}, got ${seen.length}`);
    };

    await check('delete-item missing', '/api/passwords/delete-item', { slug: 'agents', id: 'missing-id' }, false);
    await check('delete-item archive', '/api/passwords/delete-item', { slug: 'agents', id, archive: true });
    await check('restore-item missing', '/api/passwords/restore-item', { slug: 'agents', id: 'missing-id' }, false);
    await check('restore-item', '/api/passwords/restore-item', { slug: 'agents', id });
    await check('move', '/api/passwords/move', { slug: 'agents', id, to: dst });
    await check('stop-sync', '/api/passwords/stop-sync', { slug: dst });
  } finally {
    off();
  }
});
