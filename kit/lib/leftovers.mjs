// `taskdesk leftovers`: finds dev servers, containers and git worktrees that finished work left
// behind, and with --clean stops only the ones it can prove are orphaned. Dry run by default.
//
// What it looks at:
//   - processes: listening TCP ports of dev tools (node, python, vite, tsx, esbuild …) whose cwd or
//     command line is inside a git worktree, and any process older than `scratchpadHours` started from
//     a Claude session scratchpad (/tmp/claude-<uid>/…/scratchpad);
//   - containers: running docker containers whose compose folder is a worktree, or whose name matches
//     a pattern from the config (a `slug` group names the worktree, e.g. app-<slug>-electric);
//   - worktrees: the linked worktrees of the configured repos (and of repos found via the processes).
//
// Orphaned (stopped by --clean) means one of: the worktree is gone, its branch's PR is merged or
// closed, or its remote branch was deleted; or a scratchpad process older than `scratchpadHours`.
// The PR counts only when it holds every commit of the worktree: a fork's PR can have the same
// branch name, and a branch can go on after its PR.
// A branch whose commits are all on the trunk but has no PR and still has its remote branch (a fresh
// branch looks the same) is "check manually", never cleaned. Protected items (config `protect`, every
// launchd job and its children, this command's own process tree) are never touched.
//
// --clean: processes by PID (SIGTERM, SIGKILL after `stopTimeoutSec`; the PID's command line is checked
// again first), containers with `docker stop` (no rm, volumes stay), worktrees with `git worktree
// remove` without --force (git refuses a dirty one) or `git worktree prune` for missing folders.
// Never by name or pattern.
//
// Config: "leftovers" in the profile.json of each active profile and in ~/.config/taskdesk/config.json
// (lists are merged, numbers: the last one wins). See docs/leftovers.md.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { CACHE_DIR, CONFIG_DIR, HOME, KIT, readJson, writeJson } from './util.mjs'
import { profileJson } from './profiles.mjs'

export const DEFAULTS = {
  repos: [],
  processes: ['node', 'python', 'vite', 'tsx', 'esbuild', 'bun', 'deno'],
  wrappers: ['node', 'pnpm', 'npm', 'yarn', 'npx', 'tsx'],
  containers: [],
  scratchpadHours: 4,
  stopTimeoutSec: 5,
  protect: { ports: [], containers: [], paths: [] },
}
const SHELLS = new Set(['sh', 'bash', 'zsh', '-zsh', '-bash', 'fish', 'login'])
const SCRATCH = /\/tmp\/claude-\d+\/[^/]+\/[^/]+\/scratchpad(?:\/|$)/
const CACHE = path.join(CACHE_DIR, 'leftovers-repos.json')
const FINISHED = new Set(['gone', 'merged', 'closed', 'remote-deleted'])

const expand = p => (typeof p === 'string' ? path.resolve(p.replace(/^~(?=\/|$)/, HOME)) : p)
const uniq = a => [...new Set(a)]
export const tilde = p => {
  if (!p) return p
  const s = p.replace(/^(?:\/private)?\/tmp\/claude-\d+\/[^/]+\/([0-9a-f]{8})[^/]*\/scratchpad/, '<scratchpad $1>')
  return s.startsWith(HOME) ? `~${s.slice(HOME.length)}` : s
}

/** Merges "leftovers" of the active profiles and config.json over the defaults. */
export function loadLeftoversConfig({ config = readJson(path.join(CONFIG_DIR, 'config.json'), {}), kit = KIT } = {}) {
  const parts = (config.profiles ?? []).map(p => profileJson(p, { kit, config }).leftovers).filter(Boolean)
  if (config.leftovers) parts.push(config.leftovers)
  return mergeConfig(parts)
}

