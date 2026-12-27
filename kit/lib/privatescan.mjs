#!/usr/bin/env node
// private-scan: keeps private and infra data out of a public repository. It checks a staged diff, a
// commit message, a PR title or body, a branch name or a whole tree, with two kinds of rules:
//
//   Generic rules (in this file, public): Tailscale addresses (100.64.0.0/10), public IPv4 addresses,
//   *.ts.net names, email addresses, phone numbers, Slack IDs, Apple Team IDs, private key blocks and
//   token prefixes. Placeholders pass: example.com, 192.0.2.x / 198.51.100.x / 203.0.113.x,
//   tailXXXX.ts.net, +1 555 01xx, and what the repo's .private-scan.json allows.
//
//   Private rules (outside the repo): our own names, hosts, addresses and domains. They are in a
//   denylist file that is not in the repo ($TASKDESK_PRIVATE_DENYLIST, else
//   ~/.config/taskdesk/private-denylist.txt; in CI the PRIVATE_DENYLIST secret). Each entry is the
//   SHA-256 of a lowercased token or name of up to three words, in any script (`sha256:<hex> <label>`),
//   so the file itself names nothing;
//   `re:<regex>` lines are allowed for patterns. `node kit/lib/privatescan.mjs deny-add` adds one.
//
// A line with `private-scan: allow <reason>` is skipped. Used by the git hooks in .githooks/, the
// Claude Code hook kit/hooks/private-scan.mjs and .github/workflows/private-scan.yml.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import dreamshiftPaths from './dreamshift-paths.cjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONFIG_FILE = '.private-scan.json'
const ALLOW_INLINE = /private-scan:\s*allow\s+\S/i

// ---- generic rules -------------------------------------------------------------------------------

const octets = ip => ip.split('.').map(Number)
const validIp = ip => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(o => o === '0' || (!o.startsWith('0') && +o <= 255))

/** Whether an IPv4 address is private, special or a well-known public service (so not a leak). */
export function harmlessIp(ip) {
  const [a, b, c, d] = octets(ip)
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && c === 2) return true // TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a === 192 && b === 0 && c === 0) return true // IETF protocol assignments (192.0.0.0/24)
  if (a === 192 && b === 31 && c === 196) return true // AS112-v4
  if (a === 192 && b === 52 && c === 193) return true // AMT
  if (a === 192 && b === 175 && c === 48) return true // Direct Delegation AS112
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a === 100 && b >= 64 && b <= 127) return false // Tailscale / CGNAT: its own rule
  const known = ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9', '149.112.112.112', '208.67.222.222', '208.67.220.220']
  return known.includes(`${a}.${b}.${c}.${d}`)
}

const tailscaleIp = ip => {
  const [a, b] = octets(ip)
  return a === 100 && b >= 64 && b <= 127
}

const EMAIL_OK_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost|local|users\.noreply\.github\.com|noreply\.github\.com|github\.com)$/i
// "icon@2x.png" and friends are file names, not addresses.
const FILE_EXT = /\.(png|jpe?g|gif|svg|webp|ico|pdf|js|mjs|cjs|ts|tsx|jsx|json|css|html?|md|txt|swift|sh|ya?ml|map|wasm|lock)$/i

