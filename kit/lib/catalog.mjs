// Where the kit finds connectors (docs/connectors-catalog.md), all read as MCP server.json by one reader
// (lib/manifest.mjs fromRegistry):
//  1. our setups (kit/connectors/) and the team's server.json files (connectors.d, a profile's connectors/),
//  2. team registries (lib/sources.mjs, `taskdesk sources add <url>`),
//  3. the official MCP Registry (registry.modelcontextprotocol.io), searched live.
// The catalog the apps show (with GitHub's MCP Registry as its main list) is the service's: server/connectorcatalog.ts.
import { allManifests, builtinManifests, currentEntry, fromRegistry, madeFrom, publisherOf, registryId, sameServer, savedServer } from './manifest.mjs'
import { searchSources } from './sources.mjs'
import { slug } from './util.mjs'

export { registryId }
const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers'

/**
 * Our setups and the team's files by id as recipes: { id: { title, summary, server: what connectors.json keeps
 * (type, url, headers or command, args, env, launchArgs), …entry } }. For code that looks a connector's recipe up.
 */
export function recipes() {
  return Object.fromEntries(allManifests().map(m => [m.id, { ...m, summary: m.about ?? '', server: savedServer(m.server) }]))
}

/**
 * Registry entries for a service. A plain name search matches anywhere in the name ("github" hits every io.github.*
 * entry), so a service's own entries are looked up by namespace too: ".notion/" finds com.notion/…, ".slack." finds
 * com.slack.mcp/….
 */
async function registryFor(q) {
  const word = slug(q)
  const queries = [`.${word}/`, `.${word}.`, q]
  const seen = new Map()
  for (const r of await Promise.all(queries.map(x => registry(x).catch(() => [])))) for (const e of r) seen.set(e.registryName, e)
  return [...seen.values()]
}

/** Whether an entry's namespace names the service the query names (com.notion/… for "notion"). */
const publishedBy = (e, q) => {
  const p = publisherOf(e.registryName ?? '').name
  return !!p && (slug(q) === p || slug(q).split('-').includes(p))
}

/** Official MCP Registry entries whose name contains the words (live, latest active versions only). */
export async function registry(query) {
  const out = []
  let cursor
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({ search: query, version: 'latest', limit: '100' })
    if (cursor) q.set('cursor', cursor)
    const res = await fetch(`${REGISTRY_URL}?${q}`, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`registry: HTTP ${res.status}`)
    const data = await res.json()
    for (const item of data.servers ?? []) {
      if (!currentEntry(item)) continue
      try {
        out.push(fromRegistry(item))
      } catch {}
    }
    cursor = data.metadata?.nextCursor
    if (!cursor) break
  }
  return out
}

const score = (q, e) => {
  const t = `${e.id} ${e.title} ${e.registryName ?? ''}`.toLowerCase()
  if (e.id === q) return 100
  if (e.title.toLowerCase() === q) return 90
  if (e.id.startsWith(q)) return 70
  if (t.includes(q)) return 50
  if ((e.about ?? '').toLowerCase().includes(q)) return 10
  return 0
}

/** How an entry connects, as `taskdesk search` prints it: setup (ours or a team file), local (a package), key, login. */
export const howOf = e => (e.source === 'dreamshift' || (e.source === 'team' && !e.teamSource) ? 'setup' : e.server?.package || e.server?.command ? 'local' : e.auth?.kind === 'key' ? 'key' : 'login')

/**
 * Setups, team entries and registry entries matching the query, best first: { id (what `add` takes), source
 * (dreamshift | team | registry), how, title, description, score, …entry }. The service's own entries (its namespace
 * names it) come before others with the same score; a registry entry that is the same server as a setup is left out.
 */
export async function search(query) {
  const q = query.toLowerCase().trim()
  const manifests = allManifests()
  const own = manifests.filter(m => m.id.includes(q) || m.title.toLowerCase().includes(q) || (m.registryName ?? '').toLowerCase().includes(q))
  const team = (await searchSources(q).catch(() => [])).filter(e => score(q, e) > 0)
  let reg = []
  try {
    reg = (await registryFor(q)).filter(e => !e.unsupported && ![...manifests, ...team].some(m => madeFrom(m, e) || sameServer(m, e)))
  } catch {}
  const hit = (e, base) => ({ ...e, id: e.source === 'dreamshift' ? e.id : e.registryName, how: howOf(e), description: e.about ?? '', score: base + score(q, e) + (publishedBy(e, q) ? 5 : 0) })
  return [...own.map(e => hit(e, 200)), ...team.map(e => hit(e, 100)), ...reg.map(e => hit(e, 0)).filter(e => e.score > 0)].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
}

/**
 * Exactly one connector for a name, as an entry: a setup's id, a team or registry name, or for a plain name the one
 * registry entry its service publishes itself (com.notion/mcp for "notion"); else null.
 */
export async function resolve(name) {
  const q = name.toLowerCase().trim()
  const manifests = allManifests()
  const own = manifests.find(m => m.id === q && m.source === 'dreamshift') ?? manifests.find(m => m.registryName?.toLowerCase() === q) ?? manifests.find(m => m.id === q)
  if (own) return own
  const team = await searchSources(q).catch(() => [])
  const teamHit = team.find(e => e.registryName.toLowerCase() === q)
  if (teamHit) return teamHit
  // Registry: an exact registry name is taken whoever published it (you typed it); a plain name only when exactly one
  // entry of the service's own namespace matches.
  let reg = []
  try {
    reg = q.includes('/') ? await registry(q) : await registryFor(q)
  } catch {}
  const byName = reg.filter(e => e.registryName.toLowerCase() === q)
  if (byName.length === 1) return byName[0]
  if (q.includes('/')) return null
  const theirs = reg.filter(e => publishedBy(e, q) && !e.unsupported)
  return theirs.length === 1 ? theirs[0] : null
}

export { builtinManifests }
