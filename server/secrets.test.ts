// Secrets in the vaults (secrets.ts, kitlink.ts, secretmigrate.ts, docs/secrets.md): storage, levels and approvals,
// the kit's API, the move of older keys (idempotent, one failure never stops the rest), messengers, "Used by".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createECDH } from 'node:crypto';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-secrets-'));
process.env.TASKDESK_DATA = data;
process.env.TASKDESK_SECRETS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-secrets-store-'));
process.env.TASKDESK_KIT_SECRETS = 'file';
const person = (id: string) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: false, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann'), person('bob')] }));

const s = await import('./secrets.ts');
const pw = await import('./pwstore.ts');
const sl = await import('./sitelogins.ts');
const sealed = await import('./sealed.ts');
const kl = await import('./kitlink.ts');
const store = await import('./store.ts');
const tokens = await import('./tokenstore.ts');
const usage = await import('./secretusage.ts');
const channels = await import('./channels.ts');
const authz = await import('./authz.ts');
const kitsec = await import('../kit/lib/secrets.mjs');

const VALUE = ['lin', 'api', 'test', 'value', '0123456789'].join('_');

test('a secret is an item of a vault: sealed on disk, in a "Keys" vault that fills at once, its value read back', async () => {
  const f = s.putSecret('ann', { name: 'LINEAR_API_KEY', value: VALUE });
  assert.equal(f.created, true);
  assert.equal(f.vault.name, 'Keys');
  assert.equal(f.vault.level, 'free');
  assert.equal(f.item.kind, 'secret');
  assert.equal(f.item.secret?.name, 'LINEAR_API_KEY');
  const raw = fs.readFileSync(path.join(data, 'passwords', 'ann', `${f.vault.slug}.json`), 'utf8');
  assert.ok(!raw.includes(VALUE), 'never in the clear');
  const r = await s.readSecretFor('ann', 'LINEAR_API_KEY', 'taskdesk', { by: 'kit' });
  assert.deepEqual(r, { ok: true, value: VALUE, level: 'free' });
  assert.equal(s.serverSecret('ann', 'LINEAR_API_KEY'), VALUE);
  // Another person never sees it.
  assert.equal((await s.readSecretFor('bob', 'LINEAR_API_KEY', 'taskdesk', { by: 'kit' })).ok, false);
  // A website item list and the phones leave secrets out.
  assert.deepEqual(pw.itemsOf('ann', f.vault.slug), []);
  assert.equal(pw.phoneVaultsOf('ann').find((v) => v.slug === f.vault.slug)?.items.length, 0);
  // A new value keeps the old one in the history.
  const again = s.putSecret('ann', { name: 'LINEAR_API_KEY', value: `${VALUE}-2` });
  assert.equal(again.created, false);
  assert.equal(again.item.history?.length, 1);
  assert.equal(s.serverSecret('ann', 'LINEAR_API_KEY'), `${VALUE}-2`);
});

test('names: the kit\'s own entries stay on its computer, bad names are refused', () => {
  assert.throws(() => s.putSecret('ann', { name: 'TASKDESK_KIT_VAULT', value: 'x' }), /kit's own/);
  assert.throws(() => s.putSecret('ann', { name: 'two words', value: 'x' }), /letters, digits/);
  assert.throws(() => s.putSecret('ann', { name: 'OK_NAME', value: '' }), /empty/);
});

test('deleted is deleted: into the archive, and the older copy does not come back', async () => {
  tokens.writeProviderKey('ann', 'OPENROUTER_API_KEY', 'sk-or-v1-old-copy');
  assert.equal(s.serverSecret('ann', 'OPENROUTER_API_KEY'), 'sk-or-v1-old-copy', 'read through while not moved');
  s.putSecret('ann', { name: 'OPENROUTER_API_KEY', value: 'sk-or-v1-new' });
  assert.equal(s.serverSecret('ann', 'OPENROUTER_API_KEY'), 'sk-or-v1-new', 'the vault wins');
  assert.equal(s.removeSecret('ann', 'OPENROUTER_API_KEY'), true);
  assert.equal(s.serverSecret('ann', 'OPENROUTER_API_KEY'), null);
  const r = await s.readSecretFor('ann', 'OPENROUTER_API_KEY', 'taskdesk', { by: 'kit' });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.migrated, true, 'the kit must not fall back to its old copy');
  // The move keeps it deleted, too.
  assert.equal(kl.importSecrets('ann', [{ service: 'taskdesk', name: 'OPENROUTER_API_KEY', value: 'sk-or-v1-old-copy' }], 'server')[0].status, 'kept');
  assert.equal(s.serverSecret('ann', 'OPENROUTER_API_KEY'), null);
});

