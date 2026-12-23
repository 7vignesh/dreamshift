// runas.ts against a fake sudo and a fake wrapper (no root, no systemd): argv, env, secrets on stdin, exit codes,
// stop through the wrapper on kill and abort, and that the result fits the Agent SDK's spawnClaudeCodeProcess.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ChildProcess, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { attachCommand, claudeSpawnerFor, freeUnit, runAs, runAsCommand, stopRunAs, tmpKeyForTask, tmpKeyOfUnit, unitForTask, withRefusal, wrapperHasAccounts, wrapperHasAgentKeys, wrapperHasCodexNoCopy, wrapperHasEngineRelay, wrapperHasRelay, wrapperHasHeavyEnv, wrapperHasTaskTmp, wrapperHasTz, wrapperRefusal } from './runas.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-runas-'));
const log = path.join(dir, 'log');
const person = { linuxUser: 'td-alice' };

before(() => {
  fs.mkdirSync(log);
  // sudo: records its own environment, then runs the command (sudo resets the env anyway; we check what we hand it).
  fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\nenv > '${log}/sudo.env'\n[ "$1" = -n ] || { echo "no -n" >&2; exit 1; }\nshift\nexec "$@"\n`, { mode: 0o755 });
  // The wrapper: start reads the secrets, records everything and runs a few test behaviours by argv[0]; stop kills.
  fs.writeFileSync(
    path.join(dir, 'taskdesk-as'),
    `#!/bin/bash
L='${log}'
cmd=$1; shift
if [ "$cmd" = stop ]; then
  echo "$*" >> "$L/stop"
  [ -f "$L/$1.pid" ] && kill -TERM "$(cat "$L/$1.pid")" 2>/dev/null
  exit 0
fi
[ "$cmd" = start ] || { echo "unknown command" >&2; exit 2; }
user=$1 mode=$2 unit=$3; shift 3
n=0
printf '%s\\n' "$user" "$mode" "$unit" > "$L/$unit.args"
while [ $# -gt 0 ] && [ "$1" != -- ]; do
  case "$1" in --secrets) n=$2; shift 2 ;; *) printf '%s\\n' "$1" "$2" >> "$L/$unit.args"; shift 2 ;; esac
done
shift
printf '%s\\n' "$@" > "$L/$unit.argv"
: > "$L/$unit.secrets"
for ((i = 0; i < n; i++)); do IFS= read -r line; echo "$line" >> "$L/$unit.secrets"; done
case "$1" in
  echo) shift; echo "$*"; echo "to stderr" >&2 ;;
  cat) exec cat ;;
  exit) exit "$2" ;;
  refuse) echo "taskdesk-as: $2" >&2; exit 2 ;;
  sleep) sleep 30 & echo $! > "$L/$unit.pid"; wait ;;
