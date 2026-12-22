// `taskdesk watch` (runs in the background): notices when Claude hits a usage limit and offers a
// switch. Nothing switches unless you click the button.
//
// Claude Code writes every session to ~/.claude/projects/**/<id>.jsonl, the desktop app's Code tab as
// well as the terminal. A limit shows up there as an API error line with "error":"rate_limit" and the
// message (e.g. "You've hit your 5-hour limit · resets 3pm"); "entrypoint" says where it came from.
// Often the limit comes first as a grace notice instead: a meta user line with "usageLimitNote":"wrap_up"
// ("Usage limit reached; a short grace allowance remains ..."), after which the turn ends normally and
// no rate_limit line follows. That line counts as a limit too; the 15-minute cooldown per entrypoint
// keeps a later rate_limit line from showing a second dialog. Lines older than 10 minutes (their own
// timestamp) are ignored: a session file copied or merged in by sync would otherwise replay old limits.
//  - Terminal (cli): a dialog offers the next saved account; a click runs `taskdesk use <it>`.
//  - Desktop app: the same dialog; a click runs `taskdesk use <it>` too, which also switches the app
//    (it restarts; sessions and connectors stay) and Claude in Chrome (Chrome restarts with its tabs).
//    It runs in a Terminal window (a .command file opened with `open`, like `use --detached`), not as a
//    hidden child of this job: you see the app's own quit question ("Claude is still working") and the
//    result, the switch survives a restart of this job (an update, KeepAlive), and it quits the app
//    with Terminal's Automation permission. Its output also goes to ~/.config/taskdesk/last-switch.log.
// Early warning: the terminal's statusLine (setup --usage) and, in the desktop app, the coordinator
// (`taskdesk usage report`) write the usage to ~/.config/taskdesk/usage.json (lib/usage.mjs). At the threshold (default 98%) of the 5-hour or the
// weekly limit the terminal dialog comes once per window (keyed by its reset time), not within 15 minutes
// of another dialog, and with the same click-only switch.
// Only free accounts are offered: each limit is remembered for the account it hit (lib/limits.mjs, with the
// reset time from the message), and the dialog skips accounts still blocked. When every saved account is
// blocked, it says so and names the one free first, with its reset time in local time.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { activeEmail, checkAccountsUsage, emailOfUuid, nextFree, renewSaved, runningTerminalSessions, use } from './accounts.mjs'
import { appAccountUuid } from './app.mjs'
import { FALLBACK_MS, block, blockEstimated, liveBlock, localTime, parseReset, unblock } from './limits.mjs'
import { USAGE_FILE, currentUsage, overThreshold } from './usage.mjs'
import { BIN, CONFIG_DIR, HOME, NODE, tryRun } from './util.mjs'

const PROJECTS = path.join(HOME, '.claude', 'projects')
const COOLDOWN = 15 * 60 * 1000

const offsets = new Map() // file -> bytes already read
const partial = new Map() // file -> unfinished last line
const lastShown = new Map() // 'cli' | 'desktop' -> time
let lastEarly = 0 // last early warning; kept apart so the dialog at the limit itself still comes
const warned = new Set() // '<window>:<resets_at>' already warned about
let dialogOpen = false

/** The account a limit from `where` belongs to: the app's own account for the desktop app. */
export function accountOf(where) {
  const uuid = where === 'desktop' ? appAccountUuid() : null
  return (uuid && emailOfUuid(uuid)) || activeEmail()
}

const log = msg => console.log(`${new Date().toLocaleString('sv-SE')} ${msg}`)

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.jsonl')) out.push(p)
  }
  return out
}

/** Runs AppleScript; resolves with stdout (empty when cancelled or timed out). */
function osa(script) {
  return new Promise(resolve => {
    const p = spawn('osascript', ['-e', script])
    let out = ''
    p.stdout.on('data', d => (out += d))
    p.on('close', () => resolve(out.trim()))
    p.on('error', () => resolve(''))
  })
}
const str = s => `"${String(s).replace(/(["\\])/g, '\\$1')}"`
export const notify = (title, text) => osa(`display notification ${str(text)} with title ${str(title)}`)

