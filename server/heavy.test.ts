// Heavy-job slots (heavy.ts + kit/bin/heavy-slot): which commands count as heavy, how the hook wraps them, and the
// slot script itself with real flocks (a second command waits, gives up after its time, gets the slot when it frees).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-heavy-'));
process.env.TASKDESK_HEAVY_DIR = path.join(dir, 'slots');
const { HEAVY_TIMEOUT_MS, heavyGitHook, heavyInput, hooksPathOf, heavyMarks, heavySlots, heavyText, heavyWaits, isHeavy, wrapHeavy } = await import('./heavy.ts');
const SCRIPT = path.join(import.meta.dirname, '..', 'kit', 'bin', 'heavy-slot');
const hasFlock = spawnSync('sh', ['-c', 'command -v flock']).status === 0;

test('heavy commands: type checks, linters, test runners, builds, browser tests', () => {
  for (const c of [
    'tsc --noEmit',
    'npx tsc -p web',
    'cd web && npx tsc --noEmit 2>&1 | tail -20',
    'node_modules/.bin/eslint .',
    'pnpm exec eslint src --fix',
    'vitest run',
    'pnpm vitest run src/a.test.ts',
    'npx jest',
    'npx playwright test e2e/login.spec.ts',
    'next build',
    'pnpm typecheck',
    'pnpm -s typecheck 2>&1 | tail',
    'npm run lint',
    'npm test',
    'yarn test',
    'pnpm --filter web build',
    'pnpm run test:unit',
    'pnpm typecheck:app',
    'pnpm run lint:fix',
    'bun run build',
    'git pull && pnpm build',
    'scripts/check.sh; pnpm lint',
    // A light command next to it on the same line does not hide it.
    'pnpm typecheck 2>&1 | grep -v node_modules',
    'npx tsc --noEmit | grep -v TS6133 | head',
    'pnpm build && du -h dist',
    'git diff --stat && pnpm typecheck',
    'cat package.json; pnpm build',
  ])
    assert.equal(isHeavy(c), true, c);
});

test('light commands stay as they are', () => {
  for (const c of [
    'ls',
    'git status',
    'git commit -m "fix tsc errors in the build"',
    'echo pnpm test',
    'grep -rn eslint package.json',
    'tsc --version',
    'npx eslint --help',
    'vitest --watch',
    'pnpm install',
    'pnpm dev',
    'npm run dev',
    'cat tsconfig.json',
    'node server/index.ts',
    'pnpm add -D eslint@9.1.0',
    "bash -c '. /opt/taskdesk/kit/bin/heavy-slot 2 300 x && tsc'",
    'npm run testing-docs',
  ])
    assert.equal(isHeavy(c), false, c);
});

test('slots: a quarter of the cores by default, the env sets or turns it off', () => {
  assert.equal(heavySlots({}, 8), 2);
  assert.equal(heavySlots({}, 2), 1);
  assert.equal(heavySlots({ TASKDESK_HEAVY_SLOTS: '3' }, 8), 3);
  assert.equal(heavySlots({ TASKDESK_HEAVY_SLOTS: '0' }, 8), 0);
  assert.equal(heavySlots({ TASKDESK_HEAVY_SLOTS: 'off' }, 8), 0);
  assert.equal(heavySlots({ TASKDESK_HEAVY_SLOTS: '99' }, 8), 32, 'as many as install-server.sh makes');
  assert.equal(heavySlots({}, 256), 32);
});

test('the hook wraps a heavy command, keeps the rest of the input and lifts the foreground time limit', () => {
  assert.equal(heavyInput({ command: 'git status' }, 2, '/s'), null);
  assert.equal(heavyInput({ command: 'tsc' }, 0, '/s'), null);
  const fg = heavyInput({ command: 'pnpm typecheck', description: 'Type check' }, 2, '/s')!;
  assert.match(String(fg.command), /^\. '\/s' 2 120 'pnpm typecheck' && \{ pnpm typecheck\n\}; __td_rc=\$\?; td_heavy_release/);
  assert.equal(fg.description, 'Type check');
  assert.equal(fg.timeout, HEAVY_TIMEOUT_MS);
  const bg = heavyInput({ command: 'pnpm test', run_in_background: true }, 2, '/s')!;
  assert.match(String(bg.command), / 2 1800 /);
  assert.equal(bg.timeout, undefined);
  assert.equal(heavyInput({ command: 'tsc', timeout: 900_000 }, 2, '/s')!.timeout, 900_000);
});

