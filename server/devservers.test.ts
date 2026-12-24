import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { removeServiceDirs, req, startService } from './testservice.ts';
import { devScript, devUnit, devUrl, parseLaunch, portAnswers, readLaunch, safeRel, shq, startDevServer, stopDevServer } from './devservers.ts';

test('parseLaunch reads the configurations', () => {
  const r = parseLaunch(JSON.stringify({
    version: '0.0.1',
    configurations: [
      { name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 5774, env: { NODE_ENV: 'development' } },
      { name: 'api', runtimeExecutable: 'python3', runtimeArgs: ['-m', 'http.server', '5775'], port: 5775, cwd: 'api', autoPort: true, url: 'https://host.example.com:5775' },
    ],
  }));
  assert.deepEqual(r.errors, []);
  assert.equal(r.configs.length, 2);
  assert.deepEqual(r.configs[0], { name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 5774, env: { NODE_ENV: 'development' }, autoPort: false });
  assert.equal(r.configs[1].cwd, 'api');
  assert.equal(r.configs[1].autoPort, true);
});

test('parseLaunch reads a launch.json saved with a byte order mark', () => {
  const r = parseLaunch('\uFEFF' + JSON.stringify({ configurations: [{ name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 5774 }] }));
  assert.deepEqual(r.errors, []);
  assert.equal(r.configs[0]?.name, 'web');
});

test('parseLaunch skips bad entries with a reason', () => {
  const r = parseLaunch(JSON.stringify({
    configurations: [
      { name: 'a' },
      { name: 'b', runtimeExecutable: 'x', port: 80 },
      { name: 'c', runtimeExecutable: 'x', cwd: '../up' },
      { name: 'd', runtimeExecutable: 'x', env: { 'BAD-KEY': '1' } },
      { name: 'e', runtimeExecutable: 'x', runtimeArgs: [1] },
      { name: 'ok', runtimeExecutable: 'x' },
      { name: 'ok', runtimeExecutable: 'y' },
    ],
  }));
  assert.deepEqual(r.configs.map((c) => c.name), ['ok']);
  assert.equal(r.errors.length, 6);
  assert.match(parseLaunch('{').errors[0], /not valid JSON/);
  assert.match(parseLaunch('{}').errors[0], /no "configurations"/);
});

test('safeRel keeps a folder inside the project', () => {
  assert.ok(safeRel('web/app'));
  assert.ok(safeRel('.'));
  for (const p of ['/etc', '~/x', '../x', 'a/../../b']) assert.equal(safeRel(p), false, p);
});

