import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import http from 'node:http';
import net from 'node:net';
import { resolveUpgrade, upgradeIsForward, verifyUpgradeRecords, waitForPort } from './smoke-server-upgrade.mjs';

const fixture = {
  taskId: 'task-id', title: 'Upgrade task', cardId: 'card-id', summary: 'Upgrade card',
  todoId: 'todo-id', todoText: 'Upgrade to-do', botId: 'bot-id', botName: 'Upgrade Bot',
  slug: 'upgrade-vault', itemId: 'item-id', loginTitle: 'Upgrade login', password: 'synthetic fixture',
};

function responses() {
  return {
    'tasks/task-id': { title: fixture.title },
    'tasks/task-id/events': [{ id: fixture.cardId, kind: 'done', summary: fixture.summary }],
    todos: { todos: [{ id: fixture.todoId, text: fixture.todoText }] },
    bots: [{ id: fixture.botId, bot: { name: fixture.botName, budget: 0 } }],
    'passwords/upgrade-vault/items': { items: [{ id: fixture.itemId, title: fixture.loginTitle }] },
    'passwords/reveal': { secrets: { password: fixture.password } },
  };
}

function requestFor(records) {
  return async (path, body) => {
    assert.ok(Object.hasOwn(records, path), `unexpected request to ${path}`);
    if (path === 'passwords/reveal') assert.deepEqual(body, { slug: fixture.slug, id: fixture.itemId });
    return records[path];
  };
}

test('upgrade verification accepts preserved API records', async () => {
  await verifyUpgradeRecords(requestFor(responses()), fixture);
});

test('upgrade verification detects a changed or missing record in each category', async () => {
  for (const [path, value, error] of [
    ['tasks/task-id', { title: 'Changed' }, /task title/],
    ['tasks/task-id/events', [{ ...responses()['tasks/task-id/events'][0], hidden: 'rewound' }], /visible done card/],
    ['todos', { todos: [] }, /to-do text/],
    ['bots', [{ id: fixture.botId, bot: { name: fixture.botName, budget: 10 } }], /Bot budget/],
    ['passwords/upgrade-vault/items', { items: [] }, /vault item/],
    ['passwords/reveal', { secrets: { password: 'changed fixture' } }, /synthetic password is still decryptable/],
  ]) {
    await assert.rejects(verifyUpgradeRecords(requestFor({ ...responses(), [path]: value }), fixture), error);
  }
});

test('the admin socket comes from the env file, else the unit, and only when it is a socket', async () => {
  const { adminSocket, overSocket } = await import('./smoke-server-upgrade.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const http = (await import('node:http')).default;
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-smoke-'));
  const sock = join(dir, 'admin.sock');
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, header: req.headers['x-taskdesk'], body });
      res.writeHead(req.url === '/api/missing' ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(sock, r));
  try {
    assert.equal(adminSocket(`TASKDESK_MODE=server\nTASKDESK_ADMIN_SOCKET=${sock}\n`, ''), sock);
    assert.equal(adminSocket('', `TASKDESK_MODE=server TASKDESK_ADMIN_SOCKET=${sock}`), sock);
    const plain = join(dir, 'plain');
    writeFileSync(plain, '');
    assert.equal(adminSocket(`TASKDESK_ADMIN_SOCKET=${plain}\n`, ''), null);
    assert.equal(adminSocket('', ''), null);
    assert.deepEqual(await overSocket(sock, 'passwords/reveal', { slug: 's', id: 'i' }), { ok: true });
    assert.deepEqual(seen[0], { url: '/api/passwords/reveal', method: 'POST', header: '1', body: '{"slug":"s","id":"i"}' });
    await assert.rejects(overSocket(sock, 'missing'), /HTTP 404/);
  } finally {
    server.close();
  }
});

// The upgrade path against a throwaway origin: v0.4.0 and the 0.5.0 betas on master, the hotfix v0.4.1 on release/0.4.
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim();

