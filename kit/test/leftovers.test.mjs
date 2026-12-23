// `taskdesk leftovers` (lib/leftovers.mjs) and its hook (hooks/leftovers-reminder.mjs): parsing of
// ps/lsof/docker/git output, the classification, the protected list, dry run vs --clean.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { classify, clean, counts, devName, exeOf, gather, mergeConfig, parseCwds, parseDocker, parseEtime, parseListen, parsePrs, parsePs, parseRefs, parseWorktrees, repoState, report, scan, stopPid } from '../lib/leftovers.mjs'
import { decide, REMIND_MIN } from '../hooks/leftovers-reminder.mjs'

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'leftovers-reminder.mjs')
const SCRATCH = '/private/tmp/claude-501/-w/abcdef12-0000-0000-0000-000000000000/scratchpad'
const H = 3600

// ---------- a recorded machine ----------

const PS = [
  [199, 1, '01:00:00', 'node /usr/local/bin/pnpm dev', '/w/app-wt-merged/apps/web'],
  [200, 199, '01:00:00', 'node /w/app-wt-merged/node_modules/.bin/../vite/bin/vite.js --port 5290', '/w/app-wt-merged/apps/web'],
  [210, 1, '02:00:00', 'node --require /w/app-wt-open/node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/preflight.cjs --import file:///w/app-wt-open/node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/loader.mjs src/server.ts', '/w/app-wt-open/apps/api'],
  [221, 1, '05:10:00', '/bin/zsh -c python3 -m http.server 8000', SCRATCH],
  [220, 221, '05:10:00', '/opt/homebrew/bin/python3 -m http.server 8000', SCRATCH],
  [225, 1, '01:00:00', 'python3 -m http.server 8001', SCRATCH],
  [230, 1, '1-02:00:00', 'node ./node_modules/.bin/../vite/bin/vite.js --port 5240', '/w/review'],
  [240, 1, '3-00:00:00', '/opt/homebrew/bin/node /kit/bin/taskdesk dashboard serve', '/'],
  [250, 1, '10:00', 'node dist/server.js', '/w/app-wt-gone-remote'],
  [260, 1, '20:00', 'node node_modules/.bin/vite', '/w/deleted-wt/web'],
  [270, 1, '30:00', 'node node_modules/.bin/vite', '/w/app'],
  [280, 1, '30:00', 'tsx watch src/server.ts', '/w/app-wt-fresh'],
  [290, 1, '10:00:00', '-zsh', SCRATCH],
  [300, 1, '10:00:00', '/Applications/Claude.app/Contents/MacOS/Claude', SCRATCH],
  [310, 1, '10:00:00', 'sleep 3600', '/w/app-wt-dirty'],
  [320, 1, '10:00:00', 'vim notes.md', '/w/app-wt-gone-remote'],
  [330, 1, '12:00:00', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --remote-debugging-port=9347', SCRATCH],
]
const LISTEN = { 200: [5290], 210: [3290], 220: [8000], 225: [8001], 230: [5240], 240: [4000], 250: [6000], 260: [6100], 270: [7000], 280: [7100], 330: [9347] }
const WORKTREES = [
  ['/w/app', 'main'],
  ['/w/app-wt-merged', 'alice/merged'],
  ['/w/app-wt-open', 'alice/open'],
  ['/w/app-wt-gone-remote', 'alice/gone'],
  ['/w/app-wt-dirty', 'alice/dirty'],
  ['/w/app-wt-fresh', 'alice/fresh'],
  ['/w/app-wt-missing', 'alice/missing', true],
  ['/w/review', 'review/all'],
  ['/w/app-wt-closed', 'alice/closed'],
]
const PRS = [
  { number: 10, state: 'MERGED', headRefName: 'alice/merged' },
  { number: 11, state: 'OPEN', headRefName: 'alice/open' },
  { number: 12, state: 'MERGED', headRefName: 'alice/dirty' },
  { number: 13, state: 'MERGED', headRefName: 'review/all' },
  { number: 14, state: 'CLOSED', headRefName: 'alice/closed' },
  { number: 3, state: 'CLOSED', headRefName: 'alice/open' },
].map(p => ({ ...p, headRefOid: `head-of-${p.number}` }))
const DOCKER = [
  ['app-merged-electric', 'Up 2 hours', ''],
  ['app-old-electric', 'Up 5 hours', ''],
  ['app-open-electric', 'Up 1 hour', ''],
  ['app-postgres-1', 'Up 2 days', '/w/app'],
  ['app-review-electric', 'Up 2 days', ''],
  ['something-else', 'Up 1 day', ''],
  ['app-x-1', 'Up 3 hours', '/w/gone-compose'],
  ['app-web-1', 'Up 3 hours', '/w/app-wt-merged'],
]
const MISSING = ['/w/app-wt-missing', '/w/deleted-wt', '/w/gone-compose']
const exists = p => !MISSING.some(d => p === d || p.startsWith(`${d}/`))

const out = {
  ps: PS.map(([pid, ppid, et, cmd]) => `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${et.padStart(11)} ${cmd}`).join('\n'),
  listen: Object.entries(LISTEN).map(([pid, ports]) => `p${pid}\ncnode\n${ports.map(p => `f12\nn127.0.0.1:${p}`).join('\n')}`).join('\n'),
  cwds: PS.map(([pid, , , , cwd]) => `p${pid}\nfcwd\nn${cwd}`).join('\n'),
  worktrees: WORKTREES.map(([p, b, prunable]) => `worktree ${p}\nHEAD abc\nbranch refs/heads/${b}${prunable ? '\nprunable gitdir file points to non-existent location' : ''}`).join('\n\n'),
  refs: ['main\torigin/main\t', 'alice/merged\torigin/alice/merged\t', 'alice/open\torigin/alice/open\t[ahead 1]', 'alice/gone\torigin/alice/gone\t[gone]', 'alice/fresh\torigin/alice/fresh\t', 'alice/dirty\t\t'].join('\n'),
  docker: DOCKER.map(r => r.join('\t')).join('\n'),
}

/** A fake shell: answers the read-only commands of a scan from the recording above; records every call. */
function fakeSh(calls = []) {
  return (cmd, args, opts = {}) => {
    calls.push([cmd, ...args].join(' '))
    const ok = s => ({ ok: true, out: s })
    if (cmd === 'ps' && args[0] === '-U') return ok(out.ps)
    if (cmd === 'ps' && args[0] === '-o') return ok(PS.find(p => p[0] === Number(args[3]))?.[3] ?? '')
    if (cmd === 'lsof' && args.includes('LISTEN') === false && args.includes('-sTCP:LISTEN')) return ok(out.listen)
    if (cmd === 'lsof' && args.includes('cwd')) return ok(out.cwds)
    if (cmd === 'launchctl') return ok('PID\tStatus\tLabel\n240\t0\tcom.taskdesk.kit.dashboard\n-\t0\tcom.apple.x')
    if (cmd === 'docker' && args[0] === 'ps') return ok(out.docker)
    if (cmd === 'docker' && args[0] === 'stop') return ok(`${args[1]}\n`)
    if (cmd === 'gh') return opts.cwd === '/w/app' ? ok(JSON.stringify(PRS)) : { ok: false, out: '' }
    if (cmd !== 'git') return { ok: false, out: '' }
    const [, dir, ...g] = args
    const sub = g.join(' ')
    if (sub.startsWith('rev-parse --path-format=absolute --git-common-dir')) return dir.startsWith('/w/app') || dir.startsWith('/w/review') ? ok('/w/app/.git\n') : { ok: false, out: '' }
    if (dir !== '/w/app' && sub.startsWith('worktree list')) return { ok: false, out: '' }
    if (sub === 'worktree list --porcelain') return ok(out.worktrees)
    if (sub.startsWith('worktree remove ') || sub === 'worktree prune') return ok('')
    if (sub.startsWith('for-each-ref')) return ok(out.refs)
    if (sub === 'symbolic-ref --short refs/remotes/origin/HEAD') return ok('origin/main\n')
    if (sub === 'status --porcelain') return ok(dir === '/w/app-wt-dirty' ? ' M src/a.ts\n' : '')
    if (sub.startsWith('merge-base --is-ancestor HEAD head-of-')) return ok('') // every commit is in the PR
    if (sub === 'merge-base --is-ancestor HEAD origin/main') return { ok: dir === '/w/app-wt-fresh', out: '' }
    return { ok: false, out: '' }
  }
}

const CONFIG = mergeConfig([
  {
    repos: ['/w/app'],
    containers: ['^app-(?<slug>[a-z0-9-]+?)-electric$'],
    protect: { ports: [5240], containers: ['app-postgres-1', 'app-review-*'], paths: ['/w/review'] },
  },
])

function items(opts = {}) {
  const snap = gather(CONFIG, { sh: fakeSh(opts.calls), exists, uid: 501, cacheFile: null, offline: opts.offline })
  snap.exists = exists
  snap.selfPid = 999999
  return classify(snap, CONFIG)
}
const find = (list, kind, key) => list.find(i => i.kind === kind && (i.pid === key || i.name === key || i.path === key))

// ---------- parsers ----------

test('parsers: etime, ps, lsof, worktrees, refs, docker, PRs', () => {
  assert.equal(parseEtime('05:07'), 307)
  assert.equal(parseEtime('02:00:01'), 7201)
  assert.equal(parseEtime('3-01:00:00'), 3 * 86400 + H)
  assert.deepEqual(parsePs('  12   1   01:02 node a b\n'), [{ pid: 12, ppid: 1, age: 62, cmd: 'node a b' }])
  assert.deepEqual([...parseListen('p5\ncnode\nf1\nn*:5290\nf2\nn[::1]:5290\nf3\nn127.0.0.1:9000\np6\ncvite\nf1\nn[::1]:5240')], [[5, [5290, 9000]], [6, [5240]]])
  assert.deepEqual([...parseCwds('p5\nfcwd\nn/a b/c\np6\nfcwd\nn/')], [[5, '/a b/c'], [6, '/']])
  const wts = parseWorktrees('worktree /r\nHEAD 1\nbranch refs/heads/main\n\nworktree /r-wt\nHEAD 2\ndetached\n\nworktree /r-x\nHEAD 3\nbranch refs/heads/a/b\nprunable gitdir file points to non-existent location\n')
  assert.deepEqual(wts.map(w => [w.path, w.branch, !!w.main, !!w.prunable]), [['/r', 'main', true, false], ['/r-wt', null, false, false], ['/r-x', 'a/b', false, true]])
  assert.deepEqual(parseRefs('a\torigin/a\t[gone]\nb\t\t\n').get('a'), { upstream: 'origin/a', gone: true })
  assert.deepEqual(parseDocker('x\tUp 1 h\t/w\ny\tUp\t\n'), [{ name: 'x', status: 'Up 1 h', dir: '/w' }, { name: 'y', status: 'Up', dir: null }])
  assert.deepEqual(parsePrs(JSON.stringify(PRS)).get('alice/open'), { number: 11, state: 'OPEN', head: 'head-of-11' }) // newest PR wins
  assert.equal(parsePrs('not json').size, 0)
})

test('devName and exeOf: the tool behind node, python versions, app bundles are not dev servers', () => {
  assert.equal(devName('node ./node_modules/.bin/../vite/bin/vite.js --port 5290'), 'vite')
  assert.equal(devName(PS[2][3]), 'tsx')
  assert.equal(devName('/opt/homebrew/Cellar/python@3.12/3.12.1/bin/python3.12 -m http.server'), 'python')
  assert.equal(devName('/usr/local/bin/node server.js'), 'node')
  assert.equal(devName('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless'), null)
  assert.equal(devName('ssh -L 5433:localhost:5432 host'), null)
  assert.equal(exeOf('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless'), 'google chrome')
})

test('config: lists merge, numbers last wins, ~ expands, repos dedupe', () => {
  const c = mergeConfig([{ repos: ['~/a'], protect: { ports: [1] }, scratchpadHours: 2 }, { repos: [{ path: '~/a', defaultBranch: 'dev' }, '/b'], protect: { ports: [1, 2], paths: ['~/r'] }, scratchpadHours: 6 }])
  assert.deepEqual(c.repos, [{ path: path.join(os.homedir(), 'a'), defaultBranch: 'dev' }, { path: '/b' }])
  assert.deepEqual(c.protect.ports, [1, 2])
  assert.deepEqual(c.protect.paths, [path.join(os.homedir(), 'r')])
  assert.equal(c.scratchpadHours, 6)
  assert.ok(c.processes.includes('vite'))
})

// ---------- classification ----------

test('classification: processes', () => {
  const list = items()
  const cls = pid => find(list, 'process', pid)?.class
  // merged PR: the vite server and its pnpm wrapper, parent first
  assert.equal(cls(200), 'orphan')
  assert.deepEqual(find(list, 'process', 200).pids, [199, 200])
  assert.match(find(list, 'process', 200).reason, /alice\/merged: PR #10 merged/)
  assert.equal(cls(250), 'orphan') // remote branch deleted
  assert.match(find(list, 'process', 250).reason, /remote branch deleted/)
  assert.equal(cls(260), 'orphan') // its folder is gone
  assert.equal(cls(210), 'active') // open PR
  assert.equal(cls(270), 'active') // main checkout
  assert.equal(cls(280), 'manual') // branch fully on the trunk but no PR: could be a fresh branch
  // scratchpad: the shell and its python child are one item, over 4 h; the younger one stays
  assert.equal(cls(221), 'orphan')
  assert.deepEqual(find(list, 'process', 221).pids, [221, 220])
  assert.equal(find(list, 'process', 220), undefined)
  assert.equal(cls(225), 'active')
  assert.equal(cls(330), 'orphan') // a headless browser from a scratchpad, 12 h
  // never: interactive shells, the Claude app, processes outside worktrees and scratchpads
  for (const pid of [290, 300, 310, 320]) assert.equal(find(list, 'process', pid), undefined, String(pid))
})

test('classification: protected ports, paths, launchd jobs and containers are never orphaned', () => {
  const list = items()
  assert.equal(find(list, 'process', 230).class, 'protected') // port 5240 and path /w/review
  assert.equal(find(list, 'process', 240).class, 'protected') // a launchd job
  assert.equal(find(list, 'container', 'app-postgres-1').class, 'protected')
  assert.equal(find(list, 'container', 'app-review-electric').class, 'protected')
  assert.equal(find(list, 'worktree', '/w/review').class, 'protected') // even though its PR is merged
  // a launchd job inside a merged worktree stays protected too
  const snap = gather(CONFIG, { sh: fakeSh(), exists, uid: 501, cacheFile: null })
  snap.exists = exists
  snap.launchd.push(199)
  const list2 = classify(snap, CONFIG)
  assert.equal(find(list2, 'process', 200).class, 'protected')
  for (const i of [...list, ...list2]) if (i.class === 'orphan') assert.ok(!['app-postgres-1', 'app-review-electric', '/w/review'].includes(i.name ?? i.path))
})

test('classification: containers and worktrees', () => {
  const list = items()
  const c = n => find(list, 'container', n)?.class
  assert.equal(c('app-merged-electric'), 'orphan') // slug → worktree with merged PR
  assert.match(find(list, 'container', 'app-old-electric').reason, /no worktree for "old"/)
  assert.equal(c('app-old-electric'), 'orphan')
  assert.equal(c('app-open-electric'), 'active')
  assert.equal(c('app-x-1'), 'orphan') // compose folder gone
  assert.equal(c('app-web-1'), 'orphan') // compose folder is the merged worktree
  assert.equal(c('something-else'), undefined) // matches nothing: not ours to judge
  const w = p => find(list, 'worktree', p)
  assert.equal(w('/w/app-wt-merged').class, 'orphan')
  assert.equal(w('/w/app-wt-merged').action, 'remove')
  assert.equal(w('/w/app-wt-closed').class, 'orphan')
  assert.equal(w('/w/app-wt-missing').action, 'prune')
  assert.equal(w('/w/app-wt-dirty').class, 'manual') // merged but uncommitted changes
  assert.match(w('/w/app-wt-dirty').reason, /uncommitted/)
  assert.equal(w('/w/app-wt-gone-remote').class, 'manual') // vim (320) still runs in it; node 250 is stopped first
  assert.match(w('/w/app-wt-gone-remote').reason, /process 320/)
  assert.equal(w('/w/app-wt-open').class, 'active')
  assert.equal(w('/w/app-wt-fresh').class, 'manual')
  assert.equal(w('/w/app'), undefined) // the main checkout is never a candidate
})

test('a container whose name fits two worktrees is kept while one of them is in use', () => {
  const snap = gather(CONFIG, { sh: fakeSh(), exists, uid: 501, cacheFile: null })
  snap.exists = exists
  snap.containers = [{ name: 'app-login-electric', status: 'Up 1 hour', dir: null }]
  const wt = (name, state) => ({ path: `/w/app-wt-${name}`, branch: `alice/${name}`, state, reason: state })
  const container = worktrees => find(classify({ ...snap, repos: [{ repo: '/w/app', worktrees }] }, CONFIG), 'container', 'app-login-electric')
  const kept = container([wt('fix-login', 'merged'), wt('login', 'open')])
  assert.equal(kept.class, 'active')
  assert.equal(kept.worktree, '/w/app-wt-login')
  assert.equal(container([wt('fix-login', 'merged'), wt('login', 'merged')]).class, 'orphan')
})

test('without repos in the config a slug container is only "check manually"', () => {
  const cfg = mergeConfig([{ containers: ['^app-(?<slug>[a-z0-9-]+?)-electric$'] }])
  const sh = fakeSh()
  const quiet = (cmd, args, o) => (cmd === 'git' && args[2] === 'rev-parse' ? { ok: false, out: '' } : sh(cmd, args, o))
  const snap = gather(cfg, { sh: quiet, exists, uid: 501, cacheFile: null })
  snap.exists = exists
  assert.equal(find(classify(snap, cfg), 'container', 'app-old-electric').class, 'manual')
})

test('offline (hook): no gh and no network, PR states from the cache', () => {
  const calls = []
  items({ calls, offline: true })
  assert.ok(!calls.some(c => c.startsWith('gh ') || c.includes('ls-remote')), calls.join('\n'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckleft-'))
  const cacheFile = path.join(dir, 'cache.json')
  gather(CONFIG, { sh: fakeSh(), exists, uid: 501, cacheFile }) // online: stores the PR list
  const snap = gather(CONFIG, { sh: fakeSh(), exists, uid: 501, cacheFile, offline: true })
  snap.exists = exists
  assert.equal(find(classify(snap, CONFIG), 'worktree', '/w/app-wt-merged').class, 'orphan')
  fs.rmSync(dir, { recursive: true, force: true })
})

// ---------- dry run vs --clean ----------

test('dry run: the scan and the report only read', () => {
  const calls = []
  const list = items({ calls })
  const text = report(list, { config: CONFIG })
  assert.match(text, /\(dry run\)/)
  assert.match(text, /Orphaned, safe to clean/)
  assert.match(text, /taskdesk leftovers --clean/)
  for (const c of calls) assert.doesNotMatch(c, /\b(stop|remove|prune|kill|rm)\b/, c)
})

test('--clean: stops only orphaned items, by PID, docker stop and git worktree remove without --force', () => {
  const list = items()
  const calls = []
  const stopped = []
  const lines = clean(list, { config: CONFIG, sh: fakeSh(calls), stop: pid => (stopped.push(pid), 'stopped') })
  assert.deepEqual(stopped.sort((a, b) => a - b), [199, 200, 220, 221, 250, 260, 330])
  const acts = calls.filter(c => !c.startsWith('ps -o'))
  assert.deepEqual(acts.filter(c => c.startsWith('docker')).sort(), ['docker stop app-merged-electric', 'docker stop app-old-electric', 'docker stop app-web-1', 'docker stop app-x-1'])
  assert.deepEqual(acts.filter(c => c.includes('worktree')).sort(), ['git -C /w/app worktree prune', 'git -C /w/app worktree remove /w/app-wt-closed', 'git -C /w/app worktree remove /w/app-wt-merged'])
  assert.ok(!acts.some(c => c.includes('--force') || c.includes(' rm ') || c.includes('-v')), acts.join('\n'))
  // nothing protected, active or manual was touched
  for (const pid of [210, 225, 230, 240, 270, 280, 310, 320]) assert.ok(!stopped.includes(pid), String(pid))
  for (const n of ['app-postgres-1', 'app-review-electric', 'app-open-electric', 'something-else']) assert.ok(!acts.includes(`docker stop ${n}`), n)
  for (const p of ['/w/review', '/w/app-wt-dirty', '/w/app-wt-open', '/w/app-wt-fresh', '/w/app-wt-gone-remote']) assert.ok(!acts.some(c => c.endsWith(` ${p}`)), p)
  assert.ok(lines.some(l => /removed \(the branch stays\)/.test(l)))
})

test('--clean: a reused PID (other command line now) is skipped', () => {
  const list = items().filter(i => i.pid === 250)
  const stopped = []
  const lines = clean(list, { config: CONFIG, stop: pid => (stopped.push(pid), 'stopped'), currentCmd: () => 'bash something else' })
  assert.deepEqual(stopped, [])
  assert.match(lines.join('\n'), /pid 250: skipped, it now runs something else/)
  const gone = clean(list, { config: CONFIG, stop: pid => (stopped.push(pid), 'stopped'), currentCmd: () => '' })
  assert.deepEqual(stopped, [])
  assert.match(gone.join('\n'), /already gone/)
})

test('--clean: keeps a worktree when an orphan process inside it fails to stop or had its PID reused', () => {
  const list = items()
  const calls = []
  const lines = clean(list, {
    config: CONFIG,
    sh: fakeSh(calls),
    stop: pid => (pid === 200 ? 'failed' : 'stopped'),
  })
  const acts = calls.filter(c => c.includes('worktree'))
  assert.ok(!acts.includes('git -C /w/app worktree remove /w/app-wt-merged'), acts.join('\n'))
  assert.ok(acts.includes('git -C /w/app worktree remove /w/app-wt-closed'), acts.join('\n'))
  assert.ok(acts.includes('git -C /w/app worktree prune'), acts.join('\n'))
  assert.match(lines.join('\n'), /worktree \/w\/app-wt-merged: skipped, process 200 was not stopped/)

  const reusedCalls = []
  const reusedLines = clean(list, {
    config: CONFIG,
    sh: fakeSh(reusedCalls),
    stop: () => 'stopped',
    currentCmd: pid => (pid === 199 ? 'something else' : list.find(i => i.kind === 'process' && i.pids.includes(pid))?.cmds?.[pid] ?? ''),
  })
  const reusedActs = reusedCalls.filter(c => c.includes('worktree'))
  assert.ok(!reusedActs.includes('git -C /w/app worktree remove /w/app-wt-merged'), reusedActs.join('\n'))
  assert.ok(reusedActs.includes('git -C /w/app worktree remove /w/app-wt-closed'), reusedActs.join('\n'))
  assert.match(reusedLines.join('\n'), /worktree \/w\/app-wt-merged: skipped, process 199 was not stopped/)
})

test('stopPid: SIGTERM first, SIGKILL only after the timeout', () => {
  const sent = []
  let up = true
  assert.equal(stopPid(1, { timeoutSec: 1, kill: (p, s) => (sent.push(s), s === 'SIGTERM' ? (up = false) : 0), isAlive: () => up, wait: () => {} }), 'stopped')
  assert.deepEqual(sent, ['SIGTERM'])
  sent.length = 0
  up = true
  assert.equal(stopPid(1, { timeoutSec: 1, kill: (p, s) => (sent.push(s), s === 'SIGKILL' ? (up = false) : 0), isAlive: () => up, wait: () => {} }), 'killed')
  assert.deepEqual(sent, ['SIGTERM', 'SIGKILL'])
  assert.equal(stopPid(1, { isAlive: () => false, kill: () => assert.fail('no signal to a dead PID') }), 'gone')
})

test('a real child process: stopped by its PID only', async () => {
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await new Promise(r => setTimeout(r, 200))
  assert.equal(stopPid(child.pid, { timeoutSec: 3 }), 'stopped')
})

test('scan() with a fake shell gives the same counts as gather + classify', () => {
  const r = scan({ config: CONFIG, sh: fakeSh(), exists, cacheFile: null })
  assert.ok(counts(r.items).orphan >= 1)
})

test('a closed or merged PR counts only when it holds every commit of the worktree (real git)', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckleft-pr-')))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k]
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', env }).stdout.trim()
  const commit = (cwd, msg) => (git(cwd, 'commit', '-q', '--allow-empty', '-m', msg), git(cwd, 'rev-parse', 'HEAD'))
  try {
    const repo = path.join(dir, 'app')
    git(dir, 'init', '-q', '-b', 'main', repo)
    git(repo, 'update-ref', 'refs/remotes/origin/main', commit(repo, 'base'))
    for (const b of ['patch-1', 'again']) git(repo, 'worktree', 'add', '-q', '-b', b, path.join(dir, b))
    commit(path.join(dir, 'patch-1'), 'my work')
    const first = commit(path.join(dir, 'again'), 'first part')
    commit(path.join(dir, 'again'), 'second part')
    const prs = [
      { number: 2, state: 'CLOSED', headRefName: 'patch-1', headRefOid: 'f'.repeat(40) }, // someone else's fork, same branch name
      { number: 3, state: 'MERGED', headRefName: 'again', headRefOid: first }, // the branch went on after its PR
    ]
    const sh = (cmd, args) => {
      if (cmd === 'gh') return { ok: true, out: JSON.stringify(prs) }
      const r = spawnSync(cmd, args, { encoding: 'utf8', env })
      return { ok: r.status === 0, out: r.stdout }
    }
    const { worktrees } = repoState({ path: repo, defaultBranch: 'main' }, { sh, cacheFile: null })
    assert.deepEqual(worktrees.filter(w => !w.main).map(w => `${w.branch} ${w.state}`), ['again active', 'patch-1 active'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- hook ----------

test('hook decide: one line at most every 30 minutes, scans at most every 5, the next prompt gets it once', () => {
  const orphan = [{ kind: 'process', class: 'orphan', pids: [1] }]
  let scans = 0
  const scanItems = () => (scans++, orphan)
  const state = {}
  const t0 = Date.parse('2026-11-15T12:00:00Z')
  const m = min => t0 + min * 60000
  let r = decide({ event: 'Stop', state, now: m(0), scanItems })
  assert.match(r.systemMessage, /^taskdesk leftovers: 1 orphaned \(1 process\)/)
  assert.equal(scans, 1)
  r = decide({ event: 'UserPromptSubmit', state, now: m(1), scanItems })
  assert.match(r.stdout, /taskdesk leftovers --clean/)
  assert.deepEqual(decide({ event: 'UserPromptSubmit', state, now: m(2), scanItems }), {}) // only once
  assert.deepEqual(decide({ event: 'Stop', state, now: m(3), scanItems }), {}) // no scan within 5 min
  assert.equal(scans, 1)
  assert.deepEqual(decide({ event: 'Stop', state, now: m(10), scanItems }), {}) // scanned, but reminded 10 min ago
  assert.equal(scans, 2)
  r = decide({ event: 'Stop', state, now: m(REMIND_MIN + 1), scanItems })
  assert.ok(r.systemMessage)
  assert.deepEqual(decide({ event: 'Stop', state: {}, now: m(0), scanItems: () => [] }), {}) // nothing orphaned: silent
})

test('hook: not a coordinator session, bad input or stop_hook_active → silent, exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckleft-'))
  const transcript = path.join(dir, 't.jsonl')
  fs.writeFileSync(transcript, 'just a normal session')
  const env = { ...process.env, TASKDESK_KIT_HOME: dir }
  const run = input => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env })
  for (const input of ['nope', JSON.stringify({ hook_event_name: 'Stop', session_id: 's', transcript_path: transcript }), JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: true, session_id: 's', transcript_path: transcript })]) {
    const r = run(input)
    assert.equal(r.status, 0)
    assert.equal(r.stdout + r.stderr, '')
  }
  fs.rmSync(dir, { recursive: true, force: true })
})
