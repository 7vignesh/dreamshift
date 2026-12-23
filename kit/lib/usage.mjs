// Usage early warning (optional): `setup --usage` sets Claude Code's statusLine to `taskdesk statusline`.
// Claude Code pipes a JSON object to that command on new assistant messages (and every refreshInterval
// seconds). For claude.ai subscribers it holds rate_limits.five_hour / seven_day with used_percentage
// (0–100) and resets_at (epoch seconds), once the session has had its first API response. The command
// prints a short line ("5h 87% · week 41%") and stores the values per session in
// ~/.config/taskdesk/usage.json. The watcher reads that file and, at the threshold (default 98%), shows
// the same click-only switch dialog as for a hit limit; `taskdesk status` and the status page show it.
//
// Only the terminal app runs the statusLine. The desktop app's Code tab starts Claude Code in stream-json
// mode, which never runs it (tested with Claude Code 2.1.325). There the coordinator reads the usage with
// its get_usage tool and passes it on with `taskdesk usage report` (source "desktop"), which writes the
// same usage.json entry; without that, the limit dialog from the transcript (lib/watch.mjs) is the signal.
//
// An existing statusLine of yours is kept: setup moves it to config.json (usageChained), the kit's command
// runs it with the same input and prints its output before the usage part, and --no-usage puts it back.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { BIN, CONFIG_DIR, HOME, NODE, readJson, writeJson } from './util.mjs'

const SETTINGS = path.join(HOME, '.claude', 'settings.json')
const CONFIG = path.join(CONFIG_DIR, 'config.json')
export const USAGE_FILE = path.join(CONFIG_DIR, 'usage.json')
export const DEFAULT_THRESHOLD = 98
const REFRESH = 60 // seconds; the values only change with API responses, this keeps resets current
const KEEP = 8 * 864e5 // sessions older than 8 days are dropped from usage.json
const WINDOWS = [
  ['fiveHour', 'five_hour', '5h', '5-hour limit'],
  ['sevenDay', 'seven_day', 'week', 'weekly limit'],
]

const config = () => readJson(CONFIG, {})
export const threshold = (c = config()) => (Number.isFinite(c.usageThreshold) ? c.usageThreshold : DEFAULT_THRESHOLD)
// The command's old name too (cliname.mjs): a status line written before the rename is still ours.
const ours = sl => typeof sl?.command === 'string' && /(?:taskdesk|dreamshift)['"]? statusline\b/.test(sl.command)
const command = () => `'${NODE}' '${BIN}' statusline`

/** Turns the statusLine on (keeping an existing one as chained) or off (putting it back). */
export function applyUsage(on) {
  const s = readJson(SETTINGS, {})
  const c = config()
  const current = s.statusLine
  if (on) {
    if (current && !ours(current)) {
      c.usageChained = current
      writeJson(CONFIG, c)
    }
    const base = ours(current) ? current : {}
    s.statusLine = { ...(c.usageChained ?? {}), ...base, type: 'command', command: command(), refreshInterval: Math.min(c.usageChained?.refreshInterval ?? REFRESH, REFRESH) }
    writeJson(SETTINGS, s, { mode: 0o644 })
    return `usage warning at ${threshold(c)}% of the 5-hour or weekly limit (terminal status line${c.usageChained ? ', yours kept in front' : ''})`
  }
  if (ours(current)) {
    if (c.usageChained) s.statusLine = c.usageChained
    else delete s.statusLine
    writeJson(SETTINGS, s, { mode: 0o644 })
  }
  if (c.usageChained) {
    delete c.usageChained
    writeJson(CONFIG, c)
  }
  return 'usage warning off'
}

export function usageState() {
  return ours(readJson(SETTINGS, {}).statusLine) ? 'on' : config().usage ? 'partly' : 'off'
}

const pct = v => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null)

/** Pulls the two windows out of the statusLine input; null when Claude Code sent none. */
export function parseRateLimits(input) {
  const rl = input?.rate_limits
  if (!rl || typeof rl !== 'object') return null
  const out = {}
  for (const [key, src] of WINDOWS) {
    const used = pct(rl[src]?.used_percentage)
    if (used === null) continue
    const r = Number(rl[src]?.resets_at)
    out[key] = { used, resetsAt: Number.isFinite(r) && r > 0 ? r : null }
  }
  return Object.keys(out).length ? out : null
}

export function readUsage() {
  const u = readJson(USAGE_FILE, null)
  return u && typeof u === 'object' && u.sessions && typeof u.sessions === 'object' ? u : { sessions: {} }
}

