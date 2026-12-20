// How much a connector is used (docs/connectors-catalog.md "Popularity"): one score from 0 to 1, never a bonus for
// being ours. The service behind an entry counts most (Gmail, Outlook, Slack before a developer tool with many stars):
// popularity = 0.8 × reach + 0.2 × usage (`REACH_WEIGHT`). The one rule for the service's catalog
// (server/connectorpopularity.ts, which fetches the numbers).
//   reach  the service behind it: the rank of a domain we can trust (`trustedDomain`) in the Majestic Million
//          (https://majestic.com/reports/majestic-million, CC BY 3.0, Majestic-12 Ltd), one reach per domain
//          (`oneReachPerDomain`);
//   usage  the MCP server itself: its repository's GitHub stars and its package's monthly downloads (npm, PyPI), each
//          on a log scale, the larger of the two. It orders entries of about equal reach and those without a service.
// A server whose own stars or downloads are known but under the floor (`USAGE_FLOOR`) keeps half its service's reach:
// a big domain alone does not lift a barely used server.

/** Stars at which usage is 1 (10^5.5 ≈ 316,000), downloads a month at which it is 1 (10^8). */
const STARS_FULL = 5.5
const DOWNLOADS_FULL = 8
/** Ranks kept and scored: rank 1 is reach 1, rank 100,000 is reach 0. */
export const KEEP_RANKS = 100_000
const RANK_DEPTH = Math.log10(KEEP_RANKS)

const round = n => Math.round(n * 1000) / 1000
const lg = n => (typeof n === 'number' && n > 0 ? Math.log10(1 + n) : 0)

/** Usage from stars and monthly downloads: the larger of the two, each log-scaled to 0…1. */
export function usageScore(stars, downloads) {
  return round(Math.min(1, Math.max(lg(stars) / STARS_FULL, lg(downloads) / DOWNLOADS_FULL)))
}

/** Reach from a domain's rank (1 = the most linked-to domain): 1 − log10(rank)/5, 0 beyond the top 100,000. */
export function reachScore(rank) {
  if (typeof rank !== 'number' || rank < 1 || rank > KEEP_RANKS) return 0
  return round(Math.max(0, 1 - Math.log10(rank) / RANK_DEPTH))
}

/** How much the service behind an entry counts; the MCP server's own usage takes the rest. */
export const REACH_WEIGHT = 0.8
const blend = (usage, reach) => round(REACH_WEIGHT * reach + (1 - REACH_WEIGHT) * usage)

/** Real MCP usage: at least this many GitHub stars or downloads a month of the server's own repository or package. */
export const USAGE_FLOOR = { stars: 100, downloads: 10_000 }
/** The share of its service's reach an entry keeps when its own numbers are known and stay under the floor. */
export const LOW_USAGE_REACH = 0.5

/** Whether an entry's MCP server is barely used: stars or downloads are known, and both are under the floor. Unknown
 *  numbers (a vendor's hosted server with no repository or package of its own) are not "barely used". */
export function lowUsage(stars, downloads) {
  const s = typeof stars === 'number' ? stars : null
  const d = typeof downloads === 'number' ? downloads : null
  if (s === null && d === null) return false
  return (s ?? 0) < USAGE_FLOOR.stars && (d ?? 0) < USAGE_FLOOR.downloads
}

/** The score and its parts. A barely used server keeps half its service's reach (`lowUsage`). */
export function popularityOf(p) {
  const usage = usageScore(p.stars, p.downloads)
  const reach = round(reachScore(p.rank) * (lowUsage(p.stars, p.downloads) ? LOW_USAGE_REACH : 1))
  return { stars: p.stars ?? null, downloads: p.downloads ?? null, domain: p.domain ?? null, rank: p.rank ?? null, usage, reach, popularity: blend(usage, reach) }
}

/** Suffixes where anyone gets a name: their rank is the host's, never a customer's. */
export const SHARED_HOSTS = new Set([
  'vercel.app', 'netlify.app', 'lovable.app', 'workers.dev', 'pages.dev', 'onrender.com', 'herokuapp.com', 'fly.dev', 'replit.app', 'repl.co',
  'github.io', 'gitlab.io', 'azurewebsites.net', 'azurecontainerapps.io', 'cloudfront.net', 'appspot.com', 'web.app', 'firebaseapp.com',
  'ngrok.io', 'ngrok-free.app', 'ngrok.app', 'run.app', 'railway.app', 'up.railway.app', 'deno.dev', 'glitch.me', 'supabase.co', 'modal.run',
  'smithery.ai', 'mcp.run', 'blaxel.ai', 'trycloudflare.com', 'amazonaws.com', 'cloudflareworkers.com', 'render.com', 'koyeb.app', 'zeabur.app',
  'pythonanywhere.com', 'streamlit.app', 'hf.space', 'githubusercontent.com',
])
/** Second levels that are not a registrable domain on their own (co.uk). */
const PUBLIC_SECOND = /^(co|com|net|org|gov|edu|ac|or|ne|go)\.[a-z]{2}$/

/** A domain's rank: the name itself, else its parents up to the registrable domain (never under a shared host, nor a public second level). */
export function rankOf(domain, ranks) {
  if (!domain) return null
  const labels = domain.toLowerCase().replace(/\.$/, '').split('.').filter(Boolean)
  // A name on a shared host (someone.vercel.app) is the customer's, never a service's reach, even when that name has a rank.
  if (labels.some((_, i) => SHARED_HOSTS.has(labels.slice(i).join('.')))) return null
  for (let i = 0; labels.length - i >= 2; i++) {
    const d = labels.slice(i).join('.')
    if (PUBLIC_SECOND.test(d)) return null
    const r = ranks(d)
    if (typeof r === 'number' && r > 0) return { domain: d, rank: r }
  }
  return null
}

