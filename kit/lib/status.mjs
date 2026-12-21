// `taskdesk status`: reads and changes the coordinator's STATUS.json, so sessions never hand-edit JSON.
// `taskdesk agents`: lists the subagents of a session and flags the ones that stopped without a report.
// Schema: docs/coordinator.md#statusjson.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { emptyStatus, pageUrl, stateDir, statusFile, style, tilde } from './coordinator.mjs'
import { currentUsage, threshold, usageItem, usageLine, usageState } from './usage.mjs'
import { versionLines } from './update.mjs'
import { partnerConfig } from './partner.mjs'
import { HOME, KIT, readJson, writeJson } from './util.mjs'

export const SECTIONS = ['waitingForYou', 'checkNow', 'inProgress', 'nextUp', 'notes']
const ALIAS = {
  waiting: 'waitingForYou', you: 'waitingForYou', waitingforyou: 'waitingForYou',
  check: 'checkNow', checknow: 'checkNow',
  progress: 'inProgress', doing: 'inProgress', inprogress: 'inProgress',
  next: 'nextUp', nextup: 'nextUp',
  note: 'notes', notes: 'notes',
}
const LABEL = { waitingForYou: 'Waiting for you', checkNow: 'Check now', inProgress: 'In progress', nextUp: 'Next up', notes: 'Notes' }

export function section(name) {
  const s = ALIAS[String(name ?? '').toLowerCase()]
  if (!s) throw new Error(`Unknown section "${name}". Use one of: waiting, check, progress, next, notes`)
  return s
}

export const titleOf = it => (typeof it === 'string' ? it : (it?.title ?? it?.what ?? ''))