const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`
export const SWITCH_LOG = path.join(CONFIG_DIR, 'last-switch.log')

/** The shell script the Terminal window runs for a desktop switch (it deletes itself first). */
export function switchScript(email, { node = NODE, bin = BIN, log = SWITCH_LOG } = {}) {
  return [
    '#!/bin/sh',
    '# taskdesk: account switch from the limit dialog (lib/watch.mjs). Deletes itself.',
    'rm -f "$0"',
    `echo ${q(`taskdesk: switching to ${email}. The Claude app quits and starts again; if it asks, click "Quit anyway" (or "Wait for Claude").`)}`,
    'echo',
    `{ ${q(node)} ${q(bin)} use ${q(email)}; echo "exit $?"; } 2>&1 | tee ${q(log)}`,
    `if tail -n 1 ${q(log)} | grep -qx 'exit 0'; then echo; echo 'Done. You can close this window.'; else echo; echo 'The switch did not finish; see above (also in ~/.config/taskdesk/last-switch.log).'; fi`,
    '',
  ].join('\n')
}

/**
 * Starts the desktop switch in a new Terminal window. `open` (LaunchServices) needs no Automation
 * permission, unlike `tell application "Terminal"`. Returns { ok, file, err }.
 */
export function openSwitchTerminal(email, { dir = CONFIG_DIR, open = f => tryRun('open', ['-a', 'Terminal', f]) } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `switch-${Date.now()}.command`)
  fs.writeFileSync(file, switchScript(email), { mode: 0o700 })
  const r = open(file)
  if (!r.ok) fs.rmSync(file, { force: true })
  return { ok: r.ok, file, err: (r.err ?? '').trim() }
}

/** Shows a dialog; resolves with the clicked button, or null for the first ("Not now") or a timeout. */
export async function ask(text, buttons) {
  const out = await osa(
    `display dialog ${str(text)} with title "taskdesk" buttons {${buttons.map(str).join(', ')}} default button ${buttons.length} cancel button 1 giving up after 900 with icon caution`,
  )
  const m = out.match(/button returned:(.*?)(, gave up:(true|false))?$/)
  return m && m[3] !== 'true' && m[1] !== buttons[0] ? m[1] : null
}

/**
 * Resolves with 'busy' (another dialog is open), 'cooldown', or 'shown'. An early warning ({ early: true })
 * respects both cooldowns but only starts its own, so a "Not now" at 98% does not hide the dialog at 100%.
 */
async function onLimit(where, message, { early = false } = {}) {
  const now = Date.now()
  if (dialogOpen) return 'busy'
  if (now - (lastShown.get(where) ?? 0) < COOLDOWN || (early && now - lastEarly < COOLDOWN)) return 'cooldown'
  if (early) lastEarly = now
  else lastShown.set(where, now)
  dialogOpen = true
  try {
    const free = nextFree(accountOf(where))
    const to = free.to
    if (!to && !free.single) {
      log(`${where} limit: no free account (${free.text})`)
      await ask(`${where === 'cli' ? 'Terminal' : 'Claude app'}: ${message}.\n\n${free.text}`, ['OK'])
      return 'shown'
    }
    if (where === 'cli') {
      if (!to) {
        await notify('Claude terminal hit a limit', `${message}. Save another account with: taskdesk account add`)
        return 'shown'
      }
      const button = await ask(`Terminal: ${message}.\n\nSwitch the terminal to ${to.email}? Sessions, connectors and settings stay.`, ['Not now', `Switch to ${to.email}`])
      if (!button) return 'shown'
      const r = await use(to.email)
      const running = runningTerminalSessions().length
      log(`switched terminal to ${r.email}`)
      await notify(
        'Terminal switched',
        `Now ${r.email}.${running ? ` Restart the running claude session${running > 1 ? 's' : ''} (claude --continue picks up where you were).` : ''}`,
      )
    } else {
      if (!to) {
        await notify('Claude app hit a limit', `${message}. Save another account with: taskdesk account add`)
        return 'shown'
      }
      const button = await ask(
        `Claude app: ${message}.\n\nSwitch to ${to.email}? A Terminal window runs the switch: the app restarts (and Chrome, if Claude in Chrome is signed in there); sessions, tabs and connectors stay. If the app asks before quitting, click "Quit anyway".`,
        ['Not now', `Switch to ${to.email}`],
      )
      if (!button) return 'shown'
      if (!fs.existsSync(BIN)) throw new Error(`taskdesk not found at ${BIN}`)
      // The full CLI switch (so the app part, useInApp, runs too), in a Terminal window.
      const r = openSwitchTerminal(to.email)
      if (r.ok) {
        log(`desktop limit: taskdesk use ${to.email} started in a Terminal window (output: ${SWITCH_LOG})`)
        return 'shown'
      }
      // No Terminal: run it in the background, detached, so a restart of this job cannot end it halfway.
      log(`desktop limit: Terminal did not open (${r.err || 'unknown error'}); running taskdesk use ${to.email} in the background`)
      const out = fs.openSync(SWITCH_LOG, 'w')
      spawn(process.execPath, [BIN, 'use', to.email], { detached: true, stdio: ['ignore', out, out] }).unref()
      fs.closeSync(out)
      await notify('Switching', `To ${to.email} in the background; result in ~/.config/taskdesk/last-switch.log`)
    }
  } catch (err) {
    log(`error: ${err.message}`)
    await notify('taskdesk', err.message)
  } finally {
    dialogOpen = false
  }
  return 'shown'
}

/** Early warning: once per window and reset time; tried again while another dialog is open. */
async function checkUsage(now = Date.now()) {
  if (dialogOpen) return
  let over
  try {
    over = overThreshold(currentUsage(now))
  } catch (err) {
    return log(`usage.json: ${err.message}`)
  }
  // A window at 100% blocks its account until it resets (the terminal's usage belongs to the terminal's
  // account, the coordinator's report to the app's).
  for (const w of over) if (w.used >= 100 && w.resetsAt) block(accountOf(w.source === 'desktop' ? 'desktop' : 'cli'), w.resetsAt * 1000, `${w.name} at 100%`, now)
  for (const w of over) {
    const key = `${w.key}:${w.resetsAt ? Math.round(w.resetsAt / 60) : 'unknown'}`
    if (warned.has(key)) continue
    // A value the coordinator reported from the desktop app gets the app's dialog (switches both).
    const where = w.source === 'desktop' ? 'desktop' : 'cli'
    log(`usage (${where}): ${w.message}`)
    if ((await onLimit(where, w.message, { early: true })) !== 'busy') warned.add(key)
  }
}

const renewFailed = new Map() // email -> last error told about
async function renewRound() {
  let res
  try {
    res = await renewSaved()
  } catch (err) {
    return log(`renewal: ${err.message}`)
  }
  for (const r of res) {
    if (r.ok) {
      renewFailed.delete(r.email)
      log(`renewed the saved login of ${r.email} (valid until ${new Date(r.until).toLocaleString('sv-SE')})`)
    } else {
      log(`renewal of ${r.email}: ${r.err}`)
      // A refused refresh token will not come back by itself: say it once, until it works again.
      if (/\b(400|401)\b|expired/.test(r.err) && renewFailed.get(r.email) !== r.err) {
        renewFailed.set(r.email, r.err)
        await notify('taskdesk', `The saved login of ${r.email} could not be renewed (${r.err}). Add it again: taskdesk account add --email ${r.email}`)
      }
    }
  }
}

async function usageRound() {
  let res
  try {
    res = await checkAccountsUsage()
  } catch (err) {
    return log(`account usage: ${err.message}`)
  }
  for (const r of res) {
    if (r.change === 'blocked') log(`account usage: ${r.email} blocked until ${localTime(liveBlock(r.parsed).until)} (${liveBlock(r.parsed).reason})`)
    if (r.change === 'freed') log(`account usage: ${r.email} is free again`)
  }
}

export const STALE_MS = 10 * 60 * 1000
/** A transcript line older than STALE_MS (by its own timestamp); lines without one count as new. */
export const isStale = (j, now = Date.now()) => {
  const at = Date.parse(j?.timestamp ?? '')
  return Number.isFinite(at) && now - at > STALE_MS
}

/**
 * Remembers the limit for the account it hit: until the reset time in the message, else (grace notice)
 * until the fullest known window resets, else for FALLBACK_MS.
 */
export function recordLimit(where, text, now = Date.now()) {
  const email = accountOf(where)
  if (!email) return null
  const reset = parseReset(text, now)
  if (reset) return block(email, reset, text, now)
  const fullest = Object.values(currentUsage(now)).sort((a, b) => b.used - a.used)[0]
  const until = fullest?.resetsAt ? fullest.resetsAt * 1000 : now + FALLBACK_MS
  return blockEstimated(email, until, text || 'grace notice', now)
}

function check(file) {
  const st = fs.statSync(file, { throwIfNoEntry: false })
  if (!st?.isFile()) return
  const from = offsets.get(file) ?? 0
  if (st.size <= from) {
    if (st.size < from) {
      offsets.set(file, st.size)
      partial.delete(file)
    }
    return
  }
  const fd = fs.openSync(file, 'r')
  const buf = Buffer.alloc(st.size - from)
  fs.readSync(fd, buf, 0, buf.length, from)
  fs.closeSync(fd)
  offsets.set(file, st.size)
  const lines = ((partial.get(file) ?? '') + buf.toString('utf8')).split('\n')
  partial.set(file, lines.pop())
  for (const line of lines) {
    if (!line.includes('"rate_limit"') && !line.includes('"usageLimitNote"')) continue
    let j
    try {
      j = JSON.parse(line)
    } catch {
      continue
    }
    // A file the watcher sees for the first time is read from its start: a session copied or merged in
    // (sync, archive) brings its old limit lines with it. Only a limit from the last minutes counts.
    if (isStale(j)) continue
    const where = j.entrypoint === 'claude-desktop' ? 'desktop' : 'cli'
    const at = Date.parse(j.timestamp ?? '') || Date.now()
    if (j.usageLimitNote === 'release' && j.isMeta) {
      if (unblock(accountOf(where))) log(`limit (${where}): released`)
      continue
    }
    if (j.usageLimitNote === 'wrap_up' && j.isMeta) {
      log(`limit (${where}): grace notice`)
      recordLimit(where, null, at)
      onLimit(where, 'Usage limit reached, only a short grace allowance is left')
      continue
    }
    if (j.error !== 'rate_limit' || !j.isApiErrorMessage) continue
    const text = (Array.isArray(j.message?.content) ? j.message.content.map(c => c.text ?? '').join(' ') : String(j.message?.content ?? '')).trim()
    log(`limit (${where}): ${text}`)
    recordLimit(where, text, at)
    onLimit(where, text.replace(/^You've hit your /, 'Hit the ') || 'Usage limit reached')
  }
}

export function watch() {
  fs.mkdirSync(PROJECTS, { recursive: true })
  for (const f of walk(PROJECTS)) offsets.set(f, fs.statSync(f).size) // only what happens from now on
  log(`watching ${PROJECTS}`)
  fs.watch(PROJECTS, { recursive: true }, (_, name) => {
    if (name?.endsWith('.jsonl')) check(path.join(PROJECTS, name))
  })
  // usage.json is small and written at most once a minute per session; polling is enough.
  log(`usage warning from ${USAGE_FILE}`)
  setInterval(checkUsage, 20_000)
  checkUsage()
  // Keeps every saved login (not the active one) renewed, so a switch never meets an expired login.
  setInterval(renewRound, 15 * 60_000)
  // Live 5-hour and weekly usage of every account: blocks and frees accounts for the switch dialog.
  setInterval(usageRound, 5 * 60_000)
  renewRound().then(usageRound)
}

export { check as _check, onLimit as _onLimit, checkUsage as _checkUsage }
