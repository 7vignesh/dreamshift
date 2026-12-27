import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkNewPerson, checkRemove, checkRoleChange, freeId, idFromName, parseAddStatus, removedIds, soloToTeamCommands } from './addperson.ts';

const people = [{ id: 'tim', name: 'Tim' }, { id: 'ana', name: 'Ana' }];

test('idFromName: ASCII id from a name', () => {
  assert.equal(idFromName('Ana Weber'), 'ana-weber');
  assert.equal(idFromName('Jürgen Groß'), 'jurgen-gross');
  assert.equal(idFromName('  42 Tim!! '), 'tim');
  assert.equal(idFromName('李雷'), '');
  assert.equal(idFromName('A'.repeat(60)).length, 24);
});

test('idFromName: letters that do not split into a base letter and a mark are spelled, not dropped', () => {
  assert.equal(idFromName('Furkan Akıncı'), 'furkan-akinci');
  assert.equal(idFromName('Işıl Yılmaz'), 'isil-yilmaz');
  assert.equal(idFromName('Søren Kierkegaard'), 'soren-kierkegaard');
  assert.equal(idFromName('Łukasz Michał'), 'lukasz-michal');
  assert.equal(idFromName('Đorđe Petrović'), 'dorde-petrovic');
  assert.equal(idFromName('Ærø Olsen'), 'aero-olsen');
  assert.equal(idFromName('Þóra Guðmundsdóttir'), 'thora-gudmundsdottir');
  assert.equal(idFromName('Əli Məmmədov'), 'ali-mammadov');
});

test('freeId: numbers a taken or reserved id', () => {
  assert.equal(freeId('bob', ['tim']), 'bob');
  assert.equal(freeId('ana', ['ana']), 'ana-2');
  assert.equal(freeId('ana', ['ana', 'ana-2']), 'ana-3');
  assert.equal(freeId('admin', []), 'admin-2');
  assert.equal(freeId('company', []), 'company-2');
  assert.equal(freeId('local', []), 'local-2');
});

test('checkNewPerson: the login is made from the id; without the Dreamshift network nobody is added', () => {
  const mesh = checkNewPerson({ name: 'Bob Brown', admin: true }, people, true, 'abcd1234abcd1234');
  assert.deepEqual(mesh, { ok: true, request: { rid: 'abcd1234abcd1234', id: 'bob-brown', name: 'Bob Brown', login: 'bob-brown@taskdesk.invalid', admin: true, mesh: true } });
  // A login typed by the client (the old Tailscale field) is never used.
  const typed = checkNewPerson({ name: 'Bob', login: 'bob@example.com' } as never, people, true, 'abcd1234abcd1234');
  assert.equal(typed.ok && typed.request.login, 'bob@taskdesk.invalid');
  const none = checkNewPerson({ name: 'Bob' }, people, false, 'abcd1234abcd1234');
  assert.equal(none.ok, false);
  assert.match((none as { error: string }).error, /Dreamshift network/);
});

test('checkNewPerson: says what to change', () => {
  const bad = (input: Parameters<typeof checkNewPerson>[0]) => {
    const r = checkNewPerson(input, people, true, 'abcd1234abcd1234');
    assert.equal(r.ok, false);
    return (r as { error: string }).error;
  };
  assert.match(bad({ name: '' }), /name/);
  assert.match(bad({ name: '-rf' }), /dash/);
  assert.match(bad({ name: 'Tim' }), /name/);
  assert.match(bad({ name: '李雷' }), /letter/);
  assert.match(bad({ name: 'Admin' }), /reserved/);
});

