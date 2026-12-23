// Saved logins for the terminal app (`claude`), so switching accounts needs no new login.
//
// Claude Code keeps the terminal's login in the Keychain item "Claude Code-credentials" (field
// claudeAiOauth; the same item also holds local MCP logins in mcpOAuth). Each account you log in to
// once is kept in the Keychain service "taskdesk-accounts"; `use` puts the chosen one back. Only the
// Claude login is swapped: MCP logins, settings, sessions and connectors stay as they are.
// Nothing here logs in for you: new logins always go through `claude auth login` in your browser.
//
// Which account a login belongs to: oauthAccount in ~/.claude.json is not reliable (desktop-app
// sessions write their own account there), so the login's own token is asked via Anthropic's profile
// endpoint, the same one Claude Code uses. The account recorded by the last add/use is not enough either:
// a login made outside the kit (Claude Code's own `claude auth login --console/--sso`, which the app runs for
// Console and SSO, or /login) changes the live login but not the index. So when its access token has run out,
// a save renews it first (as Claude Code would at its next request) and asks again; only without an answer
// does the recorded account count, and only if the live refresh token is the one saved for it.
//
// Renewal: a saved login is only renewed while it is not the terminal's active account (and its refresh
// token is not the one in "Claude Code-credentials"); the live login is Claude Code's to refresh (a save renews it
// only when its access token has run out, see above). The watcher
// (lib/watch.mjs) calls renewSaved every 15 minutes: an access token that ends within RENEW_BEFORE is
// renewed the way Claude Code does it (same token endpoint, client id and scopes), so every saved account
// keeps a working access token and a refresh token that does not run out. A lock (accounts.lock) keeps a
// renewal and a `use` from crossing: `use` waits for it, a renewal skips the round.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { keychainDelete, keychainRead, keychainWrite } from './secrets.mjs'
import { RESET_HINT, allBlockedText, applyLive, block, blockOf, blocks, localTime, parseLiveUsage, pickFree, saveAccountUsage } from './limits.mjs'
import { currentUsage, forgetUsage } from './usage.mjs'
import { CONFIG_DIR, HOME, readJson, tryRun, writeJson } from './util.mjs'

const LIVE = 'Claude Code-credentials'
const SAVED = 'taskdesk-accounts'
const BACKUP = 'taskdesk-login-backup'
const CLAUDE_JSON = path.join(HOME, '.claude.json')
const INDEX = path.join(CONFIG_DIR, 'accounts.json')
const PROFILE = 'https://api.anthropic.com/api/oauth/profile'
const USAGE = 'https://api.anthropic.com/api/oauth/usage' // what Claude Code's /usage shows
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token' // Claude Code's TOKEN_URL
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e' // Claude Code's CLIENT_ID
export const RENEW_BEFORE = 2 * 3600 * 1000
const LOCK = path.join(CONFIG_DIR, 'accounts.lock')
const LOCK_STALE = 2 * 60 * 1000
const user = () => process.env.USER ?? os.userInfo().username

/** Environment without the desktop app's session login, so `claude` uses the terminal's own login. */
const terminalEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE_CODE_|ANTHROPIC_)/.test(k)))

/** Where Homebrew and a global npm install put Claude Code, outside the home folder. */
const SYSTEM_CLAUDE = ['/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude']

/**
 * Claude Code itself, by its full path: Anthropic's installer puts it into ~/.local/bin, which a fresh computer's
 * PATH often lacks (a launchd job, a shell started before the install). By name only as the last resort.
 * `system`: the places outside the home folder (tests pass their own, so a Claude Code on the computer that runs
 * them does not count).
 */
export function claudeCli(env = process.env, home = HOME, system = SYSTEM_CLAUDE) {
  if (env.TASKDESK_CLAUDE) return env.TASKDESK_CLAUDE
  return [path.join(home, '.local/bin/claude'), path.join(home, '.claude/local/claude'), ...system].find(p => fs.existsSync(p)) ?? 'claude'
}
export const CLAUDE_MISSING = 'Claude Code is not installed on this computer. Install it first (the welcome tour does it, or: curl -fsSL https://claude.ai/install.sh | bash), then sign in again.'

const loadIndex = () => ({ active: null, accounts: [], ...readJson(INDEX, {}) })
const saveIndex = idx => writeJson(INDEX, idx)
const parse = raw => {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}
const live = () => parse(keychainRead(LIVE, user()))
const readSlot = email => parse(keychainRead(SAVED, email))

