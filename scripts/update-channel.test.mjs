// The update channel (scripts/update-channel.sh) and update-mac.sh with it, against throwaway git repositories.
// update-mac.sh runs for real with stubs for uname, launchctl and the copy's install.sh, so nothing is installed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url))
const HELPER = path.join(SCRIPTS, 'update-channel.sh')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'td-channel-'))
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim()

/** Runs a bash snippet with the helper sourced. */
function sh(script, env = {}) {
  const r = spawnSync('bash', ['--norc', '-c', `set -euo pipefail; . "${HELPER}"; ${script}`], { env: { ...process.env, ...GIT_ENV, TASKDESK_UPDATE_CHANNEL: '', ...env }, encoding: 'utf8' })
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
}

/** A repository with commits a, b, c on master (each writes a stub install.sh that logs its commit). */
function repo() {
  const dir = tmp()
  git(dir, 'init', '-q', '-b', 'master')
  const ids = {}
  for (const name of ['a', 'b', 'c']) {
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'scripts/install.sh'), `#!/bin/bash\necho "installed ${name}" >> "$HOME/installed.log"\n`, { mode: 0o755 })
    fs.writeFileSync(path.join(dir, name), name)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', name)
    ids[name] = git(dir, 'rev-parse', 'HEAD')
  }
  return { dir, ids }
}

test('channel: environment, file, existing install, the repository default, else stable (trunk = edge)', () => {
  const d = tmp()
  const file = path.join(d, 'data/update-channel')
  const checkout = path.join(d, 'checkout')
  fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true })
  const ch = (existing, env) => sh(`td_update_channel "${file}" ${existing} "${checkout}"`, env)

  assert.equal(ch(0).out, 'stable')
  assert.equal(fs.readFileSync(file, 'utf8'), 'stable\n', 'the decision is kept')
  assert.equal(ch(1).out, 'stable', 'the file wins over an existing install')
  assert.equal(ch(0, { TASKDESK_UPDATE_CHANNEL: 'edge' }).out, 'edge', 'the environment wins over the file')
  assert.equal(ch(0, { TASKDESK_UPDATE_CHANNEL: 'trunk' }).out, 'edge', 'trunk is the old name of edge')
  assert.equal(ch(0, { TASKDESK_UPDATE_CHANNEL: 'beta' }).out, 'beta')
  assert.equal(fs.readFileSync(file, 'utf8'), 'stable\n', 'the environment does not overwrite the file')

  fs.rmSync(file)
  assert.equal(ch(0, { TASKDESK_UPDATE_CHANNEL: 'beta' }).out, 'beta', 'a new install started on beta')
  assert.equal(fs.readFileSync(file, 'utf8'), 'beta\n', 'keeps beta for the later runs without the variable')
  assert.equal(ch(1).out, 'beta')

  fs.rmSync(file)
  assert.equal(ch(1).out, 'edge', 'an install from before channels stays on the trunk: edge')
  assert.equal(fs.readFileSync(file, 'utf8'), 'edge\n')

  fs.writeFileSync(file, 'trunk\n')
  assert.equal(ch(0).out, 'edge', 'a channel file from before the rename still works')
  assert.equal(fs.readFileSync(file, 'utf8'), 'trunk\n', 'and is left as it is')
  fs.writeFileSync(file, 'beta\n')
  assert.equal(ch(1).out, 'beta')

  fs.rmSync(file)
  fs.writeFileSync(path.join(checkout, 'scripts/update-channel.default'), 'trunk\n')
  assert.equal(ch(0).out, 'edge', 'a local default file with trunk means edge')
  assert.equal(fs.readFileSync(file, 'utf8'), 'edge\n', 'the new word is written')
  fs.rmSync(file)
  fs.writeFileSync(path.join(checkout, 'scripts/update-channel.default'), 'edge\n')
  assert.equal(ch(0).out, 'edge')

  fs.writeFileSync(file, 'nightly\n')
  const bad = ch(0)
  assert.equal(bad.code, 2)
  assert.match(bad.err, /Unknown update channel "nightly".*stable, beta or edge/)
})

test('newest release: vX.Y.Z compared as numbers, no pre-releases', () => {
  const r = sh(`printf '%s\\n' v0.9.3 v0.10.0 v0.10.0-rc1 v1.0 vfoo v0.2.11 latest | td_newest_release`)
  assert.equal(r.out, 'v0.10.0')
  assert.equal(sh(`printf 'v1.0.0-rc1\\nfoo\\n' | td_newest_release`).out, '')
})

