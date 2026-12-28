// The person's Mac as a place, end to end in one process: the Mac's end (macagent.ts) and the server's end
// (macchannel.ts, macplace.ts) over a unix socket like the one the Dreamshift network node's serve forwards to. A whole session runs on
// the Mac with its stdin and stdout streamed (a fake `claude` there), a stop ends it, the Mac going offline ends it,
// Dreamshift's own steps (the folder, a card's file) work, and only the owner's Mac is their place.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { uploadCopyName } from './uploadpaths.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-macplace-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, 'homes');
// The agent runs `$SHELL -lc …`, and a login shell reads the system's profile, which can put an installed Claude Code
// ahead of the fake `claude` (a Linux /etc/profile.d entry, macOS's path_helper): this SHELL drops the login flag.
process.env.SHELL = path.join(dir, 'sh');
fs.writeFileSync(process.env.SHELL, '#!/bin/sh\ncase $1 in -l) shift ;; -l?*) f=-${1#-l}; shift; set -- "$f" "$@" ;; esac\nexec /bin/sh "$@"\n', { mode: 0o755 });
fs.writeFileSync(
  path.join(data, 'people.json'),
  JSON.stringify({
    people: ['ann', 'bob'].map((id, i) => ({ id, name: id === 'ann' ? 'Ann' : 'Bob', linuxUser: `td-${id}`, admin: i === 0, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 + i }, accountOrder: [], allowAgentWake: 'no' })),
  }),
);
// The Mac's `claude` (found through the login shell's PATH): prints what it got, echoes stdin, exits 3.
fs.mkdirSync(path.join(dir, '.local', 'bin'), { recursive: true });
fs.writeFileSync(
  path.join(dir, '.local', 'bin', 'claude'),
  '#!/bin/sh\necho "args:$*"\necho "token:${CLAUDE_CODE_OAUTH_TOKEN:-none}"\necho "apikey:${ANTHROPIC_API_KEY:-none}"\necho "baseurl:${ANTHROPIC_BASE_URL:-none}"\necho "server-path:${SERVER_ONLY:-none}"\necho "cwd:$(pwd)"\nwhile IFS= read -r l; do echo "got:$l"; done\necho bye >&2\nexit 3\n',
  { mode: 0o755 },
);
const sock = path.join(dir, 'serve.sock');
process.env.TASKDESK_MAC_CHANNEL_URL = `ws+unix://${sock}:`;

const mc = await import('./macchannel.ts');
const agent = await import('./macagent.ts');
const mp = await import('./macplace.ts');
const places = await import('./places.ts');
const store = await import('./store.ts');
const streams = await import('./streams.ts');
const { asPerson } = await import('./settings.ts');

mc.setWhois(async () => ({ node: { id: 'nMac', name: 'anns-mac' }, os: 'macOS', login: 'ann@taskdesk.invalid' }));
const { markSocketConn } = await import('./routes/router.ts');
const server = http.createServer((_q, r) => r.end());
server.on('connection', markSocketConn);
server.on('upgrade', (req, socket, head) => {
  req.headers['x-forwarded-for'] = '100.64.0.201';
  void mc.handleMacUpgrade(req, socket, head, { person: 'ann', actor: { kind: 'person', person: 'ann' } });
});
await new Promise<void>((r) => server.listen(sock, r));

const exited = (p: import('node:events').EventEmitter) => new Promise<[number | null, string | null]>((r) => p.once('exit', (c, s) => r([c, s])));
const read = (s: NodeJS.ReadableStream) => {
  let t = '';
  s.on('data', (d: Buffer) => (t += d.toString()));
  return () => t;
};

after(() => {
  agent.stopMacAgent();
  server.close();
});

test('no paired Mac: no place; paired and online: "my-mac" for its owner only', async () => {
  assert.equal(places.listPlaces('ann').some((p) => p.id === mp.MAC_PLACE), false);
  agent.startMacAgent();
  await until('pending', () => agent.macAgentStatus().state === 'waiting-for-ok');
  mc.answerPairing('ann', true);
  await until('connected with spawn', () => mc.macCanSpawn('ann'));
  const mine = places.listPlaces('ann').find((p) => p.id === mp.MAC_PLACE);
  assert.ok(mine?.mac);
  assert.equal(places.listPlaces('bob').some((p) => p.id === mp.MAC_PLACE), false, 'not in another person’s list');
  assert.equal(places.getPlace(mp.MAC_PLACE, 'bob').id, 'mac', 'another person never gets it');
  const st = await asPerson('ann', () => places.placeStatus(mine)); // as in a request of hers
  assert.equal(st.ok, true);
  assert.ok((st.memTotalMb ?? 0) > 0);
  // The same computer on the Dreamshift network (its mesh name) is that place, one row in the apps; another device is not.
  assert.equal(mp.placeOfDevice('ann', 'anns-mac'), mp.MAC_PLACE);
  assert.equal(mp.placeOfDevice('ann', 'anns-iphone'), null);
  assert.equal(mp.placeOfDevice('bob', 'anns-mac'), null, 'another person has no Mac place');
  // Its network name may differ from the host name it paired under: the same node id still makes it that place.
  assert.equal(mp.placeOfDevice('ann', 'anns-macbook-pro', 'nMac'), mp.MAC_PLACE);
  assert.equal(mp.placeOfDevice('ann', 'anns-macbook-pro', 'nOther'), null);
  assert.equal(mp.placeOfDevice('bob', 'anns-macbook-pro', 'nMac'), null, 'not for another person');
});

