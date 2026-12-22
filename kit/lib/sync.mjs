// Makes every Claude account and org on this Mac show the same Code sessions.
//
// The desktop app keeps Code sessions per account and org:
//   ~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/
//   ~/Library/Application Support/Claude/scratch-workspaces/<account>/<org>/
// so after switching accounts the sidebar is empty. This merges all of them in every direction:
// sessions (newest copy wins), archive list, deleted markers, scheduled tasks, scratch workspaces,
// their transcripts in ~/.claude/projects, folder trust in ~/.claude.json, the session presets and
// the desktop settings the app keeps per account (the *ByAccount preferences, e.g. bypass permissions).
// Only files missing or older somewhere are written; nothing is ever deleted. Before the first
// change of a run a backup goes to ~/.claude/backups/claude-sync-<time>/ (last 3 kept).
import fs from 'node:fs'
import path from 'node:path'
import { HOME, readJson, run } from './util.mjs'

const APP = path.join(HOME, 'Library', 'Application Support', 'Claude')
const SESSIONS = path.join(APP, 'claude-code-sessions')
const SCRATCH = path.join(APP, 'scratch-workspaces')
const PRESETS = path.join(APP, 'ccd-session-presets.json')
const DESKTOP = path.join(APP, 'claude_desktop_config.json')
const APP_CONFIG = path.join(APP, 'config.json')
const CLAUDE_JSON = path.join(HOME, '.claude.json')
const PROJECTS = path.join(HOME, '.claude', 'projects')
const BACKUPS = path.join(HOME, '.claude', 'backups')

export const appInstalled = () => fs.existsSync(SESSIONS)

/** Claude Code's folder name for a cwd under ~/.claude/projects. */
const enc = p => p.replace(/[^A-Za-z0-9]/g, '-')
const isDir = p => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false
// Whole milliseconds: utimes cannot set sub-millisecond times, so copies would always look older.
// Even then a copy can read back 1 ms early (utimes takes seconds as a float: 1788271866.324 is
// stored as …323.999 ms), so a copy counts as up to date within SAME_MS of its source.
const SAME_MS = 1
const mtime = p => {
  const ms = fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs
  return ms === undefined ? null : Math.floor(ms)
}
const ls = dir => (isDir(dir) ? fs.readdirSync(dir) : [])
/** <root>/<account>/<org> folders. */
const twoLevels = root => ls(root).flatMap(a => ls(path.join(root, a)).map(o => path.join(root, a, o))).filter(isDir).sort()