esac
`,
    { mode: 0o755 },
  );
  process.env.TASKDESK_RUNAS_SUDO = path.join(dir, 'sudo');
  process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'taskdesk-as');
  process.env.TASKDESK_SECRET_TEST_KEY = 'service-secret';
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function done(child: ChildProcess): Promise<{ code: number | null; out: string; err: string }> {
  let out = '';
  let err = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (err += d));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
}
const read = (f: string) => fs.readFileSync(path.join(log, f), 'utf8');
const waitFor = async (f: string) => {
  for (let i = 0; i < 100 && !fs.existsSync(path.join(log, f)); i++) await new Promise((r) => setTimeout(r, 30));
};

test('unitForTask: plain ids stay readable, odd or long ones get a hash and still match the wrapper rule', () => {
  assert.equal(unitForTask('a1b2c3d4'), 'td-task-a1b2c3d4');
  const odd = unitForTask('Foo_Bar/1');
  assert.match(odd, /^td-task-foo-bar-1-[0-9a-f]{10}$/);
  assert.notEqual(unitForTask('Foo_Bar/1'), unitForTask('foo-bar-1'));
  for (const id of ['x'.repeat(200), '___', 'ÄÖÜ', '-a-']) assert.match(unitForTask(id), /^td-[a-z0-9-]{1,60}$/);
});

test('runAs: argv, env, secrets on stdin (not argv, not sudo env), stdout/stderr and exit code pass through', async () => {
  const child = runAs(person, 'git', ['echo', 'hello', 'world'], {
    cwd: '/home/td-alice/Source',
    env: { ANTHROPIC_MODEL: 'opus', TASKDESK_SESSION: '1' },
    secrets: { GH_TOKEN: 'gh-secret', CLAUDE_CODE_OAUTH_TOKEN: 'claude-secret' },
    unit: 'td-task-t1',
  });
  assert.equal(child.unit, 'td-task-t1');
  const r = await done(child);
  assert.equal(r.code, 0);
  assert.equal(r.out, 'hello world\n');
  assert.equal(r.err, 'to stderr\n');
  assert.deepEqual(read('td-task-t1.args').trim().split('\n'), [
    'td-alice', 'git', 'td-task-t1', '--cwd', '/home/td-alice/Source', '--env', 'ANTHROPIC_MODEL=opus', '--env', 'TASKDESK_SESSION=1',
  ]);
  assert.equal(read('td-task-t1.argv'), 'echo\nhello\nworld\n');
  assert.equal(read('td-task-t1.secrets'), 'GH_TOKEN=gh-secret\nCLAUDE_CODE_OAUTH_TOKEN=claude-secret\n');
  const cmd = runAsCommand(person, 'git', ['x'], { cwd: '/', secrets: { GH_TOKEN: 'gh-secret' }, unit: 'td-x' });
  assert.ok(!cmd.args.join(' ').includes('gh-secret'));
  assert.deepEqual(cmd.args.slice(-4), ['--secrets', '1', '--', 'x']);
  const sudoEnv = read('sudo.env');
  assert.ok(!sudoEnv.includes('secret'), sudoEnv);
});

test('runAs: the rest of stdin reaches the command after the secrets; no --secrets without secrets', async () => {
  const child = runAs(person, 'claude', ['cat'], { cwd: '/tmp', secrets: { ANTHROPIC_API_KEY: 'k' }, unit: 'td-task-cat' });
  child.stdin!.end('line1\nline2\n');
  const r = await done(child);
  assert.equal(r.out, 'line1\nline2\n');
  assert.equal(read('td-task-cat.secrets'), 'ANTHROPIC_API_KEY=k\n');
  assert.ok(!runAsCommand(person, 'git', [], { cwd: '/' }).args.includes('--secrets'));
});

test('runAs: exit code of the command; generated unit names', async () => {
  const child = runAs(person, 'git', ['exit', '7'], { cwd: '/tmp' });
  assert.match(child.unit, /^td-run-[0-9a-f-]{12}$/);
  assert.equal((await done(child)).code, 7);
});

test('runAs: mode agy goes to the wrapper (the pinned Antigravity CLI there)', async () => {
  const child = runAs(person, 'agy', ['exit', '0'], { cwd: '/tmp', unit: 'td-task-agy1' });
  assert.equal((await done(child)).code, 0);
  assert.deepEqual(fs.readFileSync(path.join(log, 'td-task-agy1.args'), 'utf8').split('\n').slice(0, 3), ['td-alice', 'agy', 'td-task-agy1']);
});

test('runAs refuses bad input before anything runs', () => {
  const ok = { cwd: '/tmp' };
  assert.throws(() => runAs({ linuxUser: 'root' }, 'git', [], ok), /agent user/);
  assert.throws(() => runAs(person, 'shell' as never, [], ok), /mode/);
  assert.throws(() => runAs(person, 'git', [], { cwd: 'relative' }), /absolute/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, unit: 'Task 1' }), /unit/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } }), /secret/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, env: { TASKDESK_SECRET_X: 'x' } }), /secret/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, env: { LD_PRELOAD: 'x' } }), /not allowed/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, secrets: { AWS_SECRET: 'x' } }), /not allowed/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, secrets: { GH_TOKEN: 'a\nB=c' } }), /newline/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, secrets: { GH_TOKEN: '' } }), /empty/);
  assert.throws(() => runAs(person, 'git', [], { ...ok, sharedFrom: 'td-bob' }), /sharedFrom/);
  assert.throws(() => runAs(person, 'claude', [], { ...ok, sharedFrom: 'td-bob' }), /sharedFrom/);
  assert.throws(() => runAs(person, 'agy', [], { ...ok, sharedFrom: 'root' }), /sharedFrom/);
  const agyShared = runAsCommand(person, 'agy', ['acp'], { cwd: '/tmp', unit: 'td-x', sharedFrom: 'td-bob' });
  assert.deepEqual(agyShared.args.slice(-4), ['--shared-from', 'td-bob', '--', 'acp']);
  const codexShared = runAsCommand(person, 'codex', ['exec'], { cwd: '/tmp', unit: 'td-x', sharedFrom: 'td-bob' });
  assert.deepEqual(codexShared.args.slice(-4), ['--shared-from', 'td-bob', '--', 'exec']);
  const acpShared = runAsCommand(person, 'acp-grok-build', ['agent'], { cwd: '/tmp', unit: 'td-x', sharedFrom: 'td-bob' });
  assert.ok(acpShared.args.includes('--shared-from'));
  assert.equal(acpShared.args[acpShared.args.indexOf('--shared-from') + 1], 'td-bob');
});

test('stopRunAs calls the wrapper; kill() on a runAs process stops its unit', async () => {
  fs.rmSync(path.join(log, 'stop'), { force: true });
  await stopRunAs('td-task-x');
  await stopRunAs('td-task-y', 'KILL');
  await assert.rejects(stopRunAs('bad unit'), /bad unit/);
  const child = runAs(person, 'git', ['sleep'], { cwd: '/tmp', unit: 'td-task-sleep' });
  const exit = done(child);
  await waitFor('td-task-sleep.pid');
  child.kill('SIGKILL');
  await exit;
  for (let i = 0; i < 100 && !read('stop').includes('td-task-sleep'); i++) await new Promise((r) => setTimeout(r, 30));
  assert.equal(read('stop'), 'td-task-x\ntd-task-y --signal KILL\ntd-task-sleep --signal KILL\n');
});

test('claudeSpawnerFor: fits the SDK, only allowed env goes along, tokens move to stdin, abort stops the unit', async () => {
  fs.rmSync(path.join(log, 'stop'), { force: true });
  const stderr: string[] = [];
  const spawner = claudeSpawnerFor(person, { cwd: '/home/td-alice/w', unit: 'td-task-abc', secrets: { GH_TOKEN: 'gh' }, onStderr: (d) => stderr.push(d) });
  const sdk: Options['spawnClaudeCodeProcess'] = spawner;
  assert.ok(sdk);
  const ac = new AbortController();
  const child = spawner({
    command: '/usr/local/bin/claude',
    args: ['sleep'],
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', TASKDESK_SECRET_X: 'no', TASKDESK_DATA: '/srv', HOME: '/home/taskdesk', MAX_THINKING_TOKENS: '9', NOPE: undefined, TASKDESK_TASK_KEY: 'task-key' },
    signal: ac.signal,
  });
  const exit = done(child);
  await waitFor('td-task-abc.pid');
  assert.deepEqual(read('td-task-abc.args').trim().split('\n'), ['td-alice', 'claude', 'td-task-abc', '--cwd', '/home/td-alice/w', '--env', 'CLAUDE_CODE_ENTRYPOINT=sdk-ts']);
  // The task's own key (an "Asks you" secret needs it, secrets.ts) is a secret too: on stdin, under the name the wrapper knows.
  assert.equal(read('td-task-abc.secrets'), 'CLAUDE_CODE_OAUTH_TOKEN=tok\nTASKDESK_MCP_TOKEN=task-key\nGH_TOKEN=gh\n');
  assert.equal(read('td-task-abc.argv'), 'sleep\n');
  ac.abort();
  await exit;
  assert.equal(read('stop'), 'td-task-abc\n');
  const echo = claudeSpawnerFor(person, { cwd: '/tmp', unit: 'td-task-echo', secrets: {}, onStderr: (d) => stderr.push(d) });
  const e = echo({ command: 'claude', args: ['echo', 'hi'], env: {}, signal: new AbortController().signal });
  let out = '';
  e.stdout!.on('data', (d) => (out += d));
  await new Promise((r) => e.on('close', r));
  assert.equal(out, 'hi\n');
  assert.match(stderr.join(''), /to stderr\n$/);
  assert.ok(!read('td-task-echo.args').includes('--secrets'));
});

test('incognito: the box goes to the wrapper; a box only with the incognito modes; no GitHub token and no Dreamshift env in it', async () => {
  const cmd = runAsCommand(person, 'incognito', ['--version'], { cwd: '/home/user', unit: 'td-task-box1', box: 'task-box1' });
  assert.deepEqual(cmd.args.slice(2), ['start', 'td-alice', 'incognito', 'td-task-box1', '--cwd', '/home/user', '--box', 'task-box1', '--', '--version']);
  assert.throws(() => runAs(person, 'incognito', [], { cwd: '/home/user' }), /needs a box/);
  assert.throws(() => runAs(person, 'incognito-put', ['f'], { cwd: '/home/user' }), /needs a box/);
  assert.throws(() => runAs(person, 'claude', [], { cwd: '/tmp', box: 'task-box1' }), /only for the incognito/);
  assert.throws(() => runAs(person, 'incognito', [], { cwd: '/home/user', box: '../x' }), /bad box/);
  assert.throws(() => runAs(person, 'incognito', [], { cwd: '/home/user', box: 'Box' }), /bad box/);
  const spawner = claudeSpawnerFor(person, { cwd: '/home/user', unit: 'td-task-box2', secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'tok', GH_TOKEN: 'gh' }, box: 'task-box2' });
  const e = spawner({ command: 'claude', args: ['echo', 'hi'], env: { TASKDESK_SESSION: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', GH_TOKEN: 'gh2', TASKDESK_TASK_KEY: 'task-key' }, signal: new AbortController().signal });
  e.stdout!.resume();
  await new Promise((r) => e.on('close', r));
  assert.deepEqual(read('td-task-box2.args').trim().split('\n'), ['td-alice', 'incognito', 'td-task-box2', '--cwd', '/home/user', '--box', 'task-box2', '--env', 'CLAUDE_CODE_ENTRYPOINT=sdk-ts']);
  assert.equal(read('td-task-box2.secrets'), 'CLAUDE_CODE_OAUTH_TOKEN=tok\n');
});

test('incognito with another agent: --engine for the box, its own key as a secret, an account only for agy', () => {
  const agy = runAsCommand(person, 'incognito', ['acp'], { cwd: '/home/user', unit: 'td-task-box3', box: 'task-box3', engine: 'agy', account: 'antigravity-2', secrets: { GEMINI_API_KEY: 'g' } });
  assert.deepEqual(agy.args.slice(2), ['start', 'td-alice', 'incognito', 'td-task-box3', '--cwd', '/home/user', '--box', 'task-box3', '--engine', 'agy', '--secrets', '1', '--account', 'antigravity-2', '--', 'acp']);
  assert.equal(agy.stdinPrefix, 'GEMINI_API_KEY=g\n');
  const kiro = runAsCommand(person, 'incognito', ['acp'], { cwd: '/home/user', unit: 'td-task-box4', box: 'task-box4', engine: 'acp-kiro', secrets: { KIRO_API_KEY: 'k' } });
  assert.ok(kiro.args.includes('acp-kiro'));
  assert.ok(runAsCommand(person, 'incognito', [], { cwd: '/home/user', box: 'b', engine: 'codex', secrets: { CODEX_API_KEY: 'c' } }).args.includes('codex'));
  // Claude in the box takes no agent key; an unknown engine, an engine outside the box and another agent's account are refused.
  assert.throws(() => runAsCommand(person, 'incognito', [], { cwd: '/home/user', box: 'b', secrets: { GEMINI_API_KEY: 'g' } }), /secret key not allowed/);
  assert.throws(() => runAsCommand(person, 'incognito', [], { cwd: '/home/user', box: 'b', engine: 'acp-nope' as 'agy' }), /bad engine/);
  assert.throws(() => runAsCommand(person, 'agy', [], { cwd: '/home/td-alice', engine: 'agy' }), /bad engine/);
  assert.throws(() => runAsCommand(person, 'incognito', [], { cwd: '/home/user', box: 'b', engine: 'codex', account: 'codex-2' }), /bad account/);
  assert.equal(runAsCommand(person, 'incognito', [], { cwd: '/home/user', box: 'b', engine: 'claude' }).args.includes('--engine'), false);
});

test('a refusal of the wrapper (exit 2) keeps its reason, and the turn error names it', async () => {
  let err = '';
  const spawn = claudeSpawnerFor(person, { cwd: '/home/td-alice', unit: 'td-task-refused', secrets: {}, onStderr: (d) => (err += d) });
  const child = spawn({ command: 'claude', args: ['refuse', '--cwd does not exist: /home/td-alice/gone'], env: {}, signal: new AbortController().signal });
  const code = await new Promise<number | null>((r) => child.once('close', (c) => r(c)));
  assert.equal(code, 2);
  assert.equal(wrapperRefusal(err), '--cwd does not exist: /home/td-alice/gone');
  const error = withRefusal('Claude Code process exited with code 2', wrapperRefusal(err));
  assert.equal(error, "Claude Code process exited with code 2: the server's run-as wrapper refused to start it (--cwd does not exist: /home/td-alice/gone).");
  // Not a bare crash any more: Dreamshift does not try the same refusal again.
  const { crashRetryDelay } = await import('./runner.ts');
  assert.equal(crashRetryDelay('Claude Code process exited with code 2', 1, 2), 30);
  assert.equal(crashRetryDelay(error, 1, 2), null);
});

test('wrapperRefusal / withRefusal: only the line of the wrapper, only for exit code 2', () => {
  assert.equal(wrapperRefusal(''), null);
  assert.equal(wrapperRefusal('some Claude Code output\n'), null);
  assert.equal(wrapperRefusal('x\ntaskdesk-as: first\ntaskdesk-as: --env key not allowed: FOO\n'), '--env key not allowed: FOO');
  assert.equal(withRefusal('Claude Code process exited with code 1', 'x'), 'Claude Code process exited with code 1');
  assert.equal(withRefusal('Claude Code process exited with code 2', null), 'Claude Code process exited with code 2');
  assert.match(withRefusal('Claude Code process exited with code 2.', 'person not allowed: td-bob'), /refused to start it \(person not allowed: td-bob\)\.$/);
});

test('freeUnit: waits for the session before; one that keeps running is stopped, so the name is free for the next', async () => {
  const keep = setInterval(() => {}, 1000); // freeUnit's timers are unref'd: keep the test's event loop alive
  let stops = 0;
  const stop = async () => void stops++;
  assert.equal(await freeUnit(undefined, stop, 20), false, 'no session before: nothing to wait for');
  assert.equal(await freeUnit(Promise.resolve(), stop, 20), false, 'ended in time: no stop');
  assert.equal(stops, 0);
  // Claude Code keeps its session alive after its run ended (a background shell): the stop ends it.
  let end!: () => void;
  const before = new Promise<void>((r) => (end = r));
  const stopping = async () => {
    stops++;
    end();
  };
  assert.equal(await freeUnit(before, stopping, 20), true);
  assert.equal(stops, 1);
  // A stop that fails does not hang the next turn.
  assert.equal(await freeUnit(new Promise<void>(() => {}), () => Promise.reject(new Error('no')), 20), true);
  clearInterval(keep);
});

test('relay: --relay for the modes claude, codex and agy, right before argv; attach takes a unit and an offset; the wrapper check', () => {
  const cmd = runAsCommand(person, 'claude', ['-p'], { cwd: '/home/td-alice', unit: 'td-task-r1', secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' }, relay: true });
  assert.deepEqual(cmd.args.slice(-4), ['1', '--relay', '--', '-p']);
  assert.ok(!cmd.args.includes('tok'));
  assert.throws(() => runAsCommand(person, 'pty', [], { cwd: '/home/td-alice', relay: true }), /no relay for mode pty/);
  assert.deepEqual(runAsCommand(person, 'codex', ['exec'], { cwd: '/home/td-alice', unit: 'td-task-r1', relay: true }).args.slice(-3), ['--relay', '--', 'exec']);
  assert.deepEqual(runAsCommand(person, 'agy', ['acp'], { cwd: '/home/td-alice', unit: 'td-task-r1', relay: true }).args.slice(-3), ['--relay', '--', 'acp']);
  assert.deepEqual(attachCommand('td-task-r1', 1234).args.slice(-3), ['attach', 'td-task-r1', '1234']);
  assert.throws(() => attachCommand('../x', 0), /bad unit/);
  assert.throws(() => attachCommand('td-task-r1', -1), /bad offset/);
  assert.throws(() => attachCommand('td-task-r1', 1.5), /bad offset/);
  const w = path.join(dir, 'wrapper-relay');
  const r = path.join(dir, 'relay.mjs');
  fs.writeFileSync(w, 'case "$1" in\n    --relay)\n');
  assert.equal(wrapperHasRelay(w, r), false, 'no relay file');
  fs.writeFileSync(r, '');
  assert.equal(wrapperHasRelay(w, r), true);
  assert.equal(wrapperHasRelay(path.join(dir, 'taskdesk-as'), r), false, 'an older wrapper');
  assert.equal(wrapperHasEngineRelay(w, r), false, 'a wrapper with --relay only for claude');
  // The real wrapper of this checkout has it for Codex and agy.
  assert.equal(wrapperHasEngineRelay(path.join(import.meta.dirname, '..', 'deploy', 'taskdesk-as'), r), true);
});

test('agent keys: an agent mode (agy, acp-*) may get its own API key as a secret, no other mode, never a reserved name', () => {
  const key = (mode: Parameters<typeof runAsCommand>[1], k: string) => () => runAsCommand(person, mode, [], { cwd: '/', secrets: { [k]: 'v' }, unit: 'td-x' });
  assert.doesNotThrow(key('acp-kiro', 'KIRO_API_KEY'));
  assert.doesNotThrow(key('agy', 'GEMINI_API_KEY'));
  assert.equal(key('acp-kiro', 'KIRO_API_KEY')().stdinPrefix, 'KIRO_API_KEY=v\n');
  for (const k of ['KIRO_API_KEY', 'GEMINI_API_KEY']) assert.throws(key('claude', k), /not allowed/);
  for (const k of ['OPENROUTER_API_KEY', 'AWS_SESSION_TOKEN', 'TASKDESK_SECRET_X_KEY', 'LD_PRELOAD', 'PATH', 'NODE_AUTH_TOKEN']) assert.throws(key('acp-kiro', k), /not allowed/, k);
  assert.ok(!key('acp-kiro', 'KIRO_API_KEY')().args.join(' ').includes('=v'));
});

test('the wrapper\'s secret shim: the same rule as runas.ts, in bash (deploy/taskdesk-as SECRET_SHIM)', () => {
  const src = fs.readFileSync(new URL('../deploy/taskdesk-as', import.meta.url), 'utf8');
  const shim = /^SECRET_SHIM='([\s\S]*?)'$/m.exec(src)?.[1];
  assert.ok(shim, 'SECRET_SHIM not found');
  const shimRun = (agent: string | 0 | 1, line: string) =>
    spawnSync('/bin/bash', ['-c', shim, 'shim', '1', String(agent), '/bin/sh', '-c', 'echo "$KIRO_API_KEY$GH_TOKEN$OPENROUTER_API_KEY$GEMINI_CLI_AUTH_OVERRIDE"'], { input: `${line}\n`, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  assert.equal(shimRun(1, 'KIRO_API_KEY=k1').stdout, 'k1\n');
  assert.equal(shimRun(0, 'GH_TOKEN=g').stdout, 'g\n');
  assert.equal(shimRun(0, 'KIRO_API_KEY=k1').status, 2);
  assert.equal(shimRun(1, 'OPENROUTER_API_KEY=o').status, 2);
  assert.equal(shimRun(1, 'LD_PRELOAD=/x').status, 2);
  assert.equal(shimRun(1, 'KIRO_API_KEY=').status, 2);
  assert.equal(shimRun('acp-gemini', 'GEMINI_API_KEY=k').stdout, 'gemini-api-key\n');
  assert.equal(shimRun('agy', 'GEMINI_API_KEY=k').stdout, '\n');
});

test('codex-nocopy: a brokered start (--no-copy) in a shared Codex folder removes an old copy as the person; the copy path keeps it', () => {
  const file = fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url));
  assert.equal(wrapperHasCodexNoCopy(file), true);
  const old = path.join(os.tmpdir(), `td-old-wrapper-nocopy-${process.pid}`);
  fs.writeFileSync(old, "child=(/bin/sh -c '/bin/mkdir -p -m 0700 -- \"$CODEX_HOME\" && exec \"$@\"' codex-home)\n");
  assert.equal(wrapperHasCodexNoCopy(old), false, 'an older wrapper: the broker stays off');
  fs.rmSync(old);
  const cmd = runAsCommand({ linuxUser: 'td-bob' }, 'codex', ['app-server'], { cwd: '/home/td-bob', account: 'shared-td-alice', noCopy: true });
  assert.ok(cmd.args.includes('--no-copy'));
  assert.throws(() => runAsCommand({ linuxUser: 'td-bob' }, 'codex', ['app-server'], { cwd: '/home/td-bob', account: 'shared-td-alice', sharedFrom: 'td-alice', noCopy: true }), /noCopy/);
  assert.throws(() => runAsCommand({ linuxUser: 'td-bob' }, 'codex', ['app-server'], { cwd: '/home/td-bob', account: 'codex-2', noCopy: true }), /noCopy/);
  const text = fs.readFileSync(file, 'utf8');
  const branch = text.match(/\[ "\$no_copy" = 1 \] && \[ -n "\$account" \] && \[ "\$mode" = codex \] && \[\[ \$account == shared-\* \]\] && \[ -z "\$shared_from" \]; then\n\s*child=\(\/bin\/sh -c '([^']+)' codex-home/);
  assert.ok(branch, 'only a --no-copy start in a shared folder without --shared-from');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-nocopy-'));
  const codexHome = path.join(home, 'shared-td-alice');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
  fs.writeFileSync(path.join(codexHome, 'config.toml'), '');
  const r = spawnSync('/bin/sh', ['-c', branch[1], 'codex-home', '/bin/sh', '-c', 'echo ran'], { env: { CODEX_HOME: codexHome }, encoding: 'utf8' });
  assert.equal(r.stdout, 'ran\n');
  assert.equal(fs.existsSync(path.join(codexHome, 'auth.json')), false, 'the copy is gone before Codex starts');
  assert.equal(fs.existsSync(path.join(codexHome, 'config.toml')), true, 'nothing else goes');
  const fresh = path.join(home, 'shared-td-bob');
  // `/bin/sh -c :`, not /bin/true: macOS has only /usr/bin/true.
  assert.equal(spawnSync('/bin/sh', ['-c', branch[1], 'codex-home', '/bin/sh', '-c', ':'], { env: { CODEX_HOME: fresh } }).status, 0, 'a new folder is made, no copy to remove');
  assert.ok(fs.statSync(fresh).isDirectory());
  fs.rmSync(home, { recursive: true });
});

test('wrapperHasAgentKeys: the deployed wrapper has the agent-key shim; an older one does not', () => {
  assert.equal(wrapperHasAgentKeys(fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url))), true);
  const old = path.join(os.tmpdir(), `td-old-wrapper-${process.pid}`);
  fs.writeFileSync(old, "SECRET_SHIM='n=$1; shift; i=0'\n");
  assert.equal(wrapperHasAgentKeys(old), false);
  assert.equal(wrapperHasAgentKeys('/nonexistent/taskdesk-as'), false);
  fs.rmSync(old);
});

test('task /tmp (#1141): every unit of a task shares one key; other units get none', () => {
  assert.equal(tmpKeyForTask('a1b2c3d4'), 'task-a1b2c3d4');
  assert.equal(tmpKeyOfUnit(unitForTask('a1b2c3d4')), 'task-a1b2c3d4');
  assert.equal(tmpKeyOfUnit(`${unitForTask('a1b2c3d4')}-ctl`), 'task-a1b2c3d4', 'the rewind unit shares the task\'s /tmp');
  const odd = unitForTask('Foo_Bar/1');
  assert.equal(tmpKeyOfUnit(odd), tmpKeyForTask('Foo_Bar/1'));
  for (const u of ['td-term-1234abcd', 'td-run-0123456789ab', 'td-up-abc', 'td-sum-abc', 'td-task-', 'td-gh-x']) assert.equal(tmpKeyOfUnit(u), null, u);
  for (const id of ['x'.repeat(200), '___', 'ÄÖÜ', '-a-', 'a1b2c3d4']) assert.match(tmpKeyForTask(id), /^task-[a-z0-9-]{1,55}$/, id);
});

test('task /tmp: the wrapper\'s key rule (valid_tmp) is the same as runas.ts', () => {
  const src = fs.readFileSync(new URL('../deploy/taskdesk-as', import.meta.url), 'utf8');
  const fn = /^valid_tmp\(\) \{.*\}$/m.exec(src)?.[0];
  assert.ok(fn, 'valid_tmp not found');
  const ok = (k: string) => spawnSync('/bin/bash', ['-c', `${fn}\nvalid_tmp "$1"`, 'x', k]).status === 0;
  for (const k of ['task-a1b2c3d4', tmpKeyForTask('x'.repeat(200)), tmpKeyForTask('Foo_Bar/1')]) assert.equal(ok(k), true, k);
  for (const k of ['task-', 'tmp', '../task-a', 'task-A1', 'task-a/b', `task-${'a'.repeat(56)}`, 'box-a1b2c3d4']) assert.equal(ok(k), false, k);
  // The sandbox binds the task's folders over /tmp and /var/tmp, and falls back to PrivateTmp without a key.
  assert.match(src, /tmp_props=\(-p "BindPaths=\$td\/tmp:\/tmp" -p "BindPaths=\$td\/var-tmp:\/var\/tmp"\)/);
  assert.match(src, /tmp_props=\(-p PrivateTmp=yes\)/);
  assert.match(src, /"\$\{tmp_props\[@\]\}"/);
});

test('task /tmp: runAsCommand passes --tmp only to a wrapper that knows it, never for an incognito box', () => {
  const old = process.env.TASKDESK_RUNAS_WRAPPER;
  const w = path.join(dir, 'taskdesk-as-tmp');
  fs.writeFileSync(w, '#!/bin/bash\n    --tmp)\n', { mode: 0o755 });
  try {
    const tmpArg = (mode: Parameters<typeof runAsCommand>[1], opts: Parameters<typeof runAsCommand>[3]) => {
      const a = runAsCommand(person, mode, ['x'], opts).args;
      const i = a.indexOf('--tmp');
      assert.ok(i < 0 || i < a.indexOf('--'), '--tmp goes before --');
      return i < 0 ? null : a[i + 1];
    };
    // The fake wrapper of the other tests is an older one: no --tmp.
    assert.equal(tmpArg('claude', { cwd: '/', unit: unitForTask('a1b2c3d4') }), null);
    process.env.TASKDESK_RUNAS_WRAPPER = w;
    assert.equal(wrapperHasTaskTmp(), true);
    assert.equal(tmpArg('claude', { cwd: '/', unit: unitForTask('a1b2c3d4') }), 'task-a1b2c3d4');
    assert.equal(tmpArg('codex', { cwd: '/', unit: `${unitForTask('a1b2c3d4')}-ctl` }), 'task-a1b2c3d4');
    assert.equal(tmpArg('codex', { cwd: '/', unit: unitForTask('context-a1b2c3d4'), tmp: tmpKeyForTask('a1b2c3d4') }), 'task-a1b2c3d4');
    assert.equal(tmpArg('pty', { cwd: '/', unit: 'td-term-12345678', tmp: tmpKeyForTask('a1b2c3d4') }), 'task-a1b2c3d4');
    assert.equal(tmpArg('pty', { cwd: '/', unit: 'td-term-12345678' }), null);
    assert.equal(tmpArg('claude', { cwd: '/', unit: unitForTask('a1b2c3d4'), tmp: null }), null);
    assert.equal(tmpArg('incognito', { cwd: '/home/user', unit: unitForTask('a1b2c3d4'), box: 'task-a1b2c3d4' }), null);
    assert.throws(() => runAsCommand(person, 'pty', [], { cwd: '/', unit: 'td-x', tmp: '../etc' }), /bad tmp key/);
    // A new wrapper file (a deploy) is read again.
    fs.writeFileSync(w, '#!/bin/bash\n');
    fs.utimesSync(w, new Date(), new Date(Date.now() + 5000));
    assert.equal(wrapperHasTaskTmp(), false);
  } finally {
    process.env.TASKDESK_RUNAS_WRAPPER = old;
  }
  assert.equal(wrapperHasTaskTmp(fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url))), true, 'the wrapper of this checkout has it');
  assert.equal(wrapperHasTaskTmp('/nonexistent/taskdesk-as'), false);
});

test('accounts: another Codex or Antigravity sign-in goes to the wrapper as --account, only for codex, agy and pty', () => {
  const cmd = runAsCommand(person, 'codex', ['exec'], { cwd: '/', account: 'codex-2', unit: 'td-x' });
  assert.deepEqual(cmd.args.slice(-4), ['--account', 'codex-2', '--', 'exec']);
  const sharedHome = `shared-td-${'a'.repeat(31)}-codex-2`;
  assert.deepEqual(runAsCommand(person, 'codex', ['app-server'], { cwd: '/', account: sharedHome }).args.slice(-4), ['--account', sharedHome, '--', 'app-server']);
  assert.throws(() => runAsCommand(person, 'agy', [], { cwd: '/', account: sharedHome }), /bad account/);
  assert.ok(runAsCommand(person, 'agy', [], { cwd: '/', account: 'antigravity-2', unit: 'td-x' }).args.includes('--account'));
  assert.ok(runAsCommand(person, 'pty', [], { cwd: '/', account: 'codex-2', unit: 'td-x' }).args.includes('--account'));
  assert.throws(() => runAsCommand(person, 'claude', [], { cwd: '/', account: 'codex-2', unit: 'td-x' }), /bad account/);
  for (const bad of ['', 'Codex', '../x', 'a--b', '-a', 'a'.repeat(41), 'a b']) assert.throws(() => runAsCommand(person, 'codex', [], { cwd: '/', account: bad, unit: 'td-x' }), /bad account/, bad);
  assert.ok(!runAsCommand(person, 'codex', [], { cwd: '/', unit: 'td-x' }).args.includes('--account'));
  assert.equal(wrapperHasAccounts(fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url))), true);
  assert.equal(wrapperHasAccounts('/nonexistent/taskdesk-as'), false);
});

test("TZ (#2864): the wrapper's valid_tz takes zone names only, never a path or '..'", () => {
  const src = fs.readFileSync(new URL('../deploy/taskdesk-as', import.meta.url), 'utf8');
  const fn = /^valid_tz\(\) \{.*\}$/m.exec(src)?.[0];
  assert.ok(fn, 'valid_tz not found');
  const ok = (v: string) => spawnSync('/bin/bash', ['-c', `${fn}\nvalid_tz "$1"`, 'x', v]).status === 0;
  for (const v of ['America/Los_Angeles', 'Europe/Berlin', 'UTC', 'Etc/GMT+5', 'America/Argentina/Buenos_Aires']) assert.equal(ok(v), true, v);
  for (const v of ['', ':/etc/shadow', '/etc/shadow', '../../etc/shadow', 'Europe/../x', 'Europe/Berlin ', 'a//b', 'x'.repeat(65), '$(id)']) assert.equal(ok(v), false, v);
  assert.match(src, /TZ\) valid_tz "\$v" \|\| die/);
});

test('TZ (#2864): runAsCommand passes a zone name to a wrapper that knows it; bad values, boxes and older wrappers drop it', () => {
  const old = process.env.TASKDESK_RUNAS_WRAPPER;
  const w = path.join(dir, 'taskdesk-as-tz');
  fs.writeFileSync(w, '#!/bin/bash\nvalid_tz() { :; }\n', { mode: 0o755 });
  const tz = (mode: Parameters<typeof runAsCommand>[1], opts: Parameters<typeof runAsCommand>[3]) => {
    const a = runAsCommand(person, mode, ['x'], opts).args;
    return a.filter((x, j) => j > 0 && a[j - 1] === "--env" && x.startsWith("TZ=")).map((x) => x.slice(3))[0] ?? null;
  };
  try {
    // The fake wrapper of the other tests is an older one: TZ is dropped, not refused.
    assert.equal(tz('claude', { cwd: '/', env: { TZ: 'America/Los_Angeles' } }), null);
    process.env.TASKDESK_RUNAS_WRAPPER = w;
    assert.equal(wrapperHasTz(), true);
    for (const mode of ['claude', 'codex', 'agy'] as const) assert.equal(tz(mode, { cwd: '/', env: { TZ: 'America/Los_Angeles' } }), 'America/Los_Angeles', mode);
    for (const bad of [':/etc/shadow', '/etc/localtime', '../x', 'a b', 'x'.repeat(65)]) assert.equal(tz('claude', { cwd: '/', env: { TZ: bad } }), null, bad);
    assert.equal(tz('incognito', { cwd: '/home/user', box: 'task-a1b2c3d4', env: { TZ: 'America/Los_Angeles' } }), null);
  } finally {
    process.env.TASKDESK_RUNAS_WRAPPER = old;
  }
  assert.equal(wrapperHasTz(fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url))), true, 'the wrapper of this checkout has it');
});

test('BASH_ENV (heavy-job slots): only the kit\'s heavy-env, only to a wrapper that knows it, never into a box', () => {
  const old = process.env.TASKDESK_RUNAS_WRAPPER;
  const w = path.join(dir, 'taskdesk-as-heavy');
  fs.writeFileSync(w, '#!/bin/bash\n# /opt/taskdesk/kit/bin/heavy-env\n', { mode: 0o755 });
  const be = (mode: Parameters<typeof runAsCommand>[1], opts: Parameters<typeof runAsCommand>[3]) => {
    const a = runAsCommand(person, mode, ['x'], opts).args;
    return a.filter((x, j) => j > 0 && a[j - 1] === '--env' && x.startsWith('BASH_ENV=')).map((x) => x.slice(9))[0] ?? null;
  };
  const kit = '/opt/taskdesk/kit/bin/heavy-env';
  try {
    assert.equal(be('agy', { cwd: '/', env: { BASH_ENV: kit } }), null, 'an older wrapper: dropped');
    process.env.TASKDESK_RUNAS_WRAPPER = w;
    assert.equal(wrapperHasHeavyEnv(), true);
    for (const mode of ['agy', 'codex', 'acp-kiro'] as const) assert.equal(be(mode, { cwd: '/', env: { BASH_ENV: kit } }), kit, mode);
    assert.equal(be('agy', { cwd: '/', env: { BASH_ENV: '/tmp/evil' } }), null);
    assert.equal(be('incognito', { cwd: '/home/user', box: 'task-a1b2c3d4', env: { BASH_ENV: kit } }), null);
  } finally {
    process.env.TASKDESK_RUNAS_WRAPPER = old;
  }
  const src = fs.readFileSync(fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url)), 'utf8');
  assert.match(src, /BASH_ENV\) \[ "\$v" = \/opt\/taskdesk\/kit\/bin\/heavy-env \] \|\| die/);
});

test("the wrapper's agy home shim: links the person's settings and points pnpm at the real home's store", () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url)), 'utf8');
  const shim = /child=\(\/bin\/sh -c '(for f in [\s\S]*?exec "\$@")' agy-home/.exec(src)?.[1];
  assert.ok(shim, 'agy home shim not found');
  const base = fs.mkdtempSync(path.join(dir, 'agyhome-'));
  const real = path.join(base, 'real');
  const home = path.join(base, 'account');
  fs.mkdirSync(real);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(real, '.gitconfig'), '[user]\n');
  const r = spawnSync('/bin/sh', ['-c', shim, 'agy-home', '/usr/bin/env'], { env: { PATH: '/usr/bin:/bin', HOME: home, TASKDESK_REAL_HOME: real }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  // Without it pnpm's store path follows the account's HOME and `pnpm install` stops at its "Proceed?" prompt.
  assert.match(r.stdout, new RegExp(`^PNPM_HOME=${real.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.local/share/pnpm$`, 'm'));
  assert.equal(fs.readlinkSync(path.join(home, '.gitconfig')), path.join(real, '.gitconfig'));
});
