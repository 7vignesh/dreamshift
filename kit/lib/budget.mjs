// `taskdesk doctor`, section "Token budget" (docs/token-budget.md): what every turn carries before any
// work (CLAUDE.md with its imports, MEMORY.md, MCP servers), whether the coordinator hooks are on, and
// whether recent sessions really compacted at the threshold the kit set.
import fs from 'node:fs'
import path from 'node:path'
import { importRefs, importTarget } from './claudeimports.mjs'
import { autoCompactState } from './compact.mjs'
import { compactWindow, scanTranscript } from './context.mjs'
import { HOOKS } from './hooks.mjs'
import { mcpState } from './mcp.mjs'
import { CONFIG_DIR, HOME, readJson } from './util.mjs'

export const MAX_LINES = 200
export const MAX_BYTES = 25 * 1024

/** ~/.claude/CLAUDE.md and the files it imports (`importRefs`, up to 5 levels), each once. */
export function claudeMdFiles(home = HOME) {
  const out = []
  const seen = new Set()
  const walk = (file, depth) => {
    if (seen.has(file) || depth > 5) return
    try {
      if (!fs.statSync(file).isFile()) return
    } catch {
      return
    }
    seen.add(file)
    const text = fs.readFileSync(file, 'utf8')
    out.push({ file, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), bytes: Buffer.byteLength(text) })
    for (const { ref } of importRefs(text)) {
      const p = importTarget(ref, file, home)
      if (p) walk(p, depth + 1)
    }
  }
  walk(path.join(home, '.claude', 'CLAUDE.md'), 0)
  return out
}

/** The auto memory index of a working folder (Claude Code keeps it per project folder). */
export function memoryFile(cwd = process.cwd(), home = HOME) {
  const file = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), 'memory', 'MEMORY.md')
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  return { file, lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), bytes: Buffer.byteLength(text) }
}

const tooBig = f => f.lines > MAX_LINES || f.bytes > MAX_BYTES

/** Recent main-session transcripts (newest first). */
export function recentTranscripts(home = HOME, { days = 3, max = 10, now = Date.now() } = {}) {
  const root = path.join(home, '.claude', 'projects')
  const files = []
  for (const p of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, p)
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue
      const f = path.join(dir, n)
      const stat = fs.statSync(f, { throwIfNoEntry: false })
      if (!stat?.isFile()) continue
      const m = stat.mtimeMs
      if (now - m < days * 86400000) files.push([f, m])
    }
  }
  return files.sort((a, b) => b[1] - a[1]).slice(0, max).map(([f]) => f)
}

/**
 * Sessions that went past the auto-compact threshold + 10 points without compacting: the override was
 * probably ignored there. Returns [{file, pct, limit}]. `env`: where CLAUDE_CODE_AUTO_COMPACT_WINDOW and
 * CLAUDE_CODE_DISABLE_1M_CONTEXT are read (tests pass their own, so the shell that runs them does not count).
 */
export function missedCompactions(files, { pct, settings = {}, config = {}, env = process.env }) {
  if (!pct) return []
  const out = []
  for (const f of files) {
    let scan
    try {
      scan = scanTranscript(fs.readFileSync(f, 'utf8'))
    } catch {
      continue
    }
    if (!scan.tokens) continue
    const window = compactWindow({ model: scan.model, settings, env, config })
    const limit = Number(pct) + 10
    const worst = Math.max(scan.peak, ...scan.peaks)
    const reached = Math.round((worst / window) * 100)
    if (reached > limit) out.push({ file: f, pct: reached, limit, window })
  }
  return out
}

/** The doctor lines. */
export function budgetLines({ home = HOME, cwd = process.cwd(), transcripts } = {}) {
  const lines = []
  const md = claudeMdFiles(home)
  const total = md.reduce((a, f) => ({ lines: a.lines + f.lines, bytes: a.bytes + f.bytes }), { lines: 0, bytes: 0 })
  const kb = b => `${(b / 1024).toFixed(1)} KB`
  lines.push(`CLAUDE.md: ${md.length ? `${md.length} file(s), ${total.lines} lines, ${kb(total.bytes)} (~${Math.round(total.bytes / 4 / 1000)}k tokens in every turn)` : 'none'}`)
  for (const f of md.filter(tooBig)) lines.push(`  ! ${f.file.replace(home, '~')}: ${f.lines} lines, ${kb(f.bytes)}; keep each under ${MAX_LINES} lines / ${kb(MAX_BYTES)} (move workflows into skills)`)
  if (total.lines > MAX_LINES || total.bytes > MAX_BYTES) lines.push(`  ! together over ${MAX_LINES} lines / ${kb(MAX_BYTES)}`)
  const mem = memoryFile(cwd, home)
  if (mem) {
    lines.push(`MEMORY.md: ${mem.lines} lines, ${kb(mem.bytes)} (${mem.file.replace(home, '~')})`)
    if (tooBig(mem)) lines.push(`  ! over ${MAX_LINES} lines / ${kb(MAX_BYTES)}: Claude Code may load only the start; merge or prune entries`)
  } else lines.push(`MEMORY.md: none for ${cwd.replace(home, '~')}`)
  const m = mcpState()
  lines.push(`MCP:       ${m.enabled} of ${m.registered} registered server(s) on${m.allow ? `, allowlist ${m.allow.join(', ')}` : ''}${m.off.length ? `; off: ${m.off.join(', ')}` : ''} (claude.ai connectors and plugins not counted; /context shows all)`)
  const hooks = readJson(path.join(home, '.claude', 'settings.json'), {}).hooks ?? {}
  const on = name => HOOKS[name].events.every(([e]) => (hooks[e] ?? []).some(g => (g.hooks ?? []).some(h => String(h.command).includes(path.basename(HOOKS[name].script)))))
  lines.push(`Hooks:     status-reminder ${on('status-reminder') ? 'on' : 'off'}, pre-compact ${on('pre-compact') ? 'on' : 'off'}, leftovers-reminder ${on('leftovers-reminder') ? 'on' : 'off'} (profile team)`)
  const ac = autoCompactState()
  lines.push(`Compact:   ${ac.pct ? `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${ac.pct}` : 'default threshold'}${ac.window ? `, autoCompactWindow ${ac.window}` : ''}`)
  if (ac.pct) {
    const settings = readJson(path.join(home, '.claude', 'settings.json'), {})
    const config = readJson(path.join(CONFIG_DIR, 'config.json'), {})
    const since = Date.parse(ac.ours.at ?? '') || 0
    const files = (transcripts ?? recentTranscripts(home)).filter(f => {
      const st = fs.statSync(f, { throwIfNoEntry: false })
      return st ? st.mtimeMs > since : false
    })
    const missed = missedCompactions(files, { pct: ac.pct, settings, config })
    for (const x of missed) lines.push(`  ! ${path.basename(x.file, '.jsonl').slice(0, 8)} reached ${x.pct}% of ${Math.round(x.window / 1000)}k without compacting (expected by ${x.limit}%): the override seems ignored there (docs/token-budget.md, "Known limits")`)
    if (!missed.length) lines.push(`  ${files.length} recent session(s) checked: none went past ${Number(ac.pct) + 10}% without compacting`)
  }
  return lines
}