export function hostOf(u) {
  if (typeof u !== 'string' || !u) return null
  try {
    const x = new URL(u)
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.hostname.toLowerCase() : null
  } catch {
    return null
  }
}

/**
 * The service domain we trust for an entry: a registry entry's verified namespace (com.notion/… → notion.com; never
 * io.github.*, never a name without a namespace), or our setup's / a team file's `serviceDomain`, else its
 * `websiteUrl`. Never a domain from a description or the address of an unverified entry.
 */
export function trustedDomain(m) {
  if (m.source === 'dreamshift' || m.source === 'team') return (typeof m.serviceDomain === 'string' && m.serviceDomain ? m.serviceDomain.toLowerCase() : null) ?? hostOf(m.websiteUrl)
  const ns = (m.registryName ?? '').split('/')[0].toLowerCase()
  if (!ns.includes('.') || ns.startsWith('io.github.')) return null
  return ns.split('.').reverse().join('.')
}

/** "npm:<name>" / "pypi:<name>" of a run spec's package (the only two registries with download counts). */
export function packageKey(pkg) {
  if (!pkg || typeof pkg.name !== 'string' || !pkg.name) return null
  if (pkg.type === 'npm') return `npm:${pkg.name}`
  if (pkg.type === 'pypi') return `pypi:${pkg.name.toLowerCase().replace(/[-_.]+/g, '-')}`
  return null
}

/** "owner/repo" (lower case) of a GitHub repository address. */
export function repoKey(url) {
  if (typeof url !== 'string') return null
  const m = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/#?].*)?$/i.exec(url.trim())
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

/** The Majestic Million: the million domains with the most referring subnets, in rank order, CC BY 3.0. */
export const DOMAIN_RANKS_URL = 'https://downloads.majestic.com/majestic_million.csv'

/**
 * Reads a ranking CSV as it streams in and stops after rank `keep` (the list is in rank order), so the 80 MB Majestic
 * Million never sits in memory and is read only as far as needed. Takes Majestic's columns (a header with GlobalRank
 * and Domain), "rank,domain" lines, or one domain per line. Returns { ranks: Map domain → rank, bytes read }.
 */
export async function readRanks(body, { keep = KEEP_RANKS } = {}) {
  const ranks = new Map()
  let rankCol = 0
  let domainCol = 1
  let first = true
  let n = 0
  let bytes = 0
  let rest = ''
  let done = false
  const decoder = new TextDecoder()
  const take = line => {
    const t = line.trim()
    if (!t || t.startsWith('#')) return
    const cols = t.split(',')
    if (first) {
      first = false
      const g = cols.indexOf('GlobalRank')
      const d = cols.indexOf('Domain')
      if (g >= 0 && d >= 0) return void ((rankCol = g), (domainCol = d))
    }
    n++
    const rank = cols.length > 1 ? Number(cols[rankCol]) : n
    const domain = (cols.length > 1 ? cols[domainCol] : cols[0])?.toLowerCase()
    if (!Number.isInteger(rank) || rank < 1) return
    if (rank > keep) return void (done = true)
    if (domain && /^[a-z0-9.-]+$/.test(domain) && !ranks.has(domain)) ranks.set(domain, rank)
  }
  const reader = body.getReader()
  try {
    while (!done) {
      const { value, done: end } = await reader.read()
      if (end) break
      bytes += value.byteLength
      const lines = (rest + decoder.decode(value, { stream: true })).split('\n')
      rest = lines.pop()
      for (const l of lines) {
        take(l)
        if (done) break
      }
    }
    if (!done && rest) take(rest + decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
  }
  return { ranks, bytes }
}

/**
 * One reach per domain: among entries whose reach comes from the same domain, only one keeps it: the most popular
 * with the reach it has (`popularity`), so a vendor's hosted server with no numbers of its own and its whole reach
 * comes before a barely used server that keeps half (`lowUsage`). With the same reach that is the most used one. On a
 * tie the higher usage, then the higher `prefer` (a setup of ours or the team's before a GitHub entry before a
 * registry-only one), then the first. The others rank by usage alone. Takes [{ parts, prefer }] and returns the parts
 * to use, in the same order.
 */
export function oneReachPerDomain(items) {
  const best = new Map()
  const better = (a, b) =>
    a.parts.popularity !== b.parts.popularity
      ? a.parts.popularity > b.parts.popularity
      : a.parts.usage !== b.parts.usage
        ? a.parts.usage > b.parts.usage
        : (a.prefer ?? 0) > (b.prefer ?? 0)
  items.forEach((it, i) => {
    const d = it.parts.reach > 0 ? it.parts.domain : null
    if (d && (!best.has(d) || better(it, items[best.get(d)]))) best.set(d, i)
  })
  return items.map((it, i) => {
    const d = it.parts.reach > 0 ? it.parts.domain : null
    if (!d || best.get(d) === i) return it.parts
    return { ...it.parts, reach: 0, popularity: blend(it.parts.usage, 0) }
  })
}

/** How many services the short lists take (the phone apps' Connect a service, the setup agent's brief). */
export const PICKS_SIZE = 10
