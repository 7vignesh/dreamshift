// Moves an install from the layout before Taskdesk's command line had its name (config folder, key services, env
// names, links, launchd jobs) to today's. Runs at every start of `taskdesk` (cheap: one stat when there is nothing
// to move) and as `taskdesk _migrate` from install.sh / person-gateway.sh. This is the only place that still knows
// the old name; delete this file once every install has moved.
// It also leaves the old names working for people's own scripts (`ensureCompat`): ~/.config/claude-kit is a link to
// ~/.config/taskdesk and ~/.local/bin/claude-kit a small shim that runs `taskdesk`, until COMPAT_UNTIL; after that
// date the next start removes both (only when they are still ours).
import fs from 'node:fs'
import path from 'node:path'
import { BIN, CACHE_DIR, CONFIG_DIR, HOME, KIT, tryRun, writeFileAtomic } from './util.mjs'

const OLD = 'claude-kit'
const OLD_ENV = 'CLAUDE_KIT_'
const NEW_ENV = 'TASKDESK_KIT_'
/** Keychain / key-store services: old → new. */
export const SERVICES = {
  [OLD]: 'taskdesk',
  [`${OLD}-accounts`]: 'taskdesk-accounts',
  [`${OLD}-app`]: 'taskdesk-app',
  [`${OLD}-chrome`]: 'taskdesk-chrome',
  [`${OLD}-backup`]: 'taskdesk-login-backup',
  [`${OLD}-test`]: 'taskdesk-test',
}
const OLD_DIR = path.join(HOME, '.config', OLD)
const OLD_CACHE = path.join(HOME, '.cache', OLD)
const OLD_LINK = path.join(HOME, 'Source', OLD)
const OLD_BIN = path.join(HOME, '.local', 'bin', OLD)
/** The links this file makes are named taskdesk: they lead to the kit's file of that name (a shim of dreamshift since
 *  the next rename, cliname.mjs, which also adds ~/.local/bin/dreamshift beside them). */
const TD_BIN = path.join(KIT, 'bin', 'taskdesk')
const MAC = process.platform === 'darwin'
/** The keys are in the Keychain: macOS, unless TASKDESK_KIT_SECRETS=file picks the file store (tests), as in secrets.mjs.
 *  With the file store `security` never runs and the old services' Keychain items stay as they are (the kit reads none
 *  then); a later start with the Keychain moves them only while something of the old layout is left (needsMigration). */
const KEYCHAIN = MAC && process.env.TASKDESK_KIT_SECRETS !== 'file'
/** The old names keep working until this day (a few releases); then `ensureCompat` takes them away again. */
export const COMPAT_UNTIL = '2027-06-30'
const SHIM_MARK = 'taskdesk-compat-shim'

const exists = p => {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** ~/.config/claude-kit as our compat link to today's folder (not an old folder of its own). */
const isCompatDir = (p = OLD_DIR) => {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return false
    if (path.resolve(path.dirname(p), fs.readlinkSync(p)) === path.resolve(CONFIG_DIR)) return true
    // After the Dreamshift move it points at ~/.config/taskdesk, itself a link to ~/.config/dreamshift: same folder.
    return fs.realpathSync(p) === fs.realpathSync(CONFIG_DIR)
  } catch {
    return false
  }
}

/** ~/.local/bin/claude-kit as our shim (a file we wrote, not an old link). */
const isShim = (p = OLD_BIN) => {
  try {
    return fs.lstatSync(p).isFile() && fs.readFileSync(p, 'utf8').includes(SHIM_MARK)
  } catch {
    return false
  }
}

