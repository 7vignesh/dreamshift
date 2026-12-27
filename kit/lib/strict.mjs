// Strict mode: Claude Code uses your own connectors instead of the ones in the claude.ai account.
// Every claude.ai connector is denied by name (deniedMcpServers in ~/.claude/settings.json, which
// Claude Code honors from user settings) except Anthropic's own (Claude Docs, Meetings, Claude Data,
// served from api.anthropic.com): those have no local replacement, so old docs stay readable.
// `--strict=all` instead switches every claude.ai connector off (ENABLE_CLAUDEAI_MCP_SERVERS=false).
// The names come from `claude mcp list`, which no longer shows a denied server, so the list only grows:
// names seen once stay denied, also after switching to an account that lacks them.
import path from 'node:path'
import { CONFIG_DIR, HOME, readJson, tryRun, writeJson } from './util.mjs'

const SETTINGS = path.join(HOME, '.claude', 'settings.json')
const SEEN = path.join(CONFIG_DIR, 'strict-denied.json')
const KEEP_HOSTS = ['api.anthropic.com']

/** claude.ai connectors visible right now: [{name, url}] (takes 1–2 minutes: it checks every server). */
export function claudeAiConnectors() {
  const r = tryRun('claude', ['mcp', 'list'], { timeout: 300000 })
  const out = []
  for (const line of r.out.split('\n')) {
    const m = line.match(/^(claude\.ai .+?): (https?:\/\/\S+)/)
    if (m) out.push({ name: m[1], url: m[2] })
  }
  return out
}

const keep = url => {
  try {
    return KEEP_HOSTS.includes(new URL(url).hostname)
  } catch {
    return false
  }
}

/**
 * Applies a strict mode to ~/.claude/settings.json: false | 'keep-anthropic' | 'all'. Returns a summary.
 * chosen: the person picked the mode in this run (--strict, --strict=all, --no-strict). Only then does
 * ENABLE_CLAUDEAI_MCP_SERVERS go: a plain setup, also the one of every update, keeps one set by hand.
 */
export function applyStrict(mode, { refresh = true, chosen = false } = {}) {
  const s = readJson(SETTINGS, {})
  const seen = readJson(SEEN, { names: [], kept: [] })
  const ours = new Set(seen.names)
  // Remove our entries first; anything else in deniedMcpServers is the user's own and stays.
  const others = (s.deniedMcpServers ?? []).filter(e => !(e.serverName && ours.has(e.serverName)))
  s.env ??= {}
  if (chosen) delete s.env.ENABLE_CLAUDEAI_MCP_SERVERS

  let summary
  if (mode === 'all') {
    s.env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false'
    summary = 'all claude.ai connectors off'
  } else if (mode) {
    if (refresh) {
      const found = claudeAiConnectors()
      if (!found.length && !seen.names.length) throw new Error('Could not list the claude.ai connectors (is Claude Code logged in?)')
      for (const c of found) (keep(c.url) ? seen.kept : seen.names).push(c.name)
      seen.names = [...new Set(seen.names)].filter(n => !seen.kept.includes(n)).sort()
      seen.kept = [...new Set(seen.kept)].sort()
      seen.at = new Date().toISOString()
      writeJson(SEEN, seen)
    }
    others.push(...seen.names.map(serverName => ({ serverName })))
    summary = `${seen.names.length} claude.ai connectors off, kept: ${seen.kept.join(', ') || 'none'}`
  } else {
    summary = s.env.ENABLE_CLAUDEAI_MCP_SERVERS === 'false' ? 'claude.ai connectors off by ENABLE_CLAUDEAI_MCP_SERVERS in settings.json, kept' : 'claude.ai connectors on'
  }
  if (others.length) s.deniedMcpServers = others
  else delete s.deniedMcpServers
  if (!Object.keys(s.env).length) delete s.env
  writeJson(SETTINGS, s, { mode: 0o644 })
  return summary
}

export function strictState() {
  const s = readJson(SETTINGS, {})
  if (s.env?.ENABLE_CLAUDEAI_MCP_SERVERS === 'false') return 'all'
  const seen = readJson(SEEN, { names: [] })
  const denied = new Set((s.deniedMcpServers ?? []).map(e => e.serverName))
  return seen.names.length && seen.names.every(n => denied.has(n)) ? 'keep-anthropic' : false
}

export const strictSeenAt = () => readJson(SEEN, {}).at ?? null