test('newest beta: vX.Y.Z-beta.N or vX.Y.Z, a release newer than its betas, numbers compared as numbers', () => {
  const newest = (...tags) => sh(`printf '%s\\n' ${tags.join(' ')} | td_newest_beta`).out
  assert.equal(newest('v0.2.0-beta.1', 'v0.2.0-beta.10', 'v0.2.0-beta.2', 'v0.1.9'), 'v0.2.0-beta.10')
  assert.equal(newest('v0.2.0-beta.3', 'v0.2.0', 'v0.2.0-beta.10'), 'v0.2.0', 'the release is newer than its betas')
  assert.equal(newest('v0.2.0', 'v0.3.0-beta.1'), 'v0.3.0-beta.1', 'a beta of the next version is newer')
  assert.equal(newest('v0.10.0-beta.1', 'v0.9.0'), 'v0.10.0-beta.1')
  assert.equal(newest('v0.3.0-rc1', 'v0.3.0-beta', 'v0.3.0-beta.01', 'v0.2.0'), 'v0.2.0', 'other pre-releases are left out')
  assert.equal(newest('foo', 'v1.0'), '')
})

test('target: edge (and trunk), the newest release, beta, never back, releases off the trunk refused', () => {
  const { dir, ids } = repo()
  const target = (ch, cur, trunk = ids.c) => sh(`g() { git -C "${dir}" "$@"; }; td_update_target g ${ch} "${cur}" ${trunk}`)

  assert.equal(target('edge', ids.a).out, `${ids.c} trunk`)
  assert.equal(target('trunk', ids.a).out, `${ids.c} trunk`)
  assert.equal(target('stable', ids.a).code, 4, 'no release yet')
  assert.equal(target('beta', ids.a).code, 4, 'no release or beta yet')

  git(dir, 'tag', 'v0.1.0', ids.a)
  git(dir, 'tag', 'v0.2.0', ids.b)
  git(dir, 'tag', 'v0.3.0-rc1', ids.c)
  assert.equal(target('stable', ids.a).out, `${ids.b} v0.2.0`)
  assert.equal(target('stable', '').out, `${ids.b} v0.2.0`, 'a fresh clone')
  assert.equal(target('stable', ids.c).out, `${ids.c} v0.2.0`, 'from edge to stable: stays on the newer running commit')
  assert.equal(target('beta', ids.a).out, `${ids.b} v0.2.0`, 'beta gets the release when no beta is newer')
  git(dir, 'tag', 'v0.3.0-beta.1', ids.c)
  assert.equal(target('beta', ids.a).out, `${ids.c} v0.3.0-beta.1`, 'beta: the newer beta')
  assert.equal(target('stable', ids.a).out, `${ids.b} v0.2.0`, 'stable never takes a beta')
  git(dir, 'tag', 'v0.2.1-beta.1', ids.a)
  assert.equal(target('beta', ids.c).out, `${ids.c} v0.3.0-beta.1`)
  git(dir, 'tag', 'v0.4.0-beta.1', ids.b)
  assert.equal(target('beta', ids.c).out, `${ids.c} v0.4.0-beta.1`, 'never back: a newer tag on an older commit keeps the running one')

  git(dir, 'checkout', '-q', '-b', 'side', ids.a)
  fs.writeFileSync(path.join(dir, 'side'), 'x')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'side')
  git(dir, 'tag', 'v9.0.0')
  const off = target('stable', ids.a)
  assert.equal(off.code, 5)
  assert.match(off.err, /v9\.0\.0 is not on the trunk/)

  // An install (bootstrap.sh) takes the trunk only when there is no release at all; a refused release stops it (#2955).
  const install = (ch, d = dir) => sh(`g() { git -C "${d}" "$@"; }; td_install_target g ${ch} "${ids.a}" ${ids.c}`)
  const stuck = install('stable')
  assert.equal(stuck.code, 5, 'a refused release stops the install')
  assert.doesNotMatch(stuck.out, new RegExp(ids.c), 'never the trunk')
  const fresh = repo()
  assert.equal(sh(`g() { git -C "${fresh.dir}" "$@"; }; td_install_target g stable "" ${fresh.ids.c}`).out, `${fresh.ids.c} trunk (no release yet)`)
})