export function mergeConfig(parts) {
  const c = structuredClone(DEFAULTS)
  for (const p of parts) {
    for (const k of ['repos', 'processes', 'wrappers', 'containers']) if (Array.isArray(p[k])) c[k] = [...c[k], ...p[k]]
    for (const k of ['scratchpadHours', 'stopTimeoutSec']) if (Number.isFinite(p[k])) c[k] = p[k]
    for (const k of ['ports', 'containers', 'paths']) if (Array.isArray(p.protect?.[k])) c.protect[k] = [...c.protect[k], ...p.protect[k]]
  }
  const repos = new Map()
  for (const r of c.repos) {
    const o = typeof r === 'string' ? { path: expand(r) } : { ...r, path: expand(r.path) }
    repos.set(o.path, { ...repos.get(o.path), ...o })
  }
  c.repos = [...repos.values()]
  for (const k of ['processes', 'wrappers', 'containers']) c[k] = uniq(c[k])
  c.protect = { ports: uniq(c.protect.ports.map(Number)), containers: uniq(c.protect.containers), paths: uniq(c.protect.paths.map(expand)) }
  return c
}

// ---------- parsers (plain text in, data out; tested with recorded outputs) ----------

/** "[[dd-]hh:]mm:ss" → seconds. */
export function parseEtime(s) {
  const m = String(s).trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/)
  if (!m) return 0
  return (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4])
}

/** `ps -o pid=,ppid=,etime=,command=` → [{ pid, ppid, age, cmd }]. */
export function parsePs(out) {
  const procs = []
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), age: parseEtime(m[3]), cmd: m[4].trim() })
  }
  return procs
}

/** `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` → Map pid → [ports]. */
export function parseListen(out) {
  const ports = new Map()
  let pid
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === 'n' && pid) {
      const port = Number(line.slice(line.lastIndexOf(':') + 1))
      if (port) ports.set(pid, uniq([...(ports.get(pid) ?? []), port]))
    }
  }
  return ports
}

/** `lsof -a -d cwd -Fpn` → Map pid → cwd. */
export function parseCwds(out) {
  const cwds = new Map()
  let pid
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === 'n' && pid) cwds.set(pid, line.slice(1))
  }
  return cwds
}

/** `git worktree list --porcelain` → [{ path, head, branch, main, prunable }]. */
export function parseWorktrees(out) {
  const list = []
  for (const block of out.trim().split(/\n\n+/)) {
    const wt = {}
    for (const line of block.split('\n')) {
      const [k, ...v] = line.split(' ')
      const val = v.join(' ')
      if (k === 'worktree') wt.path = val
      else if (k === 'HEAD') wt.head = val
      else if (k === 'branch') wt.branch = val.replace(/^refs\/heads\//, '')
      else if (k === 'detached') wt.branch = null
      else if (k === 'prunable') wt.prunable = true
      else if (k === 'bare') wt.bare = true
    }
    if (wt.path) list.push({ ...wt, main: list.length === 0 })
  }
  return list
}

/** `git for-each-ref --format=%(refname:short)%09%(upstream:short)%09%(upstream:track) refs/heads` → Map branch → { upstream, gone }. */
export function parseRefs(out) {
  const refs = new Map()
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    const [branch, upstream = '', track = ''] = line.split('\t')
    refs.set(branch, { upstream: upstream || null, gone: track.includes('gone') })
  }
  return refs
}

/** `gh pr list --json number,state,headRefName,headRefOid` → Map branch → newest { number, state, head }. */
export function parsePrs(out) {
  const prs = new Map()
  let list = []
  try {
    list = JSON.parse(out)
  } catch {}
  for (const p of Array.isArray(list) ? list : []) {
    const had = prs.get(p.headRefName)
    if (!had || p.number > had.number) prs.set(p.headRefName, { number: p.number, state: p.state, head: p.headRefOid ?? null })
  }
  return prs
}

/** `docker ps --format '{{.Names}}\t{{.Status}}\t{{.Label "…project.working_dir"}}'` → [{ name, status, dir }]. */
export function parseDocker(out) {
  return out
    .split('\n')
    .filter(l => l.trim())
    .map(l => {
      const [name, status = '', dir = ''] = l.split('\t')
      return { name: name.trim(), status: status.trim(), dir: dir.trim() || null }
    })
}

// ---------- gathering (runs the commands; `sh` and `exists` are replaced in tests) ----------

export function defaultSh(cmd, args, { cwd, timeout = 5000 } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] })
  return { ok: !r.error && r.status === 0, out: r.stdout ?? '' }
}

const defaultExists = p => fs.existsSync(p)