test('git commit / push count as heavy when their hook runs a heavy command (plain hooks and husky)', () => {
  const repo = fs.mkdtempSync(path.join(dir, 'repo-'));
  const git = (...a: string[]) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  // No hooks: light.
  assert.equal(heavyGitHook('git commit -m "run the tests"', repo), false);
  assert.equal(heavyGitHook('git push', repo), false);
  // husky: core.hooksPath .husky/_, whose hook hands over to .husky/<hook>.
  fs.mkdirSync(path.join(repo, '.husky', '_'), { recursive: true });
  for (const h of ['pre-commit', 'pre-push']) fs.writeFileSync(path.join(repo, '.husky', '_', h), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
  git('config', 'core.hooksPath', '.husky/_');
  fs.writeFileSync(path.join(repo, '.husky', 'pre-commit'), '# pnpm test would be slow\nnpx lint-staged\n');
  fs.writeFileSync(path.join(repo, '.husky', 'pre-push'), 'pnpm typecheck:app || exit 1\npnpm exec vitest run --changed "$base"\n');
  assert.equal(heavyGitHook('git commit -m "x"', repo), false, 'a commented-out test does not count');
  assert.equal(heavyGitHook('git push -u origin topic', repo), true);
  assert.equal(heavyGitHook('git add -A && git push', repo), true);
  assert.equal(heavyGitHook('timeout 5400 git push -u origin topic', repo), true);
  assert.equal(heavyGitHook('git push --no-verify', repo), false);
  assert.equal(heavyGitHook('git push', undefined), false);
  // The folder of the command's own `cd` and `git -C`.
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub);
  assert.equal(heavyGitHook(`cd ${repo} && git push`, os.tmpdir()), true);
  assert.equal(heavyGitHook(`git -C ${sub} push`, os.tmpdir()), true);
  assert.equal(heavyGitHook('git push', os.tmpdir()), false);
  // A plain .git/hooks pre-commit with a type check.
  git('config', '--unset', 'core.hooksPath');
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nnpx tsc --noEmit\n');
  assert.equal(heavyGitHook('git commit -am "fix"', repo), true);
  assert.equal(heavyGitHook('git commit -n -m "fix"', repo), false);
  assert.equal(heavyGitHook('git commit --no-verify -m "fix"', repo), false);
  // The hook wraps it like any heavy command.
  assert.match(String(heavyInput({ command: 'git commit -m "fix"' }, 2, '/s', repo)?.command), /^\. '\/s' 2 120 /);
  assert.equal(heavyInput({ command: 'git commit -m "fix"' }, 2, '/s'), null);
});

