// The squash-on-base hook (hooks/squash-on-base.mjs): a soft or mixed reset onto a ref that moved past the branch's base
// is refused (the next commit would undo what landed there); squashes onto the branch's own base go through.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { check, segments } from '../hooks/squash-on-base.mjs'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'squash-on-base.mjs')

/** A repository like the incident's worktree: master moved on (B) after the branch began at A and made W. */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squash-on-base-'))
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'master')
  g('config', 'user.email', 'test@example.com')
  g('config', 'user.name', 'Test')
  g('config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n')
  g('add', '-A')
  g('commit', '-qm', 'A')
  const a = g('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(dir, 'b.txt'), 'landed on master\n')
  g('add', '-A')
  g('commit', '-qm', 'B')
  g('update-ref', 'refs/remotes/origin/master', 'HEAD')
  g('checkout', '-q', '-b', 'work', a)
  fs.writeFileSync(path.join(dir, 'w.txt'), 'wip\n')
  g('add', '-A')
  g('commit', '-qm', 'wip')
  g('update-ref', 'refs/remotes/origin/base', a)
  return { dir, a, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

const bash = (command, cwd) => ({ tool_name: 'Bash', tool_input: { command }, cwd })

test('splits commands at shell operators, not inside quotes', () => {
  assert.deepEqual(segments('cd /x && git reset -q --soft origin/master && git commit -qm "a; b && c"'), [
    ['cd', '/x'],
    ['git', 'reset', '-q', '--soft', 'origin/master'],
    ['git', 'commit', '-qm', 'a; b && c'],
  ])
})

test('refuses a squash onto a ref that moved past the branch base (the incident)', () => {
  const r = repo()
  try {
    for (const cmd of [
      `cd ${r.dir} && git add -A && git reset -q --soft origin/master && git commit -qm "Messenger: one place"`,
      'git reset --soft origin/master',
      'git reset origin/master', // mixed keeps the files too
      'git reset --mixed master',
      `git -C ${r.dir} reset --soft master`,
    ]) assert.match(check(bash(cmd, cmd.startsWith('cd') || cmd.includes('-C') ? os.tmpdir() : r.dir)), /not below HEAD/, cmd)
  } finally {
    r.cleanup()
  }
})

test('refuses a reset to a remote-tracking ref after a fetch in the same command', () => {
  const r = repo()
  try {
    assert.match(check(bash('git fetch -q origin && git reset --soft origin/base && git commit -qm x', r.dir)), /after a fetch/)
  } finally {
    r.cleanup()
  }
})

test('lets squashes onto the own base and other resets through', () => {
  const r = repo()
  try {
    for (const cmd of [
      'git reset --soft HEAD~1',
      'git reset -q --soft origin/base && git commit -qm x',
      `git reset --soft ${r.a}`,
      'git reset --soft "$(git merge-base HEAD origin/master)" && git commit -qm x',
      'git reset --soft $(git merge-base HEAD origin/master)',
      'git reset --hard origin/master',
      'git reset --keep master',
      'git reset origin/master -- a.txt',
      'git reset HEAD a.txt',
      'git reset',
      'git reset --soft no-such-ref',
      'git log --oneline -3',
      'echo "git reset --soft origin/master"',
    ]) assert.equal(check(bash(cmd, r.dir)), '', cmd)
    assert.equal(check({ tool_name: 'Read', tool_input: { file_path: '/x' } }), '')
  } finally {
    r.cleanup()
  }
})

test('the script exits 2 with the reason, 0 otherwise', () => {
  const r = repo()
  try {
    const run = command => spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify(bash(command, r.dir)), encoding: 'utf8' })
    const bad = run('git reset -q --soft origin/master')
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /squash-on-base.*merge-base HEAD origin\/master/s)
    assert.equal(run('git reset --soft HEAD~1').status, 0)
  } finally {
    r.cleanup()
  }
})