/** The state of one repo's linked worktrees: branch, clean, PR, remote branch, trunk. */
export function repoState(repo, { sh = defaultSh, exists = defaultExists, offline = false, cacheFile = CACHE, now = Date.now() } = {}) {
  const git = (args, cwd = repo.path, timeout) => sh('git', ['-C', cwd, ...args], { timeout })
  const wl = git(['worktree', 'list', '--porcelain'])
  if (!wl.ok) return { repo: repo.path, worktrees: [], error: 'not a git repo' }
  const worktrees = parseWorktrees(wl.out)
  const refs = parseRefs(git(['for-each-ref', '--format=%(refname:short)%09%(upstream:short)%09%(upstream:track)', 'refs/heads']).out)
  const cache = cacheFile ? readJson(cacheFile, {}) : {}
  const cached = cache[repo.path] ?? {}
  let trunk = repo.defaultBranch ? `origin/${repo.defaultBranch}` : null
  if (!trunk) {
    const h = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
    if (h.ok && h.out.trim()) trunk = h.out.trim()
  }
  if (!trunk && cached.trunk) trunk = cached.trunk
  if (!trunk && !offline) {
    const r = git(['ls-remote', '--symref', 'origin', 'HEAD'], repo.path, 6000)
    const m = r.out.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)
    if (m) trunk = `origin/${m[1]}`
  }
  if (!trunk) trunk = ['origin/main', 'origin/master'].find(b => git(['rev-parse', '--verify', '--quiet', b]).ok) ?? null
  // PR states: gh when online (one call per repo), else the last known ones (at most a day old).
  let prList = null
  if (!offline) {
    const r = sh('gh', ['pr', 'list', '--state', 'all', '--limit', '300', '--json', 'number,state,headRefName,headRefOid'], { cwd: repo.path, timeout: 8000 })
    if (r.ok) prList = r.out
  }
  if (prList == null && cached.prs && now - (cached.at ?? 0) < 864e5) prList = cached.prs
  const prs = parsePrs(prList ?? '[]')
  if (!offline && cacheFile && (prList !== cached.prs || trunk !== cached.trunk)) {
    try {
      writeJson(cacheFile, { ...readJson(cacheFile, {}), [repo.path]: { trunk, prs: prList ?? cached.prs, at: prList != null ? now : cached.at } })
    } catch {}
  }
  for (const wt of worktrees) {
    if (wt.main) {
      wt.state = 'main'
      wt.reason = 'main checkout'
      continue
    }
    if (wt.prunable || !exists(wt.path)) {
      wt.state = 'gone'
      wt.reason = 'worktree folder is gone'
      continue
    }
    wt.dirty = git(['status', '--porcelain'], wt.path).out.trim() !== ''
    const pr = wt.branch ? prs.get(wt.branch) : undefined
    const ref = wt.branch ? refs.get(wt.branch) : undefined
    const contained = trunk ? git(['merge-base', '--is-ancestor', 'HEAD', trunk], wt.path).ok : false
    const ended = pr && pr.state !== 'OPEN' && pr.head ? pr.head : null
    const inPr = ended ? git(['merge-base', '--is-ancestor', 'HEAD', ended], wt.path).ok : false
    // The PR's last commit is here, but the worktree has commits on top of it (without it here, git cannot tell).
    const after = ended && !inPr ? git(['cat-file', '-e', `${ended}^{commit}`], wt.path).ok : false
    if (inPr && pr.state === 'MERGED') [wt.state, wt.reason] = ['merged', `PR #${pr.number} merged`]
    else if (inPr) [wt.state, wt.reason] = ['closed', `PR #${pr.number} closed`]
    else if (after) [wt.state, wt.reason] = ['active', `commits after PR #${pr.number}`]
    else if (ref?.gone) [wt.state, wt.reason] = ['remote-deleted', 'remote branch deleted']
    else if (pr?.state === 'OPEN') [wt.state, wt.reason] = ['open', `PR #${pr.number} open`]
    else if (contained) [wt.state, wt.reason] = ['contained', `all commits on ${trunk}, no merged PR`]
    else [wt.state, wt.reason] = ['active', 'not merged']
  }
  return { repo: repo.path, trunk, worktrees }
}