/** The shim's text: runs the taskdesk next to it, else the one on the PATH, else this kit's. Pure. */
export function shimText(bin = BIN, until = COMPAT_UNTIL) {
  const q = `'${bin.replace(/'/g, `'\\''`)}'`
  return `#!/bin/sh
# ${SHIM_MARK}: the command is called taskdesk now (renamed from ${OLD}). This shim keeps old scripts working
# until ${until}; after that Dreamshift removes it. Change your scripts to call taskdesk.
d=$(dirname "$0")
if [ -x "$d/taskdesk" ]; then exec "$d/taskdesk" "$@"; fi
if command -v taskdesk >/dev/null 2>&1; then exec taskdesk "$@"; fi
exec ${q} "$@"
`
}

/**
 * The old names as links for people's own scripts: ~/.config/claude-kit → ~/.config/taskdesk and the
 * ~/.local/bin/claude-kit shim. Never replaces anything that is not ours; after `until` removes ours.
 * Returns what it did (one line each). Cheap: two lstat calls when everything is in place.
 */
export function ensureCompat(now = new Date(), until = COMPAT_UNTIL) {
  const done = []
  if (process.env.TASKDESK_KIT_HOME) return done
  if (now.toISOString().slice(0, 10) > until) {
    if (isCompatDir()) {
      fs.unlinkSync(OLD_DIR)
      done.push(`${OLD_DIR} removed (old name, kept until ${until})`)
    }
    if (isShim()) {
      fs.unlinkSync(OLD_BIN)
      done.push(`${OLD_BIN} removed (old name, kept until ${until})`)
    }
    return done
  }
  // The shim only where the old command could be in someone's scripts: an install that puts the command on the PATH
  // (install.sh's ~/.local/bin/taskdesk, as every claude-kit install had) or an old folder not moved yet. A desktop app
  // install has neither, never had claude-kit, and its shim would only run a command it does not have (#5760).
  const oldCommand = exists(path.join(HOME, '.local', 'bin', 'taskdesk')) || (exists(OLD_DIR) && !isCompatDir())
  if (!exists(OLD_DIR) && exists(CONFIG_DIR)) {
    fs.symlinkSync(CONFIG_DIR, OLD_DIR)
    done.push(`${OLD_DIR} → ${CONFIG_DIR} (old name kept as a link until ${until})`)
  }
  if (oldCommand && !exists(OLD_BIN)) {
    fs.mkdirSync(path.dirname(OLD_BIN), { recursive: true })
    fs.writeFileSync(OLD_BIN, shimText(), { mode: 0o755 })
    done.push(`${OLD_BIN} runs taskdesk (old name kept until ${until})`)
  }
  return done
}

/** True when something of the old layout is still there (the fast check before migrate). */
export function needsMigration() {
  // A config folder of its own (tests, a second install) has nothing of the old layout.
  if (process.env.TASKDESK_KIT_HOME) return false
  const own = path.join(HOME, '.local', 'bin', 'taskdesk')
  const staleOwn = (() => {
    try {
      return fs.readlinkSync(own).endsWith(`/bin/${OLD}`)
    } catch {
      return false
    }
  })()
  const oldDir = exists(OLD_DIR) && !isCompatDir()
  const oldBin = exists(OLD_BIN) && !isShim()
  return staleOwn || oldDir || exists(OLD_LINK) || oldBin || exists(OLD_CACHE) || (MAC && fs.existsSync(path.join(HOME, 'Library', 'LaunchAgents', `com.${OLD}.sync.plist`)))
}

/** A key name of the kit's own (CLAUDE_KIT_GATEWAY_TOKEN) under its new name; others stay. */
const newName = n => (n.startsWith(OLD_ENV) ? NEW_ENV + n.slice(OLD_ENV.length) : n)

/** Every old name in a text file's content (paths, env names, markers), replaced. Pure. */
export function rewriteText(text, kitDir = KIT) {
  return text
    .split(`~/Source/${OLD}`).join(kitDir)
    .split(`$HOME/Source/${OLD}`).join(kitDir)
    .split(`\${HOME}/Source/${OLD}`).join(kitDir)
    .split(`${HOME}/Source/${OLD}`).join(kitDir)
    .split(`/.config/${OLD}`).join('/.config/taskdesk')
    .split(`/bin/${OLD}`).join('/bin/taskdesk')
    .split(`<!-- ${OLD}:`).join('<!-- taskdesk:')
    .split(OLD_ENV).join(NEW_ENV)
}

function rewriteFile(file, kitDir, command = false) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return false
  }
  const next = command ? text.split(OLD).join('taskdesk') : rewriteText(text, kitDir)
  if (next === text) return false
  writeFileAtomic(file, next, { mode: fs.statSync(file).mode & 0o777 })
  return true
}

/** { service: { name: value } } with the old services and key names under the new ones (existing new entries win). */
export function renameStore(all) {
  const out = {}
  for (const [svc, accts] of Object.entries(all ?? {})) {
    const to = SERVICES[svc] ?? svc
    if (!accts || typeof accts !== 'object') {
      out[to] ??= accts
      continue
    }
    const renamed = Object.fromEntries(Object.entries(accts).map(([n, v]) => [newName(n), v]))
    out[to] = svc === to ? { ...out[to], ...renamed } : { ...renamed, ...out[to] }
  }
  return out
}

function moveDir(from, to, done) {
  if (!exists(from) || process.env.TASKDESK_KIT_HOME || isCompatDir(from)) return
  if (fs.lstatSync(from).isSymbolicLink()) return fs.unlinkSync(from)
  if (!exists(to)) {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.renameSync(from, to)
    done.push(`${from} → ${to}`)
    return
  }
  // The new folder is there already (other Taskdesk files): move entry by entry, never overwrite.
  const left = []
  for (const n of fs.readdirSync(from)) {
    if (exists(path.join(to, n))) left.push(n)
    else fs.renameSync(path.join(from, n), path.join(to, n))
  }
  if (left.length) {
    const keep = `${from}.left-${Date.now()}`
    fs.renameSync(from, keep)
    done.push(`${from} → ${to} (kept, already there: ${left.join(', ')} in ${keep})`)
  } else {
    fs.rmdirSync(from)
    done.push(`${from} → ${to}`)
  }
}

function migrateStores(done) {
  for (const f of ['secrets.json', 'secrets-meta.json']) {
    const file = path.join(CONFIG_DIR, f)
    let all
    try {
      all = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    const next = renameStore(all)
    if (JSON.stringify(next) === JSON.stringify(all)) continue
    fs.writeFileSync(`${file}.taskdesk.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(`${file}.taskdesk.tmp`, file)
    done.push(`${f}: key services renamed`)
  }
  const checks = path.join(CONFIG_DIR, 'secret-checks.json')
  try {
    const all = JSON.parse(fs.readFileSync(checks, 'utf8'))
    const next = Object.fromEntries(Object.entries(all).map(([k, v]) => {
      const [s, n] = k.includes('/') ? k.split('/') : [null, k]
      return [s ? `${SERVICES[s] ?? s}/${newName(n)}` : newName(n), v]
    }))
    if (JSON.stringify(next) !== JSON.stringify(all)) fs.writeFileSync(checks, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  } catch {}
}