export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 'unknown'
  const m = Math.round((now - t) / 60000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`
}

// Parallel agents may write at the same moment: one at a time via a lock folder (stale after 30 s).
function locked(file, fn) {
  const lock = `${file}.lock`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const until = Date.now() + 5000
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      const st = fs.statSync(lock, { throwIfNoEntry: false })
      if (st && Date.now() - st.mtimeMs > 30000) fs.rmSync(lock, { recursive: true, force: true })
      else if (Date.now() > until) throw new Error(`STATUS.json is locked (${tilde(lock)}); try again`)
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmSync(lock, { recursive: true, force: true })
  }
}

export function readStatus() {
  const s = readJson(statusFile(), null)
  if (s === null && fs.existsSync(statusFile())) throw new Error(`${tilde(statusFile())} is not valid JSON; fix it or delete it`)
  return s ?? emptyStatus()
}

/** Changes STATUS.json under the lock and stamps updatedAt / updatedBy. */
export function changeStatus(by, fn) {
  return locked(statusFile(), () => {
    const s = readStatus()
    const out = fn(s)
    s.updatedAt = new Date().toISOString()
    s.updatedBy = by || process.env.TASKDESK_KIT_BY || 'coordinator'
    writeJson(statusFile(), s, { mode: 0o644 })
    return out
  })
}

// An item by 1-based number or by a piece of its title (must match exactly one).
function find(list, which) {
  if (/^\d+$/.test(which)) {
    const i = Number(which) - 1
    if (!list[i]) throw new Error(`No item ${which}`)
    return i
  }
  const hits = list.map((it, i) => [i, titleOf(it).toLowerCase()]).filter(([, t]) => t.includes(String(which).toLowerCase()))
  if (hits.length !== 1) throw new Error(hits.length ? `"${which}" matches ${hits.length} items; use the number` : `Nothing matches "${which}"`)
  return hits[0][0]
}

const item = (title, o) => {
  const it = { title }
  for (const k of ['note', 'where', 'url', 'repo']) if (o[k]) it[k] = o[k]
  if (o.pr) it.pr = Number(o.pr)
  if (o.section === 'inProgress') it.since = new Date().toISOString()
  return Object.keys(it).length === 1 && o.section === 'notes' ? title : it
}

/** `taskdesk status …`; args are the positional words, o the --options. */
export function statusCommand(args, o) {
  const [sub, ...words] = args
  switch (sub) {
    case undefined:
    case 'show':
      return printStatus()
    case 'path':
      return console.log(statusFile())
    case 'json':
      return console.log(JSON.stringify(readStatus(), null, 2))
    case 'add': {
      const sec = section(words[0])
      const title = words.slice(1).join(' ').trim()
      if (!title) throw new Error('taskdesk status add <section> <title> [--note n] [--where w] [--url u] [--pr n] [--repo owner/name]')
      changeStatus(o.by, s => (s[sec] ??= []).push(item(title, { ...o, section: sec })))
      return console.log(`+ ${LABEL[sec]}: ${title}`)
    }
    case 'done':
    case 'rm': {
      const sec = section(words[0])
      if (!words[1]) throw new Error('taskdesk status done <section> <number|words>')
      const gone = changeStatus(o.by, s => (s[sec] ??= []).splice(find(s[sec], words.slice(1).join(' ')), 1)[0])
      return console.log(`- ${LABEL[sec]}: ${titleOf(gone)}`)
    }
    case 'move': {
      // The to-section is the last word; the words between it and the from-section name the item (number or title).
      const [from, to] = [section(words[0]), words.length > 2 && section(words.at(-1))]
      const which = words.slice(1, -1).join(' ')
      if (!which || !to) throw new Error('taskdesk status move <section> <number|words> <to-section>')
      const it = changeStatus(o.by, s => {
        const [x] = (s[from] ??= []).splice(find(s[from], which), 1)
        const moved = typeof x === 'string' ? { title: x } : { ...x }
        if (to === 'inProgress') moved.since = new Date().toISOString()
        else delete moved.since
        ;(s[to] ??= []).push(moved)
        return moved
      })
      return console.log(`~ ${titleOf(it)}: ${LABEL[from]} → ${LABEL[to]}`)
    }
    case 'clear': {
      const secs = words[0] === 'all' ? SECTIONS : [section(words[0])]
      changeStatus(o.by, s => secs.forEach(k => (s[k] = [])))
      return console.log(`Cleared: ${secs.map(k => LABEL[k]).join(', ')}`)
    }
    case 'set': {
      const [key, ...v] = words
      const value = v.join(' ').trim()
      if (key === 'title') changeStatus(o.by, s => (value ? (s.title = value) : delete s.title))
      else if (key === 'repos') changeStatus(o.by, s => (s.repos = value.split(/[\s,]+/).filter(Boolean)))
      else throw new Error('taskdesk status set title <text> | repos <owner/name,…>')
      return console.log(`${key}: ${value || '(none)'}`)
    }
    case 'handoff': {
      // Without a path: the state folder's HANDOFF.md, created from the template the first time.
      const file = words[0] ? path.resolve(words[0].replace(/^~(?=\/|$)/, HOME)) : path.join(stateDir(), 'HANDOFF.md')
      if (!/^HANDOFF.*\.md$/i.test(path.basename(file))) throw new Error('The handoff file name must start with HANDOFF and end in .md')
      if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.copyFileSync(path.join(KIT, 'coordinator', 'HANDOFF.template.md'), file)
        console.log(`Created ${tilde(file)} from the template; fill it in.`)
      }
      changeStatus(o.by, s => (s.handoff = file))
      return console.log(`Handoff: ${file}\nA new session continues with: continue from ${file}`)
    }
    default:
      throw new Error('taskdesk status [show|add|done|move|clear|set|handoff|path|json]')
  }
}

function printStatus() {
  const s = readStatus()
  console.log(`Status:  ${tilde(statusFile())}, updated ${ago(s.updatedAt)}${s.updatedBy ? ` by ${s.updatedBy}` : ''}`)
  console.log(`Page:    ${pageUrl()}`)
  console.log(`Writing: ${style() === 'ste' ? 'ASD-STE100 Simplified Technical English (see the skill)' : 'plain'}`)
  const pc = partnerConfig()
  console.log(`Partner: ${pc.on ? `${pc.partner.name || pc.partner.slackUser} every ${pc.partner.everyMinutes} min (taskdesk partner: window and cron job)` : pc.off ? 'off on this Mac' : 'not configured (taskdesk partner)'}`)
  if (s.handoff) console.log(`Handoff: ${s.handoff}${fs.existsSync(s.handoff) ? '' : ' (missing)'}`)
  // The kit's version from the last fetch of the sync job (no network here).
  console.log(`Kit:     ${versionLines().join('; ')}`)
  // Usage (setup --usage): computed from usage.json on every call, never stored in STATUS.json.
  const cur = currentUsage()
  const line = usageLine(cur)
  const on = usageState() === 'on'
  const newest = Object.values(cur).sort((x, y) => Date.parse(x.at) - Date.parse(y.at)).at(-1)
  if (line || on) console.log(`Usage:   ${line ? `${line} (${newest.source === 'desktop' ? 'desktop app' : 'terminal'}, ${ago(newest.at)}; switch at ${threshold()}%)` : 'no value yet (the terminal status line records it after the first answer)'}`)
  const warn = usageItem(cur)
  for (const k of SECTIONS) {
    const list = s[k] ?? []
    const extraWarn = k === 'waitingForYou' && warn
    if (!list.length && !extraWarn) continue
    console.log(`\n${LABEL[k]}`)
    // Unnumbered, so the numbers stay those of STATUS.json (status done waiting <n>).
    if (extraWarn) console.log(`  ! ${warn.title}  (${warn.note})`)
    list.forEach((it, i) => {
      const extra = typeof it === 'string' ? [] : [it.pr && `#${it.pr}`, it.where, it.note, it.since && `since ${ago(it.since)}`].filter(Boolean)
      console.log(`  ${i + 1}. ${titleOf(it)}${extra.length ? `  (${extra.join(' · ')})` : ''}`)
    })
  }
}

