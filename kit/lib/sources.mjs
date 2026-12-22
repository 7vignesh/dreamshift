// Team registries (docs/connectors-catalog.md "Team"): any server that answers the MCP Registry API (`/v0.1/servers`),
// the same thing Copilot and VS Code admins point their people at. `taskdesk sources add|list|remove` keeps the list in
// ~/.config/taskdesk/sources.json; their entries are catalog entries with source "team" (read by `taskdesk catalog
// --json`, so the service never fetches an address a person typed itself: the kit does, as that person). Each list is
// kept in the cache folder for an hour; a source that does not answer keeps its last list.
import fs from 'node:fs'
import path from 'node:path'
import { CACHE_DIR, CONFIG_DIR, readJson, writeJson } from './util.mjs'
import { currentEntry, fromRegistry } from './manifest.mjs'

const FILE = () => path.join(CONFIG_DIR, 'sources.json')
const CACHE = () => path.join(CACHE_DIR, 'team-sources.json')
const PAGE = 100
const MAX_PAGES = 20
const MAX_AGE_MS = 60 * 60_000
const TIMEOUT_MS = 15_000
// The cache's format: a list cached by an older reader (keys named as the entry declared them) is never used.
const CACHE_V = 2
const fresh = c => c?.v === CACHE_V

/** A source's base address (https, no credentials), without a trailing /v0.1/servers; null when it is none. */
export function sourceBase(input) {
  let u
  try {
    u = new URL(String(input ?? '').trim())
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null
  u.search = ''
  u.hash = ''
  return u.href.replace(/\/+$/, '').replace(/\/v0(\.\d+)?\/servers$/, '')
}

export const listSources = () => (readJson(FILE(), { sources: [] }).sources ?? []).filter(s => typeof s?.url === 'string')

/** Adds a source after it answered one page of the registry API. Returns its base address. */
export async function addSource(input, { f = fetch } = {}) {
  const base = sourceBase(input)
  if (!base) throw new Error(`${input}: give the https address of a registry (it answers /v0.1/servers)`)
  await fetchPage(base, null, { f, limit: 1 })
  const all = listSources().filter(s => s.url !== base)
  writeJson(FILE(), { sources: [...all, { url: base, added: new Date().toISOString() }] })
  return base
}

/** Removes a source (by its address as listed or as typed); false when it was not there. */
export function removeSource(input) {
  const base = sourceBase(input) ?? String(input)
  const all = listSources()
  const rest = all.filter(s => s.url !== base)
  if (rest.length === all.length) return false
  writeJson(FILE(), { sources: rest })
  const cache = readJson(CACHE(), {})
  delete cache[base]
  writeJson(CACHE(), cache)
  return true
}

async function fetchPage(base, cursor, { f = fetch, limit = PAGE, search } = {}) {
  const u = new URL(`${base}/v0.1/servers`)
  u.searchParams.set('limit', String(limit))
  u.searchParams.set('version', 'latest')
  if (search) u.searchParams.set('search', search)
  if (cursor) u.searchParams.set('cursor', cursor)
  const r = await f(u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' })
  if (!r.ok) throw new Error(`${base}: HTTP ${r.status}`)
  const page = await r.json()
  if (!Array.isArray(page?.servers)) throw new Error(`${base}/v0.1/servers did not answer a list of servers`)
  return page
}

/**
 * A team registry's items as entries (source "team", `teamSource` its address). They are read as registry entries
 * (their keys get names of their own, `MCP_<id>_…`, and their `_meta` is not read): an added registry is an address
 * from outside, so an entry never reads a key stored for another service. Only the label says it is the team's.
 */
function entriesOf(items, base) {
  const out = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!currentEntry(item)) continue
    try {
      out.push({ ...fromRegistry(item), source: 'team', teamSource: base })
    } catch {}
  }
  return out
}

/** Every entry of every team registry, from the cache when it is fresh (an hour), else fetched. */
export async function sourceEntries({ f = fetch, now = Date.now(), maxAgeMs = MAX_AGE_MS } = {}) {
  const sources = listSources()
  if (!sources.length) return []
  const cache = readJson(CACHE(), {})
  let changed = false
  for (const { url } of sources) {
    const have = fresh(cache[url]) ? cache[url] : null
    if (have && now - Date.parse(have.at) < maxAgeMs) continue
    try {
      const items = []
      let cursor = null
      for (let p = 0; p < MAX_PAGES; p++) {
        const page = await fetchPage(url, cursor, { f })
        items.push(...page.servers)
        cursor = page.metadata?.nextCursor || null
        if (!cursor) break
      }
      cache[url] = { v: CACHE_V, at: new Date(now).toISOString(), entries: entriesOf(items, url) }
      changed = true
    } catch (e) {
      // Keeps the last list; tried again on the next read.
      if (!have) console.error(`taskdesk: team registry ${url}: ${e.message}`)
    }
  }
  if (changed) writeJson(CACHE(), Object.fromEntries(Object.entries(cache).filter(([u]) => sources.some(s => s.url === u))))
  return sources.flatMap(s => (fresh(cache[s.url]) ? cache[s.url].entries : []))
}

/** The cached entries only (no network): what manifestOf and other synchronous readers see. */
export function cachedSourceEntries() {
  const cache = readJson(CACHE(), {})
  return listSources().flatMap(s => (fresh(cache[s.url]) ? cache[s.url].entries : []))
}

/** Team registry entries whose name matches the words (the registry's own search), live. */
export async function searchSources(query, { f = fetch } = {}) {
  const out = []
  for (const { url } of listSources()) {
    try {
      out.push(...entriesOf((await fetchPage(url, null, { f, search: query })).servers, url))
    } catch {}
  }
  return out
}