/** The git repo (main worktree path) a folder belongs to, or null. */
function repoOf(dir, sh) {
  const r = sh('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!r.ok) return null
  const common = r.out.trim()
  return path.basename(common) === '.git' ? path.dirname(common) : null
}

/** Everything the classification needs, from the live system (or the fakes in tests). */
export function gather(config, { sh = defaultSh, exists = defaultExists, offline = false, uid = process.getuid?.() ?? 0, docker = true, cacheFile = CACHE } = {}) {
  const procs = parsePs(sh('ps', ['-U', String(uid), '-o', 'pid=,ppid=,etime=,command=']).out)
  const listen = parseListen(sh('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-u', String(uid), '-Fpcn']).out)
  const cwds = parseCwds(sh('lsof', ['-a', '-d', 'cwd', '-u', String(uid), '-Fpn']).out)
  const launchd = sh('launchctl', ['list']).out.split('\n').map(l => Number(l.split('\t')[0])).filter(n => n > 0)
  const containers = docker ? parseDocker(sh('docker', ['ps', '--format', '{{.Names}}\t{{.Status}}\t{{.Label "com.docker.compose.project.working_dir"}}'], { timeout: offline ? 3000 : 6000 }).out) : []
  // Repos: the configured ones, plus those that dev servers run in.
  const repos = new Map(config.repos.map(r => [r.path, r]))
  const names = config.processes
  for (const [pid] of listen) {
    const p = procs.find(x => x.pid === pid)
    const cwd = cwds.get(pid)
    if (!p || !cwd || !devName(p.cmd, names) || !exists(cwd) || SCRATCH.test(cwd)) continue
    if ([...repos.keys()].some(r => cwd === r || cwd.startsWith(`${r}/`))) continue
    const r = repoOf(cwd, sh)
    if (r && !repos.has(r)) repos.set(r, { path: r })
  }
  const states = [...repos.values()].map(r => repoState(r, { sh, exists, offline, cacheFile }))
  // Worktrees found via a process may belong to a repo that was found too: one entry per path.
  return { procs, listen, cwds, launchd, containers, repos: states, selfPid: process.pid }
}

// ---------- classification (pure) ----------

/** The program's name: the first word, or for a macOS app bundle the binary's name (may hold spaces). */
export const exeOf = cmd => path.basename((cmd.includes('.app/Contents/') ? cmd.split(/\s+--?[a-zA-Z]/)[0] : cmd.split(/\s+/)[0]) ?? '').toLowerCase()

/** The dev tool a command line runs ("vite", "tsx", "node" …), or null. */
export function devName(cmd, names = DEFAULTS.processes) {
  const exe = exeOf(cmd)
  // The script it runs names the tool better than the interpreter: node …/vite/bin/vite.js → vite.
  const args = cmd.split(/\s+/).slice(1).filter(t => !t.startsWith('-')).slice(0, 2)
  for (const n of names) if (n !== exe && args.some(t => t.includes(`/${n}/`) || t.includes(`/${n}@`) || path.basename(t).toLowerCase() === n)) return n
  for (const n of names) if (exe === n || new RegExp(`^${n}[\\d.]*$`).test(exe)) return n
  return null
}

