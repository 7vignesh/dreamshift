// Which saved account is blocked by a usage limit right now, and until when.
//
// Claude Code only reports a limit for the account it runs on, so the kit remembers it per account in
// ~/.config/taskdesk/limits.json: { "<email>": { until: <epoch ms>, reason, at } }. It is filled by
//  - the watcher (lib/watch.mjs): a rate_limit line ("You've hit your 5-hour limit · resets 7:30am
//    (Europe/Berlin)") blocks the account it came from until that time; the grace notice blocks it until
//    the reset of the fullest known window (usage.json), else for 5 hours; a "release" note frees it;
//  - the usage (lib/usage.mjs): a window at 100% blocks the account until that window resets;
//  - `use`: before the stored usage of the account you leave is dropped, a full window is kept here.
// An entry whose time has passed counts as free and is dropped on the next write. The switch dialog and
// `taskdesk use` offer only free accounts; when all are blocked they say which one frees up first.
import path from 'node:path'
import { CONFIG_DIR, readJson, writeJson } from './util.mjs'

export const LIMITS_FILE = path.join(CONFIG_DIR, 'limits.json')
export const FALLBACK_MS = 5 * 3600 * 1000 // grace notice without a known reset time

const load = () => {
  const l = readJson(LIMITS_FILE, {})
  return l && typeof l === 'object' && !Array.isArray(l) ? l : {}
}

/** { email: { until, reason, at } } with only the entries still in force. */
export function blocks(now = Date.now(), all = load()) {
  return Object.fromEntries(Object.entries(all).filter(([, b]) => Number.isFinite(b?.until) && b.until > now))
}

/** The block of one account, or null when it is free. */
export const blockOf = (email, now = Date.now()) => (email ? (blocks(now)[email] ?? null) : null)

/** Marks an account blocked until `until` (epoch ms). A later known end wins over an earlier one. */
export function block(email, until, reason = '', now = Date.now()) {
  if (!email || !Number.isFinite(until) || until <= now) return null
  const all = blocks(now)
  const old = all[email]
  // A real reset time replaces an estimate; otherwise keep the later end (weekly beats 5-hour).
  if (old && !old.estimated && old.until > until) return old
  all[email] = { until, reason, at: new Date(now).toISOString() }
  writeJson(LIMITS_FILE, all)
  return all[email]
}

/** Same as block, but only an estimate: never shortens or replaces a known end. */
export function blockEstimated(email, until, reason = '', now = Date.now()) {
  const old = blockOf(email, now)
  if (old) return old
  const b = block(email, until, reason, now)
  if (b) {
    const all = load()
    all[email].estimated = true
    writeJson(LIMITS_FILE, all)
  }
  return b
}

/** Frees an account (Claude's "earlier usage-limit notes no longer apply"). */
export function unblock(email, now = Date.now()) {
  const all = blocks(now)
  if (!(email in all)) return false
  delete all[email]
  writeJson(LIMITS_FILE, all)
  return true
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** Milliseconds the zone is ahead of UTC at `t`. */
function zoneOffset(t, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(t)
      .map(x => [x.type, x.value]),
  )
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(t / 1000) * 1000
}

/** Epoch ms of a wall-clock time in a zone. */
function zoned(y, mo, d, h, mi, timeZone) {
  const guess = Date.UTC(y, mo, d, h, mi)
  let t = guess - zoneOffset(guess, timeZone)
  t = guess - zoneOffset(t, timeZone) // across a DST change
  return t
}

/**
 * The reset time in a limit message, as epoch ms, or null.
 * "resets 7:30am (Europe/Berlin)" is the next such time after `now`; "resets Nov 20 at 3am (…)" that date.
 * Claude Code writes a reset more than 24 h away with a comma, the year only when it is not this year:
 * "resets Dec 24, 11pm (…)", "resets Jan 2, 2027, 9am (…)".
 */
export function parseReset(text, now = Date.now()) {
  const m = String(text ?? '').match(/resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:\s+at\s+|,\s*))?(\d{1,2})(?::(\d{2}))?\s*([ap]m)?(?:\s*\(([^)]+)\))?/i)
  if (!m) return null
  const [, mon, day, year, hh, mm = '0', ampm, tzRaw] = m
  let timeZone = tzRaw?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
  } catch {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  }
  let h = Number(hh) % 12
  if (!ampm) h = Number(hh)
  else if (ampm.toLowerCase() === 'pm') h += 12
  const mi = Number(mm)
  if (h > 23 || mi > 59) return null
  const today = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(now)
  const part = k => Number(today.find(x => x.type === k).value)
  if (mon) {
    const mo = MONTHS.indexOf(mon.toLowerCase())
    if (mo < 0) return null
    let y = year ? Number(year) : part('year')
    let t = zoned(y, mo, Number(day), h, mi, timeZone)
    if (!year && t < now - 864e5) t = zoned(++y, mo, Number(day), h, mi, timeZone) // "Jan 2" seen in December
    return t
  }
  let t = zoned(part('year'), part('month') - 1, part('day'), h, mi, timeZone)
  if (t <= now) t = zoned(part('year'), part('month') - 1, part('day') + 1, h, mi, timeZone)
  return t
}

/** "Thu 20 Nov, 03:00" in local time. */
export const localTime = t => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/**
 * The switch to offer from `active` among `accounts` (in their saved order, wrapping around):
 *  { to }                         the next account that is not blocked,
 *  { to: null, single: true }     fewer than two saved accounts,
 *  { to: null, nextFree: { email, until } }   all others are blocked; nextFree is the one free first
 *                                             (the active account counts there too).
 */