/** Runs update-mac.sh against an origin repository, with stubs for the Mac-only commands. */
function updateMac(origin, home, env = {}) {
  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'launchctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const r = spawnSync('bash', [path.join(SCRIPTS, 'update-mac.sh'), ...(env.ARGS ? [env.ARGS] : [])], {
    env: { ...process.env, ...GIT_ENV, HOME: home, PATH: `${bin}:${process.env.PATH}`, UPDATE_FROM: origin, TASKDESK_APP_DIR: path.join(home, '.taskdesk/app'), TASKDESK_UPDATE_CHANNEL: '', ...env },
    encoding: 'utf8',
  })
  const log = path.join(home, 'installed.log')
  return { code: r.status, out: r.stdout + r.stderr, installed: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] }
}

test('update-mac.sh: a new install follows releases, never goes back, and an older install stays on trunk', () => {
  const { dir: origin, ids } = repo()
  git(origin, 'tag', 'v0.1.0', ids.b)
  const home = tmp()
  const app = path.join(home, '.taskdesk/app')

  let r = updateMac(origin, home)
  assert.equal(r.code, 0, r.out)
  assert.equal(git(app, 'rev-parse', 'HEAD'), ids.b, 'stable: the release, not the newer trunk')
  assert.equal(fs.readFileSync(path.join(home, '.taskdesk/update-channel'), 'utf8'), 'stable\n')
  assert.deepEqual(r.installed, ['installed b'])

  // A new trunk commit without a release changes nothing.
  fs.writeFileSync(path.join(origin, 'd'), 'd')
  git(origin, 'add', '-A')
  git(origin, 'commit', '-q', '-m', 'd')
  r = updateMac(origin, home, { ARGS: '--auto', FORCE: '0' })
  assert.equal(r.code, 0, r.out)
  assert.equal(git(app, 'rev-parse', 'HEAD'), ids.b)

  // Switched to edge: the newest commit. Back to stable: stays there until a newer release.
  r = updateMac(origin, home, { TASKDESK_UPDATE_CHANNEL: 'edge' })
  assert.equal(r.code, 0, r.out)
  const d = git(origin, 'rev-parse', 'HEAD')
  assert.equal(git(app, 'rev-parse', 'HEAD'), d)
  git(origin, 'tag', 'v0.2.0', ids.c)
  r = updateMac(origin, home)
  assert.equal(r.code, 0, r.out)
  assert.equal(git(app, 'rev-parse', 'HEAD'), d, 'never back to the older release')

  // An install from before channels (a copy, no channel file) stays on the trunk: edge.
  fs.rmSync(path.join(home, '.taskdesk/update-channel'))
  fs.writeFileSync(path.join(origin, 'e'), 'e')
  git(origin, 'add', '-A')
  git(origin, 'commit', '-q', '-m', 'e')
  r = updateMac(origin, home)
  assert.equal(r.code, 0, r.out)
  assert.equal(git(app, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'HEAD'))
  assert.equal(fs.readFileSync(path.join(home, '.taskdesk/update-channel'), 'utf8'), 'edge\n')
})

test('update-mac.sh: beta follows beta tags and releases, never back', () => {
  const { dir: origin, ids } = repo()
  git(origin, 'tag', 'v0.1.0', ids.a)
  git(origin, 'tag', 'v0.2.0-beta.1', ids.b)
  const home = tmp()
  const app = path.join(home, '.taskdesk/app')
  fs.mkdirSync(path.join(home, '.taskdesk'), { recursive: true })
  fs.writeFileSync(path.join(home, '.taskdesk/update-channel'), 'beta\n')
  let r = updateMac(origin, home)
  assert.equal(r.code, 0, r.out)
  assert.equal(git(app, 'rev-parse', 'HEAD'), ids.b, 'the beta, newer than the release')
  assert.match(r.out, /v0\.2\.0-beta\.1, channel beta/)
  git(origin, 'tag', 'v0.2.0', ids.c)
  r = updateMac(origin, home)
  assert.equal(r.code, 0, r.out)
  assert.equal(git(app, 'rev-parse', 'HEAD'), ids.c, 'the release reaches beta too')
  assert.equal(fs.readFileSync(path.join(home, '.taskdesk/update-channel'), 'utf8'), 'beta\n')
})