/** Absolute paths in a command line (also file:// and --opt=/path). */
export function pathsIn(cmd) {
  return cmd
    .split(/\s+/)
    .map(t => t.replace(/^--?[\w-]+=/, '').replace(/^file:\/\//, ''))
    .filter(t => t.startsWith('/'))
}

const within = (p, dir) => p === dir || p.startsWith(`${dir.replace(/\/$/, '')}/`)
const globRe = g => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)

/** Sorts every candidate into orphaned (safe to clean), manual, active or protected. */
export function classify(snap, config, { now = Date.now() } = {}) {
  const byPid = new Map(snap.procs.map(p => [p.pid, p]))
  const children = new Map()
  for (const p of snap.procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid])
  const worktrees = []
  for (const r of snap.repos) for (const wt of r.worktrees) if (!worktrees.some(w => w.path === wt.path)) worktrees.push({ ...wt, repo: r.repo })
  const wtOf = p => (p ? worktrees.filter(w => within(p, w.path)).sort((a, b) => b.path.length - a.path.length)[0] : undefined)
  const protectedPath = p => p && config.protect.paths.some(d => within(p, d))

  // Protected PIDs: this command and its ancestors, launchd jobs and their children, protected ports.
  const guard = new Set()
  const addTree = pid => {
    if (guard.has(pid)) return
    guard.add(pid)
    for (const c of children.get(pid) ?? []) addTree(c)
  }
  for (let pid = snap.selfPid; pid > 1 && !guard.has(pid); pid = byPid.get(pid)?.ppid ?? 0) guard.add(pid)
  for (const pid of snap.launchd) addTree(pid)
  for (const [pid, ports] of snap.listen) if (ports.some(pt => config.protect.ports.includes(pt))) addTree(pid)

  const exists = snap.exists ?? (() => true)
  const items = []
  const located = pid => {
    const p = byPid.get(pid)
    const cwd = snap.cwds.get(pid)
    const where = [cwd, ...pathsIn(p?.cmd ?? '')].filter(Boolean)
    const wt = where.map(wtOf).find(Boolean)
    return { cwd, where, wt }
  }

  // Dev servers with a listening port.
  for (const [pid, ports] of snap.listen) {
    const p = byPid.get(pid)
    if (!p) continue
    const name = devName(p.cmd, config.processes)
    if (!name) continue
    const { cwd, where, wt } = located(pid)
    const scratch = where.some(w => SCRATCH.test(w))
    const base = { kind: 'process', pid, pids: [pid], ports, name, cmd: p.cmd, cwd, age: p.age, worktree: wt?.path, branch: wt?.branch }
    if (guard.has(pid) || where.some(protectedPath)) {
      items.push({ ...base, class: 'protected', reason: guard.has(pid) ? 'protected (port, launchd job or this session)' : 'protected path' })
      continue
    }
    if (scratch) continue // handled with the scratchpad processes below
    if (wt) {
      items.push({ ...base, ...fromWorktree(wt), pids: [...wrappersOf(pid, wt), pid] })
      continue
    }
    if (cwd && !exists(cwd)) {
      items.push({ ...base, class: 'orphan', reason: `its folder ${tilde(cwd)} is gone` })
      continue
    }
  }

  function wrappersOf(pid, wt) {
    const chain = []
    for (let p = byPid.get(byPid.get(pid)?.ppid); p && p.pid > 1 && !guard.has(p.pid); p = byPid.get(p.ppid)) {
      const exe = exeOf(p.cmd)
      if (SHELLS.has(exe) || !config.wrappers.some(w => exe === w || exe.startsWith(w))) break
      if (located(p.pid).wt?.path !== wt.path) break
      chain.unshift(p.pid)
    }
    return chain
  }

  function fromWorktree(wt) {
    const label = `${wt.branch ?? 'detached HEAD'}: ${wt.reason}`
    if (protectedPath(wt.path)) return { class: 'protected', reason: 'protected path' }
    if (FINISHED.has(wt.state)) return { class: 'orphan', reason: label }
    if (wt.state === 'contained') return { class: 'manual', reason: label }
    return { class: 'active', reason: wt.state === 'main' ? 'main checkout' : label }
  }

  // Processes from a session scratchpad (background tasks, small http servers).
  const hours = config.scratchpadHours
  const scratchItems = []
  for (const p of snap.procs) {
    const exe = exeOf(p.cmd)
    if (exe === 'claude' || p.cmd.includes('/Claude.app/') || p.cmd.includes('/Claude Helper')) continue
    if (SHELLS.has(exe) && !/\s-c\s/.test(` ${p.cmd} `)) continue
    const { where } = located(p.pid)
    if (!where.some(w => SCRATCH.test(w))) continue
    const base = { kind: 'process', pid: p.pid, ppid: p.ppid, pids: [p.pid], ports: snap.listen.get(p.pid) ?? [], name: exe, cmd: p.cmd, cwd: snap.cwds.get(p.pid), age: p.age, scratchpad: true }
    if (guard.has(p.pid)) scratchItems.push({ ...base, class: 'protected', reason: 'protected (port, launchd job or this session)' })
    else if (p.age >= hours * 3600) scratchItems.push({ ...base, class: 'orphan', reason: `scratchpad process, running ${fmtAge(p.age)} (over ${hours} h)` })
    else scratchItems.push({ ...base, class: 'active', reason: `scratchpad process, running ${fmtAge(p.age)}` })
  }
  // A child of an orphaned scratchpad process is stopped together with it (parent first).
  const orphanScratch = new Map(scratchItems.filter(i => i.class === 'orphan').map(i => [i.pid, i]))
  for (const it of scratchItems) {
    let top = it
    while (it.class === 'orphan' && orphanScratch.has(top.ppid)) top = orphanScratch.get(top.ppid)
    if (top !== it) {
      top.pids.push(...it.pids)
      top.ports = uniq([...top.ports, ...it.ports])
      it.merged = true
    }
  }
  items.push(...scratchItems.filter(i => !i.merged))

  // Running containers.
  const patterns = config.containers.map(c => new RegExp(c))
  const linked = worktrees.filter(w => !w.main)
  for (const c of snap.containers) {
    const base = { kind: 'container', name: c.name, status: c.status, dir: c.dir }
    if (config.protect.containers.some(g => globRe(g).test(c.name)) || protectedPath(c.dir)) {
      items.push({ ...base, class: 'protected', reason: 'protected' })
      continue
    }
    if (c.dir) {
      const wt = wtOf(c.dir)
      if (wt) items.push({ ...base, worktree: wt.path, ...fromWorktree(wt) })
      else if (!exists(c.dir)) items.push({ ...base, class: 'orphan', reason: `its compose folder ${tilde(c.dir)} is gone` })
      continue
    }
    const m = patterns.map(re => c.name.match(re)).find(Boolean)
    if (!m) continue
    const slug = m.groups?.slug
    if (!slug) {
      items.push({ ...base, class: 'manual', reason: 'matches a container pattern, no worktree to compare' })
      continue
    }
    const matches = linked.filter(w => {
      const b = path.basename(w.path)
      const br = w.branch ?? ''
      return b === slug || b.endsWith(`-${slug}`) || br === slug || br.endsWith(`/${slug}`) || br.endsWith(`-${slug}`)
    })
    // "login" also matches the worktree "fix-login": one still in use keeps the container running.
    const wt = matches.find(w => fromWorktree(w).class !== 'orphan') ?? matches[0]
    if (wt) items.push({ ...base, worktree: wt.path, ...fromWorktree(wt) })
    else if (snap.repos.length) items.push({ ...base, class: 'orphan', reason: `no worktree for "${slug}" any more` })
    else items.push({ ...base, class: 'manual', reason: `no repo configured to look for a "${slug}" worktree` })
  }

  // Worktrees. A process (any, not only dev servers) still running inside makes it manual, unless that
  // process is itself an orphan that --clean stops first.
  const stopping = new Set(items.filter(i => i.kind === 'process' && i.class === 'orphan').flatMap(i => i.pids))
  for (const wt of linked) {
    const base = { kind: 'worktree', path: wt.path, repo: wt.repo, branch: wt.branch, dirty: wt.dirty, state: wt.state }
    if (protectedPath(wt.path)) {
      items.push({ ...base, class: 'protected', reason: 'protected path' })
      continue
    }
    if (wt.state === 'gone') {
      items.push({ ...base, class: 'orphan', reason: wt.reason, action: 'prune' })
      continue
    }
    const label = `${wt.branch ?? 'detached HEAD'}: ${wt.reason}`
    if (!FINISHED.has(wt.state)) {
      items.push({ ...base, class: wt.state === 'contained' ? 'manual' : 'active', reason: label })
      continue
    }
    if (wt.dirty) {
      items.push({ ...base, class: 'manual', reason: `${label}, but it has uncommitted changes` })
      continue
    }
    const inside = [...snap.cwds].filter(([pid, cwd]) => within(cwd, wt.path) && !stopping.has(pid) && byPid.has(pid)).map(([pid]) => pid)
    if (inside.length) items.push({ ...base, class: 'manual', reason: `${label}, clean, but process ${inside.slice(0, 3).join(', ')} still runs in it` })
    else items.push({ ...base, class: 'orphan', reason: `${label}, clean`, action: 'remove' })
  }
  // The command line of every PID to stop, so --clean can check that the PID was not reused.
  for (const i of items) if (i.kind === 'process') i.cmds = Object.fromEntries(i.pids.map(pid => [pid, byPid.get(pid)?.cmd ?? '']))
  return items
}

