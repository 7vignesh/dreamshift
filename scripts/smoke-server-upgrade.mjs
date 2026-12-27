#!/usr/bin/env node
// Exercises the deployed server, including the real updater, on a disposable single-user Ubuntu VM.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DEPLOY = '/opt/taskdesk-deploy';
const APP = '/srv/taskdesk/app';
const DATA = '/srv/taskdesk/data';
const URL = 'http://127.0.0.1:5270';
const USAGE = `Usage: sudo node scripts/smoke-server-upgrade.mjs --disposable-vm <installed-ref> <candidate-ref>
       node scripts/smoke-server-upgrade.mjs --resolve <deploy checkout> <beta tag> [<stable tag>]`;
const CHANNEL_SH = fileURLToPath(new globalThis.URL('./update-channel.sh', import.meta.url));
const PATH_SH = fileURLToPath(new globalThis.URL('./smoke-upgrade-path.sh', import.meta.url));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.signal ?? result.status})${result.stderr ? `: ${result.stderr.trim()}` : ''}`);
  return result.stdout?.trim() ?? '';
}

const git = (...args) => run('git', ['-C', DEPLOY, ...args]);

// The upgrade path, by the updater's own rules (scripts/update-channel.sh): the stable baseline is on the trunk or on a
// hotfix release/X.Y branch (v0.4.1 on release/0.4 is no ancestor of a 0.5.0 beta on master), and the move to the
// candidate goes forward (td_update_is_forward: a descendant, or a newer version across a release branch).
// The rules themselves are in scripts/smoke-upgrade-path.sh.

/** The stable baseline and the beta candidate the upgrade smoke installs, in the checkout <dir> (its origin's trunk and
 *  release/X.Y branches fetched). Without <stableTag> the newest stable tag below the beta's version. releaseBranch: the
 *  baseline is on a hotfix release/X.Y branch, whose own installer may predate release branches (DEPLOY_BRANCH=1). */
export function resolveUpgrade(dir, betaTag, stableTag = '') {
  const r = spawnSync('bash', [PATH_SH, CHANNEL_SH, dir, betaTag, stableTag], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr.trim() || `resolving the upgrade failed (${r.status})`);
  return JSON.parse(r.stdout);
}

/** True when the updater counts <from> → <to> as forward (scripts/update-channel.sh, td_update_is_forward). */
export function upgradeIsForward(dir, from, to) {
  const script = `. "$1"; dir="$2"; g() { git -c safe.directory="$dir" -c safe.directory="$dir/.git" -C "$dir" "$@"; }; td_update_is_forward g "$3" "$4"`;
  const r = spawnSync('bash', ['-c', script, 'forward', CHANNEL_SH, dir, from, to], { encoding: 'utf8' });
  if (r.error) throw r.error;
  return r.status === 0;
}

/** The service's admin socket (install-server.sh sets TASKDESK_ADMIN_SOCKET), as doctor-server.sh uses it. This script runs
 *  as root: over the TCP port another Unix user's request counts as an agent's (docs/local-callers.md, fails closed), so
 *  person-only calls such as passwords/reveal are refused there. Null when there is none (then the TCP port). */
export function adminSocket(envText = existsSync('/etc/taskdesk/env') ? readFileSync('/etc/taskdesk/env', 'utf8') : '', unitEnv = systemdEnv()) {
  const pick = (text, sep) => {
    let found = null;
    for (const part of text.split(sep)) {
      const m = /^\s*TASKDESK_ADMIN_SOCKET=(.*)$/.exec(part);
      if (m) found = m[1].trim().replace(/^["']|["']$/g, '');
    }
    return found;
  };
  const file = pick(envText, /\r?\n/) || pick(unitEnv, /\s+/);
  if (!file) return null;
  try {
    return statSync(file).isSocket() ? file : null;
  } catch {
    return null;
  }
}

function systemdEnv() {
  const r = spawnSync('systemctl', ['show', 'taskdesk', '-p', 'Environment', '--value'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : '';
}

export function overSocket(socketPath, path, body) {
  return new Promise((done, fail) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path: `/api/${path}`,
        method: body === undefined ? 'GET' : 'POST',
        headers: { host: '127.0.0.1:5270', 'x-taskdesk': '1', ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) },
        timeout: 5_000,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) return fail(new Error(`/api/${path} returned HTTP ${res.statusCode}`));
          try {
            done(JSON.parse(text));
          } catch (error) {
            fail(error);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`/api/${path} timed out`)));
    req.on('error', fail);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function api(path, body) {
  // Looked up per call: the upgrade restarts the service, which binds the socket again.
  const sock = adminSocket();
  if (sock) return overSocket(sock, path, body);
  const response = await fetch(`${URL}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-taskdesk': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`/api/${path} returned HTTP ${response.status}`);
  return response.json();
}