test('update-mac.sh: a clone with an update-channel.default follows the trunk', () => {
  const { dir: origin, ids } = repo()
  fs.writeFileSync(path.join(origin, 'scripts/update-channel.default'), 'trunk\n')
  git(origin, 'add', '-A')
  git(origin, 'commit', '-q', '-m', 'private')
  git(origin, 'tag', 'v0.1.0', ids.a)
  const home = tmp()
  const r = updateMac(origin, home)
  assert.equal(r.code, 0, r.out)
  assert.equal(git(path.join(home, '.taskdesk/app'), 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'HEAD'))
  assert.equal(fs.readFileSync(path.join(home, '.taskdesk/update-channel'), 'utf8'), 'edge\n')
})

test('update-mac.sh: a fresh public install before the first release takes the trunk', () => {
  const { dir: origin, ids } = repo()
  const home = tmp()
  const r = updateMac(origin, home)
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /No release \(vX\.Y\.Z tag\) yet: installing the trunk/)
  assert.equal(git(path.join(home, '.taskdesk/app'), 'rev-parse', 'HEAD'), ids.c)
})

test('update-mac.sh: one update at a time (a lock with the pid; a lock of a gone run is taken over)', async () => {
  const { dir: origin } = repo()
  const home = tmp()
  const lock = path.join(home, '.taskdesk/update.lock')
  fs.mkdirSync(lock, { recursive: true })
  // Another update holds the lock: the job's quiet run leaves it, a run by hand waits and then gives up.
  const other = spawn('sleep', ['60'])
  try {
    fs.writeFileSync(path.join(lock, 'pid'), `${other.pid}\n`)
    let r = updateMac(origin, home, { ARGS: '--auto', TASKDESK_UPDATE_CHANNEL: 'edge' })
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.installed, [])
    r = updateMac(origin, home, { TASKDESK_UPDATE_CHANNEL: 'edge', TASKDESK_UPDATE_LOCK_WAIT: '2' })
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /another update is running/)
    assert.deepEqual(r.installed, [])
    assert.equal(fs.readFileSync(path.join(lock, 'pid'), 'utf8').trim(), String(other.pid), 'the other run keeps its lock')
  } finally {
    // Reaped before the next run, else it would still count as running (a zombie answers kill -0).
    const gone = new Promise((resolve) => other.once('exit', resolve))
    other.kill()
    await gone
  }
  // Its run is gone: the next one takes the lock over, installs and leaves no lock behind.
  const r = updateMac(origin, home, { TASKDESK_UPDATE_CHANNEL: 'edge' })
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(r.installed, ['installed c'])
  assert.equal(fs.existsSync(lock), false)
})

test('hotfix release/X.Y: stable takes vX.Y.Z from release/X.Y, moves forward to next minor, edge never goes back', () => {
  const dir = tmp()
  git(dir, 'init', '-q', '-b', 'master')
  const commit = (name, version) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'taskdesk', version }) + '\n')
    fs.writeFileSync(path.join(dir, name), name)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', name)
    return git(dir, 'rev-parse', 'HEAD')
  }
  const v040 = commit('v040', '0.4.0')
  git(dir, 'tag', 'v0.4.0', v040)
  const master050 = commit('master050', '0.5.0')
  git(dir, 'tag', 'v0.5.0-beta.1', master050)

  // Branch release/0.4 off v0.4.0 and commit hotfix 0.4.1 (diverged from master).
  git(dir, 'checkout', '-q', '-b', 'release/0.4', v040)
  const hotfix041 = commit('hotfix041', '0.4.1')
  git(dir, 'tag', 'v0.4.1-beta.1', hotfix041)
  git(dir, 'tag', 'v0.4.1', hotfix041)

  const target = (ch, cur, trunk = master050) => sh(`g() { git -C "${dir}" "$@"; }; td_update_target g ${ch} "${cur}" ${trunk}`)
  const forward = (from, to) => sh(`g() { git -C "${dir}" "$@"; }; td_update_is_forward g "${from}" "${to}"`)

  // Stable on v0.4.0 moves forward to hotfix v0.4.1 on release/0.4.
  assert.equal(target('stable', v040).out, `${hotfix041} v0.4.1`)
  assert.equal(target('stable', '').out, `${hotfix041} v0.4.1`)
  // Beta already has v0.5.0-beta.1 on master (higher version than v0.4.1), so beta stays on master.
  assert.equal(target('beta', master050).out, `${master050} v0.5.0-beta.1`)
  // Edge (or master 0.5.0) switching to stable stays on master 0.5.0 instead of going back to 0.4.1.
  assert.equal(target('stable', master050).out, `${master050} v0.4.1`)
  assert.equal(forward(master050, hotfix041).code, 1)

  // When v0.5.0 ships on master, a stable install on v0.4.1 (release/0.4) moves forward to v0.5.0 across branches.
  git(dir, 'tag', 'v0.5.0', master050)
  assert.equal(target('stable', hotfix041).out, `${master050} v0.5.0`)
  assert.equal(forward(hotfix041, master050).code, 0)

  // A tag whose X.Y does not match its release branch is still refused.
  git(dir, 'tag', 'v0.6.0', hotfix041)
  const wrong = target('stable', v040)
  assert.equal(wrong.code, 5)
  assert.match(wrong.err, /v0\.6\.0 is not on the trunk or release\/0\.6/)
})