export function fmtAge(sec) {
  if (sec >= 86400) return `${Math.floor(sec / 86400)} d ${Math.floor((sec % 86400) / 3600)} h`
  if (sec >= 3600) return `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min`
  return `${Math.max(1, Math.floor(sec / 60))} min`
}

/** Scans the live system: { items, config }. `offline`: no network (no gh, no ls-remote), for hooks. */
export function scan({ config = loadLeftoversConfig(), offline = false, sh = defaultSh, exists = defaultExists, now, cacheFile = CACHE } = {}) {
  const snap = gather(config, { sh, exists, offline, cacheFile })
  snap.exists = exists
  return { config, items: classify(snap, config, { now }) }
}

export const counts = items => ({
  orphan: items.filter(i => i.class === 'orphan').length,
  manual: items.filter(i => i.class === 'manual').length,
  active: items.filter(i => i.class === 'active').length,
  protected: items.filter(i => i.class === 'protected').length,
})

/** One short summary line, e.g. "3 orphaned (2 processes, 1 container), 1 to check manually". */
export function summary(items) {
  const n = counts(items)
  const orphans = items.filter(i => i.class === 'orphan')
  const kinds = ['process', 'container', 'worktree']
    .map(k => [k, orphans.filter(i => i.kind === k).length])
    .filter(([, c]) => c)
    .map(([k, c]) => `${c} ${k}${c === 1 ? '' : k === 'process' ? 'es' : 's'}`)
  return `${n.orphan} orphaned${kinds.length ? ` (${kinds.join(', ')})` : ''}, ${n.manual} to check manually`
}

