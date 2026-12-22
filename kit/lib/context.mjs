// Context size of Claude Code sessions, read from their transcripts (docs/token-budget.md).
// Used by the status-reminder hook (rotation at a natural boundary), the pre-compact hook and doctor.
// Transcript facts relied on (JSONL, one entry per line):
//   assistant entries carry message.usage (input_tokens, cache_read_input_tokens, cache_creation_input_tokens)
//   and message.model; a compaction leaves {"type":"system","subtype":"compact_boundary","compactMetadata":{…}};
//   background Bash/Monitor tasks start with "running in background with ID: <id>" or "Monitor started (task <id>"
//   and end with a <task-notification> whose <status> is final; subagents have their own transcripts in
//   <session>/subagents/*.jsonl.
import fs from 'node:fs'
import path from 'node:path'
import { agentState } from './status.mjs'
import { KIT, readJson } from './util.mjs'
import { profileJson } from './profiles.mjs'

/**
 * Whether the coordinator may start a fresh session by itself at a natural boundary (opt-in per person,
 * off by default): config.json `rotate` (taskdesk setup --rotate / --no-rotate) wins, else `"rotate":
 * true` in one of the active profiles (a personal profile, a personal profile folder). Never an account switch.
 */
export function rotationOn(config = {}, kit = KIT) {
  if (typeof config.rotate === 'boolean') return config.rotate
  return (config.profiles ?? []).some(p => profileJson(p, { kit, config })?.rotate === true)
}

/** "400k", "1M", "200000" → tokens; undefined when it is not a size. */
export function parseTokens(v) {
  const m = String(v ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/)
  if (!m) return undefined
  const n = Number(m[1]) * (m[2].toLowerCase() === 'k' ? 1e3 : m[2].toLowerCase() === 'm' ? 1e6 : 1)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}

// Models that run with the 1M window by default (Claude Code docs, model-config: Fable, Sonnet 5 and later,
// Haiku 5.5, Opus 4.7 and later), and any [1m] variant. A version number ends where its digits end, so the date
// of an older id is no version: claude-3-5-haiku-20241022 is a 200k model, not "Haiku 20".
const MILLION = /\[1m\]|fable|sonnet-([5-9]|\d\d)(?!\d)|haiku-5-5|haiku-([6-9]|\d\d)(?!\d)|opus-4-[7-9](?!\d)|opus-([5-9]|\d\d)(?!\d)/i

/**
 * The auto-compact window a session uses, in the order Claude Code applies them (model-config, "Set the
 * auto-compact window"): CLAUDE_CODE_AUTO_COMPACT_WINDOW, the per-model modelSettings window, the top-level
 * autoCompactWindow, else the model's own window (capped at it, like Claude Code does).
 * config.contextWindow (taskdesk setup --context-window) overrides all of them for the kit's own checks.
 */
export function compactWindow({ model = '', settings = {}, env = process.env, config = {} } = {}) {
  if (config.contextWindow) return config.contextWindow
  const disable1m = env.CLAUDE_CODE_DISABLE_1M_CONTEXT || settings.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT
  const modelWindow = MILLION.test(model) && disable1m !== '1' ? 1_000_000 : 200_000
  const base = String(model).replace(/\[1m\]$/i, '')
  const set =
    parseTokens(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ??
    parseTokens(settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ??
    parseTokens(settings.modelSettings?.[model]?.autoCompactWindow ?? settings.modelSettings?.[base]?.autoCompactWindow) ??
    parseTokens(settings.autoCompactWindow)
  return set ? Math.min(set, modelWindow) : modelWindow
}

const usageTokens = u => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)

/**
 * One pass over a main-session transcript: the latest context size and model, the compactions, and the
 * largest context reached after the last compaction (and before each one).
 */
export function scanTranscript(text) {
  const r = { tokens: null, model: '', compactions: [], peaks: [], peak: 0 }
  for (const line of text.split('\n')) {
    if (line.includes('"compact_boundary"')) {
      try {
        const d = JSON.parse(line)
        if (d.subtype === 'compact_boundary') {
          r.compactions.push(d.compactMetadata ?? {})
          r.peaks.push(r.peak)
          r.peak = 0
          continue
        }
      } catch {}
    }
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue
    let d
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (d.type !== 'assistant' || d.isSidechain || !d.message?.usage) continue
    r.tokens = usageTokens(d.message.usage)
    if (d.message.model && d.message.model !== '<synthetic>') r.model = d.message.model
    r.peak = Math.max(r.peak, r.tokens)
  }
  return r
}

const FINAL = /^(completed|failed|killed|stopped|cancelled|canceled|expired|error)$/i

/**
 * Background Bash and Monitor tasks this session started that have not ended yet (ids). Ended: a
 * <task-notification> with a final <status>, a TaskStop ("Successfully stopped task: <id>"), or a later
 * task_status attachment that no longer says "running" (the latest one wins).
 */
export function openTasks(text) {
  const open = new Map()
  const re = /running in background with ID: ([A-Za-z0-9_-]+)|Monitor started \(task ([A-Za-z0-9_-]+)|<task-id>([A-Za-z0-9_-]+)<\/task-id>(?:(?!<\/task-notification>)[^])*?<status>([a-z]+)<\/status>|Successfully stopped task: ([A-Za-z0-9_-]+)|"type":"task_status","taskId":"([A-Za-z0-9_-]+)"[^}]*?"status":"([a-z]+)"/g
  for (const m of text.matchAll(re)) {
    if (m[1] ?? m[2]) open.set(m[1] ?? m[2], true)
    else if (m[3] && FINAL.test(m[4])) open.set(m[3], false)
    else if (m[5]) open.set(m[5], false)
    else if (m[6] && open.has(m[6])) open.set(m[6], m[7] === 'running')
  }
  return [...open].filter(([, on]) => on).map(([id]) => id)
}

/** Subagents of a session that still run (or went quiet less than an hour ago). */
export function runningAgents(transcriptPath, now = Date.now()) {
  const dir = path.join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents')
  let files
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
  } catch {
    return []
  }
  return files
    .map(f => agentState(path.join(dir, f), 15, now))
    .filter(a => a.state === 'running' || (a.state === 'quiet' && a.min < 60))
}
