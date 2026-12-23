// A Windows PC and a Linux desktop on the computer channel: the desktop app's agent (electron/computeragent.cjs)
// against the server's end (macchannel.ts) over a unix socket like the one the network node's serve forwards to, with a fake
// whois. They pair like a Mac (pending, then the person's OK); the job carries the task and `auto` for the
// app's own question; a Windows PC runs commands only (no task sessions, no "my computer" place); the server itself
// and a phone are refused; only the person (never an agent) trusts a computer or turns on "without asking".
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-computer-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.SHELL = '/bin/sh';
fs.writeFileSync(
  path.join(data, 'people.json'),
  JSON.stringify({ people: [{ id: 'ann', name: 'Ann', logins: ['ann@example.com'], linuxUser: 'td-ann', admin: true, git: { name: 'ann', email: 'ann@example.com' }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' }] }),
);
const sock = path.join(dir, 'serve.sock');

const mc = await import('./macchannel.ts');
const store = await import('./store.ts');
const { macPlace } = await import('./macplace.ts');
const computer = createRequire(import.meta.url)('../electron/computeragent.cjs');

const devices: Record<string, { node: { id: string; name: string }; os: string; login: string }> = {
  '100.64.0.211': { node: { id: 'nPC', name: 'anns-pc' }, os: 'windows', login: 'ann@taskdesk.invalid' },
  '100.64.0.212': { node: { id: 'nLinux', name: 'anns-linux' }, os: 'linux', login: 'ann@taskdesk.invalid' },
  '100.64.0.213': { node: { id: 'nBox', name: 'theserver' }, os: 'linux', login: 'ann@taskdesk.invalid' },
  '100.64.0.214': { node: { id: 'nPhone', name: 'anns-phone' }, os: 'android', login: 'ann@taskdesk.invalid' },
  '100.64.0.215': { node: { id: 'nTagged', name: 'prod' }, os: 'linux', login: 'tagged-devices' },
};
mc.setWhois(async (ip) => devices[ip] ?? null);
mc.setSelfNode(async () => 'nBox');
let from = '100.64.0.211';
const { markSocketConn } = await import('./routes/router.ts');
const server = http.createServer((_q, r) => r.end());
server.on('connection', markSocketConn);
server.on('upgrade', (req, socket, head) => {
  req.headers['x-forwarded-for'] = from;
  void mc.handleMacUpgrade(req, socket, head, { person: 'ann', actor: { kind: 'person', person: 'ann' } } as never);
});
await new Promise<void>((r) => server.listen(sock, r));

const agents: { stop(): void }[] = [];
after(() => {
  for (const a of agents) a.stop();
  server.close();
});

/** The desktop app's agent as on that platform (the command itself runs in this test's shell). */
type Update = { now(): Promise<unknown>; feed(): unknown; available(): boolean | null };
function startAgent(platform: string, asked: unknown[] = [], channel: { get(): string | null; set(c: string): string | null } | null = null, update: Update | null = null) {
  const a = computer.createAgent({ server: `ws+unix://${sock}:`, platform, host: platform === 'windows' ? 'ANNS-PC' : 'anns-linux', home: platform === 'windows' ? 'C:\\Users\\ann' : dir, WebSocketImpl: WebSocket, confirm: async (q: unknown) => (asked.push(q), true), channel, update });
  agents.push(a);
  a.start();
  return a;
}

const task = store.createTask({ prompt: 'computer work', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);

test('the server itself, a tagged server and a phone are refused; a Windows PC and a Linux desktop may ask', async () => {
  for (const ip of ['100.64.0.213', '100.64.0.214', '100.64.0.215']) {
    from = ip;
    const code = await new Promise<number>((resolve) => {
      const req = http.request({ socketPath: sock, path: '/macchannel', headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') } });
      req.on('response', (res) => resolve(res.statusCode ?? 0));
      req.on('upgrade', () => resolve(101));
      req.on('error', () => resolve(-1));
      req.end();
    });
    assert.notEqual(code, 101, `${ip} must not connect`);
  }
  assert.equal(mc.computerOs('macOS'), 'mac');
  assert.equal(mc.computerOs('windows'), 'windows');
  assert.equal(mc.computerOs('linux'), 'linux');
  assert.equal(mc.computerOs('iOS'), null);
});

test('a Windows PC pairs like a Mac: it waits, the person trusts it; it runs commands only', async () => {
  from = '100.64.0.211';
  const pc = startAgent('windows');
  await until('pending', () => pc.status().state === 'waiting-for-ok');
  assert.equal(mc.macStatus('ann').pending?.name, 'anns-pc');
  mc.answerPairing('ann', true, 'nPC');
  await until('connected', () => pc.status().state === 'connected');
  const st = mc.macStatus('ann');
  assert.equal(st.online, true);
  assert.equal(st.info?.home, 'C:\\Users\\ann', 'a Windows home folder is kept');
  assert.deepEqual(st.info?.caps, ['resume', 'chrome-extra', 'chrome-store']);
  assert.equal(mc.liveComputerPlatform('ann'), 'windows');
  // No task sessions or tools there: no "my computer" place, and a spawn ends with why.
  assert.equal(mc.macCanSpawn('ann'), false);
  assert.equal(macPlace('ann'), null);
  const p = mc.spawnOnMac('ann', { argv: ['claude'], cwd: 'C:\\Users\\ann', taskId: task.id, label: 'session' });
  const err = await new Promise<string>((resolve) => {
    let s = '';
    p.stderr.on('data', (d: Buffer) => (s += d));
    p.on('error', () => {});
    p.once('exit', () => resolve(s));
  });
  assert.match(err, /runs commands only/);
  mc.unpair('ann', 'nPC');
  pc.stop();
});

test('a Windows PC with Cua Driver: cua_pc only with "without asking", and it starts only `cua-driver mcp`', { skip: process.platform === 'win32' }, async () => {
  from = '100.64.0.211';
  // The driver as the desktop app finds it once installed (here a script that answers on stdout).
  const bin = path.join(dir, 'fake-cua-driver');
  fs.writeFileSync(bin, '#!/bin/sh\necho "cua $1 $CUA_DRIVER_RS_TELEMETRY_ENABLED"\nread x\necho "got $x"\n', { mode: 0o755 });
  let installed: string | null = null;
  const pc = computer.createAgent({ server: `ws+unix://${sock}:`, platform: 'windows', host: 'ANNS-PC', home: dir, WebSocketImpl: WebSocket, confirm: async () => true, cua: () => installed });
  agents.push(pc);
  pc.start();
  await until('pending', () => pc.status().state === 'waiting-for-ok');
  mc.answerPairing('ann', true, 'nPC');
  await until('connected', () => pc.status().state === 'connected');
  mc.setMacAuto('ann', true);
  // Not installed yet: no Cua tools.
  assert.deepEqual(mc.macStatus('ann').info?.caps, ['resume', 'chrome-extra', 'chrome-store']);
  assert.equal(mc.computerCua('ann'), null);
  // Installed: the app tells the server at once.
  installed = bin;
  pc.refresh();
  await until('cua cap', () => !!mc.macStatus('ann').info?.caps.includes('cua'));
  assert.equal(mc.computerCua('ann'), 'cua_pc');
  assert.equal(mc.macCanSpawn('ann'), false, 'still no task sessions or places');
  assert.equal(macPlace('ann'), null);
  const p = mc.spawnOnMac('ann', { argv: ['cua-driver', 'mcp'], cwd: '~', taskId: 'mcp', label: 'cua_pc (MCP server)' });
  let out = '';
  p.stdout.on('data', (d: Buffer) => (out += d));
  await until('the driver answers (no telemetry)', () => out.includes('cua mcp 0'));
  p.stdin.write('hello\n');
  const code = await new Promise<number | null>((resolve) => p.once('exit', (c: number | null) => resolve(c)));
  assert.equal(code, 0);
  assert.match(out, /got hello/);
  // Anything else stays refused.
  for (const o of [{ argv: ['cua-driver', 'mcp', '--x'] }, { argv: ['cmd.exe'] }, { argv: ['cua-driver', 'mcp'], script: 'whoami' }]) {
    const q = mc.spawnOnMac('ann', { ...o, cwd: '~', taskId: task.id, label: 'x' });
    const err = await new Promise<string>((resolve) => {
      let s = '';
      q.stderr.on('data', (d: Buffer) => (s += d));
      q.on('error', () => {});
      q.once('exit', () => resolve(s));
    });
    assert.match(err, /runs commands only/, JSON.stringify(o));
  }
  // "Without asking" off: no Cua tools for new sessions.
  mc.setMacAuto('ann', false);
  assert.equal(mc.computerCua('ann'), null);
  mc.unpair('ann', 'nPC');
  pc.stop();
});

test('the desktop app says its Chrome relay port, so the phone app can make a connect code for that Chrome', async () => {
  from = '100.64.0.211';
  let port = 0;
  const pc = computer.createAgent({ server: `ws+unix://${sock}:`, platform: 'windows', host: 'ANNS-PC', home: dir, WebSocketImpl: WebSocket, confirm: async () => true, chromePort: () => port });
  agents.push(pc);
  pc.start();
  await until('pending', () => pc.status().state === 'waiting-for-ok');
  mc.answerPairing('ann', true, 'nPC');
  await until('connected', () => pc.status().state === 'connected');
  assert.equal(mc.computerChromePort('ann'), null, 'not on the Dreamshift network: no relay');
  port = 41000;
  pc.refresh();
  await until('relay port', () => mc.computerChromePort('ann') === 41000);
  assert.equal(mc.computerChromePort('ann', 'nPC'), 41000);
  assert.equal(mc.computerChromePort('bob'), null, 'only the person\'s own computer');
  mc.unpair('ann', 'nPC');
  pc.stop();
  assert.equal(mc.computerChromePort('ann'), null, 'offline: none');
});

test('a Linux desktop runs a command after its own local OK, which names the task; auto skips it', async () => {
  from = '100.64.0.212';
  const asked: { task: { id: string; title: string }; command: string }[] = [];
  const box = startAgent('linux', asked);
  await until('pending', () => box.status().state === 'waiting-for-ok');
  mc.answerPairing('ann', true, 'nLinux');
  await until('connected', () => box.status().state === 'connected');
  assert.equal(mc.liveComputerPlatform('ann'), 'linux');
  assert.equal(mc.macCanSpawn('ann'), true);
  assert.equal(macPlace('ann')?.id, 'my-mac');

  const r = await mc.runOnMac('ann', task.id, { command: 'echo hi from linux' }, 'Ann');
  assert.equal(r.exitCode, 0, r.error);
  assert.match(r.output, /hi from linux/);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].task.id, task.id);
  assert.equal(asked[0].task.title, store.getTask(task.id)?.title);
  assert.equal(asked[0].command, 'echo hi from linux');

  // A session-style spawn of the same task: already allowed here.
  const out = await mc.execOnMac('ann', { script: 'echo step', cwd: dir, taskId: task.id, label: 'step' });
  assert.equal(out.code, 0);
  assert.equal(out.out.toString().trim(), 'step');
  assert.equal(asked.length, 1);

  // "Run on my computer without asking": the job says auto, nothing asks on the computer.
  mc.setMacAuto('ann', true);
  const other = store.createTask({ prompt: 'other', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
  const r2 = await mc.runOnMac('ann', other.id, { command: 'echo auto' }, 'Ann');
  assert.equal(r2.exitCode, 0);
  assert.equal(asked.length, 1);
  mc.setMacAuto('ann', false);
  box.stop();
});

test('file.read brings a file whole (a Windows PC’s import reads its 180 KB parts so), and the agent reads it from its start', async (t) => {
  from = '100.64.0.212';
  const box = startAgent('linux');
  t.after(() => box.stop());
  // Paired in the test before: it connects at once.
  await until('connected', () => box.status().state === 'connected' || box.status().state === 'waiting-for-ok');
  if (box.status().state === 'waiting-for-ok') mc.answerPairing('ann', true, 'nLinux');
  await until('connected', () => box.status().state === 'connected');
  const f = path.join(dir, 'build.log');
  const text = Array.from({ length: 6000 }, (_, i) => `step ${i + 1} of the build: done`).join('\n');
  fs.writeFileSync(f, text);
  const cmd = { command: `read ${f}`, action: { name: 'file.read', args: { path: f } } };
  const r = await mc.runOnMac('ann', task.id, cmd, 'Ann');
  assert.equal(r.output.length, text.length, 'the whole file, not its last 20,000 characters');
  const seen = mc.resultText(cmd, r, 'ran');
  assert.match(seen, /```\nstep 1 of the build: done\n/, 'a file from its start, not its end like a command');
  assert.match(seen, /\n… \(\d+ more characters not shown: read the rest with a command\)\n```$/);
});

test('the person picks a Windows PC’s update channel from the web or the phone: the desktop app writes its own, no local OK', async () => {
  from = '100.64.0.211';
  let ch = 'stable';
  const asked: unknown[] = [];
  const pc = startAgent('windows', asked, { get: () => ch, set: (c) => ((ch = c), ch) });
  await until('pending', () => pc.status().state === 'waiting-for-ok');
  mc.answerPairing('ann', true, 'nPC');
  await until('connected', () => pc.status().state === 'connected');
  assert.ok(mc.macStatus('ann').info?.caps.includes('update-channel'));
  assert.equal(mc.macStatus('ann').info?.channel, 'stable');
  const r = await mc.setChannelOn('ann', 'nPC', 'edge');
  assert.deepEqual(r, { ok: true, channel: 'edge' });
  assert.equal(ch, 'edge');
  assert.equal(mc.macStatus('ann').info?.channel, 'edge');
  assert.deepEqual(asked, [], 'not a job: nothing asked on the computer');
  mc.unpair('ann', 'nPC');
  pc.stop();
});

test('Update now on a Windows PC from the phone or the web: the desktop app runs its own updater, no local OK; its steps reach the apps', async () => {
  from = '100.64.0.211';
  const asked: unknown[] = [];
  let runs = 0;
  let feed: unknown = null;
  const pc = startAgent('windows', asked, null, { now: async () => (runs++, 'downloading'), feed: () => feed, available: () => true });
  await until('pending', () => pc.status().state === 'waiting-for-ok');
  mc.answerPairing('ann', true, 'nPC');
  await until('connected', () => pc.status().state === 'connected');
  const info = () => mc.macStatus('ann').macs.find((m) => m.id === 'nPC')?.info;
  assert.ok(info()?.caps.includes('update-now'));
  assert.equal(info()?.available, true);
  const r = await mc.updateComputerNow('ann', 'nPC');
  assert.deepEqual(r, { ok: true, state: 'started', mac: 'ANNS-PC' });
  assert.equal(runs, 1);
  assert.deepEqual(asked, [], 'no command of the server runs there: nothing asked on the computer');
  assert.equal(info()?.update?.phase, 'starting', 'the first step shows at once');
  // The app's updater reports its steps (main.cjs sendUpdate → updateProgress).
  feed = { where: 'windows', phase: 'downloading', received: 5, total: 10, version: '1.2.3', at: Date.now() };
  pc.updateProgress(feed);
  await until('download step', () => info()?.update?.phase === 'downloading');
  assert.equal(info()?.update?.received, 5);
  assert.equal(info()?.update?.version, '1.2.3');
  mc.unpair('ann', 'nPC');
  pc.stop();
});

test('Update now when the PC is up to date: the step says so and the apps show it up to date', async () => {
  from = '100.64.0.211';
  const pc = startAgent('windows', [], null, { now: async () => 'latest', feed: () => null, available: () => null });
  await until('pending', () => pc.status().state === 'waiting-for-ok');
  mc.answerPairing('ann', true, 'nPC');
  await until('connected', () => pc.status().state === 'connected');
  const r = await mc.updateComputerNow('ann', 'nPC');
  assert.deepEqual(r, { ok: true, state: 'latest', mac: 'ANNS-PC' });
  const info = mc.macStatus('ann').macs.find((m) => m.id === 'nPC')?.info;
  assert.equal(info?.update?.phase, 'latest');
  assert.equal(info?.available, false);
  mc.unpair('ann', 'nPC');
  pc.stop();
});

test('Update now on a Linux desktop from a .deb or .rpm: the package manager updates it, the apps say so', async () => {
  from = '100.64.0.212';
  const asked: unknown[] = [];
  const box = startAgent('linux', asked, null, { now: async () => 'package', feed: () => null, available: () => null });
  // Paired before (an earlier test): it connects at once.
  await until('connected', () => box.status().state === 'connected' || box.status().state === 'waiting-for-ok');
  if (box.status().state === 'waiting-for-ok') mc.answerPairing('ann', true, 'nLinux');
  await until('connected', () => box.status().state === 'connected');
  const r = await mc.updateComputerNow('ann', 'nLinux');
  assert.deepEqual(r, { ok: true, state: 'package', mac: 'anns-linux' });
  assert.equal(mc.macStatus('ann').macs.find((m) => m.id === 'nLinux')?.info?.update ?? null, null);
  assert.deepEqual(asked, []);
  mc.unpair('ann', 'nLinux');
  box.stop();
});

test('Update now needs a computer that can: offline, or an app without the cap', async () => {
  const off = await mc.updateComputerNow('ann', 'nPC');
  assert.equal(off.ok, false);
  assert.equal(!off.ok && off.status, 409);
  from = '100.64.0.211';
  const pc = startAgent('windows');
  await until('pending', () => pc.status().state === 'waiting-for-ok');
  mc.answerPairing('ann', true, 'nPC');
  await until('connected', () => pc.status().state === 'connected');
  const old = await mc.updateComputerNow('ann', 'nPC');
  assert.equal(old.ok, false);
  assert.match(!old.ok ? old.error : '', /too old/);
  mc.unpair('ann', 'nPC');
  pc.stop();
});

test('only the person trusts a computer or turns on "without asking", never an agent', async () => {
  const { register } = await import('./routes/mac.ts');
  let handler: ((ctx: never, req: never, res: never, url: URL) => Promise<unknown>) | null = null;
  register({ add: (h: never) => (handler = h) } as never);
  const call = async (actor: unknown, p: string, body: unknown) => {
    const req = Object.assign(new (await import('node:stream')).PassThrough(), { method: 'POST', url: p, headers: { 'content-type': 'application/json' } });
    req.end(JSON.stringify(body));
    let status = 0;
    const res = { writeHead: (s: number) => ((status = s), res), setHeader: () => {}, end: () => {}, statusCode: 0 };
    await handler!({ person: 'ann', actor } as never, req as never, res as never, new URL(`http://x${p}`));
    return status || res.statusCode;
  };
  assert.equal(await call({ kind: 'agent', person: 'ann', taskId: task.id }, '/api/mac/auto', { on: true }), 403);
  assert.equal(await call({ kind: 'agent', person: 'ann', taskId: task.id }, '/api/mac/pairing', { allow: true }), 403);
  assert.equal(mc.macAuto('ann').on, false);
  assert.equal(await call({ kind: 'agent', person: 'ann', taskId: task.id }, '/api/mac/auto', { on: false }), 200, 'turning it off is fine');
  // A computer's update channel: the person's own pick, never an agent's.
  assert.equal(await call({ kind: 'agent', person: 'ann', taskId: task.id }, '/api/mac/update-channel', { channel: 'edge' }), 403);
  assert.equal(await call({ kind: 'person', person: 'ann' }, '/api/mac/update-channel', { channel: 'nightly' }), 400);
  assert.equal(await call({ kind: 'person', person: 'ann' }, '/api/mac/update-channel', { channel: 'beta' }), 409, 'no computer connected');
  // Update now on a computer: the person's own click, never an agent's.
  assert.equal(await call({ kind: 'agent', person: 'ann', taskId: task.id }, '/api/mac/update', {}), 403);
  assert.equal(await call({ kind: 'person', person: 'ann' }, '/api/mac/update', {}), 409, 'no computer connected');
});

test('the whole Chrome extension goes only to a computer that writes it all (a Mac, or a desktop app with chrome-extra)', () => {
  assert.equal(mc.chromeExtraOk(undefined, []), true, 'a Mac writes its own copy');
  assert.equal(mc.chromeExtraOk('mac', ['spawn', 'resume']), true);
  assert.equal(mc.chromeExtraOk('windows', ['resume']), false, 'an older desktop app writes only three files');
  assert.equal(mc.chromeExtraOk('linux', ['spawn', 'resume']), false);
  assert.equal(mc.chromeExtraOk('windows', ['resume', 'chrome-extra']), true);
  assert.ok(computer.capsFor('linux').includes('chrome-extra'), 'this desktop app says it');
});