/** macOS: Keychain items of the old services copied to the new ones, then the old ones deleted. */
function migrateKeychain(done) {
  if (!KEYCHAIN) return
  const dump = tryRun('security', ['dump-keychain']).out
  const items = []
  let acct = null
  for (const line of dump.split('\n')) {
    if (line.startsWith('keychain:')) acct = null
    const a = line.match(/"acct"<blob>="(.*)"/)
    if (a) acct = a[1]
    const s = line.match(/"svce"<blob>="(.*)"/)
    if (s && SERVICES[s[1]] && acct !== null) items.push([s[1], acct])
  }
  let moved = 0
  for (const [svc, account] of new Map(items.map(i => [i.join('\n'), i])).values()) {
    const r = tryRun('security', ['find-generic-password', '-s', svc, '-a', account, '-g'])
    if (!r.ok) continue
    const hex = r.err.match(/^password: 0x([0-9A-Fa-f]*)/m)
    let value
    if (hex) value = Buffer.from(hex[1], 'hex').toString('utf8')
    else {
      const w = tryRun('security', ['find-generic-password', '-s', svc, '-a', account, '-w'])
      if (!w.ok) continue
      value = w.out.replace(/\n$/, '')
    }
    const to = SERVICES[svc]
    const name = newName(account)
    if (!tryRun('security', ['find-generic-password', '-s', to, '-a', name]).ok) {
      const w = tryRun('security', ['add-generic-password', '-U', '-s', to, '-a', name, '-X', Buffer.from(value, 'utf8').toString('hex')])
      if (!w.ok) continue
    }
    tryRun('security', ['delete-generic-password', '-s', svc, '-a', account])
    moved++
  }
  if (moved) done.push(`Keychain: ${moved} item(s) moved to the taskdesk services`)
}

/** macOS: the old launchd jobs and logs (setup installs today's). */
function migrateLaunchd(done) {
  if (!MAC) return
  const dir = path.join(HOME, 'Library', 'LaunchAgents')
  let names = []
  try {
    names = fs.readdirSync(dir).filter(n => n.startsWith(`com.${OLD}.`) && n.endsWith('.plist'))
  } catch {}
  for (const n of names) {
    tryRun('launchctl', ['bootout', `gui/${process.getuid()}/${n.slice(0, -'.plist'.length)}`])
    fs.rmSync(path.join(dir, n), { force: true })
    done.push(`launchd job ${n.slice(0, -'.plist'.length)} removed`)
  }
  const logs = path.join(HOME, 'Library', 'Logs')
  try {
    for (const n of fs.readdirSync(logs).filter(n => n.startsWith(`${OLD}-`))) {
      const to = path.join(logs, `taskdesk-${n.slice(OLD.length + 1)}`)
      if (!exists(to)) fs.renameSync(path.join(logs, n), to)
    }
  } catch {}
}