/** Atomic: own temp file per process, then rename (parallel sessions write too). */
function writeUsage(u) {
  fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true })
  const tmp = `${USAGE_FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(u, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, USAGE_FILE)
}

export function recordUsage(input, now = Date.now()) {
  const limits = parseRateLimits(input)
  if (!limits || typeof input.session_id !== 'string') return null
  const u = readUsage()
  for (const [id, e] of Object.entries(u.sessions)) if (!(now - Date.parse(e.at) < KEEP)) delete u.sessions[id]
  // The same values again are the timed re-run of a session without a new answer: they stay as old as they are, or an
  // idle terminal's 40% would count as newer than the 99% another session just reported.
  const had = u.sessions[input.session_id]
  if (had && WINDOWS.every(([k]) => had[k]?.used === limits[k]?.used && had[k]?.resetsAt === limits[k]?.resetsAt)) return limits
  u.sessions[input.session_id] = {
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT || 'cli',
    source: 'terminal',
    ...limits,
    at: new Date(now).toISOString(),
  }
  writeUsage(u)
  return limits
}

// Desktop app: get_usage returns plan.windows[] like { label: "Weekly · all models", percentUsed: 68,
// resetsAt: "2026-11-20T13:00:00Z" } and a "5-hour" window when it applies. Labels map to the two windows;
// several per window (per-model ones) keep the highest, since each of them stops work when full.
const windowOf = label => (/5.?h|five/i.test(label) ? 'fiveHour' : /week|7.?day|seven/i.test(label) ? 'sevenDay' : null)

/** The windows from get_usage output: an array, { windows }, or { plan: { windows } }. */
export function parseWindows(input) {
  const list = Array.isArray(input) ? input : (input?.plan?.windows ?? input?.windows ?? [])
  const out = {}
  for (const w of Array.isArray(list) ? list : []) {
    const key = windowOf(String(w?.label ?? ''))
    const raw = w?.percentUsed ?? w?.used_percentage ?? w?.percent
    const used = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? pct(Number(raw)) : null
    if (!key || used === null) continue
    const t = typeof w.resetsAt === 'number' ? w.resetsAt * (w.resetsAt > 1e12 ? 0.001 : 1) : Date.parse(w?.resetsAt ?? '') / 1000
    if (!out[key] || used > out[key].used) out[key] = { used, resetsAt: Number.isFinite(t) && t > 0 ? Math.round(t) : null }
  }
  return Object.keys(out).length ? out : null
}

/** `taskdesk usage report`: stores the desktop app's usage like the statusLine stores the terminal's. */
export function reportUsage(windows, now = Date.now()) {
  const limits = parseWindows(windows)
  if (!limits) return null
  const u = readUsage()
  for (const [id, e] of Object.entries(u.sessions)) if (!(now - Date.parse(e.at) < KEEP)) delete u.sessions[id]
  u.sessions[`desktop:${process.env.CLAUDE_CODE_SESSION_ID || 'app'}`] = { entrypoint: 'claude-desktop', source: 'desktop', ...limits, at: new Date(now).toISOString() }
  writeUsage(u)
  return limits
}

/** After an account switch the stored values belong to the old account. */
export function forgetUsage() {
  fs.rmSync(USAGE_FILE, { force: true })
}

/**
 * The newest value per window whose window has not reset yet:
 * { fiveHour: { used, resetsAt, at, session }, sevenDay: … }, each may be missing.
 */
export function currentUsage(now = Date.now(), u = readUsage()) {
  const out = {}
  for (const [key] of WINDOWS) {
    let best = null
    for (const [session, e] of Object.entries(u.sessions)) {
      const w = e?.[key]
      if (!w || pct(w.used) === null) continue
      if (w.resetsAt && w.resetsAt * 1000 <= now) continue
      if (!best || Date.parse(e.at) > Date.parse(best.at)) best = { ...w, at: e.at, session, source: e.source ?? (e.entrypoint === 'claude-desktop' ? 'desktop' : 'terminal') }
    }
    if (best) out[key] = best
  }
  return out
}

const short = limits => WINDOWS.filter(([k]) => limits[k]).map(([k, , label]) => `${label} ${Math.floor(limits[k].used)}%`).join(' · ')

/** "5h 87% · week 41%" or '' when nothing is known. */
export const usageLine = (cur = currentUsage()) => short(cur)
export { short as usageText }

/** The windows at or above the threshold: [{ key, used, resetsAt, name, message }]. */
export function overThreshold(cur = currentUsage(), limit = threshold()) {
  return WINDOWS.filter(([k]) => cur[k] && cur[k].used >= limit).map(([k, , , name]) => ({
    key: k,
    used: cur[k].used,
    resetsAt: cur[k].resetsAt,
    source: cur[k].source,
    name,
    message: `Usage at ${Math.floor(cur[k].used)}% of the ${name}`,
  }))
}

/** The item `taskdesk status` and the status page show under "Waiting for you". */
export function usageItem(cur = currentUsage(), limit = threshold()) {
  const over = overThreshold(cur, limit)
  if (!over.length) return null
  const worst = over.sort((a, b) => b.used - a.used)[0]
  const when = worst.resetsAt ? new Date(worst.resetsAt * 1000).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : null
  return {
    title: `Usage ${Math.floor(worst.used)}% of the ${worst.name}: switch account`,
    note: `refresh the handoff file, then click the switch dialog${when ? ` · resets ${when}` : ''}`,
  }
}

/** `taskdesk statusline`: Claude Code's statusLine command. Never fails loudly; a status line must print. */
export function statusline() {
  let raw = ''
  try {
    raw = fs.readFileSync(0, 'utf8')
  } catch {}
  let input = null
  try {
    input = JSON.parse(raw)
  } catch {}
  let mine = ''
  try {
    const limits = input && recordUsage(input)
    if (limits) mine = short(limits)
  } catch {}
  let theirs = ''
  const chained = config().usageChained
  if (chained?.command && !ours(chained)) {
    const r = spawnSync('/bin/sh', ['-c', chained.command], { input: raw, encoding: 'utf8', timeout: 5000 })
    theirs = (r.stdout ?? '').replace(/\s+$/, '')
  }
  const out = theirs && mine ? `${theirs} · ${mine}` : theirs || mine
  if (out) process.stdout.write(`${out}\n`)
}
