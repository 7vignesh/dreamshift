// Protected connectors (the phone-held kind, going): the same connectors as every other one (same MCP servers, same
// tools), but their sign-in lives only on the person's phone (Dreamshift's server/vault.ts, ios VaultView). Nothing here holds a refresh token.
//
// - Until PHONE_ACCOUNTS_UNTIL (2027-06-30): new ones are no longer added (Google and Microsoft sign in on the
//   server now); an existing entry with `protected` set is never registered in ~/.claude.json (connectors.mjs
//   `register`), so no session reaches it on its own. `taskdesk protect move <name>` turns it into the server's own.
// - Dreamshift gives a task's session the connector through its own endpoint and asks the person to approve it on
//   the phone; the phone then mints a short-lived access token and Dreamshift sends it with each call to this gateway
//   (x-taskdesk-grant, x-taskdesk-grant-token, x-taskdesk-grant-mode). The gateway uses it for that call
//   only and keeps it nowhere but in the running server process of that approval.
// - Without an approval only initialize and tools/list answer, from the list saved at the last approval (tool names
//   and descriptions, no data), so a session sees the tools before it asks.
// - A read-only approval only lets tools through that the server marks readOnlyHint.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConnectors, saveConnectors } from './connectors.mjs'
import { readJson, writeJson } from './util.mjs'
import { GOOGLE_KEYS } from './googleclient.mjs'
import { emailOf } from './signin.mjs'

/** The day the phone-held kind goes (server/vault.ts PHONE_ACCOUNTS_UNTIL): until then old ones still run here. */
export const PHONE_ACCOUNTS_UNTIL = '2027-06-30'

/** The recipe a phone-held account moves to: the same MCP server, signed in on the server. */
const RECIPE = { google: 'google', microsoft: 'ms365' }

/**
 * `taskdesk protect move <name>`: a Google or Microsoft account whose sign-in an older Dreamshift kept on the phone
 * becomes the kit's own account connector under the same name and address (`google` / `ms365` recipe, like
 * `taskdesk add google --email`), at "Asks you" from the first moment (`level: approval`, so it is never registered for
 * sessions, also not while it waits for its sign-in). The sign-in itself follows on the server (Dreamshift ›
 * Connectors). Returns { name, provider, email }.
 */
export async function moveToServer(name, { load = loadConnectors, add, level = 'approval', hasKey } = {}) {
  const c = load()[name]
  // Moved already (a second click, a retry after a break halfway): nothing to do.
  if (c && !c.protected && (c.recipe === 'google' || c.recipe === 'ms365')) return { name, provider: c.recipe === 'google' ? 'google' : 'microsoft', email: c.email ?? null, moved: true }
  if (!c?.protected) throw new Error(`${name} is not an account whose sign-in is on the phone`)
  const provider = c.protected.provider
  const email = String(c.protected.email ?? c.email ?? '').trim().toLowerCase()
  if (!RECIPE[provider] || !email) throw new Error(`${name}: no provider or address to sign in again`)
  if (level !== 'approval' && level !== 'never') throw new Error('level: approval or never')
  // Google signs in on the server with a Desktop client (the person's own keys, or Dreamshift Cloud's): without one the
  // moved connector could never sign in, so the phone's sign-in stays until there is one.
  if (provider === 'google') {
    const has = hasKey ?? (await import('./secrets.mjs')).hasSecret
    if (!GOOGLE_KEYS.every((k) => has(k))) throw new Error(`This server has no Google sign-in set up yet (${GOOGLE_KEYS.join(', ')}, kit/docs/connectors.md "Google"): ${name} keeps its sign-in on your phone until then.`)
  }
  const addConnector = add ?? (await import('./connectors.mjs')).addConnector
  await addConnector(RECIPE[provider], { name, email, level, noPrompt: true, quiet: true })
  return { name, provider, email }
}