test('target: the running commit is the newest tag but its release branch is gone: up to date, not refused (#1906)', () => {
  const dir = tmp()
  git(dir, 'init', '-q', '-b', 'master')
  const commit = (name) => {
    fs.writeFileSync(path.join(dir, name), name)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', name)
    return git(dir, 'rev-parse', 'HEAD')
  }
  const v040 = commit('v040')
  git(dir, 'tag', 'v0.4.0', v040)
  const trunk = commit('trunk')
  git(dir, 'checkout', '-q', '-b', 'release/0.4', v040)
  const hotfix = commit('hotfix')
  git(dir, 'tag', 'v0.4.1', hotfix)
  git(dir, 'checkout', '-q', 'master')
  git(dir, 'branch', '-q', '-D', 'release/0.4')

  const target = (cur) => sh(`g() { git -C "${dir}" "$@"; }; td_update_target g stable "${cur}" ${trunk}`)
  assert.equal(target(hotfix).out, `${hotfix} v0.4.1`, 'already on v0.4.1: stays, exit 0')
  const other = target(v040)
  assert.equal(other.code, 5, 'an install on v0.4.0 still never takes a tag off the trunk and off release/0.4')
  assert.match(other.err, /v0\.4\.1 is not on the trunk or release\/0\.4/)
})

test('update-mac.sh: a change to a module the service loads from web/ counts as a service change', () => {
  const { dir: origin } = repo()
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(origin, name)), { recursive: true })
    fs.writeFileSync(path.join(origin, name), text)
  }
  const commit = () => {
    git(origin, 'add', '-A')
    git(origin, 'commit', '-q', '-m', 'x')
  }
  write('server/index.ts', "import {\n  parseWhen,\n} from '../web/when.ts';\n")
  write('web/when.ts', 'export const parseWhen = 1;\n')
  write('web/App.tsx', 'a\n')
  write('scripts/service-files.mjs', fs.readFileSync(path.join(SCRIPTS, 'service-files.mjs'), 'utf8'))
  commit()
  const home = tmp()
  const app = path.join(home, '.taskdesk/app')
  const env = { TASKDESK_UPDATE_CHANNEL: 'edge' }
  assert.equal(updateMac(origin, home, env).code, 0)
  // This copy serves, and a chat's agent works: an update that restarts it waits.
  const plist = path.join(home, 'Library/LaunchAgents/dev.taskdesk.service.plist')
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  fs.writeFileSync(plist, `<string>${app}/server/index.ts</string>\n`)
  // update-mac.sh puts ~/.local/bin first on the PATH.
  const local = path.join(home, '.local/bin')
  fs.mkdirSync(local, { recursive: true })
  fs.writeFileSync(path.join(local, 'launchctl'), '#!/bin/sh\n[ "$1" = list ] && printf "42\\t0\\tdev.taskdesk.service\\n"\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(path.join(home, '.taskdesk/tasks.json'), JSON.stringify([{ id: 'a', status: 'working' }]))

  write('web/when.ts', 'export const parseWhen = 2;\n')
  commit()
  const r = updateMac(origin, home, { ...env, ARGS: '--auto' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /waits: it restarts the service/)
})

