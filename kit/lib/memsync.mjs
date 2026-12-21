// `taskdesk memory sync`: keeps this Mac's Claude memory and the server's (the main copy, e.g. td-alice on the
// Dreamshift server) the same, in both directions. Runs from the background sync job every 10 minutes (docs/server.md › Memory).
//   - Per file, the newer one wins (mtime; a tie goes to the server). The one it replaces is copied to
//     ~/.claude/backups/memory-sync/<time>/ on that side first.
//   - MEMORY.md (the index) is merged instead: the server's lines in the server's order, a line for the same file
//     from the newer side, then the lines only the Mac has, appended.
//   - A deletion is never copied: a file that was on both sides at the last sync and is now gone on one side is
//     logged once and left alone on the other (delete it there by hand, or copy it back). A file changed on the other
//     side after the last sync is copied back, so no edit is lost.
//   - The server not reachable (no network, the desktop app not running): skipped quietly. The host is the server's
//     name on the Dreamshift network, reached through the desktop app's loopback SSH forward (lib/meshlive.mjs).
// The server side runs lib/memory-io.mjs's own text through `node -e` as that user, so it needs no kit update.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listMemory, readMemory, removeMemory, writeMemory } from './memory-io.mjs'
import { CONFIG_DIR, HOME, readJson, writeJson } from './util.mjs'
import { readLive, sshDest } from './meshlive.mjs'
import { importAll, Store, storeDir } from './memstore.mjs'

export const INDEX = 'MEMORY.md'
export const CONFIG_FILE = () => path.join(CONFIG_DIR, 'memory-sync.json')
export const STATE_FILE = () => path.join(CONFIG_DIR, 'memory-sync-state.json')
/** The server's memory folder: the person's Dreamshift memory (lib/memstore.mjs; settings.autoMemoryDirectory there). */
export const SERVER_MEMORY_DIR = '~/.taskdesk/memory'
/** Where the server's memory was before Dreamshift had its own store: a saved setting that names it means the store now. */
export const LEGACY_SERVER_MEMORY_DIR = '~/.claude/memory'
const remoteDirOf = cfg => (!cfg.remote || cfg.remote === LEGACY_SERVER_MEMORY_DIR ? SERVER_MEMORY_DIR : cfg.remote)
const BACKUPS = '~/.claude/backups/memory-sync'
/** Within this, two mtimes count as the same (copies can read back a little early). */
const TOLERANCE_MS = 2000 // below memstore's RESTORE_MARGIN_MS, so a restored note wins over its tombstone