/**
 * The approval's access as environment for `taskdesk run` (TASKDESK_KIT_GRANT_ENV), per provider: a phone-held
 * account's, or a sealed Google or Microsoft account's (the access token its approving device minted, the gateway's
 * sealedCall; `account` the address it signed in as). Only the access token, never a refresh token.
 */
export function grantEnv(c, token, { dir, expiresAt, scopes, account } = {}) {
  const p = c.protected?.provider ?? (c.env?.MS365_MCP_TOKEN_CACHE_PATH ? 'microsoft' : c.env?.WORKSPACE_MCP_CREDENTIALS_DIR ? 'google' : null)
  if (p === 'microsoft') return { env: { MS365_MCP_OAUTH_TOKEN: token } }
  if (p === 'google') {
    // workspace-mcp reads its login from a file: one with this access token only (no refresh token), in a folder of
    // this approval that goes when the approval's server stops.
    const email = String(c.protected?.email ?? account ?? emailOf(c) ?? '').trim()
    if (!email || /[/\\\0]/.test(email) || email.startsWith('.')) throw new Error('No account address for this sign-in.')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, `${email}.json`)
    fs.writeFileSync(file, JSON.stringify({ token, refresh_token: null, token_uri: 'https://oauth2.googleapis.com/token', client_id: 'taskdesk-access-only', client_secret: '', scopes: scopes ?? null, expiry: new Date(expiresAt ?? Date.now() + 3600_000).toISOString().replace('Z', '') }), { mode: 0o600 })
    // A phone-held account had no client of the server's; a sealed one keeps its own (its scopes, Dreamshift Cloud's).
    return { env: { WORKSPACE_MCP_CREDENTIALS_DIR: dir, ...(c.protected ? { GOOGLE_OAUTH_CLIENT_ID: 'taskdesk-protected', GOOGLE_OAUTH_CLIENT_SECRET: 'none' } : {}) }, dir }
  }
  return { env: {} }
}

/** Where an approval's files live: tmpfs when there is one (gone at a reboot too). */
export function grantDir(person, grant) {
  const base = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir()
  return path.join(base, `taskdesk-grant-${process.getuid?.() ?? 'u'}`, person, grant.replace(/[^a-z0-9_-]/gi, ''))
}

/** The tool list saved at the last approval (names, descriptions, schemas, annotations; no data). */
const cacheFile = (store, name) => path.join(store.dir, 'protected-cache', `${name}.json`)
export const readCache = (store, name) => readJson(cacheFile(store, name), null)
export function writeCache(store, name, cache) {
  fs.mkdirSync(path.dirname(cacheFile(store, name)), { recursive: true, mode: 0o700 })
  writeJson(cacheFile(store, name), cache)
}

/** Is this tool marked read only by its server (the cached list)? Unknown tools count as writing. */
export function readOnlyTool(cache, tool) {
  return cache?.tools?.find(t => t.name === tool)?.annotations?.readOnlyHint === true
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** Only loopback requests come from Dreamshift itself; remote clients (another machine) cannot send approvals. */
export const isLoopback = req => LOOPBACK.has(req?.socket?.remoteAddress)

/** The approval headers Dreamshift sends with a call, or null. */
export function grantOf(req) {
  if (req.socket !== undefined && !isLoopback(req)) return null
  const id = req.headers['x-taskdesk-grant']
  const token = req.headers['x-taskdesk-grant-token']
  const mode = req.headers['x-taskdesk-grant-mode'] === 'write' ? 'write' : 'read'
  const exp = Number(req.headers['x-taskdesk-grant-expires'])
  const scopes = typeof req.headers['x-taskdesk-grant-scopes'] === 'string' ? req.headers['x-taskdesk-grant-scopes'].split(/\s+/).filter(Boolean) : null
  if (typeof id !== 'string' || !/^[a-z0-9_-]{6,80}$/i.test(id) || typeof token !== 'string' || token.length < 10) return null
  return { id, token, mode, scopes, expiresAt: Number.isFinite(exp) ? exp : undefined }
}

/** Stops an approval's server and removes its files. */
export function dropGrantFiles(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true })
}

export const _spawn = spawn