const TOKEN_RES = [
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{50,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{30,}/,
  /\bsk-(proj|or-v1)-[A-Za-z0-9_-]{30,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\b[rs]k_live_[A-Za-z0-9]{20,}/,
  /\bops_[A-Za-z0-9_-]{40,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
]

/** The generic rules. Each finds candidates on one line and says which are hits. */
export const RULES = [
  {
    id: 'tailscale-ip',
    about: 'Tailscale address (100.64.0.0/10)',
    re: /(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d]|\.\d)/g,
    hit: m => validIp(m[1]) && tailscaleIp(m[1]),
    value: m => m[1],
  },
  {
    id: 'public-ip',
    about: 'public IPv4 address',
    re: /(?<![\d.\w])(\d{1,3}(?:\.\d{1,3}){3})(?![\d]|\.\d)/g,
    hit: (m, line) => validIp(m[1]) && !harmlessIp(m[1]) && !tailscaleIp(m[1]) && !/\bv(ersion)?\s*$/i.test(line.slice(0, m.index)),
    value: m => m[1],
  },
  {
    id: 'tailnet-name',
    about: 'Tailscale tailnet name (*.ts.net)',
    re: /\b((?:[a-z0-9-]+\.)*?([a-z0-9-]+))\.ts\.net\b/gi,
    hit: m => !/^(tail(x+|0+)|tailnet|your-tailnet|example(-tailnet)?|tailnet-name)$/i.test(m[2]),
    value: m => m[0],
  },
  {
    id: 'email',
    about: 'email address',
    re: /(?<![\w.%+-])[A-Za-z0-9][A-Za-z0-9._%+-]*@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g,
    hit: m => !EMAIL_OK_DOMAIN.test(m[1]) && !FILE_EXT.test(m[1]),
    value: m => m[0],
  },
  {
    id: 'phone',
    about: 'phone number',
    re: /(?<![\w+])\+\d{1,3}(?:[ .\/-]?\(?\d{1,5}\)?){2,6}(?![\w])/g,
    hit: m => {
      const n = m[0].replace(/\D/g, '').length
      return n >= 9 && n <= 15 && !/^\+?1[ .-]?\(?555\)?[ .-]?01\d\d$/.test(m[0].replace(/\s+/g, ' ').trim())
    },
    value: m => m[0].trim(),
  },
  {
    id: 'slack-id',
    about: 'Slack user, channel or team ID',
    re: /(?<![A-Za-z0-9_])([UCDGTW][A-Z0-9]{8,10})(?![A-Za-z0-9_])/g,
    hit: (m, line) => /\d/.test(m[1]) && /[A-Z].*[A-Z]/.test(m[1].slice(1)) && /slack|<[@#]|channel|user_?id|team_?id|\bdm\b/i.test(line),
    value: m => m[1],
  },
  {
    id: 'apple-team-id',
    about: 'Apple Team ID',
    re: /(?<![A-Za-z0-9_])([A-Z0-9]{10})(?![A-Za-z0-9_])/g,
    hit: (m, line) => (m[1].match(/\d/g) ?? []).length >= 2 && (m[1].match(/[A-Z]/g) ?? []).length >= 2 && /team/i.test(line),
    value: m => m[1],
  },
  {
    id: 'private-key',
    about: 'private key block',
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
    hit: () => true,
    value: m => m[0],
  },
  {
    id: 'token',
    about: 'API token',
    re: new RegExp(TOKEN_RES.map(r => r.source).join('|'), 'g'),
    hit: () => true,
    value: m => m[0],
  },
]

// ---- the private denylist ------------------------------------------------------------------------

export const sha = s => createHash('sha256').update(s).digest('hex')
// NFC, so a name typed as "é" matches the same name written as "e" + a combining accent (macOS file names).
export const normalize = s => String(s).normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ')
/** A name of up to this many words is found as a whole ("Anna Maria Quorn"); deny-add warns about longer ones. */
export const DENY_WORDS = 3
// Letters and digits of any script, with their combining marks: "José", "Jürgen", "müller-gmbh.de" stay one token.
const TOKEN_RE = /[\p{L}\p{M}\p{N}._@:+/-]+/gu
const WORD_RE = /[\p{L}\p{M}\p{N}]+/gu
const ASCII = /^[\x00-\x7f]*$/
/** Lowercase, and NFC for text that is not plain ASCII (the scan's hot path skips it for ASCII). */
const fold = s => (ASCII.test(s) ? s : s.normalize('NFC')).toLowerCase()

/** Where the private denylist lives. */
export function denylistPath(env = process.env) {
  return env.TASKDESK_PRIVATE_DENYLIST || path.join(dreamshiftPaths.configDir(os.homedir()), 'private-denylist.txt')
}

/** Reads a denylist text: { hashes: Map<hex, label>, patterns: [{re, label}] }. */
export function parseDenylist(text) {
  const hashes = new Map()
  const patterns = []
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    let m
    if ((m = /^sha256:([0-9a-f]{64})(?:\s+(.*))?$/i.exec(line))) hashes.set(m[1].toLowerCase(), m[2]?.trim() || 'entry')
    else if ((m = /^re:(.+)$/.exec(line))) {
      try {
        patterns.push({ re: new RegExp(m[1], 'gi'), label: 'pattern' })
      } catch {}
    }
  }
  return { hashes, patterns }
}

/** Loads the denylist file; null when there is none. */
export function loadDenylist(env = process.env) {
  try {
    return parseDenylist(fs.readFileSync(denylistPath(env), 'utf8'))
  } catch {
    return null
  }
}

/** The line form of one entry (what deny-add appends). */
export const denyLine = (value, label = 'entry') => `sha256:${sha(normalize(value))} ${String(label).replace(/\s+/g, '-')}`

/** The strings a raw token could stand for: itself, its parts, domain suffixes, joined pieces. */
export function candidates(token) {
  const out = new Set()
  const add = s => {
    s = s.replace(/^[.:@_+-]+|[.:@_+-]+$/g, '')
    if (s.length >= 3) out.add(s)
  }
  const t = fold(token)
  add(t)
  for (const part of t.split(/[@/]/)) {
    add(part)
    const dots = part.split('.')
    for (let i = 1; i < dots.length - 1; i++) add(dots.slice(i).join('.'))
    for (const seg of part.split(/[.:+]/)) {
      add(seg)
      const bits = seg.split(/[-_]/)
      for (let i = 0; i < bits.length; i++)
        for (let j = i + 1; j <= Math.min(bits.length, i + 3); j++) {
          add(bits.slice(i, j).join('-'))
          add(bits.slice(i, j).join('_'))
        }
    }
    const colons = part.split(':')
    if (colons.length >= 3) for (let i = 2; i <= colons.length; i++) add(colons.slice(0, i).join(':'))
  }
  return out
}

function denyHits(line, deny, cache) {
  const hits = []
  if (!deny) return hits
  if (deny.hashes.size) {
    const seen = new Set()
    const look = (cand, index) => {
      if (seen.has(cand)) return
      seen.add(cand)
      let h = cache.get(cand)
      if (h === undefined) cache.set(cand, (h = sha(cand)))
      const label = deny.hashes.get(h)
      if (label) hits.push({ rule: 'private-denylist', about: `private denylist (${label})`, value: cand, index })
    }
    for (const m of line.matchAll(TOKEN_RE)) for (const c of candidates(m[0])) look(c, m.index)
    // Names of several words: every run of 2 to DENY_WORDS words.
    const words = [...line.matchAll(WORD_RE)]
    const folded = words.map(w => fold(w[0]))
    for (let i = 0; i + 1 < words.length; i++) {
      let name = folded[i]
      for (let j = i + 1; j < Math.min(words.length, i + DENY_WORDS); j++) look((name += ` ${folded[j]}`), words[i].index)
    }
  }
  for (const p of deny.patterns) {
    p.re.lastIndex = 0
    for (const m of line.matchAll(p.re)) hits.push({ rule: 'private-denylist', about: 'private denylist (pattern)', value: m[0], index: m.index })
  }
  return hits
}

// ---- config and allowlist ------------------------------------------------------------------------

/** The repo's .private-scan.json (defaults when missing). */
export function loadConfig(root) {
  let c = {}
  try {
    c = JSON.parse(fs.readFileSync(path.join(root, CONFIG_FILE), 'utf8'))
  } catch {}
  return { ...c, tree: c.tree === 'block' ? 'block' : 'warn', ignore: c.ignore ?? [], allow: c.allow ?? [], allowRes: compileAllow(c.allow ?? []) }
}

function compileAllow(list) {
  return list.map(a => {
    const m = /^\/(.*)\/([a-z]*)$/.exec(a)
    if (m) {
      const re = new RegExp(m[1], m[2].replace('g', ''))
      return v => re.test(v)
    }
    const want = a.toLowerCase()
    return v => v.toLowerCase() === want || v.replace(/\s+/g, '').toLowerCase() === want.replace(/\s+/g, '')
  })
}

function globRe(glob) {
  const s = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*')
  return new RegExp(glob.includes('/') ? `^${s}$` : `(^|/)${s}$`)
}
export const ignored = (file, config) => (config?.ignore ?? []).some(g => globRe(g).test(file))

// ---- scanning ------------------------------------------------------------------------------------

/**
 * Findings in a text. opts: { config, deny, where: label for the source (file path or "commit message"),
 * firstLine: number of the first line, lines: only these line numbers (a diff's added lines) }.
 */
export function scanText(text, opts = {}) {
  const { config = loadConfig('/nonexistent'), deny = null, where = 'text', firstLine = 1 } = opts
  const cache = opts.cache ?? new Map()
  const out = []
  const lines = String(text ?? '').split('\n')
  lines.forEach((line, i) => {
    const lineNo = firstLine + i
    if (opts.lines && !opts.lines.has(lineNo)) return
    if (!line || ALLOW_INLINE.test(line)) return
    for (const rule of RULES) {
      rule.re.lastIndex = 0
      for (const m of line.matchAll(rule.re)) {
        if (!rule.hit(m, line)) continue
        const value = rule.value(m)
        if (config.allowRes.some(ok => ok(value))) continue
        out.push({ rule: rule.id, about: rule.about, where, line: lineNo, col: m.index + 1, value })
      }
    }
    for (const h of denyHits(line, deny, cache)) out.push({ ...h, where, line: lineNo, col: h.index + 1 })
  })
  // One finding per rule and place.
  const seen = new Set()
  return out.filter(f => {
    const k = `${f.rule}|${f.where}|${f.line}|${f.col}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

/**
 * A path as git writes it in a diff header. Git quotes a name with a non-ASCII letter, a tab, a quote or a
 * backslash (core.quotePath): `"b/docs/caf\303\251.md"` is docs/café.md. The octal escapes are UTF-8 bytes.
 */
export function gitPath(raw) {
  let s = raw
  if (s.length > 1 && s.startsWith('"') && s.endsWith('"')) {
    const bytes = []
    const body = s.slice(1, -1)
    for (let i = 0; i < body.length; i++) {
      const ch = body[i]
      if (ch !== '\\') {
        bytes.push(...Buffer.from(ch, 'utf8'))
        continue
      }
      const next = body[i + 1]
      const oct = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4))
      if (oct) {
        bytes.push(parseInt(oct[0], 8))
        i += 3
      } else if (next in C_ESCAPES) {
        bytes.push(C_ESCAPES[next])
        i += 1
      } else bytes.push(92)
    }
    s = Buffer.from(bytes).toString('utf8')
  }
  return s === '/dev/null' ? s : s.replace(/^b\//, '')
}

/** Parses `git diff -U0` output into { file: { lines: Map<lineNo, text> } } (added lines only). */
export function parseDiff(diff) {
  const files = new Map()
  let file = null
  let n = 0
  for (const line of String(diff).split('\n')) {
    let m
    if (line.startsWith('diff --git ')) file = null
    // git ends the line with a tab when the name has a space (a tab inside a name is quoted as \t).
    else if ((m = /^\+\+\+ (.*?)\t?$/.exec(line)) && file === null) {
      const p = gitPath(m[1])
      file = p === '/dev/null' ? null : p
      if (file && !files.has(file)) files.set(file, new Map())
    } else if ((m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line))) n = +m[1]
    else if (file && line.startsWith('+')) files.get(file).set(n++, line.slice(1))
    else if (file && line.startsWith(' ')) n++
  }
  return files
}

/** Findings in the added lines of a diff (and in the names of the files it touches). */
export function scanDiff(diff, opts = {}) {
  const config = opts.config ?? loadConfig('/nonexistent')
  const cache = new Map()
  const out = []
  for (const [file, lines] of parseDiff(diff)) {
    out.push(...scanText(file, { ...opts, config, cache, where: `${file} (file name)` }))
    if (ignored(file, config)) continue
    for (const [n, text] of lines) out.push(...scanText(text, { ...opts, config, cache, where: file, firstLine: n }))
  }
  return out
}

/** A commit message without git's comment lines and the diff of `commit -v`. `comments: false` keeps lines that start
 *  with "#": in a commit that already exists (CI reads them from git log) they are part of the message, not git's comments. */
export function cleanMessage(msg, { comments = true } = {}) {
  const lines = []
  for (const line of String(msg).split('\n')) {
    if (/^# -+ >8 -+/.test(line)) break
    // A sign-off or co-author trailer names a commit's author, which git records anyway: not a leak
    // (a squash merge of a PR adds one per person who worked on it).
    if (/^(Signed-off-by|Co-authored-by): /i.test(line)) continue
    if (!comments || !line.startsWith('#')) lines.push(line)
  }
  return lines.join('\n')
}

/** The staged changes. During a merge only what is new against both parents counts: lines the merged branch
 * already has were checked when they landed there, so a merge of master does not report master's own findings. */
function stagedFindings(root, opts) {
  const staged = against => scanDiff(git(['diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=ACMR', ...against], root), opts)
  const mine = staged([])
  let merging = null
  try {
    merging = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root).trim()
  } catch {}
  if (!merging) return mine
  const key = f => `${f.where}\0${f.line}\0${f.rule}\0${f.value ?? ''}`
  const theirs = new Set(staged([merging]).map(key))
  return mine.filter(f => theirs.has(key(f)))
}

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
export const repoRoot = cwd => {
  try {
    return git(['rev-parse', '--show-toplevel'], cwd).trim()
  } catch {
    return null
  }
}

/** Findings in every tracked file of a checkout. */
export function scanTree(root, opts = {}) {
  const config = opts.config ?? loadConfig(root)
  const cache = new Map()
  const out = []
  for (const file of git(['ls-files', '-z'], root).split('\0').filter(Boolean)) {
    out.push(...scanText(file, { ...opts, config, cache, where: `${file} (file name)` }))
    if (ignored(file, config)) continue
    let buf
    try {
      buf = fs.readFileSync(path.join(root, file))
    } catch {
      continue
    }
    if (buf.length > 4 * 1024 * 1024 || buf.subarray(0, 8000).includes(0)) continue
    out.push(...scanText(buf.toString('utf8'), { ...opts, config, cache, where: file }))
  }
  return out
}

/** Hides most of a value (for CI logs, which are public once the repo is). */
export const mask = v => (v.length <= 4 ? '****' : `${v.slice(0, 2)}${'*'.repeat(Math.min(8, v.length - 2))}`)

export function format(findings, { show = true } = {}) {
  return findings.map(f => `  ${f.where}:${f.line}:${f.col}  ${f.about}${show ? `: ${f.value}` : ` (${mask(f.value)})`}`).join('\n')
}

export const HOW_TO_FIX =
  'Remove it, or use a placeholder: name@example.com, 192.0.2.10 / 198.51.100.x / 203.0.113.x, 100.64.0.x, ' +
  'host.tailXXXX.ts.net, +1 555 0100, td-alice. If it really is public, put "private-scan: allow <reason>" on that ' +
  'line, or add a placeholder to .private-scan.json (generic rules only).'

// ---- CLI -----------------------------------------------------------------------------------------

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function report(findings, { title, show, block = true, gh = false }) {
  if (!findings.length) return 0
  if (gh) {
    for (const f of findings) {
      const file = /\(file name\)$|^(commit|PR|branch)/.test(f.where) ? '' : `file=${f.where},line=${f.line},col=${f.col},`
      process.stdout.write(`::${block ? 'error' : 'warning'} ${file}title=private-scan::${f.where}: ${f.about} (${mask(f.value)})\n`)
    }
  }
  process.stderr.write(`private-scan: ${title}: ${findings.length} finding${findings.length === 1 ? '' : 's'}\n${format(findings, { show })}\n`)
  if (block) process.stderr.write(`${HOW_TO_FIX}\n`)
  return block ? 1 : 0
}

function counts(findings) {
  const c = {}
  for (const f of findings) c[f.rule] = (c[f.rule] ?? 0) + 1
  return Object.entries(c).map(([k, v]) => `${k}: ${v}`).join(', ')
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const [cmd, ...rest] = argv
  const flags = new Set(rest.filter(a => a.startsWith('--')))
  const args = rest.filter(a => !a.startsWith('--'))
  const cwd = process.cwd()
  const root = repoRoot(cwd) ?? cwd
  const config = loadConfig(root)
  const deny = loadDenylist(env)
  const show = !flags.has('--mask')
  const opts = { config, deny }
  switch (cmd) {
    case 'staged':
      return report(stagedFindings(root, opts), { title: 'staged changes', show })
    case 'msg':
      return report(scanText(cleanMessage(fs.readFileSync(args[0], 'utf8')), { ...opts, where: 'commit message' }), { title: 'commit message', show })
    case 'text':
      return report(scanText(readStdin(), { ...opts, where: args[0] ?? 'text' }), { title: args[0] ?? 'text', show })
    case 'branch':
      return report(args.flatMap(b => scanText(b.replace(/[/_]/g, ' '), { ...opts, where: `branch ${b}` }).concat(scanText(b, { ...opts, where: `branch ${b}` }))), { title: 'branch name', show })
    case 'diff':
      return report(scanDiff(git(['diff', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=ACMR', args[0]], root), opts), { title: `diff ${args[0]}`, show })
    case 'tree': {
      const f = scanTree(root, opts)
      if (flags.has('--counts')) {
        process.stdout.write(`${f.length} findings${f.length ? ` (${counts(f)})` : ''}\n`)
        return 0
      }
      return report(f, { title: 'tree', show, block: !flags.has('--warn') })
    }
    case 'ci':
      return ci(root, opts, env)
    case 'deny-add': {
      // The value comes from stdin (one per line) so it stays out of the shell history; or as an argument.
      const label = rest.find(a => a.startsWith('--label='))?.slice(8) ?? 'entry'
      const values = args.length ? args : readStdin().split('\n').map(s => s.trim()).filter(Boolean)
      const file = denylistPath(env)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const have = new Set((loadDenylist(env)?.hashes ?? new Map()).keys())
      for (const v of values)
        if (normalize(v).split(' ').length > DENY_WORDS)
          process.stderr.write(`private-scan: a value of more than ${DENY_WORDS} words is never found as a whole; add its parts instead\n`)
      const add = values.map(v => denyLine(v, label)).filter(l => !have.has(l.slice(7, 71)))
      if (add.length) fs.appendFileSync(file, `${add.join('\n')}\n`, { mode: 0o600 })
      process.stdout.write(`${add.length} entr${add.length === 1 ? 'y' : 'ies'} added to ${file}\n`)
      return 0
    }
    case 'deny-path':
      process.stdout.write(`${denylistPath(env)}${deny ? '' : ' (missing)'}\n`)
      return 0
    default:
      process.stderr.write(
        'usage: privatescan.mjs staged | msg <file> | text [label] < text | branch <name>... | diff <a...b> | tree [--warn|--counts] | ci\n' +
          '       privatescan.mjs deny-add [--label=<kind>] < values   (one per line) | deny-path\n' +
          'Flags: --mask hides the values in the output.\n',
      )
      return 2
  }
}

/** The CI run: the PR's diff, commit messages, title, body and branch block; the whole tree warns until .private-scan.json says "tree": "block". */
function ci(root, opts, env) {
  const gh = !!env.GITHUB_ACTIONS
  const r = { show: false, gh }
  if (!opts.deny) process.stdout.write('::notice title=private-scan::No private denylist (PRIVATE_DENYLIST secret missing): generic rules only.\n')
  let bad = 0
  const { BASE_SHA: base, HEAD_SHA: head } = env
  if (base && head && !/^0+$/.test(base)) {
    const range = `${base}...${head}`
    bad |= report(scanDiff(git(['diff', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=ACMR', range], root), opts), { ...r, title: 'PR diff' })
    const log = git(['log', '--format=%H%x00%B%x01', `${base}..${head}`], root)
    const msgs = log.split('\x01').map(s => s.trim()).filter(Boolean)
    bad |= report(msgs.flatMap(s => {
      const [sha1, body] = s.split('\0')
      return scanText(cleanMessage(body, { comments: false }), { ...opts, where: `commit ${sha1.slice(0, 8)} message` })
    }), { ...r, title: 'commit messages' })
  }
  if (env.PR_TITLE) bad |= report(scanText(env.PR_TITLE, { ...opts, where: 'PR title' }), { ...r, title: 'PR title' })
  if (env.PR_BODY) bad |= report(scanText(env.PR_BODY, { ...opts, where: 'PR body' }), { ...r, title: 'PR body' })
  if (env.PR_BRANCH) {
    const b = env.PR_BRANCH
    bad |= report([...scanText(b.replace(/[/_]/g, ' '), { ...opts, where: 'branch name' }), ...scanText(b, { ...opts, where: 'branch name' })], { ...r, title: 'branch name' })
  }
  const tree = scanTree(root, opts)
  const block = opts.config.tree === 'block'
  if (tree.length) {
    process.stdout.write(`private-scan: whole tree: ${tree.length} findings (${counts(tree)}); ${block ? 'blocking' : 'warning only ("tree": "warn" in .private-scan.json)'}\n`)
    bad |= report(tree, { ...r, gh: gh && block, title: 'whole tree', block })
  } else process.stdout.write('private-scan: whole tree clean\n')
  return bad ? 1 : 0
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) process.exit(main())
