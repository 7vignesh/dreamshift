// GET /api/connectors/catalog and POST /api/connectors/connect (routes/connectorcatalog.ts) against a fake sudo, a
// fake run-as wrapper and a fake taskdesk, like kit.test.ts: the catalog from the person's kit and the registry
// index, Connect's plan (400 with what is missing), keys on stdin only, vars and the client id to `add`, the
// sign-in start, and that an agent may read the catalog but never connect.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Ctx } from './ctx.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-connect-'));
const log = path.join(dir, 'log');
const data = path.join(dir, 'data');

const FAKE_KIT = `
const fs = require('node:fs');
const [user, ...args] = process.argv.slice(2);
const file = process.env.KIT_DIR + '/' + user + '.json';
const st = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { connectors: { linear: { kind: 'key', state: 'registered', keys: ['LINEAR_API_KEY'] } }, secrets: ['TASKDESK_KIT_GATEWAY_TOKEN', ...(user === 'td-alice' ? ['LINEAR_API_KEY'] : [])], values: {}, logins: {} };
const save = () => fs.writeFileSync(file, JSON.stringify(st));
const valued = ['--name', '--redirect', '--finish', '--service', '--client-id', '--client-secret-key', '--account', '--email', '--var'];
const pos = args.filter((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1]) && !a.startsWith('fake-unit='));
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const optAll = (f) => args.flatMap((a, i) => (a === f ? [args[i + 1]] : []));
const [cmd, sub, name] = pos;
const out = (o) => process.stdout.write(JSON.stringify(o));
const PLANS = {
  linear: { name: 'linear', kind: 'key', keys: ['LINEAR_API_KEY'], vars: [] },
  tenant: { name: 'tenant', kind: 'key', keys: ['TENANT_KEY'], vars: ['TENANT'] },
  notion: { name: 'notion', kind: 'oauth', keys: [], vars: [] },
  'acme-app': { name: 'acme-app', kind: 'oauth-app', keys: [], vars: [] },
  'com.example/alpha': { name: 'alpha', kind: 'none', keys: [], vars: [] },
  'io.github.someone/gossip': { name: 'gossip-2', kind: 'oauth', keys: [], vars: [] },
  'https://docs.example.com/mcp': { name: 'docs', kind: 'oauth', keys: [], vars: [] },
};
if (cmd === 'catalog') out({ entries: [
  { id: 'linear', title: 'Linear', icon: 'linear.svg', category: 'tasks', auth: { kind: 'key', keys: [{ name: 'LINEAR_API_KEY' }] }, source: 'dreamshift', connected: Object.keys(st.connectors).filter((n) => n === 'linear' || n.startsWith('linear-')) },
  { id: 'notion', title: 'Notion', category: 'work', auth: { kind: 'oauth' }, source: 'dreamshift', connected: [] },
  { id: 'team-crm', title: 'Team CRM', icon: 'https://cdn.example.com/crm.png', category: 'sales', auth: { kind: 'none' }, source: 'team', connected: [] },
] });
else if (cmd === 'list') out({ connectors: Object.entries(st.connectors).map(([n, c]) => ({ name: n, type: 'http', kind: c.kind === 'local' ? 'local' : c.kind === 'key' ? 'key' : 'login', state: c.state, waitsFor: [], ...(c.registryName ? { registryName: c.registryName } : {}) })) });
else if (cmd === 'add' && args.includes('--plan')) {
  const p = PLANS[sub];
  if (!p) { out({ error: 'No connector "' + sub + '".' }); process.exit(1); }
  const n = opt('--account') ? p.name + '-' + opt('--account') : p.name;
  const keys = p.keys.map((k) => (opt('--account') ? k + '_' + opt('--account').toUpperCase().replace(/-/g, '_') : k));
  const accounts = Object.keys(st.connectors).filter((x) => x === p.name || x.startsWith(p.name + '-'));
  out({ ...p, name: n, keys, accounts, missing: { keys: keys.filter((k) => !st.secrets.includes(k)), vars: p.vars } });
}
else if (cmd === 'add') {
  const p = PLANS[sub];
  const n = opt('--account') ? p.name + '-' + opt('--account') : p.name;
  const sfx = opt('--account') ? '_' + opt('--account').toUpperCase().replace(/-/g, '_') : '';
  st.connectors[n] = { kind: p.kind === 'key' ? 'key' : p.kind === 'none' ? 'open' : 'login', state: 'registered', keys: p.keys.map((k) => k + sfx), vars: optAll('--var'), clientId: opt('--client-id') ?? null, clientSecretKey: opt('--client-secret-key') ?? null, ...(sub.includes('/') ? { registryName: sub } : {}) };
  save();
  out({ name: n, kind: p.kind, waitsFor: [] });
}
else if (cmd === 'gateway' && sub === 'status') out({ person: user.slice(3), port: 7391, connectors: Object.entries(st.connectors).map(([n, c]) => ({ name: n, kind: c.kind, ...(c.keys?.length ? { keys: c.keys } : {}), ...(c.kind === 'login' ? { signedIn: !!st.logins[n], state: st.logins[n]?.state } : {}) })) });
else if (cmd === 'gateway' && sub === 'login' && args.includes('--start')) out({ connector: name, url: 'https://auth.example.com/authorize?redirect_uri=' + encodeURIComponent(opt('--redirect')), state: 's1' });
else if (cmd === 'secret' && sub === 'list') out({ backend: 'file', names: st.secrets, items: st.secrets.map((n) => ({ service: 'taskdesk', name: n })) });
else if (cmd === 'secret' && sub === 'set') { st.values[name] = fs.readFileSync(0, 'utf8'); if (!st.secrets.includes(name)) st.secrets.push(name); save(); console.log('Stored ' + name + '.'); }
else if (cmd === 'remove') { delete st.connectors[sub]; save(); }
else if (cmd === 'level') { st.connectors[sub].level = name; save(); }
else if (cmd === 'apply') {}
else { console.error('taskdesk: unknown command ' + cmd); process.exit(1); }
`;