// ---- agents

const PROJECTS = path.join(HOME, '.claude', 'projects')

function conversationEntry(bytes) {
  if (!bytes.length) return null
  try {
    const entry = JSON.parse(bytes.toString('utf8'))
    return entry?.type === 'user' || entry?.type === 'assistant' ? entry : null
  } catch {
    return null
  }
}

function lastEntry(file) {
  // Read backwards and keep only the fragments of the line spanning the current read.
  const fd = fs.openSync(file, 'r')
  try {
    let offset = fs.fstatSync(fd).size
    const fragments = []
    while (offset > 0) {
      const len = Math.min(offset, 256 * 1024)
      offset -= len
      const buf = Buffer.alloc(len)
      let end = fs.readSync(fd, buf, 0, len, offset)
      while (end > 0) {
        const newline = buf.lastIndexOf(10, end - 1)
        const part = buf.subarray(newline + 1, end)
        if (newline < 0) {
          fragments.push(part)
          break
        }
        // Join bytes before decoding so a UTF-8 character can span two reads.
        const entry = conversationEntry(fragments.length ? Buffer.concat([part, ...fragments.reverse()]) : part)
        if (entry) return entry
        fragments.length = 0
        end = newline
      }
    }
    return conversationEntry(Buffer.concat(fragments.reverse()))
  } finally {
    fs.closeSync(fd)
  }
}

const textOf = m => (Array.isArray(m?.content) ? m.content.filter(c => c.type === 'text').map(c => c.text).join(' ') : String(m?.content ?? ''))

/** state: done, stopped (interrupted, no report), quiet (no activity for a while), running. */
export function agentState(file, quietMin, now = Date.now()) {
  const meta = readJson(file.replace(/\.jsonl$/, '.meta.json'), {})
  const last = lastEntry(file)
  const min = (now - fs.statSync(file).mtimeMs) / 60000
  const text = textOf(last?.message)
  let state = 'running'
  if (last?.type === 'user' && /Request interrupted/.test(text)) state = 'stopped'
  else if (meta.finished || (last?.type === 'assistant' && last.message?.stop_reason === 'end_turn')) state = 'done'
  else if (min > quietMin) state = 'quiet'
  return { id: path.basename(file, '.jsonl').replace(/^agent-/, ''), description: meta.description ?? '', state, min, last: state === 'done' ? text : '' }
}

function sessionDir(id) {
  for (const p of fs.existsSync(PROJECTS) ? fs.readdirSync(PROJECTS) : []) {
    const d = path.join(PROJECTS, p, id)
    if (fs.existsSync(path.join(d, 'subagents'))) return d
  }
  return null
}