export function sync({ apply = false, quiet = false } = {}) {
  const changes = []
  const say = msg => quiet || console.log(msg)
  const rel = d => path.relative(SESSIONS, d)

  function note(msg) {
    if (apply && !changes.length) backup()
    changes.push(msg)
    say(`${apply ? '  ' : '  [dry] '}${msg}`)
  }

  function write(file, data, indent) {
    if (!apply) return
    const tmp = `${file}.claude-sync.tmp`
    fs.writeFileSync(tmp, indent === undefined ? JSON.stringify(data) : JSON.stringify(data, null, indent), { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  function backup() {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
    const dst = path.join(BACKUPS, `claude-sync-${stamp}`)
    fs.mkdirSync(dst, { recursive: true })
    fs.cpSync(SESSIONS, path.join(dst, 'claude-code-sessions'), { recursive: true, verbatimSymlinks: true })
    for (const f of [CLAUDE_JSON, PRESETS, DESKTOP]) if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dst, path.basename(f)))
    const old = ls(BACKUPS).filter(n => n.startsWith('claude-sync-')).sort().slice(0, -3)
    for (const o of old) fs.rmSync(path.join(BACKUPS, o), { recursive: true, force: true })
    say(`Backup: ${dst}`)
  }

  /** Copies what dst lacks or has older; never deletes. */
  function rsync(src, dst) {
    if (!apply) return
    fs.mkdirSync(dst, { recursive: true })
    run('rsync', ['-a', '--update', `${src}/`, `${dst}/`])
  }

  const dirs = twoLevels(SESSIONS)
  if (!dirs.length) {
    say(`No Claude desktop sessions under ${SESSIONS}`)
    return changes
  }
  say(`Accounts/orgs: ${dirs.map(rel).join(', ')}`)

  // Sessions and deleted markers
  say('Sessions')
  const deleted = new Set(dirs.flatMap(d => ls(d).filter(n => n.startsWith('deleted_')).map(n => n.slice(8))))
  const newest = new Map() // file name -> { m, src }
  for (const d of dirs) {
    for (const n of ls(d).filter(n => /^local_.*\.json$/.test(n))) {
      const m = mtime(path.join(d, n))
      if (!newest.has(n) || m > newest.get(n).m) newest.set(n, { m, src: d })
    }
  }
  for (const [name, { m, src }] of [...newest].sort()) {
    if (deleted.has(name.slice(6, -5))) continue
    const text = fs.readFileSync(path.join(src, name), 'utf8')
    for (const dst of dirs) {
      if (dst === src) continue
      const target = path.join(dst, name)
      const tm = mtime(target)
      if (tm !== null && tm >= m - SAME_MS) continue
      note(`${name} -> ${rel(dst)}`)
      if (apply) {
        fs.writeFileSync(target, text.split(`scratch-workspaces/${rel(src)}`).join(`scratch-workspaces/${rel(dst)}`), { mode: 0o600 })
        fs.utimesSync(target, m / 1000, m / 1000)
      }
    }
  }
  for (const d of dirs) {
    for (const sid of deleted) {
      const marker = path.join(d, `deleted_${sid}`)
      if (fs.existsSync(marker)) continue
      note(`deleted_${sid} -> ${rel(d)}`)
      if (apply) fs.writeFileSync(marker, '')
    }
  }

  // Archive: the account the app is on decides (its most recently changed list, so un-archiving works
  // too) and every other account/org gets the same list. On a switch this runs before the app changes
  // accounts, so the account you leave wins. Without a known app account: the union of all lists.
  say('Archive')
  const idx = d => path.join(d, 'archived-sessions.idx')
  const appAccount = readJson(APP_CONFIG, {}).lastKnownAccountUuid
  const own = dirs.filter(d => path.basename(path.dirname(d)) === appAccount && fs.existsSync(idx(d)))
  const source = own.sort((a, b) => mtime(idx(b)) - mtime(idx(a)))[0]
  const archived = new Set(source ? (readJson(idx(source), {}).archived ?? []) : dirs.flatMap(d => readJson(idx(d), {}).archived ?? []))
  for (const d of dirs) {
    const data = readJson(idx(d), { v: 1, archived: [] })
    const have = new Set(data.archived ?? [])
    const added = [...archived].filter(id => !have.has(id)).length
    const removed = source ? [...have].filter(id => !archived.has(id)).length : 0
    if (!added && !removed) continue
    note(`${added} archived${removed ? `, ${removed} un-archived` : ''} -> ${rel(d)}`)
    data.archived = [...(source ? archived : new Set([...have, ...archived]))].sort()
    write(idx(d), data)
  }

  // Scheduled tasks: per id the copy in the most recently changed file wins, so a rename, a new
  // schedule or turning one off reaches every account; tasks missing somewhere are added, none removed.
  say('Scheduled tasks')
  const taskFile = d => path.join(d, 'scheduled-tasks.json')
  const tasks = new Map() // id -> { m, t }
  for (const d of dirs) {
    const m = mtime(taskFile(d))
    for (const t of readJson(taskFile(d), {}).scheduledTasks ?? []) if (!tasks.has(t.id) || m > tasks.get(t.id).m + SAME_MS) tasks.set(t.id, { m, t })
  }
  for (const d of dirs) {
    const data = readJson(taskFile(d), { scheduledTasks: [] })
    data.scheduledTasks ??= []
    const have = new Set(data.scheduledTasks.map(t => t.id))
    const older = data.scheduledTasks.filter(t => JSON.stringify(t) !== JSON.stringify(tasks.get(t.id).t))
    const add = [...tasks.values()].map(x => x.t).filter(t => !have.has(t.id))
    if (!older.length && !add.length) continue
    note(`${[...older, ...add].map(t => t.id).join(', ')} -> ${rel(d)}`)
    data.scheduledTasks = [...data.scheduledTasks.map(t => tasks.get(t.id).t), ...add]
    write(taskFile(d), data, 2)
  }

  // Scratch workspaces and their transcripts
  say('Scratch workspaces')
  const roots = twoLevels(SCRATCH)
  for (const d of dirs) {
    const r = path.join(SCRATCH, rel(d))
    if (!roots.includes(r)) roots.push(r)
  }
  for (const src of roots.filter(isDir)) {
    for (const ws of ls(src).filter(w => !w.startsWith('.')).sort()) {
      for (const dstRoot of roots) {
        if (dstRoot === src) continue
        const dst = path.join(dstRoot, ws)
        if (!fs.existsSync(dst)) note(`${ws}: ${path.relative(SCRATCH, src)} -> ${path.relative(SCRATCH, dstRoot)}`)
        rsync(path.join(src, ws), dst)
        const ptSrc = path.join(PROJECTS, enc(path.join(src, ws)))
        if (isDir(ptSrc)) rsync(ptSrc, path.join(PROJECTS, enc(dst)))
      }
    }
  }

  // Folder trust for the scratch workspaces
  say('Folder trust')
  const cj = readJson(CLAUDE_JSON, null)
  if (cj) {
    cj.projects ??= {}
    let added = 0
    for (const key of Object.keys(cj.projects)) {
      const src = roots.find(r => key.startsWith(`${r}/`))
      if (!src) continue
      for (const dst of roots) {
        const nk = dst + key.slice(src.length)
        if (!(nk in cj.projects)) {
          cj.projects[nk] = cj.projects[key]
          added++
        }
      }
    }
    if (added) {
      note(`${added} trust entries`)
      write(CLAUDE_JSON, cj, 2)
    }
  }

  // Session presets
  say('Session presets')
  const presets = readJson(PRESETS, null)
  if (presets?.byAccount) {
    const accounts = new Set([...dirs.map(d => path.basename(path.dirname(d))), ...Object.keys(presets.byAccount)])
    const union = new Map()
    for (const acc of Object.values(presets.byAccount)) for (const p of acc.presets ?? []) if (!union.has(p.id)) union.set(p.id, p)
    let changed = false
    for (const a of [...accounts].sort()) {
      const acc = (presets.byAccount[a] ??= { presets: [] })
      acc.presets ??= []
      const have = new Set(acc.presets.map(p => p.id))
      const add = [...union.values()].filter(p => !have.has(p.id))
      if (!add.length) continue
      note(`${add.length} presets -> account ${a.slice(0, 8)}`)
      acc.presets.push(...add)
      changed = true
    }
    if (changed) write(PRESETS, presets, '\t')
  }

  // Desktop settings kept per account: an account that has no value yet gets the one of the
  // account used last (or any account that has one). Values already set are never changed.
  say('Desktop settings per account')
  const desk = readJson(DESKTOP, null)
  if (desk?.preferences) {
    const accounts = new Set(dirs.map(d => path.basename(path.dirname(d))))
    const last = readJson(APP_CONFIG, {}).lastKnownAccountUuid
    let changed = false
    for (const [key, map] of Object.entries(desk.preferences)) {
      if (!key.endsWith('ByAccount') || !map || typeof map !== 'object' || Array.isArray(map)) continue
      const from = last && last in map ? last : Object.keys(map)[0]
      if (from === undefined) continue
      const missing = [...accounts].filter(a => !(a in map)).sort()
      if (!missing.length) continue
      for (const a of missing) map[a] = structuredClone(map[from])
      note(`${key} -> ${missing.length} account(s)`)
      changed = true
    }
    if (changed) write(DESKTOP, desk, 2)
  }

  if (!quiet || changes.length) {
    const stamp = new Date().toLocaleString('sv-SE')
    console.log(`${stamp} ${changes.length} changes ${apply ? 'written.' : 'would be made. Run with --apply.'}`)
  }
  return changes
}