const sq = s => `'${String(s).replace(/'/g, `'\\''`)}'`

/** Where `memory sync` goes: { host, user, remote, local } or null (not set up). */
export const loadMemoryConfig = () => readJson(CONFIG_FILE(), null)
export function saveMemoryConfig({ host, user = null, remote = SERVER_MEMORY_DIR, local = null }) {
  if (!host || /\s/.test(host) || host.startsWith('-')) throw new Error(`Not an ssh host: ${host}`)
  if (user && !/^[a-z_][a-z0-9_-]*$/.test(user)) throw new Error(`Not a user name: ${user}`)
  writeJson(CONFIG_FILE(), { host, user, remote, ...(local ? { local } : {}) })
}

/** Names the pair of folders a sync state belongs to. */
export const targetOf = (host, user, remote, local) => `${host}|${user ?? ''}|${remote}|${local}`

const indexKey = l => l.match(/\]\(([^)\s]+\.md)\)/)?.[1] ?? null
const lines = t => {
  const s = t.replace(/\n+$/, '')
  return s ? s.split('\n') : []
}

/** MEMORY.md of both sides → one: server order; per file the newer side's line; Mac-only lines appended. */
export function mergeIndex(serverText, macText, macNewer = false) {
  const mac = lines(macText)
  const macBy = new Map()
  for (const l of mac) if (indexKey(l) && !macBy.has(indexKey(l))) macBy.set(indexKey(l), l)
  const out = []
  const keys = new Set()
  const seen = new Set()
  for (let l of lines(serverText)) {
    const k = indexKey(l)
    if (k) {
      if (keys.has(k)) continue
      keys.add(k)
      if (macNewer && macBy.has(k)) l = macBy.get(k)
    }
    out.push(l)
    seen.add(l)
  }
  for (const l of mac) {
    const k = indexKey(l)
    if (k ? keys.has(k) : !l.trim() || seen.has(l)) continue
    if (k) keys.add(k)
    out.push(l)
    seen.add(l)
  }
  return out.length ? `${out.join('\n')}\n` : ''
}

/**
 * What to do (pure). local/remote: listMemory().files; state: { lastSync, known: [names] }; tombstones of each side
 * ({ name: ms }, lib/memstore.mjs's forget): a note forgotten on one side after the other side's copy last changed is
 * removed there too (`remove`), else copied back as before.
 * → { pull, push, index: bool, deleted: [{ name, on: 'mac'|'server' }], remove: [{ name, on }], conflicts }
 */
export function planSync(local, remote, state = {}, localStones = {}, remoteStones = {}) {
  const known = new Set(state.known ?? [])
  const last = state.lastSync ?? 0
  const plan = { pull: [], push: [], index: false, deleted: [], remove: [], conflicts: [] }
  for (const name of [...new Set([...Object.keys(local), ...Object.keys(remote)])].sort()) {
    const L = local[name]
    const R = remote[name]
    if (L && R) {
      if (L.sha === R.sha) continue
      if (name === INDEX) {
        plan.index = true
        continue
      }
      if (last && L.mtimeMs > last && R.mtimeMs > last) plan.conflicts.push(name)
      ;(L.mtimeMs > R.mtimeMs + TOLERANCE_MS ? plan.push : plan.pull).push(name)
      continue
    }
    const [have, missingOn] = L ? [L, 'server'] : [R, 'mac']
    const stone = (L ? remoteStones : localStones)[name]
    if (stone && stone + TOLERANCE_MS >= have.mtimeMs) {
      plan.remove.push({ name, on: L ? 'mac' : 'server' })
      continue
    }
    // Gone on one side since the last sync and not changed on the other since: a deletion; not copied back.
    if (known.has(name) && have.mtimeMs <= last + TOLERANCE_MS) plan.deleted.push({ name, on: missingOn })
    else (L ? plan.push : plan.pull).push(name)
  }
  return plan
}

/** Runs one memory-io operation on the server, as `user` (sudo) or as the ssh user. Status 255: not reachable. */
export function sshRemote(host, user, { live = null, run = spawnSync, config } = {}) {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory-io.mjs'), 'utf8')
  const main = `