test('the hook is found without running git: links out, gitfile worktrees, hooksPath forms, config that runs commands', () => {
  const repo = fs.mkdtempSync(path.join(dir, 'safe-'));
  const git = (...a: string[]) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.email=a@example.com', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'init');
  // A hook that is a link to a file outside the repo is not read (it could be the service's own secret).
  const outside = path.join(fs.mkdtempSync(path.join(dir, 'outside-')), 'secret');
  fs.writeFileSync(outside, 'pnpm test\n');
  fs.symlinkSync(outside, path.join(repo, '.git', 'hooks', 'pre-push'));
  assert.equal(heavyGitHook('git push', repo), false, 'a hook linked outside the repo');
  // A link inside the repo is fine (scripts/pre-push shared by the team).
  fs.rmSync(path.join(repo, '.git', 'hooks', 'pre-push'));
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.writeFileSync(path.join(repo, 'scripts', 'pre-push'), 'pnpm test\n');
  fs.symlinkSync('../../scripts/pre-push', path.join(repo, '.git', 'hooks', 'pre-push'));
  assert.equal(heavyGitHook('git push', repo), true, 'a hook linked inside the repo');
  // A FIFO as the hook never blocks.
  fs.rmSync(path.join(repo, '.git', 'hooks', 'pre-push'));
  if (spawnSync('mkfifo', [path.join(repo, '.git', 'hooks', 'pre-push')]).status === 0) assert.equal(heavyGitHook('git push', repo), false);
  fs.rmSync(path.join(repo, '.git', 'hooks', 'pre-push'), { force: true });
  // Config that would make git run a command (core.fsmonitor): never run, the hook is read from the files.
  const ran = path.join(dir, 'fsmonitor-ran');
  git('config', 'core.fsmonitor', `touch ${ran}; false`);
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 'npx tsc --noEmit\n');
  assert.equal(heavyGitHook('git commit -m x', repo), true);
  assert.equal(fs.existsSync(ran), false, 'no git ran in the repo');
  // core.hooksPath: relative to the work tree, quoted, a hook folder linked out of the repo, `~`.
  fs.mkdirSync(path.join(repo, 'hooks dir'));
  fs.writeFileSync(path.join(repo, 'hooks dir', 'pre-push'), 'vitest run\n');
  git('config', 'core.hooksPath', 'hooks dir');
  assert.equal(heavyGitHook('git push', repo), true, 'a quoted relative hooksPath');
  assert.equal(heavyGitHook('git push', path.join(repo, 'scripts')), true, 'from a subfolder of the work tree');
  const outHooks = fs.mkdtempSync(path.join(dir, 'outhooks-'));
  fs.writeFileSync(path.join(outHooks, 'pre-push'), 'pnpm test\n');
  git('config', 'core.hooksPath', outHooks);
  assert.equal(heavyGitHook('git push', repo), false, 'a hooksPath outside the repo');
  git('config', 'core.hooksPath', '~/hooks');
  assert.equal(heavyGitHook('git push', repo), false, 'a hooksPath in some home');
  git('config', '--unset', 'core.hooksPath');
  // A linked worktree (a .git file): the hooks of the main repo, the husky script in the worktree.
  const wt = path.join(dir, `wt-${path.basename(repo)}`);
  git('worktree', 'add', '-q', '--detach', wt);
  assert.ok(fs.statSync(path.join(wt, '.git')).isFile());
  assert.equal(heavyGitHook('git commit -m x', wt), true, 'the main repo hook from a worktree');
  assert.equal(heavyGitHook('git push', wt), false);
  fs.mkdirSync(path.join(wt, '.husky', '_'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.husky', '_', 'pre-push'), '. "$(dirname "$0")/h"\n');
  fs.writeFileSync(path.join(wt, '.husky', 'pre-push'), 'pnpm run lint:fix\n');
  fs.writeFileSync(path.join(repo, '.git', 'config'), fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8') + '[core]\n\thooksPath = .husky/_ # husky\n');
  assert.equal(heavyGitHook('git push', wt), true, 'husky in a worktree');
  // A gitfile pointing at a git folder of someone else's would be refused by owner; one that is not a git folder reads as nothing.
  const fake = fs.mkdtempSync(path.join(dir, 'fake-'));
  fs.writeFileSync(path.join(fake, '.git'), `gitdir: ${outHooks}\n`);
  assert.equal(heavyGitHook('git push', fake), false);
  // A huge hook file is not read.
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#'.repeat(70_000) + '\ntsc\n');
  fs.writeFileSync(path.join(repo, '.git', 'config'), fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8').replace(/\[core\]\n\thooksPath.*\n$/, ''));
  assert.equal(heavyGitHook('git commit -m x', repo), false);
});

test('hooksPathOf reads core.hooksPath like git does', () => {
  assert.equal(hooksPathOf('[core]\n\tbare = false\n'), undefined);
  assert.equal(hooksPathOf('[core]\n\thooksPath = .husky/_\n'), '.husky/_');
  assert.equal(hooksPathOf('[Core]\n\tHooksPath=".husky/_" ; comment\n'), '.husky/_');
  assert.equal(hooksPathOf('[core]\n\thooksPath = a\n[remote "origin"]\n\thooksPath = b\n'), 'a');
  assert.equal(hooksPathOf('[core]\n\thooksPath = a\n[core]\n\thooksPath = b\n'), 'b');
  assert.equal(hooksPathOf('[core] hooksPath = c\n'), 'c');
  assert.equal(hooksPathOf('[core]\n\thooksPath = "/tmp/my #1/hooks" # trailing comment\n'), '/tmp/my #1/hooks');
  assert.equal(hooksPathOf('[core]\n\thooksPath = "/tmp/a ; b/hooks" ; trailing comment\n'), '/tmp/a ; b/hooks');
  assert.equal(hooksPathOf('[core]\n\thooksPath=.githooks#comment\n'), '.githooks');
  assert.equal(hooksPathOf('[core]\n\thooksPath=.githooks;comment\n'), '.githooks');
});

test('script suffixes count, watchers do not', () => {
  assert.equal(isHeavy('pnpm typecheck:app'), true);
  assert.equal(isHeavy('pnpm lint-staged'), false);
  assert.equal(isHeavy('pnpm test:watch'), false);
  assert.equal(isHeavy('pnpm build:watch'), false);
  assert.equal(isHeavy('pnpm testing'), false);
});

const sh = (cmd: string, env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; out: string; err: string; ms: number }>((resolve) => {
    const t = Date.now();
    const c = spawn('bash', ['--norc', '-c', cmd], { env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t }));
  });

test('a marker that links to a file outside the folder is not read; the real ones beside it are', () => {
  const real = fs.mkdtempSync(path.join(dir, 'marks-'));
  const slots = path.join(dir, 'marks-link'); // the folder itself may sit behind a link (/var/run, /tmp on a Mac)
  fs.symlinkSync(real, slots);
  const other = path.join(dir, 'other-file');
  fs.writeFileSync(other, 'cccccccc\t1700000000\tnot a marker\n');
  fs.symlinkSync(other, path.join(slots, 'wait.424243'));
  fs.writeFileSync(path.join(slots, 'wait.424244'), 'dddddddd\t1700000000\tslow build\n');
  assert.deepEqual(heavyMarks(slots, () => true), [{ kind: 'wait', pid: 424244, task: 'dddddddd', since: 1_700_000_000_000, label: 'slow build' }]);
});

test('slot script: one slot, the second command waits, gets it when the first ends, and keeps its exit code', { skip: !hasFlock }, async () => {
  const first = sh(wrapHeavy('sleep 1.5; echo first', 1, 10, SCRIPT), { TASKDESK_TASK: 'aaaaaaaa' });
  await new Promise((r) => setTimeout(r, 300));
  const marks = heavyMarks();
  assert.deepEqual(marks.map((m) => [m.kind, m.task]), [['run', 'aaaaaaaa']]);
  const second = sh(wrapHeavy('echo second; exit 3', 1, 10, SCRIPT), { TASKDESK_TASK: 'bbbbbbbb' });
  await new Promise((r) => setTimeout(r, 400));
  const waits = heavyWaits(heavyMarks(), 1);
  assert.equal(waits.get('bbbbbbbb')?.inUse, 1);
  assert.equal(heavyText(waits.get('bbbbbbbb')!), 'Waiting for a heavy-job slot (1 of 1 in use)');
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.out.trim(), 'first');
  assert.equal(b.out.trim(), 'second');
  assert.equal(b.code, 3);
  assert.match(b.err, /waits for one/);
  assert.match(b.err, /got a heavy-job slot/);
  assert.deepEqual(heavyMarks(), [], 'markers are gone afterwards');
});

test('slot script: gives up with 75 after its wait and never runs the command', { skip: !hasFlock }, async () => {
  const first = sh(wrapHeavy('sleep 3', 1, 10, SCRIPT));
  await new Promise((r) => setTimeout(r, 300));
  const r = await sh(wrapHeavy('echo ran', 1, 1, SCRIPT));
  assert.equal(r.code, 75);
  assert.equal(r.out, '');
  assert.match(r.err, /did not run/);
  await first;
});

test('slot script: two slots run two at once; a killed holder frees its slot', { skip: !hasFlock }, async () => {
  const a = sh(wrapHeavy('sleep 1', 2, 10, SCRIPT));
  const b = sh(wrapHeavy('sleep 1', 2, 10, SCRIPT));
  const [ra, rb] = await Promise.all([a, b]);
  assert.ok(ra.ms < 2500 && rb.ms < 2500, `both ran at once (${ra.ms}, ${rb.ms} ms)`);
  // Its children hold the slot too (a command it started in the background); Bash's own kill ends the whole group.
  const c = spawn('bash', ['--norc', '-c', wrapHeavy('sleep 30', 1, 10, SCRIPT)], { detached: true });
  await new Promise((r) => setTimeout(r, 300));
  process.kill(-c.pid!, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 100));
  const d = await sh(wrapHeavy('echo free', 1, 5, SCRIPT));
  assert.equal(d.out.trim(), 'free');
});