test('parseAddStatus: keeps only what it can trust', () => {
  assert.deepEqual(parseAddStatus(null), { installed: false });
  assert.deepEqual(parseAddStatus('nope'), { installed: true });
  const st = parseAddStatus(
    JSON.stringify({ rid: 'abcd1234abcd1234', state: 'done', id: 'bob', name: 'Bob', code: 'taskdesk://join?control=https%3A%2F%2Fx.example&target=a%3A80&key=abc', at: 1_800_000_000, x: 1 }),
  );
  assert.deepEqual(st, { installed: true, rid: 'abcd1234abcd1234', state: 'done', id: 'bob', name: 'Bob', code: 'taskdesk://join?control=https%3A%2F%2Fx.example&target=a%3A80&key=abc', at: 1_800_000_000_000 });
  const odd = parseAddStatus(JSON.stringify({ rid: '../x', state: 'weird', id: 'Bad Id', code: 'javascript:alert(1)' }));
  assert.deepEqual(odd, { installed: true });
  // An invite under the new name is the same link, kept in its taskdesk:// form (web/deeplink.ts).
  assert.equal(parseAddStatus(JSON.stringify({ code: 'dreamshift://join?control=https%3A%2F%2Fx.example&key=abc' })).code, 'taskdesk://join?control=https%3A%2F%2Fx.example&key=abc');
});

// The root script, run as the test user with stand-ins for add-person.sh, person-gateway.sh and mesh.sh (and one for
// install-server.sh that must never run: the fast add restarts nothing). Each stand-in notes the step the status said
// while it ran.
const SCRIPT = path.resolve(import.meta.dirname, '../scripts/server/people-request.sh');
// The script reads and writes its JSON with jq, which a server has (install-server.sh) but `pnpm test` does not need.
const noJq = spawnSync('jq', ['--version']).status !== 0 && 'jq is not installed';
// people-request.sh takes a lock with flock, a Linux tool that macOS does not ship.
const noFlock = spawnSync('sh', ['-c', 'command -v flock']).status !== 0 && 'flock is not installed (Linux only)';
const noTools = noJq || noFlock;
function run(req: unknown, opts: { mesh?: boolean; addFails?: boolean; gatewayFails?: boolean; people?: unknown } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-people-'));
  const data = path.join(dir, 'data');
  const state = path.join(dir, 'state');
  fs.mkdirSync(path.join(data, 'people'), { recursive: true });
  fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify(opts.people ?? { people: [{ id: 'tim', name: 'Tim', admin: true }] }));
  const stub = (name: string, body: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    return f;
  };
  const step = `$(jq -r '.state + ":" + (.step // "")' "${state}/status.json")`;
  const add = stub('add.sh', opts.addFails ? 'echo "useradd: boom"; exit 1' : `echo "added $* [${step}]" >> "${dir}/calls"`);
  const install = stub('install.sh', `echo "install MP=$TASKDESK_MULTIPLAYER" >> "${dir}/calls"`);
  const gateway = stub('gateway.sh', opts.gatewayFails ? `echo "gateway $* [${step}]" >> "${dir}/calls"; echo "no kit"; exit 1` : `echo "gateway $* [${step}]" >> "${dir}/calls"`);
  const mesh = stub('mesh.sh', `echo "mesh $* [${step}]" >> "${dir}/calls"; echo "noise"; echo "taskdesk://join?control=https%3A%2F%2Fx.example&target=a%3A80&key=k1"`);
  const env = path.join(dir, 'env');
  fs.writeFileSync(env, opts.mesh === false ? 'OTHER=1\n' : 'TASKDESK_MESH_CONTROL=https://x.example\n');
  fs.writeFileSync(path.join(data, 'people', 'request.json'), typeof req === 'string' ? req : JSON.stringify(req));
  const r = spawnSync('bash', [SCRIPT, data], {
    encoding: 'utf8',
    env: { ...process.env, TASKDESK_PEOPLE_TEST: '1', TASKDESK_PEOPLE_STATE: state, TASKDESK_PEOPLE_ADD: add, TASKDESK_PEOPLE_INSTALL: install, TASKDESK_PEOPLE_GATEWAY: gateway, TASKDESK_PEOPLE_MESH: mesh, TASKDESK_PEOPLE_ENV: env, TASKDESK_PEOPLE_HOME: path.join(dir, 'home'), TASKDESK_PEOPLE_ACCOUNTS: path.join(dir, 'accounts') },
  });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  const status = fs.existsSync(path.join(state, 'status.json')) ? JSON.parse(read(path.join(state, 'status.json'))) : null;
  return { r, status, calls: read(path.join(dir, 'calls')), requestLeft: fs.existsSync(path.join(data, 'people', 'request.json')) };
}
const REQ = { rid: 'abcd1234abcd1234', id: 'bob', name: 'Bob Brown', login: 'bob@taskdesk.invalid', admin: true, mesh: true };