export function pickFree(accounts, active, { now = Date.now(), blocked = blocks(now) } = {}) {
  if (accounts.length < 2) return { to: null, single: true }
  const i = accounts.findIndex(a => a.email === active)
  for (let k = 1; k <= accounts.length; k++) {
    const a = accounts[(i + k + accounts.length) % accounts.length]
    if (a.email === active) continue
    if (!blocked[a.email]) return { to: a }
  }
  // The active account is at its limit too when the dialog asks; it counts once its end is known.
  const soonest = accounts
    .filter(a => blocked[a.email])
    .map(a => ({ email: a.email, until: blocked[a.email].until }))
    .sort((a, b) => a.until - b.until)[0]
  return { to: null, nextFree: soonest }
}

/** The kit only knows the reset time from Claude's message; Anthropic sometimes resets limits earlier. */
export const RESET_HINT = 'Limits are sometimes reset early: check claude.ai/settings/usage in that account.'

/** "Everything is blocked", the next free time, and what to do if a limit was reset early. */
export const allBlockedText = (nextFree, count) =>
  `All ${count} saved accounts are at their usage limit. The next one is free again ${nextFree.until ? `on ${localTime(nextFree.until)}` : 'soon'} (${nextFree.email}). ${RESET_HINT} If one is free already, switch with: taskdesk use <account> --force`

// Live usage per account (Anthropic's /api/oauth/usage, read with each account's own saved login): the
// 5-hour window when the plan has one, the weekly one and the weekly per-model ones. A full window blocks
// the account until it resets; when none is full any more, an earlier block ends (also after an early
// reset). Extra usage that is on and has budget left keeps the account usable.
export const LIVE_WINDOWS = [
  ['five_hour', '5h', '5-hour limit'],
  ['seven_day', 'week', 'weekly limit'],
  ['seven_day_opus', 'Opus week', 'weekly Opus limit'],
  ['seven_day_sonnet', 'Sonnet week', 'weekly Sonnet limit'],
]
export const ACCOUNT_USAGE_FILE = path.join(CONFIG_DIR, 'account-usage.json')
const FRESH_BLOCK_MS = 2 * 60 * 1000 // a block from a limit message this new is not undone by live data

/** { windows: [{ key, label, name, used, resetsAt }], extraOpen } from the usage endpoint's answer. */
export function parseLiveUsage(u) {
  const windows = []
  for (const [key, label, name] of LIVE_WINDOWS) {
    const w = u?.[key]
    if (!w || !Number.isFinite(w.utilization)) continue
    const r = Date.parse(w.resets_at ?? '')
    windows.push({ key, label, name, used: w.utilization, resetsAt: Number.isFinite(r) ? r : null })
  }
  return { windows, extraOpen: extraLeft(u?.extra_usage) }
}

/** Extra usage still pays: on, not turned off for a reason, and its monthly budget (when it has one) not spent.
 * The endpoint does not always send spend_limit_reached; used_credits, monthly_limit and utilization say it too. */
function extraLeft(x) {
  if (!x?.is_enabled || x.spend_limit_reached || x.disabled_reason) return false
  if (Number.isFinite(x.utilization) && x.utilization >= 100) return false
  if (Number.isFinite(x.monthly_limit) && Number.isFinite(x.used_credits) && x.used_credits >= x.monthly_limit) return false
  return true
}

/** The block the live usage means: until the latest reset of a full window; null when usable. */
export function liveBlock({ windows, extraOpen }) {
  if (extraOpen) return null
  const full = windows.filter(w => w.used >= 100 && w.resetsAt)
  if (!full.length) return null
  const last = full.sort((a, b) => b.resetsAt - a.resetsAt)[0]
  return { until: last.resetsAt, reason: `${full.map(w => w.name).join(' and ')} at 100% (live)` }
}

/** Puts the live usage of one account into limits.json: 'blocked', 'freed' or null (no change). */
export function applyLive(email, parsed, now = Date.now()) {
  const all = blocks(now)
  const old = all[email]
  const lb = liveBlock(parsed)
  if (lb) {
    if (old && Math.abs(old.until - lb.until) < 60_000) return null // the endpoint's reset time jitters by under a second
    all[email] = { until: lb.until, reason: lb.reason, at: new Date(now).toISOString(), live: true }
    writeJson(LIMITS_FILE, all)
    return 'blocked'
  }
  // An empty response or a full window with an unknown reset does not show that usage is available.
  if (!parsed.extraOpen && (!parsed.windows.length || parsed.windows.some(w => w.used >= 100))) return null
  if (!old || now - Date.parse(old.at) < FRESH_BLOCK_MS) return null
  delete all[email]
  writeJson(LIMITS_FILE, all)
  return 'freed'
}

export const loadAccountUsage = () => readJson(ACCOUNT_USAGE_FILE, {}) ?? {}
export function saveAccountUsage(email, parsed, now = Date.now()) {
  const all = loadAccountUsage()
  all[email] = { ...parsed, at: new Date(now).toISOString() }
  writeJson(ACCOUNT_USAGE_FILE, all)
}

/** "5h 40% · week 93%" (5h only when the plan has one), or '' when nothing recent is known. */
export function accountUsageLine(email, now = Date.now(), all = loadAccountUsage()) {
  const e = all[email]
  if (!e || !(now - Date.parse(e.at) < 30 * 60 * 1000)) return ''
  return e.windows
    .filter(w => !w.resetsAt || w.resetsAt > now)
    .map(w => `${w.label} ${Math.floor(w.used)}%`)
    .join(' · ')
}