let server: http.Server;
let base = '';
const argvLog = () => (fs.existsSync(path.join(log, 'argv')) ? fs.readFileSync(path.join(log, 'argv'), 'utf8') : '');
const state = (user: string) => JSON.parse(fs.readFileSync(path.join(dir, `${user}.json`), 'utf8'));

before(async () => {
  fs.mkdirSync(log);
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(dir, 'kit.cjs'), FAKE_KIT);
  fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, 'taskdesk-as'),
    `#!/bin/bash
cmd=$1; shift
user=$1 mode=$2 unit=$3; shift 3
[ "$mode" = kit ] || exit 2
echo "$user $*" >> '${log}/argv'
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift 2; done
shift
KIT_DIR='${dir}' exec '${process.execPath}' '${dir}/kit.cjs' "$user" "$@"
`,
    { mode: 0o755 },
  );
  process.env.TASKDESK_RUNAS_SUDO = path.join(dir, 'sudo');
  process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'taskdesk-as');
  process.env.TASKDESK_DATA = data;
  process.env.TASKDESK_MODE = 'server';
  process.env.TASKDESK_PUBLIC_HOSTS = 'td.example.com';
  const person = (id: string, port: number) => ({ id, name: id, linuxUser: `td-${id}`, admin: id === 'alice', git: { name: id, email: `${id}@example.com` }, gateway: { port }, accountOrder: [], allowAgentWake: 'no' });
  fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('alice', 7391), person('bob', 7392), person('carol', 7393)] }));
  // The registry index as a service would have it on disk; never the network in a test.
  const indexFile = path.join(data, 'connector-index.json');
  fs.writeFileSync(
    indexFile,
    JSON.stringify({
      v: 2,
      fullAt: '2026-12-01T00:00:00.000Z',
      startedAt: '2026-12-01T00:00:00.000Z',
      entries: [
        { id: 'alpha', title: 'Alpha', registryName: 'com.example/alpha', source: 'registry', category: 'data', auth: { kind: 'none' } },
        { id: 'gossip', title: 'Gossip', registryName: 'io.github.someone/gossip', source: 'registry', category: 'work', auth: { kind: 'oauth' } },
      ],
    }),
  );
  // GitHub's list has alpha (source github, on the default page); gossip is only in the official registry.
  fs.writeFileSync(path.join(data, 'connector-github.json'), JSON.stringify({ v: 1, at: Date.now(), entries: [{ name: 'com.example/alpha', stars: 100, org: true, urls: [], packages: [] }] }));
  const { ConnectorIndex, setConnectorIndex } = await import('./connectorindex.ts');
  setConnectorIndex(new ConnectorIndex({ file: indexFile, network: false }));
  const { Router } = await import('./routes/router.ts');
  const router = new Router();
  (await import('./routes/connectorcatalog.ts')).register(router);
  (await import('./routes/connectors.ts')).register(router);
  (await import('./routes/logins.ts')).register(router);
  server = http.createServer((req, res) => {
    const who = req.headers['x-test-person'] as string | undefined;
    const agent = req.headers['x-test-agent'] === '1';
    const ctx: Ctx = !who ? { person: null, actor: { kind: 'system' } } : agent ? { person: who, actor: { kind: 'agent', taskId: 't1', person: who } } : { person: who, actor: { kind: 'person', person: who } };
    void router.handle(ctx, req, res, new URL(req.url ?? '/', 'http://localhost'));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => {
  server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function call(person: string | null, method: string, p: string, body?: unknown, o: { agent?: boolean } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const r = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = http.request(
      `${base}${p}`,
      { method, headers: { host: 'td.example.com', 'content-type': 'application/json', ...(person ? { 'x-test-person': person } : {}), ...(o.agent ? { 'x-test-agent': '1' } : {}) } },
      (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(r.text);
  } catch {
    // not JSON
  }
  return { ...r, json: j };
}

test('catalog: the person’s kit entries and the registry index, read by the person or their agent', async () => {
  assert.equal((await call(null, 'GET', '/api/connectors/catalog')).status, 403);
  const r = await call('alice', 'GET', '/api/connectors/catalog', undefined, { agent: true });
  assert.equal(r.status, 200);
  const entries = r.json.entries as { id: string; connected: string[]; icon: string | null; source: string }[];
  assert.deepEqual(
    entries.map((e) => e.id),
    ['linear', 'com.example/alpha', 'notion', 'team-crm'],
  );
  assert.deepEqual(entries[0].connected, ['linear']);
  assert.equal(entries[1].source, 'github');
  assert.match(String(entries[3].icon), /^\/connector-icons\/[0-9a-f]{64}\.png$/);
  assert.equal(r.json.indexing, false);
  assert.deepEqual((r.json.facets as { source: Record<string, number> }).source, { dreamshift: 2, team: 1, github: 1, registry: 1 });
  // The kit reads the server's team manifests through this env name: on a server a folder every person's Linux user can
  // read (the data folder is not readable for them).
  assert.match(argvLog(), /^td-alice .*--env TASKDESK_TEAM_CONNECTORS_DIR=\/etc\/taskdesk\/connectors\.d -- catalog --json/m);
  const q = await call('alice', 'GET', '/api/connectors/catalog?q=gossip');
  assert.deepEqual(
    (q.json.entries as { id: string }[]).map((e) => e.id),
    ['io.github.someone/gossip'],
  );
});

test('connect: never an agent', async () => {
  const before = argvLog();
  const r = await call('alice', 'POST', '/api/connectors/connect', { id: 'linear', keys: { LINEAR_API_KEY: 'lin_x' } }, { agent: true });
  assert.equal(r.status, 403);
  assert.equal(argvLog(), before, 'the kit never ran');
});

test('connect: a missing key answers 400 with the plan, nothing stored; then the key on stdin and done', async () => {
  const miss = await call('bob', 'POST', '/api/connectors/connect', { id: 'linear' });
  assert.equal(miss.status, 400);
  assert.deepEqual(miss.json.missing, { keys: ['LINEAR_API_KEY'], vars: [] });
  assert.equal((miss.json.plan as { kind: string }).kind, 'key');
  assert.doesNotMatch(argvLog(), /^td-bob .*-- (secret set|add linear --json)/m);

  // A key this connector does not have is refused, not stored under that name.
  const other = await call('bob', 'POST', '/api/connectors/connect', { id: 'linear', keys: { LINEAR_API_KEY: 'v', OTHER_KEY: 'w' } });
  assert.equal(other.status, 400);
  assert.match(String(other.json.error), /OTHER_KEY is not a key of linear/);
  assert.equal((await call('bob', 'POST', '/api/connectors/connect', { id: 'linear', keys: { TASKDESK_KIT_GATEWAY_TOKEN: 'v' } })).status, 400);

  const value = 'lin_api_SUPERSECRET_9';
  const empty = await call('bob', 'POST', '/api/connectors/connect', { id: 'linear', keys: { LINEAR_API_KEY: ' \t ' } });
  assert.equal(empty.status, 400);
  assert.match(String(empty.json.error), /LINEAR_API_KEY is empty/);
  const ok = await call('bob', 'POST', '/api/connectors/connect', { id: 'linear', keys: { LINEAR_API_KEY: ` \t${value} \r\n` } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, { name: 'linear', next: 'done' });
  assert.equal(state('td-bob').values.LINEAR_API_KEY, value);
  assert.doesNotMatch(argvLog(), /SUPERSECRET/);
  assert.doesNotMatch(ok.text, /SUPERSECRET/);
  assert.match(argvLog(), /^td-bob .*-- secret set LINEAR_API_KEY --stdin$/m);
  assert.match(argvLog(), /^td-bob .*-- add linear --json$/m);
  assert.match(argvLog(), /^td-bob .*-- apply$/m);
});

test('connect: vars go to add, checked first; a level other than free is set', async () => {
  const bad = await call('bob', 'POST', '/api/connectors/connect', { id: 'tenant', keys: { TENANT_KEY: 'k' }, vars: { TENANT: 'a\nb' } });
  assert.equal(bad.status, 400);
  assert.equal((await call('bob', 'POST', '/api/connectors/connect', { id: 'tenant', vars: { TENANT: 'x'.repeat(501) } })).status, 400);
  assert.equal((await call('bob', 'POST', '/api/connectors/connect', { id: 'tenant', vars: { 'bad name': 'x' } })).status, 400);
  const miss = await call('bob', 'POST', '/api/connectors/connect', { id: 'tenant', keys: { TENANT_KEY: 'k' } });
  assert.equal(miss.status, 400);
  assert.deepEqual(miss.json.missing, { keys: [], vars: ['TENANT'] });
  const ok = await call('bob', 'POST', '/api/connectors/connect', { id: 'tenant', keys: { TENANT_KEY: 'k' }, vars: { TENANT: 'acme corp' }, level: 'never' });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(state('td-bob').connectors.tenant.vars, ['TENANT=acme corp']);
  assert.equal(state('td-bob').connectors.tenant.level, 'never');
  assert.equal((await call('bob', 'POST', '/api/connectors/connect', { id: 'tenant', level: 'sometimes' })).status, 400);
});

test('connect: an OAuth connector starts its sign-in like POST /api/logins/login', async () => {
  const r = await call('alice', 'POST', '/api/connectors/connect', { id: 'notion' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.name, 'notion');
  assert.equal(r.json.next, 'signin');
  assert.match(String(r.json.url), /^https:\/\/auth\.example\.com\/authorize\?redirect_uri=https%3A%2F%2Ftd\.example\.com%2Foauth%2Fcb%2Falice%2Fnotion$/);
});

test('connect: a connector whose sign-in broke signs in again', async () => {
  const file = path.join(dir, 'td-alice.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...st, logins: { notion: { state: 'error' } } }));
  const r = await call('alice', 'POST', '/api/connectors/connect', { id: 'notion' });
  assert.equal(r.json.next, 'signin', r.text);
});

test('connect: an OAuth app needs its client id; the secret goes into the vault, its name to add', async () => {
  const miss = await call('alice', 'POST', '/api/connectors/connect', { id: 'acme-app' });
  assert.equal(miss.status, 400);
  assert.deepEqual(miss.json.missing, { keys: [], vars: [], clientId: true });
  const secret = 'client-SECRET-value-77';
  const ok = await call('alice', 'POST', '/api/connectors/connect', { id: 'acme-app', clientId: 'cid-123', clientSecret: ` \t${secret} \r\n` });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.next, 'signin');
  const c = state('td-alice').connectors['acme-app'];
  assert.equal(c.clientId, 'cid-123');
  assert.equal(c.clientSecretKey, 'ACME_APP_CLIENT_SECRET');
  assert.equal(state('td-alice').values.ACME_APP_CLIENT_SECRET, secret);
  assert.doesNotMatch(argvLog(), /client-SECRET/);
  assert.doesNotMatch(ok.text, /client-SECRET/);
});

test('connect: a registry entry is added by its registry name and shows as connected', async () => {
  const ok = await call('alice', 'POST', '/api/connectors/connect', { id: 'com.example/alpha', account: 'work' });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, { name: 'alpha-work', next: 'done' });
  assert.match(argvLog(), /^td-alice .*-- add com\.example\/alpha --account work --json$/m);
  assert.equal((await call('alice', 'POST', '/api/connectors/connect', { id: 'x', account: '★' })).status, 400);
  // A typed name as the kit takes it: lower case, a space as a dash.
  const typed = await call('alice', 'POST', '/api/connectors/connect', { id: 'com.example/alpha', account: ' Big Client ' });
  assert.equal(typed.json.name, 'alpha-big-client', typed.text);
  // Accents drop and letters like đ are spelled out, never cut from the name.
  const accents = await call('alice', 'POST', '/api/connectors/connect', { id: 'com.example/alpha', account: 'Računi Đorđe' });
  assert.equal(accents.json.name, 'alpha-racuni-dorde', accents.text);
  assert.equal((await call('alice', 'POST', '/api/connectors/connect', { id: '--evil' })).status, 400);
  const cat = await call('alice', 'GET', '/api/connectors/catalog');
  const alpha = (cat.json.entries as { id: string; connected: string[] }[]).find((e) => e.id === 'com.example/alpha');
  assert.deepEqual(alpha?.connected, ['alpha-work', 'alpha-big-client', 'alpha-racuni-dorde']);
});

test('remove: the catalog shows it as connected no longer, at once', async () => {
  const connected = async () => ((await call('alice', 'GET', '/api/connectors/catalog')).json.entries as { id: string; connected: string[] }[]).find((e) => e.id === 'com.example/alpha')?.connected;
  // Alice may have other alpha accounts from the tests above: only the removed one goes, and at once.
  assert.ok((await connected())?.includes('alpha-work'));
  const others = (await connected())?.filter((n) => n !== 'alpha-work');
  assert.equal((await call('alice', 'POST', '/api/connectors/remove', { name: 'alpha-work' })).status, 200);
  assert.deepEqual(await connected(), others);
});

test('the connect brief: from our setups and the registry index, never a fixed list', async () => {
  const slack = await call('alice', 'GET', '/api/connectors/prompt?id=slack');
  assert.equal(slack.status, 200);
  assert.match(String(slack.json.prompt), /`taskdesk add slack --name slack`/);
  const alpha = await call('bob', 'GET', '/api/connectors/prompt?id=com.example/alpha&failed=no%20window');
  assert.equal(alpha.status, 200);
  assert.match(String(alpha.json.prompt), /`taskdesk add com\.example\/alpha --name alpha`/);
  assert.match(String(alpha.json.prompt), /failed: no window/);
  assert.equal((await call('alice', 'GET', '/api/connectors/prompt?id=nothing-here')).status, 404);
});

test("the connect brief: every id the catalog shows, also the person's team entries", async () => {
  const crm = await call('alice', 'GET', '/api/connectors/prompt?id=team-crm');
  assert.equal(crm.status, 200, crm.text);
  assert.match(String(crm.json.prompt), /^Connect Team CRM /);
  assert.match(String(crm.json.prompt), /`taskdesk add team-crm --name team-crm`\. Nothing to sign in to\./);
  // A setup the person's kit lists (and an agent of theirs may read it too). Bob's linear waits for its key: the brief
  // finishes the service, not another account.
  const linear = await call('bob', 'GET', '/api/connectors/prompt?id=linear', undefined, { agent: true });
  assert.equal(linear.status, 200, linear.text);
  assert.match(String(linear.json.prompt), /`taskdesk add linear --name linear`\. It names the key it waits for\./);
});

test('the connect brief for a connector that is there already (a retry): finishes it, never adds it again', async () => {
  const r = await call('alice', 'GET', '/api/connectors/prompt?id=slack&name=slack-2&failed=denied');
  assert.equal(r.status, 200, r.text);
  const prompt = String(r.json.prompt);
  assert.match(prompt, /^Finish my Slack connector `slack-2` /);
  assert.match(prompt, /`slack-2` is added already/);
  assert.doesNotMatch(prompt, /taskdesk add/);
  const notion = String((await call('alice', 'GET', '/api/connectors/prompt?id=notion&name=notion-work')).json.prompt);
  assert.match(notion, /`notion-work` is added already/);
  assert.match(notion, /taskdesk gateway login notion-work --start|"name": "notion-work"/);
  assert.doesNotMatch(notion, /taskdesk add/);
  for (const bad of ['Slack', 'slack 2', '-x', 'a'.repeat(81), '../x']) {
    assert.equal((await call('alice', 'GET', `/api/connectors/prompt?id=slack&name=${encodeURIComponent(bad)}`)).status, 400, bad);
  }
});

test('another account: Connect never replaces a working connector; with a name it gets its own connector and keys', async () => {
  // Alice's linear works (its key is stored): Connect without a name would save over it.
  const same = await call('alice', 'POST', '/api/connectors/connect', { id: 'linear', keys: { LINEAR_API_KEY: 'lin_new' } });
  assert.equal(same.status, 400, same.text);
  assert.match(String(same.json.error), /connected already as linear\. To add another account, give it a short name/);
  assert.deepEqual(same.json.missing, { keys: [], vars: [], account: ['linear'] }, 'every app asks for the name from the same answer');
  assert.doesNotMatch(argvLog(), /^td-alice .*-- secret set LINEAR_API_KEY --stdin$/m);

  // With a name: the form's key (the service's name) is missing first, marked by that name; then stored as the account's own.
  const miss = await call('alice', 'POST', '/api/connectors/connect', { id: 'linear', account: 'acme' });
  assert.equal(miss.status, 400);
  assert.deepEqual(miss.json.missing, { keys: ['LINEAR_API_KEY'], vars: [] });
  const ok = await call('alice', 'POST', '/api/connectors/connect', { id: 'linear', account: 'acme', keys: { LINEAR_API_KEY: 'lin_acme_SECRET' } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, { name: 'linear-acme', next: 'done' });
  assert.equal(state('td-alice').values.LINEAR_API_KEY_ACME, 'lin_acme_SECRET');
  assert.equal(state('td-alice').values.LINEAR_API_KEY, undefined, 'the first account keeps its key');
  assert.match(argvLog(), /^td-alice .*-- add linear --account acme --json$/m);

  // The same name again: refused, it works already.
  const twice = await call('alice', 'POST', '/api/connectors/connect', { id: 'linear', account: 'acme', keys: { LINEAR_API_KEY: 'x' } });
  assert.equal(twice.status, 400);
  assert.match(String(twice.json.error), /account named “acme” of it already \(linear-acme\)/);
});

test('another account, the same rule for a pasted address and when the plain name is free again', async () => {
  // A pasted address connected as docs-a: a second one without a name asks for it, with a name it gets its own.
  const st: { connectors: Record<string, unknown>; secrets: string[]; values: object; logins: object } = { connectors: { 'docs-a': { kind: 'login', state: 'registered' } }, secrets: ['TASKDESK_KIT_GATEWAY_TOKEN'], values: {}, logins: { 'docs-a': true } };
  fs.writeFileSync(path.join(dir, 'td-carol.json'), JSON.stringify(st));
  const again = await call('carol', 'POST', '/api/connectors/connect', { id: 'https://docs.example.com/mcp' });
  assert.equal(again.status, 400, again.text);
  assert.deepEqual(again.json.missing, { keys: [], vars: [], account: ['docs-a'] });
  // linear-acme alone: the plain name the first account left never goes to a second one without a name.
  st.connectors = { 'linear-acme': { kind: 'key', state: 'registered', keys: ['LINEAR_API_KEY_ACME'] } };
  fs.writeFileSync(path.join(dir, 'td-carol.json'), JSON.stringify(st));
  const plain = await call('carol', 'POST', '/api/connectors/connect', { id: 'linear', keys: { LINEAR_API_KEY: 'x' } });
  assert.equal(plain.status, 400, plain.text);
  assert.deepEqual(plain.json.missing, { keys: [], vars: [], account: ['linear-acme'] });
});

test('another account: the brief adds it under a name of its own, never over the connected one', async () => {
  const r = await call('alice', 'GET', '/api/connectors/prompt?id=linear');
  assert.equal(r.status, 200, r.text);
  const prompt = String(r.json.prompt);
  assert.match(prompt, /^Connect another Linear account /);
  assert.match(prompt, /I have `linear`, `linear-acme` of Linear already/);
  assert.match(prompt, /`taskdesk add linear --account <short name>`/);
  assert.doesNotMatch(prompt, /--name linear\b/);
  // A retry of one that is there keeps finishing that one.
  assert.match(String((await call('alice', 'GET', '/api/connectors/prompt?id=linear&name=linear-acme')).json.prompt), /^Finish my Linear connector `linear-acme` /);
});

test('accountKey and serviceKey: a second account\'s own key names, both ways', async () => {
  const { accountKey, serviceKey } = await import('./routes/connectorcatalog.ts');
  assert.equal(accountKey('LINEAR_API_KEY', ['LINEAR_API_KEY_ACME'], 'acme'), 'LINEAR_API_KEY_ACME');
  assert.equal(accountKey('LINEAR_API_KEY', ['LINEAR_API_KEY'], 'acme'), 'LINEAR_API_KEY', 'a shared key keeps its name');
  assert.equal(accountKey('LINEAR_API_KEY', ['LINEAR_API_KEY_ACME']), 'LINEAR_API_KEY', 'no account, no change');
  assert.equal(accountKey('X', ['X_MY_TEAM'], 'my-team'), 'X_MY_TEAM');
  assert.equal(serviceKey('LINEAR_API_KEY_ACME', 'acme'), 'LINEAR_API_KEY');
  assert.equal(serviceKey('SHARED', 'acme'), 'SHARED');
  assert.equal(serviceKey('_ACME', 'acme'), '_ACME');
});

test('the connect brief keeps a long failed text whole at 500 characters', async () => {
  const failed = `${'f'.repeat(499)}\u{1F600}tail`;
  const r = await call('bob', 'GET', `/api/connectors/prompt?id=com.example/alpha&failed=${encodeURIComponent(failed)}`);
  assert.equal(r.status, 200);
  const prompt = String(r.json.prompt);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(prompt), JSON.stringify(prompt.slice(-300)));
  assert.ok(prompt.includes(`Connecting it right on the Connectors page failed: ${'f'.repeat(499)}\n`), JSON.stringify(prompt.slice(-300)));
});

test('the connect brief: a new connector never takes the name of another service’s connector', async () => {
  // Carol's gossip is another server than the registry's: the brief takes the name the kit gives (gossip-2).
  const st = { connectors: { gossip: { kind: 'login', state: 'registered' } }, secrets: ['TASKDESK_KIT_GATEWAY_TOKEN'], values: {}, logins: { gossip: true } };
  fs.writeFileSync(path.join(dir, 'td-carol.json'), JSON.stringify(st));
  const r = await call('carol', 'GET', '/api/connectors/prompt?id=io.github.someone/gossip');
  assert.equal(r.status, 200, r.text);
  assert.match(String(r.json.prompt), /`taskdesk add io\.github\.someone\/gossip --name gossip-2`/, r.text);
});
