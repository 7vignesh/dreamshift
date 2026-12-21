// cleanEnv: what agent sessions, terminals and their commands inherit from the service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bothNames, cleanEnv, serviceNodeDir } from './env.ts';
import { mirrorEnv } from '../kit/lib/envalias.cjs';
import { isServer } from './mode.ts';

test('sessions and terminals never get the service sockets', () => {
  const saved = { ...process.env };
  try {
    process.env.TASKDESK_SOCKET = '/tmp/td-env-test/http.sock';
    process.env.TASKDESK_ADMIN_SOCKET = '/tmp/td-env-test/admin.sock';
    process.env.TASKDESK_SECRET_X = 'secret';
    process.env.TASKDESK_SOCKETS = '1';
    process.env.TASKDESK_DATA_HINT = 'kept';
    const env = cleanEnv({ TERM: 'xterm' });
    assert.equal(env.TASKDESK_SOCKET, undefined);
    assert.equal(env.TASKDESK_ADMIN_SOCKET, undefined);
    assert.equal(env.TASKDESK_SECRET_X, undefined);
    // Only the exact names go; other TASKDESK_ variables stay as before.
    assert.equal(env.TASKDESK_SOCKETS, '1');
    assert.equal(env.TASKDESK_DATA_HINT, 'kept');
    assert.equal(env.TERM, 'xterm');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('sessions and terminals get every TASKDESK_ variable under its new name DREAMSHIFT_ too, the sockets and secrets under neither', () => {
  const saved = { ...process.env };
  try {
    process.env.TASKDESK_SOCKET = '/tmp/td-env-test/http.sock';
    process.env.DREAMSHIFT_ADMIN_SOCKET = '/tmp/td-env-test/admin.sock';
    process.env.DREAMSHIFT_SECRET_X = 'secret';
    process.env.TASKDESK_ENVTEST_DATA = '/srv/data';
    mirrorEnv(); // as server/envalias.ts does at the start
    const env = cleanEnv({ TASKDESK_ENVTEST_TASK: 't1' });
    for (const k of ['SOCKET', 'ADMIN_SOCKET', 'SECRET_X']) {
      assert.equal(env[`TASKDESK_${k}`], undefined, k);
      assert.equal(env[`DREAMSHIFT_${k}`], undefined, k);
    }
    assert.equal(env.DREAMSHIFT_ENVTEST_DATA, '/srv/data');
    assert.equal(env.TASKDESK_ENVTEST_DATA, '/srv/data');
    assert.equal(env.DREAMSHIFT_ENVTEST_TASK, 't1');
    assert.doesNotMatch(env._DREAMSHIFT_ENV_MIRROR ?? '', /(?:^|,)(?:ADMIN_)?SOCKET:|(?:^|,)SECRET_/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("sessions and terminals never get the service's NODE_ENV or npm_* variables, unless the caller sets them (#6209)", () => {
  const saved = { ...process.env };
  try {
    // A server's systemd unit sets NODE_ENV=production; a start through pnpm or npm adds npm_* variables.
    process.env.NODE_ENV = 'production';
    process.env.npm_config_prefix = '/opt/td-env-test/prefix';
    process.env.NPM_LIFECYCLE_EVENT = 'start';
    process.env.npm_package_version = '0.0.0-envtest';
    // Anchored at the start and NODE_ENV by its exact name: look-alikes stay.
    process.env.NODE_ENV_ENVTEST = 'kept';
    process.env.ENVTEST_npm_config = 'kept';
    const before = { ...process.env };
    const env = cleanEnv();
    assert.equal(env.NODE_ENV, undefined);
    assert.equal(env.npm_config_prefix, undefined);
    assert.equal(env.NPM_LIFECYCLE_EVENT, undefined);
    assert.equal(env.npm_package_version, undefined);
    assert.equal(env.NODE_ENV_ENVTEST, 'kept');
    assert.equal(env.ENVTEST_npm_config, 'kept');
    // A session's own value still gets through.
    const own = cleanEnv({ NODE_ENV: 'development', npm_config_prefix: '/home/td-alice/.npm-global' });
    assert.equal(own.NODE_ENV, 'development');
    assert.equal(own.npm_config_prefix, '/home/td-alice/.npm-global');
    assert.equal(own.NPM_LIFECYCLE_EVENT, undefined);
    // The service keeps its own environment.
    assert.deepEqual({ ...process.env }, before);
    assert.equal(process.env.NODE_ENV, 'production');
    assert.equal(process.env.npm_config_prefix, '/opt/td-env-test/prefix');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('bothNames: a variable the caller sets wins under both names, also over an inherited new name', () => {
  const env = bothNames({ TASKDESK_TASK: 'old', DREAMSHIFT_TASK: 'old', DREAMSHIFT_X: 'x' }, { TASKDESK_TASK: 'new' });
  assert.equal(env.TASKDESK_TASK, 'new');
  assert.equal(env.DREAMSHIFT_TASK, 'new');
  assert.equal(env.TASKDESK_X, 'x');
  const back = bothNames({ TASKDESK_PORT: '1' }, { DREAMSHIFT_PORT: '2' });
  assert.deepEqual([back.TASKDESK_PORT, back.DREAMSHIFT_PORT], ['2', '2']);
});

test("a Mac without Apple's Command Line Tools: the git wrappers' folder stays before /usr/bin for sessions and terminals", { skip: process.platform === 'win32' ? "the Mac's own PATH" : isServer() && 'a Mac only path (a server puts /usr/bin first)' }, () => {
  const saved = process.env.PATH;
  try {
    const shims = '/Users/x/.taskdesk/bin-shims';
    // As server/cltshim.ts leaves it at the service's start (the desktop app's PATH, kit/lib/cltshim.mjs pathWithShims).
    process.env.PATH = `/app/runtime/bin:/Users/x/.local/bin:/opt/homebrew/bin:/usr/local/bin:${shims}:/usr/bin:/bin`;
    const parts = cleanEnv().PATH.split(':');
    assert.ok(parts.includes(shims));
    assert.ok(parts.indexOf(shims) < parts.indexOf('/usr/bin'));
    // A git of the person's own (Homebrew) is still found first.
    assert.ok(parts.indexOf('/opt/homebrew/bin') < parts.indexOf(shims));
  } finally {
    process.env.PATH = saved;
  }
});

test("Windows: the machine's own PATH, one entry under the name the code reads, Dreamshift's tools first", { skip: process.platform !== 'win32' ? 'Windows hands out `Path`' : false }, () => {
  const savedPath = process.env.PATH;
  const savedTools = process.env.TASKDESK_TOOLS;
  try {
    process.env.Path = 'C:\\Windows\\system32;C:\\node';
    process.env.TASKDESK_TOOLS = 'C:\\td\\bin';
    const env = cleanEnv();
    // One name for it: a second one in the block would never be read (and the POSIX folders a Mac or a server puts
    // on a session's PATH do not exist here).
    assert.equal(env.Path, undefined);
    assert.deepEqual(env.PATH.split(';'), ['C:\\td\\bin', 'C:\\Windows\\system32', 'C:\\node']);
  } finally {
    if (savedPath === undefined) delete process.env.Path;
    else process.env.Path = savedPath;
    if (savedTools === undefined) delete process.env.TASKDESK_TOOLS;
    else process.env.TASKDESK_TOOLS = savedTools;
  }
});

test("the service's Node folder goes on a server's PATH only when it is not a system folder (#3429)", () => {
  // install-server.sh: the service runs /usr/bin/node, so the PATH stays as it was.
  for (const node of ['/usr/bin/node', '/usr/local/bin/node', '/bin/node']) assert.deepEqual(serviceNodeDir(node), []);
  // Any other Node (a version manager, an official build in /opt): its folder, so `env node` finds it.
  assert.deepEqual(serviceNodeDir('/opt/node-v22/bin/node'), ['/opt/node-v22/bin']);
  assert.deepEqual(serviceNodeDir('/home/td/.nvm/versions/node/v22.18.0/bin/node'), ['/home/td/.nvm/versions/node/v22.18.0/bin']);
});