test('people-request.sh: adds the person in steps, never runs install-server.sh, deletes the request, carries the invite link', { skip: noTools }, () => {
  const { r, status, calls, requestLeft } = run(REQ);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(requestLeft, false);
  // The account without a gateway of its own, then the gateway as its own step, the invite last; no restart, no install-server.sh.
  assert.deepEqual(calls.trim().split('\n'), ['added bob --name Bob Brown --no-gateway --admin [running:account]', 'gateway td-bob [running:gateway]', 'mesh --join bob --raw [running:invite]']);
  assert.doesNotMatch(calls, /install/);
  assert.equal(status.state, 'done');
  assert.equal(status.step, undefined, 'a finished run names no step');
  assert.equal(status.id, 'bob');
  assert.equal(status.code, 'taskdesk://join?control=https%3A%2F%2Fx.example&target=a%3A80&key=k1');
});

test('people-request.sh: a gateway that does not start is a note in the log, not a failed add', { skip: noTools }, () => {
  const { r, status, calls } = run(REQ, { gatewayFails: true });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(calls, /mesh --join bob/);
  assert.equal(status.state, 'done');
  assert.ok(status.code);
});

test('people-request.sh: a failing add-person.sh ends as failed with its last lines', { skip: noTools }, () => {
  const { r, status, calls } = run(REQ, { addFails: true });
  assert.notEqual(r.status, 0);
  assert.equal(status.state, 'failed');
  assert.match(status.message, /add-person\.sh failed/);
  assert.match(status.message, /useradd: boom/);
  assert.doesNotMatch(calls, /install/);
});

test('people-request.sh: refuses requests that are odd, wrong for the server or already there', { skip: noTools }, () => {
  const refused = (req: unknown, opts = {}, what: RegExp) => {
    const { r, status, calls } = run(req, opts);
    assert.notEqual(r.status, 0, JSON.stringify(req));
    assert.equal(status?.state, 'failed');
    assert.match(status.message, what);
    assert.equal(calls, '', 'add-person.sh must not run');
  };
  refused({ ...REQ, id: 'Bob; rm -rf /' }, {}, /valid person id/);
  refused({ ...REQ, id: 'admin' }, {}, /reserved/);
  refused({ ...REQ, id: 'local', login: 'local@taskdesk.invalid' }, {}, /reserved/);
  refused({ ...REQ, name: '--sudo' }, {}, /valid name/);
  refused({ ...REQ, name: 'Bob\nBrown' }, {}, /valid name/);
  refused({ ...REQ, login: '-x@taskdesk.invalid' }, {}, /valid login|login is bob@taskdesk\.invalid/);
  refused({ ...REQ, login: 'a b@taskdesk.invalid' }, {}, /valid login|login is bob@taskdesk\.invalid/);
  refused({ ...REQ, admin: 'yes' }, {}, /admin flag/);
  refused({ ...REQ, rid: '../../x' }, {}, /valid id/);
  refused(REQ, { mesh: false }, /network/);
  refused({ ...REQ, mesh: false, login: 'bob@example.com' }, {}, /network/);
  refused({ ...REQ, login: 'someone@taskdesk.invalid' }, {}, /login is bob@taskdesk\.invalid/);
  refused({ ...REQ, id: 'tim', login: 'tim@taskdesk.invalid' }, {}, /already/);
});

test('people-request.sh: nothing happens without a request file or with junk', { skip: noTools }, () => {
  const { r, status } = run('not json at all');
  assert.notEqual(r.status, 0);
  assert.equal(status?.state, 'failed');
});