test('devScript quotes every word and sets PORT', () => {
  const [c] = parseLaunch(JSON.stringify({ configurations: [{ name: 'w', runtimeExecutable: 'npm', runtimeArgs: ['run', "it's; rm -rf /"], port: 5774, cwd: 'web dir', env: { A: '$(whoami)' } }] })).configs;
  const s = devScript(c, 5774, { expose: 'sudo expose-port <port>' });
  assert.match(s, /^cd -- 'web dir' \|\| exit 1$/m);
  assert.match(s, /^export A='\$\(whoami\)'$/m);
  assert.match(s, /^export PORT=5774$/m);
  assert.match(s, /\( sudo expose-port 5774 \) >\/dev\/null 2>&1 <\/dev\/null \|\| true/);
  assert.match(s, /^exec 'npm' 'run' 'it'\\''s; rm -rf \/'$/m);
  assert.doesNotMatch(s, /^cd -- '\//m, 'no root: no cd to it');
  const rooted = devScript(c, 5774, { expose: 'sudo expose-port <port>', root: "/srv/it's app" }).split('\n');
  assert.equal(rooted[0], `cd -- '/srv/it'\\''s app' || exit 1`, 'into the project before anything else (a login profile may have moved the shell)');
  assert.equal(rooted[2], `cd -- 'web dir' || exit 1`);
  // bash reads it back as the same words
  const out = execFileSync('/bin/bash', ['-c', `${shq('printf')} '%s\\n' ${["it's; rm -rf /", '$(x)'].map(shq).join(' ')}`]).toString();
  assert.equal(out, "it's; rm -rf /\n$(x)\n");
});

test('devScript moves the port in the arguments with autoPort', () => {
  const [c] = parseLaunch(JSON.stringify({ configurations: [{ name: 'w', runtimeExecutable: 'python3', runtimeArgs: ['-m', 'http.server', '5700'], port: 5700, autoPort: true }] })).configs;
  assert.match(devScript(c, 5701), /exec 'python3' '-m' 'http.server' '5701'$/);
  assert.doesNotMatch(devScript(c, 5701), /expose/);
});

test('devUnit is a valid, stable unit name per task and server', () => {
  const u = devUnit('task-1', 'web');
  assert.match(u, /^td-dev-[a-f0-9]{16}$/);
  assert.equal(u, devUnit('task-1', 'web'));
  assert.notEqual(u, devUnit('task-1', 'api'));
  assert.notEqual(u, devUnit('task-2', 'web'));
});

test('devUrl: the config url, else localhost', () => {
  const [c] = parseLaunch(JSON.stringify({ configurations: [{ name: 'w', runtimeExecutable: 'x', port: 5774 }] })).configs;
  assert.equal(devUrl(c, 5774), 'http://localhost:5774');
  assert.equal(devUrl({ ...c, url: 'http://app.example.com:5774/x' }, 5775), 'http://app.example.com:5775/x');
  assert.equal(devUrl({ ...c, port: undefined }, undefined), null);
});

test('readLaunch prefers .taskdesk/launch.json and falls back to .claude/launch.json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-launch-'));
  try {
    const task = { id: 't1', cwd: tmp, place: undefined } as Parameters<typeof readLaunch>[0];
    assert.equal(await readLaunch(task), null);
    fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ name: 'legacy', runtimeExecutable: 'node', port: 5780 }] }));
    const fb = await readLaunch(task);
    assert.deepEqual(fb?.configs.map((c) => c.name), ['legacy']);
    fs.mkdirSync(path.join(tmp, '.taskdesk'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.taskdesk', 'launch.json'), JSON.stringify({ configurations: [{ name: 'primary', runtimeExecutable: 'node', port: 5781 }] }));
    const prim = await readLaunch(task);
    assert.deepEqual(prim?.configs.map((c) => c.name), ['primary']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a detached dev-server spawn failure is reported without crashing the caller', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-devservers-data-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-devservers-project-'));
  const ready = path.join(root, '.ready');
  // A login profile that changes folder, like a GitHub Codespace's (/etc/profile.d/codespaces.sh): the server must
  // still start in its project, and the trap removes the project by its path, never "$PWD".
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-devservers-home-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'td-devservers-elsewhere-'));
  fs.writeFileSync(path.join(home, '.bash_profile'), `cd -- ${shq(elsewhere)}\n`);
  const launch = {
    configurations: [{
      name: 'web',
      runtimeExecutable: '/bin/bash',
      runtimeArgs: ['-c', `trap ${shq(`rm -rf -- ${shq(root)}; exit 0`)} TERM; : > .ready; while :; do sleep 0.05; done`],
    }],
  };
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude', 'launch.json'), JSON.stringify(launch));

  const script = `
    import fs from 'node:fs';
    import { startDevServer, stopDevServer } from ${JSON.stringify(new URL('./devservers.ts', import.meta.url).href)};
    import { until } from ${JSON.stringify(new URL('./testuntil.ts', import.meta.url).href)};
    const task = { id: 'spawn-failure-test', cwd: ${JSON.stringify(root)} };
    try {
      const first = await startDevServer(task, 'web');
      if (!first.ok) throw new Error(first.error);
      await until('dev server trap ready', () => fs.existsSync(${JSON.stringify(ready)}), 5000);
      const restarted = await startDevServer(task, 'web');
      console.log(JSON.stringify({ first, restarted }));
    } finally {
      await stopDevServer(task, 'web');
      fs.rmSync(${JSON.stringify(root)}, { recursive: true, force: true });
    }
  `;
  const child = spawnChild(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: process.env.PATH, HOME: home, TASKDESK_DATA: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (data: Buffer) => (stdout += data.toString()));
  child.stderr?.on('data', (data: Buffer) => (stderr += data.toString()));

  try {
    const [code] = await once(child, 'close') as [number | null];
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
    assert.equal(result.first.ok, true);
    assert.equal(result.restarted.ok, false);
    assert.equal(result.restarted.error, 'The server could not be started.');
    assert.match(result.restarted.log, /ENOENT/);
    assert.deepEqual(fs.readdirSync(elsewhere), [], 'the folder the profile went to stays untouched');
  } finally {
    for (const d of [root, data, home, elsewhere]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('stopDevServer ends the server too when its wrapper is gone first', { skip: process.platform === 'win32' }, async () => {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, 'close');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-devstop-'));
  // The wrapper ends at SIGTERM; the server it started ignores it (and ends by itself after 30 s, should Stop miss it).
  const server = `process.on('SIGTERM', () => {}); require('node:net').createServer().listen(${port}, '127.0.0.1'); setTimeout(() => process.exit(), 30000)`;
  const wrapper = `trap 'exit 0' TERM; ${shq(process.execPath)} -e ${shq(server)} & wait`;
  fs.mkdirSync(path.join(root, '.taskdesk'));
  fs.writeFileSync(path.join(root, '.taskdesk', 'launch.json'), JSON.stringify({ configurations: [{ name: 'web', runtimeExecutable: '/bin/bash', runtimeArgs: ['-c', wrapper], port }] }));
  const task = { id: 'stop-group-test', cwd: root } as Parameters<typeof readLaunch>[0];
  try {
    const started = await startDevServer(task, 'web');
    assert.equal(started.ok, true, started.error);
    await stopDevServer(task, 'web');
    assert.equal(await portAnswers(port), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autoPort: chats that start a server while another still boots each get their own port', { skip: process.platform === 'win32' }, async () => {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, 'close');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-devport-'));
  fs.mkdirSync(path.join(root, '.taskdesk'));
  // Runs without listening, like a server that still compiles.
  fs.writeFileSync(path.join(root, '.taskdesk', 'launch.json'), JSON.stringify({ configurations: [{ name: 'web', runtimeExecutable: 'sleep', runtimeArgs: ['30'], port, autoPort: true }] }));
  const tasks = ['a', 'b', 'c'].map((x) => ({ id: `port-test-${x}`, cwd: root }) as Parameters<typeof readLaunch>[0]);
  try {
    const ports: (number | null)[] = [];
    for (const t of tasks) ports.push((await startDevServer(t, 'web', 0)).port);
    assert.equal(ports[0], port);
    assert.equal(new Set(ports).size, 3, ports.join(', '));
  } finally {
    for (const t of tasks) await stopDevServer(t, 'web');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autoPort reserves the port before the shared server wrapper returns', { skip: process.platform === 'win32' }, async (t) => {
  const svc = await startService('devport', true);
  t.after(async () => {
    await svc.stop();
    removeServiceDirs();
  });
  const wrapper = path.join(path.dirname(svc.runasLog), 'taskdesk-as');
  // Both launches must reach the wrapper before either returns. Fail them so no real server is needed.
  fs.writeFileSync(wrapper, `#!${process.execPath}
    // valid_dev_unit
    const fs = require('node:fs');
    const { until } = require(${JSON.stringify(path.join(import.meta.dirname, 'testuntil.ts'))});
    const [, , , user, mode] = process.argv;
    if (mode === 'pty') console.log('@@taskdesk-launch-root ' + __dirname + '\\n' + JSON.stringify({
      configurations: [{ name: 'web', runtimeExecutable: 'node', port: 5784, autoPort: true }]
    }));
    if (mode === 'dev') {
      fs.writeFileSync(__dirname + '/' + user, '');
      until('both launches', () => ['td-ann', 'td-bob'].every(u => fs.existsSync(__dirname + '/' + u))).then(() => process.exit(1));
    }
  `);
  const start = async (id: string) => (await req({ socketPath: svc.sock }, 'POST', `/api/tasks/${id}t/devservers/web/start`, {
    'x-forwarded-host': 'localhost', 'x-taskdesk': '1', 'Tailscale-User-Login': `${id}@taskdesk.invalid`,
  })).json();
  const [a, b] = await Promise.all([start('ann'), start('bob')]);
  assert.ok(a.port && b.port);
  assert.notEqual(a.port, b.port);
  assert.equal((await start('ann')).port, Math.min(a.port, b.port), 'failed launches release their ports');
});

test('devShare: on the Dreamshift network a dev server gets one share link (the same across restarts)', async () => {
  const { devShare } = await import('./devservers.ts');
  const { getShare, deleteShare, listShares } = await import('./meshshare.ts');
  const mesh = { TASKDESK_MESH_CONTROL: 'https://mesh.example.com', TASKDESK_MESH_NAME: 'taskdesk.mesh.internal' } as NodeJS.ProcessEnv;
  const task = { id: 'devshare-test', owner: undefined };
  assert.equal(devShare(task, 'web', 5199, { create: true, env: {} }), null, 'no Dreamshift network: no share');
  assert.equal(devShare(task, 'web', undefined, { create: true, env: mesh }), null, 'no port: no share');
  const a = devShare(task, 'web', 5199, { create: true, env: mesh });
  assert.match(a ?? '', /^taskdesk:\/\/netshare\/[a-f0-9]{16}$/);
  const b = devShare(task, 'web', 5199, { create: true, env: mesh });
  assert.equal(b, a, 'a restart keeps the link');
  const c = devShare(task, 'web', 5201, { create: true, env: mesh });
  assert.equal(c, a, 'an autoPort port change keeps the same deterministic link');
  assert.equal(devShare(task, 'web', 5201, { env: mesh }), a, 'the list finds it without making one');
  const id = a!.split('/').pop()!;
  assert.equal(getShare(id)?.port, 5201);
  for (const s of listShares(null, false)) if (s.task === task.id) deleteShare(s.id, null, false, true);
});

test('agent texts: share links on the Dreamshift network, never a tailnet address or tailscale serve', async () => {
  const { pagesByUrl, serverPagesNote, previewCommand, previewStopCommand } = await import('./prompts.ts');
  const mesh = { TASKDESK_MESH_CONTROL: 'https://mesh.example.com', TASKDESK_MESH_NAME: 'taskdesk.mesh.internal' } as NodeJS.ProcessEnv;
  assert.match(serverPagesNote(), /share_port/);
  assert.match(serverPagesNote(), /dev server API.*quota handoffs/);
  assert.match(serverPagesNote(), /independently of the agent/);
  assert.doesNotMatch(serverPagesNote(), /tailscale serve/);
  assert.match(pagesByUrl('Alex', mesh), /taskdesk:\/\/netshare/);
  assert.doesNotMatch(pagesByUrl('Alex', {}), /ts\.net|tailnet/);
  assert.equal(previewCommand({}), null);
  assert.equal(previewStopCommand({}), null);
  assert.equal(previewCommand({ TASKDESK_PREVIEW_COMMAND: ' sudo my-preview <port> ' }), 'sudo my-preview <port>');
});

test('portAnswers finds a server that listens on ::1 only', async () => {
  const server = net.createServer().listen(0, '::1');
  await once(server, 'listening').catch(() => {});
  if (!server.listening) return; // this machine has no IPv6 loopback
  try {
    assert.equal(await portAnswers((server.address() as net.AddressInfo).port), true);
  } finally {
    server.close();
  }
});