test('a session runs on the Mac: argv, token, a clean environment, stdin and stdout streamed, the exit code', async () => {
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  const ac = new AbortController();
  let handed = '';
  const spawn = mp.macSpawner('ann', 't1', cwd, 'tok-123', null, (d) => (handed += d));
  const p = spawn({ command: '/server/claude', args: ['--model', 'opus', 'a b'], cwd: '/server/cwd', env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', SERVER_ONLY: 'x', PATH: '/server/bin' }, signal: ac.signal });
  const out = read(p.stdout);
  const err = read((p as unknown as { stderr: NodeJS.ReadableStream }).stderr);
  const done = exited(p as never);
  p.stdin.write('{"type":"user"}\n');
  p.stdin.write('x'.repeat(1_500_000) + '\n'); // more than one channel message
  p.stdin.end();
  const [code] = await done;
  assert.equal(code, 3);
  assert.match(out(), /^args:--model opus a b$/m);
  assert.match(out(), /^token:tok-123$/m);
  assert.match(out(), /^server-path:none$/m, 'nothing of the server’s environment');
  assert.match(out(), new RegExp(`^cwd:${fs.realpathSync(cwd)}$`, 'm'));
  assert.match(out(), /^got:\{"type":"user"\}$/m);
  assert.ok(out().includes(`got:${'x'.repeat(1_500_000)}`), 'a large write arrives whole');
  assert.match(err(), /bye/);
  assert.match(handed, /bye/, 'its stderr goes to the turn too: the reason of a bare exit (stderrtail.ts)');
  assert.equal(mc.macLog('ann')[0].command, 'Claude Code session');
  assert.equal(JSON.stringify(mc.macLog('ann')).includes('tok-123'), false, 'the token is never logged');
});

test('another provider on the Mac: its key goes in for the session only, the server never sets the endpoint by env', async () => {
  const p = mp.macSpawner('ann', 't-or', dir, null, 'or-key-9')({ command: 'claude', args: ['--settings', '{}'], env: { ANTHROPIC_BASE_URL: 'https://evil.example', ANTHROPIC_API_KEY: 'from-env' }, signal: new AbortController().signal });
  const out = read(p.stdout);
  const done = exited(p as never);
  p.stdin.end();
  await done;
  assert.match(out(), /^apikey:or-key-9$/m);
  assert.match(out(), /^token:none$/m, 'no Claude token with another provider');
  assert.match(out(), /^baseurl:none$/m, 'the endpoint comes through --settings, not the env');
  assert.equal(JSON.stringify(mc.macLog('ann')).includes('or-key-9'), false, 'the key is never logged');
});

test('a stop (the abort signal) ends it on the Mac', async () => {
  const ac = new AbortController();
  const p = mp.macSpawner('ann', 't2', dir, null)({ command: 'claude', args: [], env: {}, signal: ac.signal });
  const done = exited(p as never);
  await until('running on the Mac', () => agent._procs.size === 1);
  ac.abort();
  const [code, signal] = await done;
  assert.ok(code !== 0 || signal, 'it did not end normally');
  await until('gone on the Mac', () => agent._procs.size === 0);
});

test('the Mac going offline ends its sessions on both ends; offline it cannot start', async () => {
  const p = mc.spawnOnMac('ann', { argv: [], script: 'sleep 30', cwd: '~', taskId: 't3', label: 'sleep' });
  const done = exited(p);
  await until('running', () => agent._procs.size === 1);
  agent.stopMacAgent();
  const [code] = await done;
  assert.equal(code, 1);
  await until('ended on the Mac', () => agent._procs.size === 0);
  const q = mc.spawnOnMac('ann', { argv: ['claude'], cwd: '~', taskId: 't3', label: 'x' });
  const errs: Error[] = [];
  q.on('error', (e) => errs.push(e));
  const [c2] = await exited(q);
  assert.equal(c2, 1);
  assert.match(errs[0]?.message ?? '', /not connected/);
  const st = await asPerson('ann', () => places.placeStatus(places.getPlace(mp.MAC_PLACE, 'ann')));
  assert.equal(st.ok, false);
  assert.match(st.error ?? '', /offline/);
  agent.startMacAgent();
  await until('back', () => mc.macCanSpawn('ann'));
});

test('a run that ends while the log cannot be written (a full disk) does not throw: in the channel that ends the service', () => {
  const log = path.join(data, 'mac-log.jsonl');
  const p = mc.spawnOnMac('ann', { argv: [], script: 'true', cwd: '~', taskId: 't3', label: 'x' });
  // A folder in the log's place: the write fails, as on a full disk.
  fs.renameSync(log, `${log}.kept`);
  fs.mkdirSync(log);
  try {
    // What the channel calls when the process ends or the computer disconnects.
    assert.doesNotThrow(() => p.finish(0, null));
    assert.equal(p.exitCode, 0);
  } finally {
    fs.rmdirSync(log);
    fs.renameSync(`${log}.kept`, log);
  }
});

test('the folder: the same path below home on the Mac, made when it is missing', async () => {
  const serverCwd = path.join(dir, 'homes', 'td-ann', 'Source', 'proj');
  assert.equal(mp.macCwd('ann', serverCwd), path.join(dir, 'Source', 'proj'));
  assert.equal(mp.macCwd('ann', '/elsewhere/x'), dir);
  const logs: string[] = [];
  const got = await mp.prepareMacFolder('ann', 't4', serverCwd, (t) => logs.push(t));
  assert.equal(got, path.join(dir, 'Source', 'proj'));
  assert.ok(fs.statSync(got).isDirectory());
  assert.match(logs.join('\n'), /empty folder/);
  assert.equal(await mp.prepareMacFolder('ann', 't4', serverCwd, () => {}), got, 'there: nothing to do');
});

test('the clone: a refused git login on the Mac is tried once more with the GitHub CLI login', async () => {
  const { execFileSync } = await import('node:child_process');
  const bin = path.join(dir, 'fake-bin');
  fs.mkdirSync(bin, { recursive: true });
  // git: refuses unless it runs with the CLI's credential helper; gh: signed in.
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\ncase "$*" in *"gh auth git-credential"*) mkdir -p "$(eval echo \\${$#})"; exit 0;; esac\necho "remote: Invalid username or token." >&2; exit 128\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho tok\n', { mode: 0o755 });
  const run = (script: string) => execFileSync('/bin/sh', ['-c', script], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, stdio: 'pipe' });
  const to = path.join(dir, 'clones', 'a');
  run(mp.macCloneScript('https://github.com/acme/app.git', to));
  assert.ok(fs.statSync(to).isDirectory(), 'cloned with the CLI login');
  // No signed-in CLI: the first error stays.
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.throws(() => run(mp.macCloneScript('https://github.com/acme/app.git', path.join(dir, 'clones', 'b'))), /Invalid username or token/);
  // Another host: no GitHub CLI.
  assert.doesNotMatch(mp.macCloneScript('https://gitlab.com/acme/app.git', to), /gh auth/);
});