test('checkRoleChange: never your own role, never the last admin', () => {
  const team = [{ id: 'tim', admin: true }, { id: 'ana', admin: false }, { id: 'bob', admin: true }];
  assert.equal(checkRoleChange('tim', 'ana', true, team), null);
  assert.equal(checkRoleChange('tim', 'bob', false, team), null);
  assert.match(checkRoleChange('tim', 'tim', false, team)!, /your own role/);
  assert.match(checkRoleChange('tim', 'tim', true, team)!, /your own role/);
  assert.match(checkRoleChange('tim', 'nobody', true, team)!, /not on this server/);
  assert.match(checkRoleChange('ana', 'tim', false, [{ id: 'tim', admin: true }, { id: 'ana', admin: false }])!, /at least one admin/);
});

test('checkRemove: never yourself, never the last admin', () => {
  const team = [{ id: 'tim', admin: true }, { id: 'ana', admin: false }, { id: 'bob', admin: true }];
  assert.equal(checkRemove('tim', 'ana', team), null);
  assert.equal(checkRemove('tim', 'bob', team), null);
  assert.match(checkRemove('tim', 'tim', team)!, /yourself/);
  assert.match(checkRemove('tim', 'nobody', team)!, /not on this server/);
  assert.match(checkRemove('ana', 'tim', [{ id: 'tim', admin: true }, { id: 'ana', admin: false }])!, /at least one admin/);
});

test('parseAddStatus: the step only while running, and only a known one', () => {
  assert.equal(parseAddStatus(JSON.stringify({ state: 'running', step: 'gateway' })).step, 'gateway');
  assert.equal(parseAddStatus(JSON.stringify({ state: 'running', step: 'rm -rf' })).step, undefined);
  assert.equal(parseAddStatus(JSON.stringify({ state: 'done', step: 'invite' })).step, undefined);
});

test('removedIds: a removed person\'s id stays taken by their chats, data, keys or accounts after their home is gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-used-'));
  const dirs = { homes: path.join(dir, 'home'), accounts: path.join(dir, 'accounts'), folders: [path.join(dir, 'people'), path.join(dir, 'keys')] };
  for (const d of ['home/td-alice', 'home/td-old', 'people/ana', 'people/alice', 'keys/kai', 'accounts/td-ana-2']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'people', 'request.json'), '{}');
  assert.deepEqual(removedIds(new Set(['alice']), ['alice', 'lea', null], '', dirs).map((p) => p.id).sort(), ['ana', 'kai', 'lea', 'old']);
  const r = checkNewPerson({ name: 'Ana' }, removedIds(new Set(), [], 'ana', dirs), true, 'r1');
  assert.equal(r.ok && r.request.id, 'ana-3');
});

test('parseAddStatus: the kind of the last run', () => {
  assert.equal(parseAddStatus(JSON.stringify({ kind: 'remove', state: 'done' })).kind, 'remove');
  assert.equal(parseAddStatus(JSON.stringify({ kind: 'add', state: 'done' })).kind, 'add');
  assert.equal(parseAddStatus(JSON.stringify({ kind: 'rm -rf', state: 'done' })).kind, undefined);
});