function releases() {
  const origin = mkdtempSync(join(tmpdir(), 'td-upgrade-origin-'));
  sh(origin, 'init', '-q', '-b', 'master');
  const commit = (version, name) => {
    writeFileSync(join(origin, 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(origin, name), name);
    sh(origin, 'add', '-A');
    sh(origin, 'commit', '-q', '-m', name);
    return sh(origin, 'rev-parse', 'HEAD');
  };
  const ids = {};
  ids.v040 = commit('0.4.0', 'a');
  sh(origin, 'tag', 'v0.4.0');
  ids.beta1 = commit('0.5.0', 'b');
  sh(origin, 'tag', 'v0.5.0-beta.1');
  sh(origin, 'checkout', '-q', '-b', 'release/0.4', 'v0.4.0');
  ids.v041 = commit('0.4.1', 'hotfix');
  sh(origin, 'tag', 'v0.4.1');
  sh(origin, 'checkout', '-q', '-b', 'stray', 'v0.4.0');
  ids.stray = commit('0.4.2', 'stray');
  sh(origin, 'tag', 'v0.4.2');
  sh(origin, 'checkout', '-q', 'master');
  ids.beta2 = commit('0.5.0', 'c');
  sh(origin, 'tag', 'v0.5.0-beta.2');
  ids.v060 = commit('0.6.0', 'd');
  sh(origin, 'tag', 'v0.6.0');
  const deploy = mkdtempSync(join(tmpdir(), 'td-upgrade-deploy-'));
  execFileSync('git', ['clone', '-q', '--no-checkout', origin, deploy], { env: { ...process.env, ...GIT_ENV } });
  return { origin, deploy, ids };
}

test('upgrade path: a stable on a release/X.Y branch is a valid baseline for a beta on the trunk', () => {
  const { deploy, ids } = releases();
  assert.deepEqual(resolveUpgrade(deploy, 'v0.5.0-beta.2', 'v0.4.1'), { stable: 'v0.4.1', baseline: ids.v041, candidate: ids.beta2, releaseBranch: true });
  assert.deepEqual(resolveUpgrade(deploy, 'v0.5.0-beta.2', 'v0.4.0'), { stable: 'v0.4.0', baseline: ids.v040, candidate: ids.beta2, releaseBranch: false });
  assert.equal(upgradeIsForward(deploy, ids.v041, ids.beta2), true, 'v0.4.1 → 0.5.0 beta goes forward across the branches');
  assert.equal(upgradeIsForward(deploy, ids.beta2, ids.v041), false, 'and never back');
  assert.equal(upgradeIsForward(deploy, ids.v040, ids.beta1), true, 'a descendant goes forward');
});

test('upgrade path: without a stable tag, the newest stable on the trunk or a release branch below the beta', () => {
  const { deploy, ids } = releases();
  // v0.4.2 is on neither branch: the newest one is picked by version, then refused, never silently skipped.
  assert.throws(() => resolveUpgrade(deploy, 'v0.5.0-beta.2'), /v0\.4\.2 is neither on master nor on a release\/X\.Y branch/);
  sh(deploy, 'tag', '-d', 'v0.4.2');
  assert.deepEqual(resolveUpgrade(deploy, 'v0.5.0-beta.2'), { stable: 'v0.4.1', baseline: ids.v041, candidate: ids.beta2, releaseBranch: true });
});

test('upgrade path: refuses bad tags, the same commit and a move back', () => {
  const { origin, deploy } = releases();
  assert.throws(() => resolveUpgrade(deploy, 'v0.5.0', 'v0.4.1'), /Expected a beta service tag/);
  assert.throws(() => resolveUpgrade(deploy, 'v0.5.0-beta.2', 'v0.4.1-beta.1'), /Expected a stable service tag/);
  assert.throws(() => resolveUpgrade(deploy, 'v0.5.0-beta.9', 'v0.4.1'), /No tag v0\.5\.0-beta\.9/);
  sh(deploy, 'tag', 'v0.5.0', 'v0.5.0-beta.2');
  assert.throws(() => resolveUpgrade(deploy, 'v0.5.0-beta.2', 'v0.5.0'), /same commit/);
  assert.throws(() => resolveUpgrade(origin, 'v0.5.0-beta.1', 'v0.6.0'), /would go back/);
});

test('the port check takes any HTTP answer and fails on a port that takes connections but never answers', async () => {
  const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}`)));
  const answering = http.createServer((_req, res) => res.writeHead(403).end());
  // Like a systemd socket whose service never takes it over (the outage after #8306): accepted, never answered.
  const silent = net.createServer(() => {});
  try {
    assert.equal(await waitForPort(await listen(answering), 5), 403);
    await assert.rejects(waitForPort(await listen(silent), 1), /Nothing answered on .* within 1 seconds/);
  } finally {
    answering.close();
    silent.close();
    for (const s of silent.connections ?? []) s.destroy();
  }
});