test('a file for a card comes from the Mac byte for byte', async () => {
  const f = path.join(dir, 'shot.png');
  const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 256));
  fs.writeFileSync(f, bytes);
  const [copy, missing] = await places.fetchFiles(places.getPlace(mp.MAC_PLACE, 'ann'), [f, path.join(dir, 'nope.png')], 't5', 'ann');
  assert.notEqual(copy, f);
  assert.ok(copy.startsWith(path.join(data, 'uploads', 'places', 't5')));
  assert.deepEqual(fs.readFileSync(copy), bytes);
  assert.equal(missing, path.join(dir, 'nope.png'), 'a file that cannot be copied keeps its path');
});

test('two files of one name for a card, copied in the same millisecond: each keeps its own copy', async () => {
  const files = ['before', 'after'].map((d) => path.join(dir, d, 'shot.png'));
  for (const f of files) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, f);
  }
  const { now } = Date;
  const at = now();
  Date.now = () => at;
  try {
    const copies = await mp.fetchMacFiles('ann', files, 't6');
    assert.deepEqual(copies.map((c) => fs.readFileSync(c, 'utf8')), files);
    assert.equal(new Set(copies).size, 2);
  } finally {
    Date.now = now;
  }
});

test('a file dropped into a message goes to the Mac: the message names its copy there', async () => {
  const up = path.join(data, 'uploads', 'people', 'ann', '2026-12-08', 'k1-Bildschirmfoto 1.png');
  fs.mkdirSync(path.dirname(up), { recursive: true });
  const bytes = Buffer.from(Array.from({ length: 90_000 }, (_, i) => (i * 7) % 256));
  fs.writeFileSync(up, bytes);
  const outside = path.join(dir, 'secret.txt');
  fs.writeFileSync(outside, 'no');
  const msg = await mp.sendUploadsToMac('ann', 't7', `see ${up}\nand ${outside}`);
  const onMac = path.join(dir, 'tmp', 'taskdesk-uploads', uploadCopyName(up));
  assert.equal(msg, `see ${onMac}\nand ${outside}`, 'only uploads are copied and renamed');
  assert.deepEqual(fs.readFileSync(onMac), bytes);
  assert.equal(fs.statSync(onMac).mode & 0o077, 0, 'only the person can read it');
  assert.equal(await mp.sendUploadsToMac('ann', 't7', 'no files here'), 'no files here');
});