/** Asks Anthropic whose login this is; null when the access token has expired or the call fails. */
async function identify(creds) {
  if (!creds?.accessToken || (creds.expiresAt ?? 0) < Date.now() + 60_000) return null
  try {
    const r = await fetch(PROFILE, {
      headers: { Authorization: `Bearer ${creds.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return null
    const p = await r.json()
    if (!p.account?.email) return null
    return {
      email: p.account.email,
      org: p.organization?.name ?? '',
      oauthAccount: {
        accountUuid: p.account.uuid,
        emailAddress: p.account.email,
        organizationUuid: p.organization?.uuid,
        organizationName: p.organization?.name,
        displayName: p.account.display_name,
        fullName: p.account.full_name,
      },
    }
  } catch {
    return null
  }
}

/** Takes the accounts lock (a directory, atomic); false when another process holds it. Stale after 2 min. */
function lock() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  try {
    fs.mkdirSync(LOCK, { recursive: false })
    return true
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    const st = fs.statSync(LOCK, { throwIfNoEntry: false })
    if (st && Date.now() - st.mtimeMs > LOCK_STALE) {
      fs.rmSync(LOCK, { recursive: true, force: true })
      return lock()
    }
    return false
  }
}
const unlock = () => fs.rmSync(LOCK, { recursive: true, force: true })
async function withLock(fn, { waitMs = 60_000 } = {}) {
  const until = Date.now() + waitMs
  while (!lock()) {
    if (Date.now() > until) throw new Error('Another account switch or renewal is running; try again in a minute.')
    await new Promise(r => setTimeout(r, 500))
  }
  try {
    return await fn()
  } finally {
    unlock()
  }
}

/** One refresh, as Claude Code does it. Returns the new claudeAiOauth or throws with the reason. */
export async function refreshLogin(creds, { now = Date.now(), fetchImpl = fetch } = {}) {
  const r = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: creds.refreshToken, client_id: CLIENT_ID, scope: (creds.scopes ?? []).join(' ') }),
    signal: AbortSignal.timeout(30_000),
  })
  if (r.status !== 200) {
    let why = ''
    try {
      const j = await r.json()
      why = j.error_description || j.error?.message || j.error || ''
    } catch {}
    throw new Error(`token renewal failed (${r.status}${why ? `: ${why}` : ''})`)
  }
  const d = await r.json()
  if (!d.access_token || !Number.isFinite(d.expires_in)) throw new Error('token renewal: unexpected answer')
  return {
    ...creds,
    accessToken: d.access_token,
    refreshToken: d.refresh_token || creds.refreshToken,
    expiresAt: now + d.expires_in * 1000,
    refreshTokenExpiresAt: typeof d.refresh_token_expires_in === 'number' ? now + d.refresh_token_expires_in * 1000 : creds.refreshTokenExpiresAt,
    scopes: typeof d.scope === 'string' && d.scope.trim() ? d.scope.split(' ').filter(Boolean) : creds.scopes,
  }
}

/**
 * Renews every saved login that is not the terminal's live one and whose access token ends within
 * RENEW_BEFORE. Returns [{ email, ok, until?, err? }] for the ones it tried; skips the round when locked.
 * `only`: just that account (the service renews one saved login when it needs its usage, server/accounts.ts).
 * `io` replaces the Keychain and the network in tests.
 */
export async function renewSaved({ now = Date.now(), force = false, only = null, io = {} } = {}) {
  const read = io.read ?? readSlot
  const write = io.write ?? ((email, v) => keychainWrite(SAVED, email, JSON.stringify(v)))
  const liveCreds = io.live ?? (() => live()?.claudeAiOauth)
  if (!(io.lock ?? lock)()) return []
  const out = []
  try {
    const idx = loadIndex()
    for (const { email } of idx.accounts) {
      if (only && email !== only) continue
      // The active account's slot may hold an older refresh token than the live login (Claude Code rotated
      // it); renewing that one could revoke the live login. It is saved fresh when you leave it.
      if (email === idx.active) continue
      const slot = read(email)
      const c = slot?.claudeAiOauth
      if (!c?.refreshToken) continue
      if (c.refreshToken === liveCreds()?.refreshToken) continue // the live login: Claude Code's to refresh
      if (!force && (c.expiresAt ?? 0) - now > RENEW_BEFORE) continue
      if (c.refreshTokenExpiresAt && c.refreshTokenExpiresAt < now) {
        out.push({ email, ok: false, err: 'login expired, add it again' })
        continue
      }
      try {
        const fresh = await refreshLogin(c, { now, fetchImpl: io.fetch ?? fetch })
        // Written only if nothing changed the slot or made it live meanwhile (the lock covers `use`).
        if (email === loadIndex().active || c.refreshToken === liveCreds()?.refreshToken || read(email)?.claudeAiOauth?.refreshToken !== c.refreshToken) continue
        write(email, { ...slot, claudeAiOauth: fresh, renewedAt: now })
        out.push({ email, ok: true, until: fresh.expiresAt })
      } catch (err) {
        out.push({ email, ok: false, err: err.message })
      }
    }
  } finally {
    ;(io.unlock ?? unlock)()
  }
  return out
}

/**
 * Reads the live usage (5-hour, weekly) of every saved account with its own login: the active one with the
 * terminal's live login, the others with their saved (renewed) one. Blocks and frees accounts from it
 * (lib/limits.mjs applyLive). Returns [{ email, ok, parsed?, change?, err? }]. Nothing is refreshed here.
 */
export async function checkAccountsUsage({ now = Date.now(), io = {} } = {}) {
  const read = io.read ?? readSlot
  const liveCreds = io.live ?? (() => live()?.claudeAiOauth)
  const fetchImpl = io.fetch ?? fetch
  const idx = loadIndex()
  const out = []
  for (const { email } of idx.accounts) {
    const c = email === idx.active ? liveCreds() : read(email)?.claudeAiOauth
    if (!c?.accessToken || (c.expiresAt ?? 0) < now + 60_000) {
      out.push({ email, ok: false, err: 'no valid access token right now' })
      continue
    }
    try {
      const r = await fetchImpl(USAGE, { headers: { Authorization: `Bearer ${c.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' }, signal: AbortSignal.timeout(15_000) })
      if (r.status !== 200) throw new Error(`usage ${r.status}`)
      const parsed = parseLiveUsage(await r.json())
      ;(io.save ?? saveAccountUsage)(email, parsed, now)
      out.push({ email, ok: true, parsed, change: applyLive(email, parsed, now) })
    } catch (err) {
      out.push({ email, ok: false, err: err.message })
    }
  }
  return out
}

/**
 * The terminal's login renewed now, the way Claude Code does it, so its owner can be asked. Its old refresh token is
 * used up then, so the new tokens go back into the login item at once, unless Claude Code renewed it meanwhile (that
 * copy counts). null when the renewal fails.
 */
async function renewLive(creds) {
  let fresh
  try {
    fresh = await refreshLogin(creds)
  } catch {
    return null
  }
  const blob = live()
  if (blob?.claudeAiOauth?.refreshToken !== creds.refreshToken) return blob?.claudeAiOauth ?? null
  try {
    keychainWrite(LIVE, user(), JSON.stringify({ ...blob, claudeAiOauth: fresh }))
  } catch {} // the save below still keeps the new tokens in the account's slot
  return fresh
}

/**
 * The account the terminal app is logged in to, or null when that cannot be told. `renew` (a save): when the
 * live access token has run out, renew it first so Anthropic can say whose login it is.
 */
export async function current({ renew = false } = {}) {
  let creds = live()?.claudeAiOauth
  if (!creds?.refreshToken) return null
  const idx = loadIndex()
  let who = await identify(creds)
  if (!who && renew && (creds.expiresAt ?? 0) < Date.now() + 60_000) {
    const fresh = await renewLive(creds)
    if (fresh) {
      creds = fresh
      who = await identify(creds)
    }
  }
  // No answer from Anthropic: the recorded account only if this is the login saved for it.
  who ??= idx.accounts.find(a => a.email === idx.active && readSlot(a.email)?.claudeAiOauth?.refreshToken === creds.refreshToken) ?? null
  if (!who) return null
  return { email: who.email, org: who.org ?? '', plan: creds.subscriptionType ?? '', oauthAccount: who.oauthAccount ?? readSlot(who.email)?.oauthAccount ?? null, creds }
}

/** What the commands print for a login that was not saved because its owner could not be told. */
export const NOT_SAVED = 'The terminal\'s login was not saved: Anthropic did not say whose it is (no network, or the login was signed out).'
/** True when the terminal has a Claude login, whether or not it can be told whose it is. */
export const hasLiveLogin = () => !!live()?.claudeAiOauth?.refreshToken

/**
 * Stores the current login in its slot (always the freshest tokens). Returns the email, or null when the terminal
 * has no login or its owner cannot be told: then nothing is written (never another account's slot).
 */
export async function saveCurrent() {
  const cur = await current({ renew: true })
  if (!cur) return null
  keychainWrite(SAVED, cur.email, JSON.stringify({ claudeAiOauth: cur.creds, oauthAccount: cur.oauthAccount, savedAt: Date.now() }))
  const idx = loadIndex()
  const entry = { email: cur.email, org: cur.org, plan: cur.plan }
  const i = idx.accounts.findIndex(a => a.email === cur.email)
  if (i >= 0) idx.accounts[i] = entry
  else idx.accounts.push(entry)
  idx.active = cur.email
  saveIndex(idx)
  return cur.email
}

export async function list() {
  // Only a label here: without an answer from Anthropic the recorded account is shown, as before.
  const cur = (await current())?.email ?? loadIndex().active
  const blocked = blocks()
  return loadIndex().accounts.map(a => {
    const exp = readSlot(a.email)?.claudeAiOauth?.refreshTokenExpiresAt
    return { ...a, active: a.email === cur, expired: !!exp && new Date(exp).getTime() < Date.now(), expires: exp ?? null, blockedUntil: blocked[a.email]?.until ?? null }
  })
}

/** Saves the current login, then lets you log in to another account in the browser and saves that too. */
export async function add({ email } = {}) {
  const before = await saveCurrent()
  if (before) console.log(`Saved ${before}.`)
  else if (hasLiveLogin()) {
    // Whose it is could not be told: kept as the login before the switch, as `use` does, since the new login replaces it.
    keychainWrite(BACKUP, 'before-switch', keychainRead(LIVE, user()) ?? '{}')
    console.log(`${NOT_SAVED} A copy stays in taskdesk-login-backup until the next switch.`)
  }
  console.log('Log in to the other account in your browser…')
  const r = spawnSync(claudeCli(), ['auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])], { stdio: 'inherit', env: terminalEnv() })
  // Not there at all (spawn failed): say so, instead of a login that "did not finish".
  if (r.error?.code === 'ENOENT') throw new Error(CLAUDE_MISSING)
  if (r.status !== 0) throw new Error('Login did not finish.')
  // The new login is fresh, so the profile check always works here.
  const who = await identify(live()?.claudeAiOauth)
  if (!who) throw new Error('Could not confirm the new login.')
  const idx = loadIndex()
  idx.active = who.email
  saveIndex(idx)
  await saveCurrent()
  console.log(who.email === before ? `Still ${before}; nothing new.` : `Saved ${who.email}; the terminal uses it now.${before ? ` Back with: taskdesk use ${before}` : ''}`)
  return who.email
}

/** Finds a saved account by email, its start, or its number in `taskdesk accounts`. */
export function find(query) {
  const all = loadIndex().accounts
  if (/^\d+$/.test(query)) return all[Number(query) - 1] ?? null
  const q = query.toLowerCase()
  const exact = all.find(a => a.email.toLowerCase() === q)
  if (exact) return exact
  const hits = all.filter(a => a.email.toLowerCase().startsWith(q))
  return hits.length === 1 ? hits[0] : null
}

/**
 * The switch to offer from `from` (default: the terminal's account): the next saved account that is not
 * at a usage limit (lib/limits.mjs). { to } or { to: null, single } or { to: null, nextFree, text }.
 */
export function nextFree(from = loadIndex().active, now = Date.now()) {
  const all = loadIndex().accounts
  const r = pickFree(all, from, { now })
  if (r.nextFree) r.text = allBlockedText(r.nextFree, all.length)
  else if (!r.to && !r.single) r.text = `All other saved accounts are at their usage limit.`
  return r
}

/** Puts a full window of the stored usage (setup --usage) on the account it belongs to. */
export function blockFromUsage(email, now = Date.now(), cur = currentUsage(now)) {
  for (const w of Object.values(cur)) if (w.used >= 100 && w.resetsAt) block(email, w.resetsAt * 1000, 'usage at 100%', now)
}

export const activeEmail = () => loadIndex().active

/** The Anthropic account uuid of a saved account (the desktop app keeps its data under it), or null. */
export const accountUuidOf = email => readSlot(email)?.oauthAccount?.accountUuid ?? null

/** The organization uuid of a saved account, or null. */
export const orgUuidOf = email => readSlot(email)?.oauthAccount?.organizationUuid ?? null

/** The account uuids of all saved accounts. */
export const savedUuids = () => loadIndex().accounts.map(a => accountUuidOf(a.email)).filter(Boolean)

/** The saved account (from `taskdesk accounts`) with this account uuid, or null. */
export const emailOfUuid = uuid => loadIndex().accounts.find(a => accountUuidOf(a.email) === uuid)?.email ?? null

/** Terminal `claude` processes (not the desktop app's own) that still run on the old login. */
export function runningTerminalSessions() {
  return tryRun('ps', ['-axo', 'pid=,command='])
    .out.split('\n')
    .map(l => l.trim().split(/\s+/))
    .filter(([pid, exe]) => exe && pid !== String(process.pid) && (path.basename(exe) === 'claude' || exe.includes('/share/claude/versions/')))
    .filter(([, exe]) => !exe.includes('Application Support/Claude') && !exe.includes('Claude.app'))
    .map(([pid]) => Number(pid))
}

/** Throws when the account is at its usage limit (unless forced), naming a free one or the next free time. */
export function assertFree(target, { force = false } = {}) {
  const blocked = blockOf(target.email)
  if (!blocked || force || target.email === loadIndex().active) return
  const free = nextFree(loadIndex().active)
  throw new Error(
    `${target.email} is at its usage limit until ${localTime(blocked.until)}. ${free.to ? `Free now: ${free.to.email} (taskdesk use ${free.to.email}).` : `All saved accounts are at their usage limit.`} ${RESET_HINT} If it was reset early, switch anyway: taskdesk use ${target.email} --force`.replace(/\s+/g, ' '),
  )
}

/** Switches the terminal app to a saved account. One at its usage limit only with { force: true }. */
export const use = (query, opts) => withLock(() => useUnlocked(query, opts))

async function useUnlocked(query, { force = false } = {}) {
  const target = find(query)
  if (!target) throw new Error(`No saved account "${query}". See: taskdesk accounts`)
  assertFree(target, { force })
  const slot = readSlot(target.email)
  if (!slot?.claudeAiOauth) throw new Error(`${target.email} has no saved login. Run: taskdesk account add --email ${target.email}`)
  const exp = slot.claudeAiOauth.refreshTokenExpiresAt
  if (exp && new Date(exp).getTime() < Date.now()) throw new Error(`The saved login for ${target.email} expired. Run: taskdesk account add --email ${target.email}`)
  const who = await identify(slot.claudeAiOauth)
  if (who && who.email !== target.email) throw new Error(`Saved login of ${target.email} belongs to ${who.email}; run taskdesk account add again.`)
  const leaving = await saveCurrent() // keep the freshest tokens of the account we leave
  if (leaving === target.email) return { email: target.email, changed: false }
  // A login whose owner could not be told stays only in the backup below (BACKUP), never in another account's slot.
  const unsaved = !leaving && hasLiveLogin()

  const raw = keychainRead(LIVE, user())
  const blob = parse(raw)
  if (raw && !blob) throw new Error('The terminal login item is not readable JSON; not touching it.')
  keychainWrite(BACKUP, 'before-switch', raw ?? '{}') // previous state, one copy
  const updated = { ...blob, claudeAiOauth: slot.claudeAiOauth } // mcpOAuth and anything else stay untouched
  keychainWrite(LIVE, user(), JSON.stringify(updated))
  const check = live()
  if (!check?.claudeAiOauth || Object.keys(check.mcpOAuth ?? {}).length !== Object.keys(blob?.mcpOAuth ?? {}).length) {
    if (raw === null) keychainDelete(LIVE, user())
    else keychainWrite(LIVE, user(), raw)
    throw new Error('Switch could not be verified; the previous login was put back.')
  }
  if (leaving) blockFromUsage(leaving) // keep a full window of the account we leave
  const idx = loadIndex()
  idx.active = target.email
  saveIndex(idx)
  forgetUsage() // the stored usage (setup --usage) was the old account's
  const cj = readJson(CLAUDE_JSON, null)
  if (cj && slot.oauthAccount) {
    cj.oauthAccount = { ...cj.oauthAccount, ...slot.oauthAccount }
    writeJson(CLAUDE_JSON, cj)
  }
  return { email: target.email, changed: true, from: leaving, unsaved }
}

export async function remove(query) {
  const target = find(query)
  if (!target) throw new Error(`No saved account "${query}".`)
  keychainDelete(SAVED, target.email)
  const idx = loadIndex()
  idx.accounts = idx.accounts.filter(a => a.email !== target.email)
  if (idx.active === target.email) idx.active = null
  saveIndex(idx)
  return target.email
}