const phone = createECDH('prime256v1');
phone.generateKeys();
const phonePub = phone.getPublicKey().toString('base64');

test('levels: a higher level needs a device; Never is refused to every program; Asks you asks per task', async () => {
  s.putSecret('ann', { name: 'STRIPE_KEY', value: 'rk_test_example' });
  assert.throws(() => s.setSecretLevel('ann', 'STRIPE_KEY', 'taskdesk', 'never'), /devices/);
  sl.setPhoneKey('ann', phonePub, undefined);
  const never = s.setSecretLevel('ann', 'STRIPE_KEY', 'taskdesk', 'never');
  assert.equal(never.vault.level, 'never');
  assert.equal(never.vault.name, 'Keys (never for agents)');
  const r = await s.readSecretFor('ann', 'STRIPE_KEY', 'taskdesk', { by: 'kit' });
  assert.equal(!r.ok && r.why, 'never');
  assert.equal(s.serverSecret('ann', 'STRIPE_KEY'), null, 'not for Dreamshift itself either');
  assert.throws(() => s.setSecretLevel('ann', 'STRIPE_KEY', 'taskdesk', 'free'), /only your phone or computer/);

  // Asks you: the free vault's token, kept for the test, is what the phone hands back after Face ID.
  s.putSecret('ann', { name: 'CLOUDFLARE_TOKEN', value: 'cf-example-value' });
  const asks = s.setSecretLevel('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', 'approval');
  assert.equal(asks.vault.level, 'approval');
  assert.equal((await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit' })).ok, false);
  assert.equal(((await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit' })) as { why: string }).why, 'no-task');
  const task = store.createTask({ prompt: 'deploy', cwd: data, model: 'opus', owner: 'ann', title: 'Deploy the site' } as Parameters<typeof store.createTask>[0]);
  // The task's id alone is not enough: the read must carry its session's key (TASKDESK_TASK_KEY).
  assert.equal(((await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit', task: task.id })) as { why: string }).why, 'no-task');
  const taskKey = authz.mcpTokenFor(task.id);
  assert.equal(((await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit', task: task.id, taskKey: 'x'.repeat(43) })) as { why: string }).why, 'no-task');
  const ask = await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit', task: task.id, taskKey });
  assert.equal(!ask.ok && ask.why, 'asks');
  const g = sl.getLoginGrant((ask as { grant: string }).grant)!;
  assert.equal(g.kind, 'secret');
  assert.deepEqual(g.sites, ['CLOUDFLARE_TOKEN (key)']);
  // Asking again joins the same request.
  const ask2 = await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit', task: task.id, taskKey });
  assert.equal((ask2 as { grant: string }).grant, g.id);
  // Bob's task cannot ask for Ann's key.
  const bobs = store.createTask({ prompt: 'x', cwd: data, model: 'opus', owner: 'bob' } as Parameters<typeof store.createTask>[0]);
  assert.equal(((await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit', task: bobs.id, taskKey: authz.mcpTokenFor(bobs.id) })) as { why: string }).why, 'no-task');
  // The phone opens its release copy and approves.
  const lv = sl.vaultsOf('ann').find((x) => x.slug === asks.vault.slug)!;
  const token = sealed.open(phone.getPrivateKey(), phonePub, lv.sealed!, sealed.aadFor('release', 'ann', asks.vault.slug));
  const done = await sl.approveLogin('ann', g.id, { [asks.vault.slug]: token }, g.rev);
  assert.equal(done.state, 'active', done.error);
  const ok = await s.readSecretFor('ann', 'CLOUDFLARE_TOKEN', 'taskdesk', { by: 'kit', task: task.id, taskKey });
  assert.deepEqual(ok, { ok: true, value: 'cf-example-value', level: 'approval' });
  // Only for that task; its end drops the value.
  assert.equal(sl.activeSecretValue('another', asks.vault.slug, asks.item.id), null);
  sl.endLogin('ann', g.id);
  assert.equal(sl.activeSecretValue(task.id, asks.vault.slug, asks.item.id), null);
  // A use is noted (never the value).
  const used = s.findSecret('ann', 'CLOUDFLARE_TOKEN')!;
  assert.equal(used.item.secret?.lastUse?.task, task.id);
  assert.ok(!JSON.stringify(used.item.secret).includes('cf-example-value'));
});

test('levels: after a new phone, a key goes into a vault that phone opens, never into the old phone\'s', () => {
  const device = () => {
    const k = createECDH('prime256v1');
    k.generateKeys();
    return { priv: k.getPrivateKey(), pub: k.getPublicKey().toString('base64') };
  };
  const before = device();
  const now = device();
  sl.setPhoneKey('eve', before.pub, undefined);
  for (const level of ['approval', 'never'] as const) {
    s.putSecret('eve', { name: `OLD_${level}`, value: 'old' });
    s.setSecretLevel('eve', `OLD_${level}`, 'taskdesk', level);
  }
  sl.setPhoneKey('eve', now.pub, undefined, true);
  pw.resealForPhone('eve');
  for (const level of ['approval', 'never'] as const) {
    s.putSecret('eve', { name: `KEY_${level}`, value: `only-copy-${level}` });
    const { vault, item } = s.setSecretLevel('eve', `KEY_${level}`, 'taskdesk', level);
    const token = sealed.open(now.priv, now.pub, pw.storedVaults('eve').find((v) => v.slug === vault.slug)!.keep!, sealed.aadFor('keep', 'eve', vault.slug));
    assert.equal(pw.openSecretValue('eve', vault.slug, item.id, token), `only-copy-${level}`);
    // The new vault is used again, also once it is empty.
    s.removeSecret('eve', `KEY_${level}`);
    assert.equal(s.secretsVault('eve', level).slug, vault.slug);
    // A new value for a key in the old phone's vault goes there too, at the same level.
    const again = s.putSecret('eve', { name: `OLD_${level}`, value: 'new' });
    assert.equal(again.created, false);
    assert.equal(again.vault.slug, vault.slug);
    assert.equal(pw.openSecretValue('eve', vault.slug, s.findSecret('eve', `OLD_${level}`)!.item.id, token), 'new');
  }
});

test('levels: keys never go into a vault of the person\'s own with a number in its name', () => {
  sl.setPhoneKey('fay', phonePub, undefined);
  pw.createVault('fay', { name: 'Keys 2', level: 'free' });
  pw.createVault('fay', { name: 'Keys (asks you) 2', level: 'approval' });
  assert.equal(s.putSecret('fay', { name: 'A_KEY', value: 'v' }).vault.name, 'Keys');
  assert.equal(s.setSecretLevel('fay', 'A_KEY', 'taskdesk', 'approval').vault.name, 'Keys (asks you)');
});

/** A request to /kitapi on loopback. */
async function kit(server: http.Server, key: string, p: string, body?: unknown) {
  const { port } = server.address() as { port: number };
  const r = await fetch(`http://127.0.0.1:${port}/kitapi/${p}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

test('the kit API: only the person\'s key, on loopback; get, set, list, rm, checked', async () => {
  const server = http.createServer((req, res) => void kl.handleKitApi(req, res, new URL(req.url!, 'http://x')));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const bobKey = kl.newKitKey('bob');
    assert.equal((await kit(server, 'tdk_wrong', 'ping', {})).status, 401);
    assert.equal(kl.personOfKitKey(bobKey), 'bob');
    assert.equal((await kit(server, bobKey, 'secret/set', { name: 'CAL_API_KEY', value: 'cal_live_example' })).status, 200);
    const got = await kit(server, bobKey, 'secret/get', { name: 'CAL_API_KEY' });
    assert.deepEqual(got, { status: 200, body: { value: 'cal_live_example', level: 'free', kitapi: 1 } });
    // Ann's keys are not Bob's.
    assert.equal((await kit(server, bobKey, 'secret/get', { name: 'LINEAR_API_KEY' })).status, 404);
    const list = await kit(server, bobKey, 'secret/list');
    assert.deepEqual((list.body.items as { name: string; level: string; checkable: boolean }[]).map((i) => [i.name, i.level, i.checkable]), [['CAL_API_KEY', 'free', true]]);
    assert.ok(!JSON.stringify(list.body).includes('cal_live_example'), 'a list never holds a value');
    assert.equal((await kit(server, bobKey, 'secret/checked', { name: 'CAL_API_KEY', ok: false, detail: 'Cal.com refused it (401)' })).status, 200);
    assert.equal(s.findSecret('bob', 'CAL_API_KEY')?.item.secret?.check?.ok, false);
    // Deleting is the person's click: the kit has no call for it.
    assert.equal((await kit(server, bobKey, 'secret/rm', { name: 'CAL_API_KEY' })).status, 404);
    assert.ok(s.findSecret('bob', 'CAL_API_KEY'));
    s.removeSecret('bob', 'CAL_API_KEY');
    assert.deepEqual((await kit(server, bobKey, 'secret/list')).body.archived, ['taskdesk/CAL_API_KEY']);
    // A new value: the list tells the kit its old copy is stale.
    s.putSecret('bob', { name: 'ROTATE_ME', value: 'one' });
    assert.equal(((await kit(server, bobKey, 'secret/list')).body.items as { name: string; replaced?: boolean }[]).find((i) => i.name === 'ROTATE_ME')?.replaced, undefined);
    s.putSecret('bob', { name: 'ROTATE_ME', value: 'two' });
    assert.equal(((await kit(server, bobKey, 'secret/list')).body.items as { name: string; replaced?: boolean }[]).find((i) => i.name === 'ROTATE_ME')?.replaced, true);
    s.removeSecret('bob', 'ROTATE_ME');
    // Every answer says it is the kit API (an older Dreamshift's does not: the kit then treats it as not linked).
    assert.equal((await kit(server, 'tdk_wrong', 'ping', {})).body.kitapi, 1);
    // A new key ends the old one.
    const newer = kl.newKitKey('bob');
    assert.equal((await kit(server, bobKey, 'ping', {})).status, 401);
    assert.equal((await kit(server, newer, 'ping', {})).status, 200);
  } finally {
    server.close();
  }
});

test('the kit link: only the service on the default port hands it out; a second instance cannot take it over', () => {
  assert.equal(kl.linksAllowed(5270, {}), true);
  assert.equal(kl.linksAllowed(5271, { TASKDESK_DATA: '/tmp/td-test' }), false, 'a test instance');
  assert.equal(kl.linksAllowed(5271, { TASKDESK_DATA: path.join(os.tmpdir(), 'td-x') }), false);
  assert.equal(kl.linksAllowed(5280, {}), false, 'another instance on another port, whatever its data folder');
  assert.equal(kl.linksAllowed(5280, { TASKDESK_DATA: '/srv/taskdesk/data' }), false);
  assert.equal(kl.linksAllowed(5270, { TASKDESK_DATA: '/tmp/td-test' }), false, 'test data on the default port');
  assert.equal(kl.linksAllowed(5271, { TASKDESK_KIT_LINK: 'on' }), true, 'a real install on another port says so');
  assert.equal(kl.linksAllowed(5270, { TASKDESK_KIT_LINK: 'off' }), false);
  const v = JSON.parse(kl.linkValue(5270, 'tdk_x'));
  assert.deepEqual(v, { v: 1, url: 'http://127.0.0.1:5270', key: 'tdk_x' });
});

test('a person\'s kit link is renewed when it points at another address', async () => {
  const mig = await import('./secretmigrate.ts');
  const key = kl.newKitKey('ann');
  const hash = kl.kitLinkHash(key);
  const calls: string[][] = [];
  const run = (answer: string) => ({ text: async (_p: unknown, args: string[]) => (calls.push(args), args.includes('--hash') ? answer : 'Linked') });
  assert.equal(await mig.ensurePersonLink({ id: 'ann', linuxUser: 'td-ann' }, 5270, run(`${hash} http://127.0.0.1:5270`)), 'ok');
  assert.equal(await mig.ensurePersonLink({ id: 'ann', linuxUser: 'td-ann' }, 5270, run(`${kl.kitKeyHash('ann')} http://127.0.0.1:5271`)), 'new', 'another port');
  assert.equal(await mig.ensurePersonLink({ id: 'ann', linuxUser: 'td-ann' }, 5270, run(kl.kitKeyHash('ann')!)), 'new', 'an older kit without the address');
});

test('the move: every key on its own, a second run changes nothing, a failed one is tried again', async () => {
  const items = [
    { service: 'taskdesk', name: 'HUBSPOT_PRIVATE_APP_TOKEN', value: 'pat-na1-example' },
    { service: 'acme-stripe', name: 'live', value: 'sk_live_example' },
    { service: 'taskdesk', name: 'bad name', value: 'x' },
    { service: 'taskdesk', name: 'EMPTY', value: '' },
  ];
  const first = kl.importSecrets('bob', items, 'kit');
  assert.deepEqual(first.map((r) => r.status), ['added', 'added', 'error', 'error']);
  assert.equal(s.findSecret('bob', 'live', 'acme-stripe')?.item.secret?.from, 'kit');
  const second = kl.importSecrets('bob', items, 'kit');
  assert.deepEqual(second.map((r) => r.status), ['kept', 'kept', 'error', 'error']);
  assert.equal(s.allSecrets('bob').filter((x) => x.item.secret?.name === 'HUBSPOT_PRIVATE_APP_TOKEN').length, 1, 'no copies');
  // The person's own value set since stays.
  s.putSecret('bob', { name: 'HUBSPOT_PRIVATE_APP_TOKEN', value: 'pat-na1-newer' });
  kl.importSecrets('bob', items, 'kit');
  assert.equal(s.serverSecret('bob', 'HUBSPOT_PRIVATE_APP_TOKEN'), 'pat-na1-newer');

  // A shared server: the person's kit moves its own store (a fake kit here), the provider key files are read here.
  const mig = await import('./secretmigrate.ts');
  tokens.writeProviderKey('bob', 'GEMINI_API_KEY', 'gemini-example');
  const calls: string[][] = [];
  const fakeKit = {
    text: async (_p: unknown, args: string[]) => (calls.push(args), args.includes('--hash') ? '' : 'Linked'),
    json: async (_p: unknown, args: string[]) => (calls.push(args), { results: [{ service: 'taskdesk', name: 'SLACK_USER_TOKEN', status: 'added' }, { service: 'taskdesk', name: 'BROKEN', status: 'error', error: 'refused' }] }),
  };
  const st = await mig.moveKeys('bob', { port: 5270, who: { id: 'bob', linuxUser: 'td-bob' }, kit: fakeKit as never });
  assert.equal(st.done, false, 'one failed: not done, the next start tries again');
  assert.deepEqual(st.failed, [{ name: 'BROKEN', error: 'refused' }]);
  assert.equal(s.serverSecret('bob', 'GEMINI_API_KEY'), 'gemini-example');
  assert.deepEqual(calls.map((c) => c.join(' ')), ['secret link --hash', 'secret link --stdin', 'secret migrate']);
  // The kit has the key now (its hash matches): no new link next time.
  const hash = kl.kitKeyHash('bob')!;
  calls.length = 0;
  const again = await mig.moveKeys('bob', { port: 5270, who: { id: 'bob', linuxUser: 'td-bob' }, kit: { json: async (_p: unknown, args: string[]) => (calls.push(args), { results: [{ service: 'taskdesk', name: 'SLACK_USER_TOKEN', status: 'kept' }, { service: 'taskdesk', name: 'BROKEN', status: 'error', error: 'refused' }] }), text: async (_p: unknown, args: string[]) => (calls.push(args), `${hash} http://127.0.0.1:5270`) } as never });
  assert.deepEqual(calls.map((c) => c.join(' ')), ['secret link --hash', 'secret migrate']);
  assert.equal(again.failed.length, 1);
  assert.equal(again.added, st.added, 'a second run adds nothing to the count');
  // A kit that is not there: the state says why, nothing is lost.
  const down = await mig.moveKeys('bob', { port: 5270, who: { id: 'bob', linuxUser: 'td-bob' }, kit: { text: async () => Promise.reject(new Error('no kit')), json: async () => ({}) } as never });
  assert.equal(down.done, false);
  assert.match(down.error ?? '', /no kit/);
  assert.equal(s.serverSecret('bob', 'GEMINI_API_KEY'), 'gemini-example');
});

test('messengers: a bot token moves into the vaults at its first read; new tokens go only there', () => {
  const dir = path.join(data, 'channels', 'telegram', 'ann');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'secret.json'), JSON.stringify({ token: '123456:AAold' }));
  const st = channels.store<{ allow: string[] }, { token: string }>('telegram', () => ({ allow: [] }));
  assert.deepEqual(st.secret('ann'), { token: '123456:AAold' });
  assert.equal(s.serverSecret('ann', 'MESSENGER_TELEGRAM_TOKEN'), '123456:AAold', 'moved');
  st.setSecret('ann', { token: '123456:AAnew' });
  assert.ok(!fs.readFileSync(path.join(dir, 'secret.json'), 'utf8').includes('AAnew'), 'the file keeps no key');
  assert.deepEqual(st.secret('ann'), { token: '123456:AAnew' });
  assert.deepEqual(st.people(), ['ann']);
  st.setSecret('ann', null);
  assert.equal(st.secret('ann'), null);
  assert.equal(s.serverSecret('ann', 'MESSENGER_TELEGRAM_TOKEN'), null);
});

test('messengers: withKeys returns null when a vault key is removed or missing while secret.json stays', () => {
  const tg = channels.store<{ allow: string[] }, { token: string }>('telegram', () => ({ allow: [] }));
  tg.setSecret('ann', { token: '123456:AAkept' });
  s.removeSecret('ann', 'MESSENGER_TELEGRAM_TOKEN');
  assert.equal(tg.secret('ann'), null, 'deleted key must not return {}');
  const sl = channels.store<{ allow: string[] }, { bot: string; app: string }>('slack', () => ({ allow: [] }));
  sl.setSecret('ann', { bot: 'xoxb-1', app: 'xapp-1' });
  s.removeSecret('ann', 'MESSENGER_SLACK_APP_TOKEN');
  assert.equal(sl.secret('ann'), null, 'partial slack keys must return null');
  sl.setSecret('ann', null);
  tg.setSecret('ann', null);
});

test('used by: connectors, model providers, voice, messengers and agents name their secret', () => {
  const map = usage.usedByMap({
    connectors: [{ name: 'linear', keys: ['taskdesk/LINEAR_API_KEY'] }],
    providers: [{ id: 'openrouter', name: 'OpenRouter', kind: 'openrouter', key: 'OPENROUTER_API_KEY' }, { id: 'claude', name: 'Claude', kind: 'claude' }],
    voice: 'openrouter',
  });
  assert.deepEqual(map.get('taskdesk/LINEAR_API_KEY'), [{ kind: 'connector', label: 'linear connector', to: 'connectors', id: 'linear' }]);
  assert.deepEqual(map.get('taskdesk/OPENROUTER_API_KEY')?.map((u) => u.label), ['OpenRouter model provider', 'Voice › OpenRouter']);
  assert.equal(map.get('taskdesk/MESSENGER_TELEGRAM_TOKEN')?.[0].to, 'telegram');
  assert.deepEqual(usage.agentKeyUse('AGENT_KIRO_API_KEY'), { kind: 'agent', label: 'Kiro agent', to: 'accounts' });
  assert.equal(usage.agentKeyUse('LINEAR_API_KEY'), null);
});

test('a one-person server\'s env keys are found for the move (names only TASKDESK_SECRET_<NAME>)', () => {
  assert.deepEqual(s.envSecrets({ TASKDESK_SECRET_OPENROUTER_API_KEY: ' or-1 ', TASKDESK_SECRET_bad: 'x', TASKDESK_SECRET_EMPTY: '', OTHER: 'y' }), [{ service: 'taskdesk', name: 'OPENROUTER_API_KEY', value: 'or-1' }]);
});

test('old stores are read only until the date in the code', () => {
  assert.equal(s.OLD_STORES_UNTIL, '2027-06-30');
  assert.equal(s.oldStoresRead(Date.parse('2027-06-29T12:00:00Z')), true);
  assert.equal(s.oldStoresRead(Date.parse('2027-07-01T00:00:00Z')), false);
});

test('the same name in an older store and the vaults: the server\'s copy goes first, another value is a conflict, never silent', async () => {
  const mig = await import('./secretmigrate.ts');
  tokens.writeProviderKey('bob', 'OPENAI_API_KEY', 'sk-server-copy');
  // The person's kit kept the same provider key with another value, and one with the same value.
  tokens.writeProviderKey('bob', 'MISTRAL_API_KEY', 'same-value');
  const kitItems = [{ service: 'taskdesk', name: 'OPENAI_API_KEY', value: 'sk-kit-copy' }, { service: 'taskdesk', name: 'MISTRAL_API_KEY', value: 'same-value' }];
  const fakeKit = {
    text: async (_p: unknown, args: string[]) => (args.includes('--hash') ? `${kl.kitKeyHash('bob')} http://127.0.0.1:5270` : 'Linked'),
    json: async () => ({ results: kl.importSecrets('bob', kitItems, 'kit') }),
  };
  const st = await mig.moveKeys('bob', { port: 5270, who: { id: 'bob', linuxUser: 'td-bob' }, kit: fakeKit as never });
  assert.equal(s.serverSecret('bob', 'OPENAI_API_KEY'), 'sk-server-copy', 'the server\'s copy wins for a provider key');
  assert.deepEqual(st.conflicts, ['OPENAI_API_KEY']);
  assert.equal(s.findSecret('bob', 'OPENAI_API_KEY')?.item.secret?.conflict?.from, 'kit');
  assert.equal(s.findSecret('bob', 'MISTRAL_API_KEY')?.item.secret?.conflict, undefined, 'the same value is no conflict');
  // It needs the person (Settings › Passwords and keys › Keys), and a new value settles it.
  const routes = await import('./routes/secrets.ts');
  const rows = await routes.rowsOf('bob');
  assert.equal(rows.find((r) => r.name === 'OPENAI_API_KEY')?.conflict?.from, 'kit');
  assert.ok((await routes.needsOf('bob')).secrets >= 1);
  s.putSecret('bob', { name: 'OPENAI_API_KEY', value: 'sk-picked' });
  assert.equal(s.findSecret('bob', 'OPENAI_API_KEY')?.item.secret?.conflict, undefined);
  // The kit's list says: never read the old copy of a conflict.
  assert.deepEqual(kitsec.guardsOf([{ service: 'taskdesk', name: 'A', level: 'free', conflict: true }]), { 'taskdesk/A': 'conflict' });
});

test('Dreamshift\'s own services never become secrets; ones an earlier move put there are removed at the start', async () => {
  assert.throws(() => s.putSecret('ann', { name: 'ann@example.com', service: 'taskdesk-claude-tokens', value: 'tok' }), /Dreamshift's own/);
  assert.equal(kl.importSecrets('ann', [{ service: 'taskdesk-claude-tokens', name: 'ann@example.com', value: 'tok' }], 'kit')[0].status, 'error');
  // Nor an item from the Passwords API (pwstore.ts reservedSecret).
  const v = s.secretsVault('ann');
  assert.throws(() => pw.putItem('ann', v.slug, { kind: 'secret', title: 'x', value: 'oauth-token', secret: { name: 'ann@example.com', service: 'taskdesk-claude-tokens' } }), /Dreamshift's own/);
  // An item an earlier version moved in (written into the vault file the way it did).
  pw.putItem('ann', v.slug, { kind: 'secret', title: 'x', value: 'oauth-token', secret: { name: 'ann@example.com', service: 'earlier-move-placeholder' } });
  const file = path.join(data, 'passwords', 'ann', `${v.slug}.json`);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('earlier-move-placeholder', 'taskdesk-claude-tokens'));
  assert.ok(s.allSecrets('ann').some((f) => f.item.secret?.service === 'taskdesk-claude-tokens'));
  const mig = await import('./secretmigrate.ts');
  mig.startSecretMoves(5299);
  assert.ok(!s.allSecrets('ann').some((f) => f.item.secret?.service === 'taskdesk-claude-tokens'));
  assert.ok(!fs.readFileSync(path.join(data, 'passwords', 'ann', `${v.slug}.json`), 'utf8').includes('taskdesk-claude-tokens'), 'gone for good, not archived');
  assert.ok(s.findSecret('ann', 'LINEAR_API_KEY'), 'other secrets stay');
});