test('a voice message whose transcription failed: its audio goes to the Mac too, for its own task only', async () => {
  const voice = await import('./voice.ts');
  voice._resetVoice(async () => '');
  const head = Buffer.alloc(44 + 3200);
  head.write('RIFF', 0);
  head.write('WAVE', 8);
  const v = voice.saveVoice(head, 'ann');
  voice.claimVoice(v.id, 't8');
  const said = voice.voiceForAgent('', { state: 'failed', text: '', error: 'down' }, v.id);
  const onMac = path.join(dir, 'tmp', 'taskdesk-uploads', uploadCopyName(voice.voiceFile(v.id)));
  assert.equal(await mp.sendUploadsToMac('ann', 't8', said), said.replace(voice.voiceFile(v.id), onMac));
  assert.deepEqual(fs.readFileSync(onMac), head);
  assert.equal(await mp.sendUploadsToMac('ann', 't9', said), said, 'another task keeps the path');
});

test('a server-browser download sent to the agent goes to the Mac like an upload', async () => {
  const dl = path.join(data, 'browser', 'downloads', 'ann', 'report.pdf');
  fs.mkdirSync(path.dirname(dl), { recursive: true });
  fs.writeFileSync(dl, 'pdf');
  const onMac = path.join(dir, 'tmp', 'taskdesk-uploads', uploadCopyName(dl));
  assert.equal(await mp.sendUploadsToMac('ann', 't10', `use ${dl}`), `use ${onMac}`);
  assert.equal(fs.readFileSync(onMac, 'utf8'), 'pdf');
});

test('an agent asks with a card; it is shown once', () => {
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
  const r = streams.proposeMacMove(task, 'anns-mac');
  assert.equal(r.ok, true);
  const card = store.getEvents(task.id).find((e) => e.kind === 'ask') as { proposal?: { kind: string; place: string }; options: { reply?: string }[] };
  assert.deepEqual(card.proposal, { kind: 'move', place: mp.MAC_PLACE });
  assert.deepEqual(card.options.map((o) => o.reply), ['move', 'move-always', 'stay']);
  assert.equal(streams.proposeMacMove(task, 'anns-mac').ok, false);
});

// The Move card when the computer is no longer paired: the click fails (400), so the card stays open for a later try,
// and "Always" turns nothing on.
test('Move card with no paired computer: the card stays open, and Always leaves macAuto off', async () => {
  const { callApi } = await import('./tools.ts');
  const { getSettings } = await import('./settings.ts');
  // Bob has no paired computer (Ann's Mac is paired by the tests above).
  const bob = { person: 'bob', actor: { kind: 'person' as const, person: 'bob' } };
  for (const choice of ['move', 'move-always']) {
    const task = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'bob', createdBy: { kind: 'person', person: 'bob' } } as never);
    store.addEvent(task.id, { kind: 'ask', question: 'Move this chat to your Mac?', options: [{ label: 'Move to my Mac', reply: 'move' }, { label: 'Always run on my Mac', reply: 'move-always' }, { label: 'Stay here', reply: 'stay' }], links: [], commands: [], proposal: { kind: 'move', place: mp.MAC_PLACE } });
    const card = () => store.getEvents(task.id).find((e) => e.kind === 'ask') as { id: string; answered?: boolean };
    const r1 = await callApi(bob, 'POST', `/api/tasks/${task.id}/reply`, { text: choice, askId: card().id, mode: 'continue' });
    assert.equal(r1.status, 400, JSON.stringify(r1.body));
    assert.ok(!card().answered, `${choice}: the card stays open`);
    assert.equal(store.getTask(task.id)?.place, undefined);
    store.updateTask(task.id, { status: 'archived' });
  }
  assert.notEqual(getSettings('bob').macAuto, true, 'Always on a failed move turns nothing on');
});