test('slot script: a background child does not keep a released slot (#1770)', { skip: !hasFlock }, async () => {
  const a = await sh(wrapHeavy('(sleep 30 >/dev/null 2>&1 & echo $!)', 1, 5, SCRIPT));
  const bg = Number(a.out.trim());
  assert.ok(Number.isInteger(bg) && bg > 1, a.err || a.out);
  try {
    assert.equal(a.code, 0, a.err);
    process.kill(bg, 0);
    assert.deepEqual(heavyMarks(), []);
    const b = await sh(wrapHeavy('echo next', 1, 0, SCRIPT));
    assert.equal(b.code, 0, b.err);
    assert.equal(b.out.trim(), 'next');
    assert.doesNotMatch(b.err, /waits for one/);
  } finally {
    try {
      process.kill(bg);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
  }
});

test('slot script: cd and variables of the command stay in the shell (Bash keeps its folder)', { skip: !hasFlock }, async () => {
  const r = await sh(`cd /; ${wrapHeavy('cd /tmp && X=1', 1, 5, SCRIPT)}; pwd; echo "x=$X"`);
  assert.equal(r.out.trim(), '/tmp\nx=1');
});

test('slot script without a usable folder runs the command at once', async () => {
  const r = await sh(wrapHeavy('echo ok', 1, 5, SCRIPT), { TASKDESK_HEAVY_DIR: '/proc/no-such/slots' });
  assert.equal(r.out.trim(), 'ok');
});

test('slot script follows no file another user planted: a symlinked slot is skipped, a symlinked marker is not written through', { skip: !hasFlock }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'td-heavy-link-'));
  const slots = path.join(d, 'slots');
  fs.mkdirSync(slots);
  const victim = path.join(d, 'victim');
  fs.writeFileSync(victim, 'keep me\n');
  fs.symlinkSync(victim, path.join(slots, 'slot.1'));
  // The shell plants a symlink at its own marker name first (the name another user would guess from the pid).
  const r = await sh(`ln -s ${victim} ${slots}/run.$$; ${wrapHeavy('echo ran', 2, 5, SCRIPT)}`, { TASKDESK_HEAVY_DIR: slots });
  assert.equal(r.out.trim(), 'ran', 'slot.2 was used');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me\n');
  assert.ok(fs.lstatSync(path.join(slots, 'slot.1')).isSymbolicLink());
});