/** The service's TCP port answers (any HTTP status: a person-only call may say 403), as the app and every device reach
 *  it. The admin socket alone is not enough: after #8306 the service bound its unix sockets, then died on the port. */
export async function waitForPort(url = URL, seconds = 60, request = fetch) {
  const ends = Date.now() + seconds * 1000;
  let last = 'no response';
  do {
    try {
      const response = await request(`${url}/api/version`, { headers: { 'x-taskdesk': '1' }, signal: AbortSignal.timeout(5_000) });
      if (response.status > 0) return response.status;
    } catch (error) {
      last = error.cause?.code || error.message;
    }
    await sleep(1_000);
  } while (Date.now() < ends);
  throw new Error(`Nothing answered on ${url} within ${seconds} seconds (${last})`);
}

async function waitForVersion(commit) {
  const ends = Date.now() + 90_000;
  let last = 'no response';
  do {
    try {
      const version = await api('version');
      if (version.mode === 'server' && /^[a-f0-9]{7,40}$/.test(version.commit) && commit.startsWith(version.commit)) return;
      last = `mode ${version.mode ?? 'unknown'}, commit ${version.commit ?? 'unknown'}`;
    } catch (error) {
      last = error.message;
    }
    await sleep(1_000);
  } while (Date.now() < ends);
  throw new Error(`Dreamshift did not report ${commit.slice(0, 12)} within 90 seconds (${last})`);
}

// The old release writes its own task and card formats. No agent turn or provider account is needed.
const SEED_TASKS = `
  import { addEvent, createTask, updateTask } from './server/store.ts';
  const [title, summary, botName] = process.argv.slice(1);
  const task = createTask({ prompt: title, title, cwd: process.cwd(), model: 'opus' });
  const card = addEvent(task.id, { kind: 'done', summary, links: [] });
  updateTask(task.id, { status: 'input', pending: 'done', lastMode: 'wait' });
  const bot = createTask({ prompt: botName, title: botName, cwd: process.cwd(), model: 'opus' });
  updateTask(bot.id, { status: 'input', lastMode: 'wait', bot: { name: botName, face: 'B', job: 'Smoke test fixture', budget: 0, level: 0 } });
  console.log(JSON.stringify({ taskId: task.id, cardId: card.id, botId: bot.id }));
`;