function describeItem(i) {
  if (i.kind === 'process') {
    const ports = i.ports?.length ? ` :${i.ports.join(',:')}` : ''
    const pids = i.pids.length > 1 ? `pids ${i.pids.join(',')}` : `pid ${i.pid}`
    const where = i.worktree ? tilde(i.worktree) : i.cwd ? tilde(i.cwd) : ''
    return `process    ${pids}${ports}  ${i.name}  ${where}  (${i.reason})`
  }
  if (i.kind === 'container') return `container  ${i.name}  ${i.status}  (${i.reason})`
  return `worktree   ${tilde(i.path)}  (${i.reason})`
}

/** The report for the terminal. */
export function report(items, { clean = false, all = false, config } = {}) {
  const lines = [`taskdesk leftovers${clean ? '' : ' (dry run)'}: ${summary(items)}`]
  const section = (title, list) => {
    if (!list.length) return
    lines.push('', `${title} (${list.length})`)
    for (const i of list) lines.push(`  ${describeItem(i)}`)
  }
  section('Orphaned, safe to clean', items.filter(i => i.class === 'orphan'))
  section('Check manually', items.filter(i => i.class === 'manual'))
  const active = items.filter(i => i.class === 'active')
  if (all) section('In use', active)
  else if (active.length) {
    const shown = active.filter(i => i.kind !== 'worktree')
    const wts = active.length - shown.length
    if (shown.length) {
      section('In use', shown)
      if (wts) lines.push(`  … and ${wts} worktree(s) with work in progress (--all lists them)`)
    } else lines.push('', `In use: ${wts} worktree(s) with work in progress (--all lists them)`)
  }
  const prot = items.filter(i => i.class === 'protected')
  if (all) section('Protected', prot)
  else if (prot.length) lines.push('', `Protected, never touched: ${prot.length} item(s)${config?.protect?.ports?.length ? `; ports ${config.protect.ports.join(', ')}` : ''} (--all lists them)`)
  if (!clean && counts(items).orphan) lines.push('', 'Stop the orphaned items: taskdesk leftovers --clean')
  return lines.join('\n')
}

// ---------- cleaning ----------

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
/** Whether a PID still runs; a zombie (ended, not yet reaped by its parent) counts as ended. */
const alive = pid => {
  try {
    process.kill(pid, 0)
  } catch (err) {
    if (err.code !== 'EPERM') return false
  }
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
  const stat = (r.stdout ?? '').trim()
  return stat !== '' && !stat.startsWith('Z')
}