const [op, dir, backup] = process.argv.slice(1)
const input = op === 'list' ? null : JSON.parse(fs.readFileSync(0, 'utf8'))
const out = op === 'list' ? listMemory(dir) : op === 'read' ? readMemory(dir, input) : op === 'write' ? writeMemory(dir, { files: input, backup }) : op === 'remove' ? removeMemory(dir, input) : null
if (!out) throw new Error('unknown op ' + op)
process.stdout.write(JSON.stringify(out))
`
  const script = `${src}\n${main}`
  return (op, dir, input, backup = BACKUPS) => {
    const cmd = `node --input-type=module -e ${sq(script)} ${sq(op)} ${sq(dir)} ${sq(backup)}`
    const full = user ? `sudo -n -u ${sq(user)} -H env PATH=/usr/local/bin:/usr/bin:/bin bash -c ${sq(`cd ~ && ${cmd}`)}` : cmd
    // Read at every call: the app's SSH forward gets a new port with every start of the app.
    return run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ...sshDest(host, live ?? readLive(), { config }), full], {
      input: input == null ? '' : JSON.stringify(input),
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      timeout: 120_000,
    })
  }
}

/** The same operations on a folder of this machine (the Mac side; tests use it for the "server" too). */
export function localSide(dir, backup = path.join(HOME, '.claude', 'backups', 'memory-sync')) {
  return {
    list: () => listMemory(dir),
    read: names => readMemory(dir, names),
    write: (files, stamp) => writeMemory(dir, { files, backup: path.join(backup, stamp) }),
    remove: (names, at) => removeMemory(dir, { names, at }),
  }
}

/** The server as a side, through a runner from sshRemote(). Throws Unreachable when ssh cannot connect. */
export class Unreachable extends Error {}
export function remoteSide(runner, dir) {
  const call = (op, input, backup) => {
    const r = runner(op, dir, input, backup)
    if (r.error || r.status === 255) throw new Unreachable(r.error?.message ?? (r.stderr || '').trim().split('\n').pop())
    if (r.status !== 0) throw new Error(`memory ${op} on the server failed (exit ${r.status}): ${(r.stderr || '').trim().split('\n').pop()}`)
    return JSON.parse(r.stdout)
  }
  return {
    list: () => call('list'),
    read: names => call('read', names),
    write: (files, stamp) => call('write', files, `${BACKUPS}/${stamp}`),
    remove: (names, at) => call('remove', { names, at }),
  }
}

const stampOf = d => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)

/**
 * One sync run between two sides ({ list, read, write }). Returns the log lines (empty when nothing happened).
 * dryRun: only the plan. state lives in stateFile (known names, last sync, deletions already logged) for target
 * (a string naming the two folders).
 */
export function syncSides(mac, server, { stateFile = STATE_FILE(), target = null, dryRun = false, now = () => new Date() } = {}) {
  const started = now()
  // The state belongs to one pair of folders; another pair starts fresh (no deletions known).
  const saved = readJson(stateFile, {})
  const state = saved.target === target ? saved : {}
  const L = mac.list()
  const R = server.list()
  const plan = planSync(L.files, R.files, state, L.tombstones ?? {}, R.tombstones ?? {})
  const out = []
  const stamp = stampOf(started)
  const toFiles = (read, names, other) => names.filter(n => read[n]).map(n => ({ name: n, content: read[n].content, mtimeMs: read[n].mtimeMs, expect: other[n]?.sha ?? null }))
  const said = r => Object.entries(r).filter(([, v]) => v === 'ok').map(([n]) => n)
  const skipped = r => Object.entries(r).filter(([, v]) => v === 'changed').map(([n]) => n)

  if (dryRun) {
    if (plan.pull.length) out.push(`server → Mac: ${plan.pull.join(', ')}`)
    if (plan.push.length) out.push(`Mac → server: ${plan.push.join(', ')}`)
    if (plan.index) out.push(`${INDEX}: merge`)
    for (const d of plan.deleted) out.push(`deleted on the ${d.on === 'mac' ? 'Mac' : 'server'}, kept on the other side: ${d.name}`)
    for (const d of plan.remove) out.push(`forgotten on the ${d.on === 'mac' ? 'server' : 'Mac'}, to the trash on the ${d.on === 'mac' ? 'Mac' : 'server'}: ${d.name}`)
    return out
  }

  if (plan.pull.length) {
    const r = mac.write(toFiles(server.read(plan.pull), plan.pull, L.files), stamp)
    if (said(r).length) out.push(`server → Mac: ${said(r).join(', ')}`)
    if (skipped(r).length) out.push(`changed on the Mac during the sync, next run: ${skipped(r).join(', ')}`)
  }
  if (plan.push.length) {
    const r = server.write(toFiles(mac.read(plan.push), plan.push, R.files), stamp)
    if (said(r).length) out.push(`Mac → server: ${said(r).join(', ')}`)
    if (skipped(r).length) out.push(`changed on the server during the sync, next run: ${skipped(r).join(', ')}`)
  }
  // Notes forgotten on one side go to the other side's trash too (memstore's forget; the index below drops their lines).
  const removed = new Set()
  for (const [side, on, files] of [[mac, 'mac', L.files], [server, 'server', R.files]]) {
    const names = plan.remove.filter(d => d.on === on).map(d => ({ name: d.name, expect: files[d.name]?.sha ?? null }))
    if (!names.length) continue
    const r = side.remove ? side.remove(names, started.getTime()) : {}
    const ok = Object.entries(r).filter(([, v]) => v === 'ok' || v === 'gone').map(([n]) => n)
    for (const n of ok) removed.add(n)
    if (ok.length) out.push(`forgotten on the ${on === 'mac' ? 'server' : 'Mac'}, now also on the ${on === 'mac' ? 'Mac' : 'server'}: ${ok.join(', ')}`)
  }
  if (removed.size) plan.index = true
  if (plan.conflicts.length) out.push(`changed on both sides, the newer one kept (the other in ~/.claude/backups/memory-sync/${stamp}): ${plan.conflicts.join(', ')}`)
  if (plan.index) {
    const s = server.read([INDEX])[INDEX]
    const m = mac.read([INDEX])[INDEX]
    const merged0 = mergeIndex(Buffer.from(s?.content ?? '', 'base64').toString('utf8'), Buffer.from(m?.content ?? '', 'base64').toString('utf8'), !!m && !!s && m.mtimeMs > s.mtimeMs + TOLERANCE_MS)
    const merged = removed.size ? `${merged0.split('\n').filter(l => !removed.has(indexKey(l))).join('\n').replace(/\n*$/, '')}\n` : merged0
    const file = expect => [{ name: INDEX, content: Buffer.from(merged).toString('base64'), mtimeMs: started.getTime(), expect }]
    const rs = server.write(file(s?.sha ?? null), stamp)[INDEX]
    const rm = mac.write(file(m?.sha ?? null), stamp)[INDEX]
    if (rs === 'changed' || rm === 'changed') out.push(`${INDEX} changed during the sync, next run`)
    else out.push(`${INDEX}: merged`)
  }
  const logged = new Set(state.logged ?? [])
  for (const d of plan.deleted) {
    const key = `${d.on}:${d.name}`
    if (logged.has(key)) continue
    logged.add(key)
    out.push(`deleted on the ${d.on === 'mac' ? 'Mac' : 'server'}, NOT deleted on the other side (delete it there by hand, or copy it back): ${d.name}`)
  }
  const after = new Set([...Object.keys(L.files), ...Object.keys(R.files)].filter(n => !removed.has(n)))
  // A deletion logged before and since done on both sides (or copied back) is forgotten.
  const pending = new Set(plan.deleted.map(d => `${d.on}:${d.name}`))
  writeJson(stateFile, { target, lastSync: started.getTime(), known: [...after].sort(), logged: [...logged].filter(k => pending.has(k)).sort() })
  return out
}

/** This Mac's side: its Dreamshift memory (lib/memstore.mjs), unless memory-sync.json names another folder. Claude Code's
 *  own memory folders of this Mac are imported into it before each sync (memorySync). */
export function macMemoryDir(cfg) {
  if (cfg?.local) return cfg.local.replace(/^~(?=\/|$)/, HOME)
  return storeDir(HOME)
}

/**
 * `taskdesk memory sync`: with the configured server (memory-sync.json; export-to writes it). Prints what changed,
 * with a time stamp when quiet (the background job's log). Not set up or not reachable: nothing in quiet mode.
 */
export function memorySync({ quiet = false, dryRun = false, host, user, local } = {}) {
  const saved = loadMemoryConfig()
  const cfg = host ? { host, user: user ?? null, remote: SERVER_MEMORY_DIR, local } : saved
  const say = s => console.log(quiet ? `${new Date().toLocaleString('sv-SE')} memory: ${s}` : `memory: ${s}`)
  if (!cfg) {
    if (!quiet) console.log('memory: no server set up (taskdesk memory setup <ssh host> --user <user>, or export-to does it)')
    return []
  }
  const dir = macMemoryDir(cfg)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  // What Claude Code, Codex and Antigravity on this computer kept in their own memories comes in first. Pointing Claude Code at the store is
  // the service's job (memory.ts, by the person's mode), never the sync's.
  if (!cfg.local && !dryRun) {
    try {
      const r = importAll({ home: HOME, store: new Store(dir) })
      if (r.imported.length || r.updated.length) say(`imported from Claude Code, Codex and Antigravity: ${[...r.imported, ...r.updated].join(', ')}`)
    } catch (e) {
      say(`import of the models' own memories failed: ${e.message}`)
    }
  }
  try {
    const remote = remoteDirOf(cfg)
    const lines = syncSides(localSide(dir), remoteSide(sshRemote(cfg.host, cfg.user), remote), { dryRun, target: targetOf(cfg.host, cfg.user, remote, dir) })
    for (const l of lines) say(l)
    if (!lines.length && !quiet) say(`same on this Mac and ${cfg.host}${cfg.user ? ` (${cfg.user})` : ''}`)
    return lines
  } catch (e) {
    if (e instanceof Unreachable) {
      if (!quiet) say(`${cfg.host} not reachable; skipped`)
      return []
    }
    throw e
  }
}
