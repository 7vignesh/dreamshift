// Microsoft's Dreamshift Cloud app (kit/lib/cloudclients.mjs, docs/cloud-clients.md): the operator's
// /etc/taskdesk/oauth/microsoft.json, never in the repository (an app registration belongs to its publisher), shaped
//   { "phone": "<application id>", "desktop": "<application id>" }
//   - `phone`: the public client of the phone apps' protected Microsoft connectors (server/vault.ts, redirect
//     msauth.<bundle id>://auth, consumers and work accounts).
//   - `desktop`: the public client of the open ms365 connector (@softeria/ms-365-mcp-server, MS365_MCP_CLIENT_ID,
//     device code sign-in). Both may name the same app.
// A self-hosted server has no such file: the phone apps need an app of the server's own
// (TASKDESK_VAULT_MICROSOFT_CLIENT_ID), and the open connector signs in with the package's own app as before.
// The person's own app always wins; TASKDESK_MICROSOFT_CLIENT=off turns the Cloud's off.
import fs from 'node:fs'
import { cloudClient } from './cloudclients.mjs'
import { expandKitPath } from './util.mjs'

/** The app ms-365-mcp-server signs in with when no MS365_MCP_CLIENT_ID is set (its cloud-config.js, global cloud). */
export const PACKAGE_CLIENT = '084a3e9f-a9f4-43f7-89f9-d229cf97853e'

const id = (v) => (typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v.trim()) ? v.trim() : null)

/** Microsoft's Dreamshift Cloud apps ({phone, desktop}, each an application id or null), or null (not Dreamshift Cloud, or off). */
export function microsoftClient(env = process.env) {
  const c = cloudClient('microsoft', env)
  if (!c) return null
  const out = { phone: id(c.phone), desktop: id(c.desktop) }
  return out.phone || out.desktop ? out : null
}

/**
 * The client to pin into an open ms365 connector (saved as its MS365_MCP_CLIENT_ID), or null to leave it alone: a
 * connector that names a client keeps it, a protected one runs on a token from the phone (no client), and one already
 * signed in (its token cache exists) keeps the app it signed in with, since the cache is bound to that app (the
 * package's own, PACKAGE_CLIENT); it moves to the Cloud's at its next sign-in (`fresh`). `env`: the connector's
 * filled environment; `base`: the kit's own (where the Cloud's file is found).
 */
export function ms365Pin(c, env, { fresh = false, exists = (f) => fs.existsSync(f), base = process.env } = {}) {
  if (c?.recipe !== 'ms365' || c.protected || c.env?.MS365_MCP_CLIENT_ID || env.MS365_MCP_CLIENT_ID) return null
  const ours = microsoftClient(base)?.desktop
  if (!ours) return null
  const cache = expandKitPath(env.MS365_MCP_TOKEN_CACHE_PATH)
  if (!fresh && cache && exists(cache)) return null
  return ours
}