/** Stops one PID: SIGTERM, then SIGKILL after the timeout. Returns 'stopped', 'killed', 'gone' or 'failed'. */
export function stopPid(pid, { timeoutSec = 5, kill = (p, s) => process.kill(p, s), isAlive = alive, wait = sleep } = {}) {
  if (!isAlive(pid)) return 'gone'
  try {
    kill(pid, 'SIGTERM')
  } catch {
    return isAlive(pid) ? 'failed' : 'gone'
  }
  for (let t = 0; t < timeoutSec * 1000; t += 200) {
    if (!isAlive(pid)) return 'stopped'
    wait(200)
  }
  try {
    kill(pid, 'SIGKILL')
  } catch {}
  for (let t = 0; t < 2000; t += 200) {
    if (!isAlive(pid)) return 'killed'
    wait(200)
  }
  return 'failed'
}

/** Stops the orphaned items only, in order: processes, containers, worktrees. One line per action. */
export function clean(items, { config = DEFAULTS, sh = defaultSh, stop = stopPid, currentCmd } = {}) {
  const cmdOf = currentCmd ?? (pid => sh('ps', ['-o', 'command=', '-p', String(pid)]).out.trim())
  const out = []
  const orphans = items.filter(i => i.class === 'orphan')
  const failedPids = new Set()
  for (const i of orphans.filter(x => x.kind === 'process')) {
    for (const pid of i.pids) {
      const now = cmdOf(pid)
      if (!now) {
        out.push(`  pid ${pid}: already gone`)
        continue
      }
      if (now !== (i.cmds?.[pid] ?? (pid === i.pid ? i.cmd : now))) {
        out.push(`  pid ${pid}: skipped, it now runs something else`)
        failedPids.add(pid)
        continue
      }
      const r = stop(pid, { timeoutSec: config.stopTimeoutSec })
      if (r === 'failed') failedPids.add(pid)
      out.push(`  pid ${pid}${i.ports?.length ? ` (:${i.ports.join(',:')})` : ''}: ${r}`)
    }
  }
  for (const i of orphans.filter(x => x.kind === 'container')) {
    const r = sh('docker', ['stop', i.name], { timeout: 30000 })
    out.push(`  container ${i.name}: ${r.ok ? 'stopped' : 'docker stop failed'}`)
  }
  const stillIn = wtPath =>
    uniq(
      orphans
        .filter(x => x.kind === 'process' && (x.worktree === wtPath || (x.cwd && within(x.cwd, wtPath))))
        .flatMap(x => x.pids.filter(pid => failedPids.has(pid))),
    )
  const pruned = new Set()
  for (const i of orphans.filter(x => x.kind === 'worktree')) {
    if (i.action === 'prune') {
      if (!pruned.has(i.repo)) {
        const r = sh('git', ['-C', i.repo, 'worktree', 'prune'])
        pruned.add(i.repo)
        out.push(`  ${tilde(i.repo)}: git worktree prune ${r.ok ? 'done' : 'failed'}`)
      }
      continue
    }
    const still = stillIn(i.path)
    if (still.length) {
      out.push(`  worktree ${tilde(i.path)}: skipped, process ${still.join(', ')} was not stopped`)
      continue
    }
    const r = sh('git', ['-C', i.repo, 'worktree', 'remove', i.path], { timeout: 30000 })
    out.push(`  worktree ${tilde(i.path)}: ${r.ok ? 'removed (the branch stays)' : 'not removed (git refused; check it manually)'}`)
  }
  if (!out.length) out.push('  nothing to clean')
  return out
}

/** The `taskdesk leftovers` command. */
export function leftoversCommand({ clean: doClean = false, all = false, json = false } = {}) {
  const { config, items } = scan()
  if (json) return console.log(JSON.stringify({ summary: counts(items), items }, null, 2))
  console.log(report(items, { clean: doClean, all, config }))
  if (doClean && counts(items).orphan) {
    console.log('\nCleaning')
    for (const l of clean(items, { config })) console.log(l)
  }
}

/** For `taskdesk doctor`. */
export function doctorLine() {
  try {
    const { items } = scan({ offline: true })
    const n = counts(items)
    return `${summary(items)}${n.orphan + n.manual ? ' (taskdesk leftovers)' : ''}`
  } catch (err) {
    return `could not check (${err.message})`
  }
}