// The removal's root part (and the add's archived-home check), with stand-ins and a wrapper list of its own.
function runRemove(req: unknown, opts: { people?: unknown; allow?: string; removeFails?: boolean; home?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-people-rm-'));
  const data = path.join(dir, 'data');
  const state = path.join(dir, 'state');
  fs.mkdirSync(path.join(data, 'people'), { recursive: true });
  if (opts.home) fs.mkdirSync(path.join(dir, 'home', opts.home), { recursive: true });
  fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify(opts.people ?? { people: [{ id: 'tim', name: 'Tim', admin: true }] }));
  const allow = path.join(dir, 'people.allow');
  fs.writeFileSync(allow, opts.allow ?? 'td-alice\ntd-bob\n');
  const stub = (name: string, body: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    return f;
  };
  const remove = stub('remove.sh', opts.removeFails ? 'echo "systemctl: boom"; exit 1' : `echo "removed $*" >> "${dir}/calls"`);
  const add = stub('add.sh', `echo "added $*" >> "${dir}/calls"`);
  const env = path.join(dir, 'env');
  fs.writeFileSync(env, 'TASKDESK_MESH_CONTROL=https://x.example\n');
  fs.writeFileSync(path.join(data, 'people', 'request.json'), JSON.stringify(req));
  const r = spawnSync('bash', [SCRIPT, data], {
    encoding: 'utf8',
    env: { ...process.env, TASKDESK_PEOPLE_TEST: '1', TASKDESK_PEOPLE_STATE: state, TASKDESK_PEOPLE_REMOVE: remove, TASKDESK_PEOPLE_ADD: add, TASKDESK_PEOPLE_ALLOW: allow, TASKDESK_PEOPLE_ENV: env, TASKDESK_PEOPLE_HOME: path.join(dir, 'home'), TASKDESK_PEOPLE_ACCOUNTS: path.join(dir, 'accounts') },
  });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  const status = fs.existsSync(path.join(state, 'status.json')) ? JSON.parse(read(path.join(state, 'status.json'))) : null;
  return { r, status, calls: read(path.join(dir, 'calls')), requestLeft: fs.existsSync(path.join(data, 'people', 'request.json')) };
}
const RM = { kind: 'remove', rid: 'abcd1234abcd1234', id: 'bob', name: 'Bob Brown' };

test('people-request.sh: a removal runs remove-person.sh for a person the app took out of people.json', { skip: noTools }, () => {
  const { r, status, calls, requestLeft } = runRemove(RM);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(requestLeft, false);
  assert.equal(calls.trim(), 'removed bob');
  assert.equal(status.kind, 'remove');
  assert.equal(status.state, 'done');
  assert.equal(status.id, 'bob');
});

test('people-request.sh: removing the first person (id admin) finishes', { skip: noTools }, () => {
  const { status, calls } = runRemove({ ...RM, id: 'admin' }, { allow: 'td-admin\n' });
  assert.equal(status.state, 'done', status.message);
  assert.equal(calls.trim(), 'removed admin');
});

test('people-request.sh: refuses a removal of someone still on the server, of another account, or odd', { skip: noTools }, () => {
  const refused = (req: unknown, opts: Parameters<typeof runRemove>[1], what: RegExp) => {
    const { r, status, calls } = runRemove(req, opts);
    assert.notEqual(r.status, 0, JSON.stringify(req));
    assert.equal(status?.state, 'failed');
    assert.match(status.message, what);
    assert.equal(calls, '', 'remove-person.sh must not run');
  };
  refused({ ...RM, id: 'tim' }, {}, /still in people\.json/);
  refused(RM, { allow: 'td-alice\n' }, /not one of the people/);
  refused(RM, { allow: 'td-bobby\n' }, /not one of the people/);
  refused({ ...RM, id: 'bob; rm -rf /' }, {}, /valid person id/);
  refused({ ...RM, kind: 'delete-all' }, {}, /valid kind/);
  refused({ ...RM, name: '--sudo' }, {}, /valid name/);
  refused({ ...RM, rid: '../x' }, {}, /valid id/);
});

test('people-request.sh: a failing remove-person.sh ends as failed with its last lines', { skip: noTools }, () => {
  const { r, status } = runRemove(RM, { removeFails: true });
  assert.notEqual(r.status, 0);
  assert.equal(status.kind, 'remove');
  assert.equal(status.state, 'failed');
  assert.match(status.message, /remove-person\.sh failed/);
  assert.match(status.message, /systemctl: boom/);
});

test('people-request.sh: a new person never gets the home of someone removed earlier', { skip: noTools }, () => {
  const { r, status, calls } = runRemove(REQ, { home: 'td-bob' });
  assert.notEqual(r.status, 0);
  assert.equal(status.kind, 'add');
  assert.equal(status.state, 'failed');
  assert.match(status.message, /removed earlier/);
  assert.equal(calls, '');
});

