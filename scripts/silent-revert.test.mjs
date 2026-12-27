// scripts/silent-revert.mjs: a pull request that quietly undoes a recent trunk commit fails, one that names it, rewrites
// the code or touches old code passes. Each case is a small repository made here.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { blameCounts, changedLines, findUndone, named, removedRanges } from './silent-revert.mjs';

const SCRIPT = fileURLToPath(new URL('./silent-revert.mjs', import.meta.url));
const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n') + '\n';

/** A trunk: A (base), then B (#8232: replaces 3 lines of a.txt with 12 new ones, adds b.txt) on master. */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-revert-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  const write = (f, s) => fs.writeFileSync(path.join(dir, f), s);
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  write('a.txt', `${lines('keep', 5)}old one\nold two\nold three\n${lines('tail', 5)}`);
  g('add', '-A');
  g('commit', '-qm', 'Base (#1)');
  const a = g('rev-parse', 'HEAD');
  write('a.txt', `${lines('keep', 5)}${lines('ports held by systemd', 12)}${lines('tail', 5)}`);
  write('b.txt', lines('socket unit', 8));
  g('add', '-A');
  g('commit', '-qm', 'Shared server: hold loopback ports (#8232)');
  const b = g('rev-parse', 'HEAD');
  return { dir, a, b, g, write, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** The incident: work began at A, then a soft reset onto the moved trunk B and one commit on top. */
function staleSquash(r, message = 'Messenger: one place (#8306)') {
  r.g('checkout', '-q', '-b', 'work', r.a);
  r.write('m.txt', 'messenger change\n');
  r.g('add', '-A');
  r.g('commit', '-qm', 'wip');
  r.g('reset', '-q', '--soft', r.b);
  r.g('commit', '-qm', message);
}

test('parses removed ranges, blame headers and changed lines', () => {
  const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,2 +3,0 @@\n-a\n-b\n@@ -9 +7,2 @@\n-c\n+d\n+\ndiff --git a/n b/n\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+e\n';
  assert.deepEqual([...removedRanges(diff)], [['x', [[3, 2], [9, 1]]]]);
  const sha = 'a'.repeat(40);
  assert.deepEqual([...blameCounts(`${sha} 1 1 2\nauthor x\n\tline\n${sha} 2 2\n\tline\n`)], [[sha, 2]]);
  const c = changedLines(diff);
  assert.deepEqual([...c.removed], [['a', 1], ['b', 1], ['c', 1]]);
  assert.deepEqual([...c.added], [['d', 1], ['e', 1]]);
});

test('a commit counts as named by its PR number or its hash', () => {
  const sha = '156637eba8f1d60c0fac03f3a5c6cca4b2729149';
  const subject = 'Shared server: hold loopback ports (#8232)';
  assert.ok(named('This brings back what #8232 did', sha, subject));
  assert.ok(named('undoes 156637eba on purpose', sha, subject));
  assert.ok(!named('see #82320 and #823', sha, subject));
  assert.ok(!named('nothing here', sha, subject));
});

test('a squash onto a trunk that moved on fails and names what it undoes', () => {
  const r = repo();
  try {
    staleSquash(r);
    const found = findUndone({ cwd: r.dir, base: r.b, head: 'HEAD' });
    assert.equal(found.length, 1);
    assert.equal(found[0].pr, '8232');
    assert.equal(found[0].removed, 20);
    assert.equal(found[0].back, 3);
    const run = spawnSync(process.execPath, [SCRIPT, '--base', r.b], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', PR_TEXT: '' } });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /undoes #8232/);
    assert.match(run.stdout, /merge-base HEAD origin\/master/);
  } finally {
    r.cleanup();
  }
});

test('naming the undone commit in the PR text or a commit message lets it through', () => {
  const r = repo();
  try {
    staleSquash(r, 'Undo the port change of #8232, it broke servers');
    assert.deepEqual(findUndone({ cwd: r.dir, base: r.b }), []);
    r.g('commit', '-q', '--amend', '-m', 'Messenger: one place');
    assert.deepEqual(findUndone({ cwd: r.dir, base: r.b, text: 'Revert of #8232 on purpose.' }), []);
    const run = spawnSync(process.execPath, [SCRIPT, '--base', r.b], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, PR_TEXT: 'Takes back #8232.' } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  } finally {
    r.cleanup();
  }
});

test('rewriting recent code (without bringing back what was there) is no undo', () => {
  const r = repo();
  try {
    r.write('a.txt', `${lines('keep', 5)}${lines('ports held by one helper', 12)}${lines('tail', 5)}`);
    r.g('commit', '-qam', 'One helper for the ports');
    assert.deepEqual(findUndone({ cwd: r.dir, base: r.b }), []);
  } finally {
    r.cleanup();
  }
});

test('deleting most of a recent commit that only added files counts as an undo', () => {
  const r = repo();
  try {
    r.write('c.txt', lines('new feature', 15));
    r.g('add', '-A');
    r.g('commit', '-qm', 'A new feature (#8300)');
    const base = r.g('rev-parse', 'HEAD');
    fs.rmSync(path.join(r.dir, 'c.txt'));
    r.g('commit', '-qam', 'Clean-up');
    assert.deepEqual(findUndone({ cwd: r.dir, base }).map((f) => f.pr), ['8300']);
  } finally {
    r.cleanup();
  }
});

test('small edits and old commits are left alone', () => {
  const r = repo();
  try {
    // A few lines of the recent commit: below the share and the minimum.
    r.write('a.txt', `${lines('keep', 5)}${lines('ports held by systemd', 9)}${lines('tail', 5)}`);
    r.g('commit', '-qam', 'Trim');
    assert.deepEqual(findUndone({ cwd: r.dir, base: r.b }), []);
    // The full undo, but #8232 landed long before the window.
    r.g('checkout', '-q', '-B', 'work2', r.b);
    staleSquash(r);
    assert.deepEqual(findUndone({ cwd: r.dir, base: r.b, now: Date.now() / 1000 + 30 * 86400 }), []);
  } finally {
    r.cleanup();
  }
});