test('td_service_same: a web/ file the service imports counts as server code, a UI-only file does not, a failing list restarts', () => {
  const dir = tmp()
  git(dir, 'init', '-q', '-b', 'master')
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const commit = () => {
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'x')
    return git(dir, 'rev-parse', 'HEAD')
  }
  write('server/index.ts', "import type { T } from '../web/types.ts';\nimport { parseWhen } from '../web/when.ts';\n")
  write('web/when.ts', "import { x } from './util.ts';\nexport const parseWhen = 1;\n")
  write('web/util.ts', 'export const x = 1;\n')
  write('web/types.ts', 'export type T = 1;\n')
  write('web/App.tsx', 'a\n')
  const old = commit() // a checkout from before service-files.mjs
  fs.mkdirSync(path.join(dir, 'scripts'))
  fs.copyFileSync(path.join(SCRIPTS, 'service-files.mjs'), path.join(dir, 'scripts/service-files.mjs'))
  const base = commit()
  write('web/when.ts', "import { x } from './util.ts';\nexport const parseWhen = 2;\n")
  const when = commit()
  write('web/util.ts', 'export const x = 2;\n')
  const deep = commit()
  write('web/App.tsx', 'b\n')
  write('web/types.ts', 'export type T = 2;\n')
  const ui = commit()

  const same = (from, to, env) => sh(`g() { git -C "${dir}" "$@"; }; td_service_same g "${dir}" ${from} ${to} server package.json`, env).code
  assert.equal(sh(`td_service_files "${dir}"; printf '%s\\n' "\${TD_SERVICE_FILES[@]}"`).out, 'web/util.ts\nweb/when.ts', 'no web/App.tsx, no type-only import')
  assert.notEqual(same(base, when), 0, 'web/when.ts changed: restart')
  assert.notEqual(same(when, deep), 0, 'a file web/when.ts imports changed: restart')
  assert.equal(same(deep, ui), 0, 'a UI-only change (and a type-only import): no restart')
  assert.notEqual(same(deep, ui, { NODE: '/bin/false' }), 0, 'node fails: restart')
  git(dir, 'checkout', '-q', old)
  assert.notEqual(same(old, old), 0, 'a checkout without service-files.mjs (the first update to it): restart')
})

test('update-mac.sh: an update whose install stopped halfway is installed again', () => {
  const { dir: origin } = repo()
  git(origin, 'tag', 'v0.1.0')
  const home = tmp()
  assert.equal(updateMac(origin, home).code, 0)
  const plist = path.join(home, 'Library/LaunchAgents/dev.taskdesk.service.plist')
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  fs.writeFileSync(plist, `<string>${home}/.taskdesk/app/server/index.ts</string>\n`)

  // The next release; its install stops while ~/offline is there.
  fs.writeFileSync(path.join(origin, 'scripts/install.sh'), '#!/bin/bash\n[ ! -e "$HOME/offline" ] || exit 1\necho "installed d" >> "$HOME/installed.log"\n', { mode: 0o755 })
  git(origin, 'commit', '-q', '-a', '-m', 'd')
  git(origin, 'tag', 'v0.2.0')
  fs.writeFileSync(path.join(home, 'offline'), '')
  assert.equal(updateMac(origin, home).code, 1)

  fs.rmSync(path.join(home, 'offline'))
  // The job waits an hour after the last try; a run by hand installs at once.
  const unfinished = path.join(home, '.taskdesk/update-unfinished')
  assert.equal(updateMac(origin, home, { ARGS: '--auto' }).installed.length, 1, 'the job: not again within the hour')
  const hourAgo = new Date(Date.now() - 61 * 60_000)
  fs.utimesSync(unfinished, hourAgo, hourAgo)
  const r = updateMac(origin, home, { ARGS: '--auto' })
  assert.deepEqual(r.installed, ['installed c', 'installed d'], r.out)
  assert.equal(fs.existsSync(unfinished), false, 'done: the marker is gone')
})

test('td_update_retry_due: by hand at once, else an hour after the last try; a missing marker is due', () => {
  const marker = path.join(tmp(), 'failed-at')
  const due = (byHand) => sh(`td_update_retry_due "${marker}" ${byHand}`).code === 0
  assert.equal(due(0), true, 'no marker: the time of the last try is unknown')
  fs.writeFileSync(marker, '')
  assert.equal(due(0), false, 'tried just now')
  assert.equal(due(1), true, 'by hand')
  const hourAgo = new Date(Date.now() - 61 * 60_000)
  fs.utimesSync(marker, hourAgo, hourAgo)
  assert.equal(due(0), true, 'tried over an hour ago')
})