/** ~/.claude/backups/<old>-app-… and -chrome-…: today's prefix, so the "last 5 kept" rule sees them. */
function migrateBackups() {
  const dir = path.join(HOME, '.claude', 'backups')
  try {
    for (const n of fs.readdirSync(dir).filter(n => n.startsWith(`${OLD}-`))) fs.renameSync(path.join(dir, n), path.join(dir, `taskdesk-${n.slice(OLD.length + 1)}`))
  } catch {}
}

/** Links that named the old command or folder; skills linked through the old folder point into the kit itself. */
function migrateLinks(kitDir, done) {
  const skills = path.join(HOME, '.claude', 'skills')
  try {
    for (const n of fs.readdirSync(skills)) {
      const p = path.join(skills, n)
      if (!fs.lstatSync(p).isSymbolicLink()) continue
      const t = fs.readlinkSync(p)
      const next = rewriteText(t, kitDir)
      if (next !== t) {
        fs.unlinkSync(p)
        fs.symlinkSync(next, p)
      }
    }
  } catch {}
  // ~/.local/bin/taskdesk from the time it was an alias points to the old file name, which is gone now.
  const own = path.join(HOME, '.local', 'bin', 'taskdesk')
  try {
    if (fs.lstatSync(own).isSymbolicLink() && fs.readlinkSync(own).endsWith(`/bin/${OLD}`)) {
      fs.unlinkSync(own)
      fs.symlinkSync(TD_BIN, own)
      done.push(`${own} → ${TD_BIN}`)
    }
  } catch {}
  if (exists(OLD_BIN) && fs.lstatSync(OLD_BIN).isSymbolicLink()) {
    const own = path.join(path.dirname(OLD_BIN), 'taskdesk')
    if (!exists(own)) fs.symlinkSync(TD_BIN, own)
    fs.unlinkSync(OLD_BIN)
    done.push(`${OLD_BIN} removed (the command is taskdesk)`)
  }
  if (exists(OLD_LINK)) {
    if (fs.lstatSync(OLD_LINK).isSymbolicLink()) {
      fs.unlinkSync(OLD_LINK)
      done.push(`${OLD_LINK} removed (link to the kit)`)
    } else done.push(`${OLD_LINK} is an old copy of its own: not used any more, delete it when you like`)
  }
}

/** Moves everything; returns what it did (one line each), [] when there was nothing. */
export function migrate() {
  const done = []
  if (!needsMigration()) return done
  // Where the old folder link pointed (the kit of this install) is today's kit.
  const kitDir = KIT
  moveDir(OLD_DIR, CONFIG_DIR, done)
  moveDir(OLD_CACHE, CACHE_DIR, done)
  if (exists(CONFIG_DIR)) {
    for (const n of fs.readdirSync(CONFIG_DIR)) if (/\.(json|env)$/.test(n)) rewriteFile(path.join(CONFIG_DIR, n), kitDir)
    migrateStores(done)
  }
  for (const f of [path.join(HOME, '.claude.json'), path.join(HOME, '.claude', 'settings.json'), path.join(HOME, '.claude', 'CLAUDE.md')]) {
    if (rewriteFile(f, kitDir)) done.push(`${f.replace(HOME, '~')}: paths updated`)
  }
  // The person's own rules name the command too (`<old> secret get …`): today's name, so agents run what exists.
  if (rewriteFile(path.join(HOME, '.claude', 'CLAUDE.md'), kitDir, true)) done.push('~/.claude/CLAUDE.md: command name updated')
  migrateKeychain(done)
  migrateLaunchd(done)
  migrateBackups()
  migrateLinks(kitDir, done)
  return done
}

/** At every start: moves quietly and keeps the old names as links, a failure never stops the command (tried again next time). */
export function migrateQuietly() {
  let done = []
  try {
    done = migrate()
  } catch (err) {
    process.stderr.write(`taskdesk: moving the old settings failed (${err.message}); tried again next time\n`)
  }
  try {
    done.push(...ensureCompat())
  } catch {}
  return done
}