test('slot script in a folder of another owner (like the server one, made by root): makes no slot files', { skip: !hasFlock || process.getuid?.() === 0 }, async () => {
  // / is not ours to write: nothing gets made, the command runs at once.
  const r = await sh(wrapHeavy('echo ok', 1, 5, SCRIPT), { TASKDESK_HEAVY_DIR: '/' });
  assert.equal(r.out.trim(), 'ok');
});

// Codex and the ACP agents (agy): no hook can change their command, so their shell reads kit/bin/heavy-env (BASH_ENV).
const ENVFILE = path.join(import.meta.dirname, '..', 'kit', 'bin', 'heavy-env');
const engineEnv = (task: string, slots = '1') => ({ BASH_ENV: ENVFILE, TASKDESK_HEAVY_SLOTS: slots, TASKDESK_TASK: task, TD_HEAVY_HELD: '' });

test('heavy-env (BASH_ENV): a heavy bash -c waits for a slot, keeps its exit code, light ones and nested shells run at once', { skip: !hasFlock }, async () => {
  const first = sh('vitest() { sleep 1.5; echo first; }; vitest run', engineEnv('cccccccc'));
  await until('the first holds the slot', () => heavyMarks().some((m) => m.kind === 'run' && m.task === 'cccccccc'), 3000);
  // A light command does not wait; a shell inside the heavy command (TD_HEAVY_HELD) does not take a second slot.
  const light = await sh('echo light', engineEnv('dddddddd'));
  assert.ok(light.ms < 1000, `light waited ${light.ms} ms`);
  const second = sh('tsc() { echo second; return 4; }; tsc --noEmit', engineEnv('eeeeeeee'));
  await until('the second waits', () => heavyWaits(heavyMarks(), 1).get('eeeeeeee')?.inUse === 1, 3000);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.out.trim(), 'first');
  assert.equal(b.out.trim(), 'second');
  assert.equal(b.code, 4);
  assert.match(b.err, /got a heavy-job slot/);
  const nested = await sh("vitest() { bash -c 'jest() { echo inner; }; jest'; }; vitest run", engineEnv('ffffffff'));
  assert.equal(nested.out.trim(), 'inner');
  assert.deepEqual(heavyMarks(), [], 'markers are gone afterwards');
});