export function agentsCommand(o) {
  const id = o.session ?? process.env.CLAUDE_CODE_SESSION_ID
  if (!id) throw new Error('No session: run it from a Claude Code session, or pass --session <id>')
  const dir = sessionDir(id)
  if (!dir) return console.log(`No subagents yet in session ${id}.`)
  const quiet = Number(o.minutes ?? 15)
  const sub = path.join(dir, 'subagents')
  const all = fs
    .readdirSync(sub)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => agentState(path.join(sub, f), quiet))
    .sort((a, b) => a.min - b.min)
  // Problems and running ones always; finished ones only from the last 3 hours (at most 10) unless --all.
  const rank = { stopped: 0, quiet: 1, running: 2, done: 3 }
  const recent = all.filter(a => a.state === 'done' && a.min < 180).slice(0, 10)
  const shown = (o.all ? all : [...all.filter(a => a.state !== 'done'), ...recent]).sort((a, b) => rank[a.state] - rank[b.state] || a.min - b.min)
  const mark = { running: '…', done: '✓', stopped: '!', quiet: '?' }
  for (const a of shown) {
    const age = a.min < 1 ? 'now' : a.min < 60 ? `${Math.round(a.min)}m` : a.min < 1440 ? `${Math.round(a.min / 60)}h` : `${Math.round(a.min / 1440)}d`
    const what = { running: 'running', done: 'done', stopped: 'STOPPED without a report', quiet: `no activity for ${Math.round(a.min)} min` }[a.state]
    console.log(`${mark[a.state]} ${a.id.slice(0, 8)}  ${age.padStart(4)}  ${(a.description || '(no description)').slice(0, 44).padEnd(44)}  ${what}`)
  }
  const bad = all.filter(a => a.state === 'stopped' || a.state === 'quiet')
  console.log(
    bad.length
      ? `\n${bad.length} agent(s) need a look: relaunch a stopped one with its brief plus "continue; check git status first". Transcripts: ${tilde(sub)}`
      : `\n${all.filter(a => a.state === 'running').length} running, no silent stops.${shown.length === all.length ? '' : ` (${all.length - shown.length} older finished ones: --all)`}`,
  )
}

// The first message of a fresh coordinator session (session rotation, docs/token-budget.md): the same
// text every time, so a new session continues without the old one's context.
export function handoffBrief(status, { cwd = process.cwd(), file } = {}) {
  const handoff = file ?? status?.handoff ?? path.join(stateDir(), 'HANDOFF.md')
  const repos = Array.isArray(status?.repos) && status.repos.length ? ` Repos: ${status.repos.join(', ')}.` : ''
  return (
    `Coordinator mode: use the subagents skill (/subagents). Continue the previous coordinator session from its handoff file ${handoff}. ` +
    'First read that file, run `taskdesk status` and check the live state (git, open PRs, `taskdesk agents`), then continue with the next step it names. ' +
    `Working folder: ${cwd}.${repos}`
  )
}

export const shellQuote = t => `'${String(t).replace(/'/g, `'\\''`)}'`
export const claudeCommand = (brief, cwd = process.cwd()) => `cd ${shellQuote(cwd)} && claude ${shellQuote(brief)}`

/** `taskdesk handoff --brief [--command|--open]`. */
export function handoffCommand({ brief, command, open } = {}) {
  if (!brief) throw new Error('taskdesk handoff --brief [--command|--open]  (create the file with: taskdesk status handoff)')
  const s = readStatus()
  const text = handoffBrief(s)
  const file = s.handoff ?? path.join(stateDir(), 'HANDOFF.md')
  if (!fs.existsSync(file)) console.error(`! ${tilde(file)} does not exist yet: run taskdesk status handoff and fill it in first.`)
  if (!command && !open) return console.log(text)
  const cmd = claudeCommand(text)
  if (!open) return console.log(cmd)
  if (process.platform !== 'darwin') throw new Error(`--open requires macOS Terminal.app. Run this in a POSIX shell:\n${cmd}`)
  const esc = cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const r = spawnSync('osascript', ['-e', `tell application "Terminal" to do script "${esc}"`, '-e', 'tell application "Terminal" to activate'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`Could not open a Terminal window (${(r.stderr || '').trim()}). Run it yourself:\n${cmd}`)
  console.log(`Opened a new Terminal window with:\n${cmd}`)
}