export async function verifyUpgradeRecords(request, fixture) {
  const task = await request(`tasks/${fixture.taskId}`);
  assert.equal(task.title, fixture.title, 'task title');
  const events = await request(`tasks/${fixture.taskId}/events`);
  const card = events.find((event) => event.id === fixture.cardId && event.kind === 'done' && !event.hidden);
  assert.equal(card?.summary, fixture.summary, 'visible done card');
  const { todos } = await request('todos');
  const todo = todos.find((item) => item.id === fixture.todoId);
  assert.equal(todo?.text, fixture.todoText, 'to-do text');
  const bots = await request('bots');
  const bot = bots.find((entry) => entry.id === fixture.botId)?.bot;
  assert.equal(bot?.name, fixture.botName, 'Bot name');
  assert.equal(bot?.budget, 0, 'Bot budget');
  const { items } = await request(`passwords/${fixture.slug}/items`);
  assert.equal(items.find((item) => item.id === fixture.itemId)?.title, fixture.loginTitle, 'vault item');
  const { secrets } = await request('passwords/reveal', { slug: fixture.slug, id: fixture.itemId });
  assert.ok(secrets?.password === fixture.password, 'synthetic password is still decryptable');
}

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(USAGE);
    return;
  }
  if (args[0] === '--resolve' && (args.length === 3 || args.length === 4)) {
    // KEY=value lines for $GITHUB_OUTPUT (.github/workflows/server-upgrade-smoke.yml).
    const r = resolveUpgrade(args[1], args[2], args[3] ?? '');
    console.log(`stable=${r.stable}\nbaseline=${r.baseline}\ncandidate=${r.candidate}\ndeploy_branch=${r.releaseBranch ? 1 : 0}`);
    return;
  }
  const [scope, baselineRef, candidateRef] = args;
  assert.ok(scope === '--disposable-vm' && args.length === 3, USAGE);
  assert.ok(process.platform === 'linux' && process.getuid() === 0 && existsSync('/run/systemd/system'), 'This test needs root and systemd on a disposable Ubuntu VM');
  assert.match(readFileSync('/etc/os-release', 'utf8'), /^ID="?ubuntu"?$/m, 'Ubuntu is required');
  assert.equal(git('status', '--porcelain'), '', 'the deploy checkout must be clean');
  const baseline = git('rev-parse', '--verify', '--end-of-options', `${baselineRef}^{commit}`);
  const candidate = git('rev-parse', '--verify', '--end-of-options', `${candidateRef}^{commit}`);
  assert.notEqual(candidate, baseline, 'the candidate must differ from the baseline');
  assert.ok(upgradeIsForward(DEPLOY, baseline, candidate), 'the candidate must be newer than the baseline (a descendant, or a newer version across a release/X.Y branch)');
  assert.equal(git('rev-parse', 'HEAD'), baseline, 'the deploy checkout must be on the baseline');
  assert.equal(readFileSync('/etc/taskdesk/deployed-commit', 'utf8').trim(), baseline, 'the installed service must be on the baseline');
  for (const unit of ['taskdesk-update.timer', 'taskdesk-update.path']) {
    assert.notEqual(spawnSync('systemctl', ['is-active', '--quiet', unit]).status, 0, `${unit} must be inactive for a repeatable upgrade`);
  }
  await waitForVersion(baseline);
  assert.equal((await api('me')).multiplayer, false, 'use a single-user install on the test VM');

  const name = `Upgrade smoke ${randomUUID()}`;
  const fixture = { title: name, summary: `${name} card`, botName: `${name} Bot`, todoText: `${name} to-do`, loginTitle: `${name} login`, password: randomUUID() };
  run('systemctl', ['stop', 'taskdesk']);
  try {
    Object.assign(fixture, JSON.parse(run('runuser', ['-u', 'taskdesk', '--', 'env', 'TASKDESK_MODE=server', `TASKDESK_DATA=${DATA}`, process.execPath,
      '--input-type=module', '-e', SEED_TASKS, fixture.title, fixture.summary, fixture.botName], { cwd: APP, timeout: 15_000 })));
  } finally {
    run('systemctl', ['start', 'taskdesk']);
  }
  await waitForVersion(baseline);
  fixture.todoId = (await api('todos', { text: fixture.todoText })).id;
  fixture.slug = (await api('passwords/vault', { name, level: 'free' })).vault.slug;
  fixture.itemId = (await api('passwords/item', { slug: fixture.slug, kind: 'login', title: fixture.loginTitle, username: 'smoke@example.com', password: fixture.password })).item.id;
  await verifyUpgradeRecords(api, fixture);
  console.log(`Baseline ${baseline.slice(0, 12)} serves all five synthetic records.`);

  run(`${DEPLOY}/scripts/update-server.sh`, [], {
    cwd: DEPLOY,
    stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: '/root', UPDATE_FROM: DEPLOY, UPDATE_REF: candidate, DEPLOY_BRANCH: '1', RESTART_NOW: '1', TASKDESK_AUTO_UPDATE: '0', SKIP_DOCKER: '1', SKIP_MESH_ENGINE: '1', WITH_DICTATION: '0' },
  });
  assert.equal(readFileSync('/etc/taskdesk/deployed-commit', 'utf8').trim(), candidate, 'the updater must deploy the candidate');
  await waitForVersion(candidate);
  console.log(`The port answers after the update (HTTP ${await waitForPort()}).`);
  await verifyUpgradeRecords(api, fixture);
  console.log(`Upgrade smoke test passed on ${candidate.slice(0, 12)}: task, card, to-do, Bot, and password.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
