// A real service for tests (server/index.ts in a child process): its own data folder with Ann (admin) and Bob in
// people.json, a few tasks, a fake sudo and run-as wrapper, the unix socket of the network node's serve, the admin socket and
// the TCP port. Used by authz.test.ts and isolation.test.ts. Imports nothing of Dreamshift: the service runs in its own
// process with its own TASKDESK_DATA.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { until } from './testuntil.ts';

export const person = (id: string, name: string, admin: boolean) => ({
  id,
  name,
  linuxUser: `td-${id}`,
  admin,
  git: { name, email: `${id}@example.com` },
  gateway: { port: 7400 },
  accountOrder: [],
  allowAgentWake: 'no',
});
export const PEOPLE = { people: [person('ann', 'Ann', true), person('bob', 'Bob', false)] };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
// Unix socket paths must stay short (about 100 bytes), so they go under /tmp, not the test's tmp folder.
let sockDir = '';
export type Res = { status: number; body: string; json: () => any; headers?: http.IncomingHttpHeaders };
export type Service = Awaited<ReturnType<typeof startService>>;

/** A fresh folder under the tmp folder, removed by `removeServiceDirs`. */
export function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** Removes the folders of every service started here (call it in the test file's last `after`). */
export function removeServiceDirs() {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  if (sockDir) fs.rmSync(sockDir, { recursive: true, force: true });
  sockDir = '';
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Starts server/index.ts with its own data folder. `prepare` may add files to it before the service starts. `entry`: a
 *  script that imports server/index.ts itself (a test that also drives the service's store from inside it). */
export async function startService(name: string, multiplayer: boolean, extraEnv: Record<string, string> = {}, prepare?: (td: string, peopleHome: string) => void, entry = 'server/index.ts') {
  if (!sockDir) sockDir = fs.mkdtempSync(path.join('/tmp', 'td-az-'));
  const dir = tempDir(`td-az-${name}-`);
  const home = path.join(dir, 'home');
  const peopleHome = path.join(dir, 'people');
  for (const p of ['ann', 'bob']) fs.mkdirSync(path.join(peopleHome, `td-${p}`, 'Source'), { recursive: true });
  fs.mkdirSync(home);
  const now = Date.now();
  const task = (id: string, owner?: string) => ({
    id, title: `Task ${id}`, prompt: 'x', cwd: path.join(peopleHome, `td-${owner ?? 'ann'}`), model: 'm', status: 'input', busy: false, pending: 'reply',
    sessionId: null, autoTurns: 0, costUsd: 0, createdAt: now, updatedAt: now, queue: [], lastMode: 'continue', ...(owner ? { owner } : {}),
  });
  const td = path.join(dir, 'data');
  fs.mkdirSync(td);
  fs.writeFileSync(path.join(td, 'tasks.json'), JSON.stringify([task('annt', 'ann'), task('bobt', 'bob'), task('oldt'), { ...task('incb', 'bob'), incognito: true }, { ...task('bobi', 'bob'), channel: 'inbox', listed: true }]));
  if (multiplayer) fs.writeFileSync(path.join(td, 'people.json'), JSON.stringify(PEOPLE));
  // No keep-awake (it would change this machine's sleep setting) and a fixed name.
  fs.writeFileSync(path.join(td, 'settings.json'), JSON.stringify({ name: 'Alex', keepAwake: false, onboardedAt: 1 }));
  prepare?.(td, peopleHome);
  // Multiplayer reads each person's settings instead of the server's. Keep any settings seeded by prepare.
  if (multiplayer) {
    for (const { id } of PEOPLE.people) {
      const dir = path.join(td, 'people', id);
      const file = path.join(dir, 'settings.json');
      const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...settings, keepAwake: false }));
    }
  }
  // A fake sudo and run-as wrapper: each call is logged; git (mode git) answers like `git status --porcelain=v2 --branch`.
  const runasLog = path.join(dir, 'runas.log');
  fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, 'taskdesk-as'),
    `#!/bin/bash\necho "$*" >> '${runasLog}'\n[ "$1" = start ] && [ "$3" = git ] && printf '# branch.oid abc\\n# branch.head main\\n# branch.ab +2 -0\\n1 .M N... 100644 100644 100644 a b f.txt\\n? new.txt\\n'\nexit 0\n`,
    { mode: 0o755 },
  );
  const port = await freePort();
  const sock = path.join(sockDir, `${name}.sock`);
  const admin = path.join(sockDir, `${name}-admin.sock`);
  const child = spawn(process.execPath, [entry], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, HOME: home, TASKDESK_DATA: td, TASKDESK_PORT: String(port), TASKDESK_SOCKET: sock, TASKDESK_ADMIN_SOCKET: admin,
      TASKDESK_MOBILE: '0', TASKDESK_CLAUDE: '/usr/bin/false', TASKDESK_PEOPLE_HOME: peopleHome, TASKDESK_DEMO: '1',
      // The nightly care task each person gets (retro.ts) would add tasks of its own to the lists these tests compare.
      TASKDESK_RETRO: 'off',
      // Keys and vaults stay in the test's folder (server mode would use /srv/taskdesk/secrets).
      TASKDESK_SECRETS_DIR: path.join(td, 'secrets'),
      // Sign-ins in progress too (the default is /dev/shm).
      TASKDESK_SETUP_TMP: path.join(dir, 'setup'),
      TASKDESK_RUNAS_SUDO: path.join(dir, 'sudo'), TASKDESK_RUNAS_WRAPPER: path.join(dir, 'taskdesk-as'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', (d) => (log += d));
  child.stderr?.on('data', (d) => (log += d));
  await until('the service listens', () => fs.existsSync(sock) && fs.existsSync(admin) && log.includes(`127.0.0.1:${port}`), 10_000, { poll: 50, detail: () => log }).catch(() => {});
  assert.ok(fs.existsSync(admin), `service did not start:\n${log}`);
  /** Stops the service the way systemd does (SIGTERM) and waits until it exited: everything it still had to write is on disk. */
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await until('the service exits', () => child.exitCode !== null || child.signalCode !== null, 15_000, { detail: () => log });
  };
  return { child, port, sock, admin, peopleHome, td, runasLog, log: () => log, stop };
}

/** One HTTP request with exactly these headers (over a unix socket or TCP). */
export function req(target: { socketPath: string } | { port: number }, method: string, p: string, headers: Record<string, string>, body?: unknown, timeoutMs = 0): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    // content-length always: without it Node sends a DELETE's body unframed and the server reads it as a second request.
    const extra = payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) };
    const r = http.request(
      { ...('socketPath' in target ? { socketPath: target.socketPath } : { host: '127.0.0.1', port: target.port }), method, path: p, headers: { ...headers, ...extra } },
      (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b, json: () => JSON.parse(b), headers: res.headers }));
      },
    );
    // A call that never answers fails with its name, not with the whole file's timeout.
    if (timeoutMs) r.setTimeout(timeoutMs, () => r.destroy(new Error(`no answer in ${timeoutMs} ms: ${method} ${p}`)));
    r.on('error', reject);
    r.end(payload);
  });
}