test("heavy-env: Codex's shell snapshot and the wrapper around each command take no slot; slots 0 is off", { skip: !hasFlock }, async () => {
  const hold = sh('vitest() { sleep 1.5; }; vitest run', engineEnv('gggggggg'));
  await until('the slot is held', () => heavyMarks().some((m) => m.task === 'gggggggg'), 3000);
  for (const cmd of ['__CODEX_SNAPSHOT_OVERRIDE_0=x; : vitest run', '. "/home/x/.codex/shell_snapshots/a.tmp"; : tsc']) {
    const r = await sh(cmd, engineEnv('hhhhhhhh'));
    assert.ok(r.ms < 1000, `${cmd} waited ${r.ms} ms`);
  }
  const off = await sh(': vitest run', engineEnv('iiiiiiii', '0'));
  assert.ok(off.ms < 1000);
  await hold;
});

test('shared Codex: a Node script running bash -c takes the heavy-job slot', { skip: process.platform !== 'linux' || !hasFlock }, async () => {
  const { heavyEngineEnv } = await import('./heavy.ts');
  const cwd = fs.mkdtempSync(path.join(dir, 'codex-'));
  // Bash can exec the last command directly. Leave the inner shell's stdin at Node's default (a socket).
  const command = 'tsc() { test -f "$TASKDESK_HEAVY_DIR/run.$$"; }; tsc --noEmit';
  fs.writeFileSync(path.join(cwd, 'run.cjs'), `require('node:child_process').execFileSync('bash', ['-c', ${JSON.stringify(command)}]);`);
  const env = heavyEngineEnv('abababab', { sharedCodex: true });
  const r = spawnSync('bash', ['-c', 'node run.cjs'], {
    cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: cwd, ...env, BASH_ENV: ENVFILE, TASKDESK_HEAVY_SLOTS: '1', TASKDESK_HEAVY_DIR: process.env.TASKDESK_HEAVY_DIR },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(heavyMarks(), []);
});

test('heavyEngineEnv: BASH_ENV, the slots and the task on Linux, nothing when off', async () => {
  const { heavyEngineEnv } = await import('./heavy.ts');
  const old = process.env.TASKDESK_HEAVY_SLOTS;
  try {
    process.env.TASKDESK_HEAVY_SLOTS = '3';
    const env = heavyEngineEnv('t1');
    if (process.platform === 'linux') {
      assert.equal(env.TASKDESK_HEAVY_SLOTS, '3');
      assert.equal(env.TASKDESK_TASK, 't1');
      assert.match(env.BASH_ENV, /kit\/bin\/heavy-env$/);
      assert.equal(env.SHLVL, undefined);
    } else assert.deepEqual(env, {});
    process.env.TASKDESK_HEAVY_SLOTS = 'off';
    assert.deepEqual(heavyEngineEnv('t1'), {});
    assert.deepEqual(heavyEngineEnv('t1', { sharedCodex: true }), {});
  } finally {
    if (old === undefined) delete process.env.TASKDESK_HEAVY_SLOTS;
    else process.env.TASKDESK_HEAVY_SLOTS = old;
  }
});

test('the heavy-job label is cut at 80: a whole emoji, never half of one', () => {
  const wrapped = wrapHeavy(`${'a'.repeat(79)}📅tail`, 1, 10, SCRIPT);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(wrapped), 'no half of a surrogate pair');
});