// remove-person.sh itself needs root; a dry run as the test user shows what it would do and changes nothing.
const REMOVE_SCRIPT = path.resolve(import.meta.dirname, '../scripts/remove-person.sh');
test('remove-person.sh: checks the id; a dry run changes nothing and says the home stays', { skip: noJq }, () => {
  const bad = spawnSync('bash', [REMOVE_SCRIPT, 'Bob; rm -rf /', '--dry-run'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /lower-case letters/);
  assert.equal(spawnSync('bash', [REMOVE_SCRIPT, 'admin', '--dry-run'], { encoding: 'utf8', env: { ...process.env, SKIP_SYSTEMD: '1' } }).status, 0);
  const dry = spawnSync('bash', [REMOVE_SCRIPT, 'nobody-here-x', '--dry-run'], { encoding: 'utf8', env: { ...process.env, SKIP_SYSTEMD: '1' } });
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  assert.match(dry.stdout, /userdel -r td-nobody-here-x/);
});

// add-person.sh needs root too; its dry run shows the fast path: the ACL and a bind instead of a restart, no engine.
const ADD_SCRIPT = path.resolve(import.meta.dirname, '../scripts/add-person.sh');
test('add-person.sh: grants the service the home by ACL and bind (no restart), installs no engine', { skip: noJq }, () => {
  const dropins = fs.mkdtempSync(path.join(os.tmpdir(), 'td-dropin-'));
  const dry = spawnSync('bash', [ADD_SCRIPT, 'zed-test', '--no-gateway', '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, SKIP_SYSTEMD: '1', TASKDESK_DROPIN_DIR: dropins },
  });
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  const out = dry.stdout;
  assert.match(out, /setfacl -m u:taskdesk:rwX -m d:u:taskdesk:rwX \/home\/td-zed-test/);
  assert.match(out, /ReadWritePaths=-\/home\/td-zed-test/);
  assert.match(out, /would bind \/home\/td-zed-test into the running taskdesk\.service/);
  // The ACL comes before the folders the person gets, so they inherit its default.
  assert.ok(out.indexOf('setfacl') < out.indexOf('/home/td-zed-test/tmp'), 'ACL before ~/tmp');
  assert.doesNotMatch(out, /claude\.ai\/install|Claude Code/);
  assert.doesNotMatch(out, /install-server\.sh/);
  assert.doesNotMatch(out, /person-gateway\.sh td-zed-test/, '--no-gateway leaves the gateway to people-request.sh');
  assert.deepEqual(fs.readdirSync(dropins), [], 'a dry run writes nothing');
});

// People join with a code (TAS-298): a Tailscale login is refused before anything changes.
test('add-person.sh: --login is refused and says how people join now', { skip: noJq }, () => {
  const r = spawnSync('bash', [ADD_SCRIPT, 'zed-test', '--login', 'zed@example.com', '--dry-run'], { encoding: 'utf8', env: { ...process.env, SKIP_SYSTEMD: '1' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /--login is gone.*Settings › Environments › Add/);
});

// 'local' is the folder key of the single person of a Mac or a one-person server (channels.ts keyOf): never a person id,
// also not one root picks by hand (the first person's 'owner' stays fine there).
test('add-person.sh: refuses the id local, takes owner', { skip: noJq }, () => {
  const add = (id: string) => spawnSync('bash', [ADD_SCRIPT, id, '--no-gateway', '--dry-run'], { encoding: 'utf8', env: { ...process.env, SKIP_SYSTEMD: '1', TASKDESK_DROPIN_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'td-dropin-')) } });
  const local = add('local');
  assert.notEqual(local.status, 0);
  assert.match(local.stderr + local.stdout, /reserved/);
  assert.equal(add('owner').status, 0);
});

// Step 4 of add-person.sh reads people.json, then writes it back with the new person. The service writes the same file
// (a role change, a rename); one that lands in between must not be undone. A stand-in for `ss` (called while the script
// picks the gateway port, between its read and its write) plays the service and demotes kim; the dry run prints
// what the script would write.
test('add-person.sh: a role change the service writes during step 4 is kept', { skip: noJq || (process.platform === 'win32' && 'bash stand-ins need a Linux shell') }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-addrace-'));
  const file = path.join(dir, 'people.json');
  const entry = (id: string, admin: boolean, port: number) => ({ id, name: id, linuxUser: `td-${id}`, admin, git: { name: id, email: `${id}@example.com` }, gateway: { port }, accountOrder: [], allowAgentWake: 'notify' });
  fs.writeFileSync(file, `${JSON.stringify({ people: [entry('tim', true, 7391), entry('kim', true, 7392)] }, null, 2)}\n`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const demoted = `${JSON.stringify({ people: [entry('tim', true, 7391), entry('kim', false, 7392)] }, null, 2)}\n`;
  fs.writeFileSync(path.join(dir, 'demoted.json'), demoted);
  fs.writeFileSync(path.join(bin, 'ss'), `#!/bin/sh\ncp "${path.join(dir, 'demoted.json')}" "${file}"\n`, { mode: 0o755 });
  const dry = spawnSync('bash', [ADD_SCRIPT, 'zed-test', '--no-gateway', '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SKIP_SYSTEMD: '1', TASKDESK_DROPIN_DIR: dir, TASKDESK_PEOPLE_FILE: file },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  const diff = dry.stdout.slice(dry.stdout.indexOf(`would change ${file}`));
  assert.match(diff, /would change/, dry.stdout);
  assert.match(diff, /\+\s+"id": "zed-test"/);
  assert.doesNotMatch(diff, /^\s*-\s+"admin": false/m, "kim's demotion stays as the service wrote it");
});

test('a server for one person: the commands that make it a team server keep its devices (person owner) and its repos', () => {
  const [first, repos] = soloToTeamCommands({ name: 'Ana Müller', home: '/home/taskdesk' });
  assert.equal(first, "sudo TASKDESK_OWNER_ID=owner TASKDESK_OWNER_NAME='Ana Müller' WITH_HARDEN=0 /opt/taskdesk-deploy/scripts/server/mesh-first.sh");
  assert.equal(repos, 'sudo cp -R /home/taskdesk/Source/. /home/td-owner/Source/ && sudo chown -R td-owner:td-owner /home/td-owner/Source');
  // Nothing of the name reaches the shell but letters, digits, spaces, dots and dashes.
  const [quoted] = soloToTeamCommands({ name: "O'Brien `echo x`; $(id) \\ \"", home: '/home/taskdesk' });
  assert.equal(quoted, "sudo TASKDESK_OWNER_ID=owner TASKDESK_OWNER_NAME='OBrien echo x id' WITH_HARDEN=0 /opt/taskdesk-deploy/scripts/server/mesh-first.sh");
  // Vowel signs belong to the letters (Hindi, Tamil, Thai): "अमित" is not cut to "अमत".
  assert.match(soloToTeamCommands({ name: 'अमित शर्मा', home: '/x' })[0], /TASKDESK_OWNER_NAME='अमित शर्मा' /);
  assert.match(soloToTeamCommands({ name: 'สมชาย', home: '/x' })[0], /TASKDESK_OWNER_NAME='สมชาย' /);
  // A letter of a script outside the BMP (CJK Ext B, U+20000) at the 40-character cut stays whole: not half a pair.
  const long = soloToTeamCommands({ name: `${'a'.repeat(39)}\u{20000}x`, home: '/x' })[0];
  const kept = /TASKDESK_OWNER_NAME='([^']*)'/.exec(long)?.[1] ?? '';
  assert.equal(kept, 'a'.repeat(39));
  assert.ok(!/[\uD800-\uDBFF]$/.test(kept));
  // No name: mesh-first.sh's own default.
  assert.equal(soloToTeamCommands({ name: '  ', home: '/x', deployDir: '/srv/d' })[0], 'sudo TASKDESK_OWNER_ID=owner WITH_HARDEN=0 /srv/d/scripts/server/mesh-first.sh');
});

test('parseAddStatus keeps a long name or message whole at its limit', () => {
  const name = `${'a'.repeat(59)}\u{1F600}tail`;
  const message = `${'m'.repeat(1499)}\u{1F600}tail`;
  const st = parseAddStatus(JSON.stringify({ state: 'failed', name, message, at: 1 }));
  assert.equal(st.name, 'a'.repeat(59));
  assert.equal(st.message, 'm'.repeat(1499));
});
