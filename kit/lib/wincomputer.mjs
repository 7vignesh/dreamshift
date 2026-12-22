// Import from your computer, for a Windows PC (server/computerimport.ts). The Windows desktop app carries no Dreamshift
// command line, so the PC itself only reads files with PowerShell (SCAN_PS, COLLECT_PS): Claude Code's ~/.claude.json
// and Claude's desktop app config (their `mcpServers`), CLAUDE.md, and Claude Code's memory folders. This module turns
// what it read into the kit's shape, on the server:
//   connectorsFromClaude()   the servers → the kit's connectors and keys (the scan: names only; the import: values).
//                            Used by the service for the list, and for the bundle `_import-from-computer` gets.
//   memoryFromClaudeFiles()  Claude Code's memory files → the kit's memory bundle ({ list, files }), with the same
//                            import as on a Mac (importClaude: no secret comes in, two projects' notes of one name
//                            each keep their own). Run by the kit as the person (export.mjs importFromComputer).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { importClaude, claudeFolders, Store } from './memstore.mjs'
import { listMemory, readMemory, MEMORY_NAME } from './memory-io.mjs'

const CONNECTOR_NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/i
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/
const PLACEHOLDER = /^\$\{[A-Za-z0-9_]+\}$/
/** What the scan on the PC put in place of a key (server/ps/import-common.ps1 MaskArgs/MaskUrl): never a value. */
export const MASK = '<key>'
/** A name that holds a key: its value goes into the key store, never into connectors.json. The PowerShell side has
 *  the same list ($KEYISH). */
export const KEYISH = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|AUTH|CREDENTIAL|COOKIE|SESSION|BEARER)/i
/** An argument or a URL part that looks like a key: 20+ letters, digits and -_+=, with both letters and digits (a
 *  package name has @ / . in it, a flag starts with -). The same rule as IsKeyArg in PowerShell. */
export const keyArg = v => typeof v === 'string' && (v === MASK || (/^[A-Za-z0-9_+=][A-Za-z0-9_+=-]{19,}$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v)))
/** An env value that looks like a key whatever its name says: long, without spaces. */
const keyLike = v => typeof v === 'string' && v.length >= 24 && !/\s/.test(v)
/** A plain program the server can find on its PATH (the kit's PROGRAM_NAME). */
const PROGRAM = /^[a-z0-9._-]+$/
/** A Windows path in a command or an argument: it names a file of that PC, which the server does not have. */
const WIN_PATH = /^([a-zA-Z]:[\\/]|\\\\)|\\/
/** A path of a Mac or Linux computer in an argument (also after `--flag=`): a file the server does not have. `/c`-style
 *  switches are no path. */
const POSIX_PATH = /^(?:--?[A-Za-z0-9_.-]+=)?(~\/|\.\.?\/|\/(?![A-Za-z]$))/
/** Programs the server has itself: a command given with its full path on the computer (`/opt/homebrew/bin/npx`,
 *  `C:\Program Files\nodejs\npx.cmd`) starts the server's own. */
const RUNNERS = new Set(['npx', 'uvx', 'uv', 'node', 'python', 'python3', 'bunx', 'bun', 'deno', 'docker', 'pipx'])
/** Connectors that drive the PC itself (Cua Driver): they stay there. */
const THIS_PC = /cua-driver|computer-use|windows-mcp|chrome-devtools/i

const sorted = a => [...a].sort((x, y) => x.localeCompare(y))
const upper = s => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')

/** `cmd /c npx …` → npx …; `npx.cmd` → npx; a runner with its full path (`/opt/homebrew/bin/npx`, `C:\…\npx.cmd`) → npx.
 *  Any other path stays as it is (a file of that computer). */
export function plainCommand(command, args) {
  let cmd = String(command ?? '').trim()
  let a = Array.isArray(args) ? args.map(x => String(x)) : []
  const base = c => c.split(/[\\/]/).pop().replace(/\.(cmd|exe|bat|ps1)$/i, '').toLowerCase()
  if (/^(cmd|cmd\.exe)$/i.test(base(cmd)) && /^\/c$/i.test(a[0] ?? '') && a[1]) [cmd, a] = [a[1], a.slice(2)]
  if (!/[\\/]/.test(cmd) || RUNNERS.has(base(cmd))) cmd = base(cmd)
  return { cmd, args: a }
}

/**
 * Claude's MCP servers on the PC → the kit's connectors. servers: { name: { type?, url?, headers?, command?, args?, env? } }
 * (from ~/.claude.json and Claude's desktop config). values: the import (key values read); else the scan, where the PC
 * sent no value (env and header values empty, keys in arguments and URLs as MASK) and only the names count. Every key,
 * also one in an argument or a URL, goes into the key store under the connector's own name (`<CONNECTOR>_<NAME>`, a
 * number when taken), so a generic API_KEY never meets the key of another connector or the server's own. Pure.
 * → { connectors, secrets, keys, signIn, stay, missing, run } (run: what each local connector starts, with
 *   placeholders, the same in the scan and the import: the import refuses one whose run changed since the scan)
 */
export function connectorsFromClaude(servers, { values = false, takenKeys = [] } = {}) {
  const connectors = {}
  const secrets = {}
  // takenKeys: key names in use already (the kit's own connectors on a Mac or Linux computer): a new key gets a number.
  const owner = Object.fromEntries(takenKeys.map(k => [k, '\u0000taken']))
  const signIn = []
  const stay = []
  const missing = []
  const run = {}
  const addKey = (conn, base, value) => {
    const c = upper(conn) || 'CONNECTOR'
    const b = upper(base) || 'KEY'
    const want = b === c || b.startsWith(`${c}_`) ? b : `${c}_${b}`
    let n = want
    for (let i = 2; owner[n] !== undefined && owner[n] !== `${conn}\u0000${base}`; i++) n = `${want}_${i}`
    owner[n] = `${conn}\u0000${base}`
    if (values) {
      if (typeof value === 'string' && value && value !== MASK) secrets[n] = value
      else missing.push(n)
    }
    return `\${${n}}`
  }
  /** Arguments with their keys as placeholders: `--api-key VALUE`, `--token=VALUE`, `-e TOKEN=VALUE`, a bare key. */
  const maskArgs = (conn, args) => {
    const out = []
    args.forEach((x, i) => {
      const prev = args[i - 1] ?? ''
      const kv = /^(--?[A-Za-z0-9_.-]+|[A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(x)
      if (/^--?[A-Za-z0-9_-]+$/.test(prev) && KEYISH.test(prev) && !x.startsWith('-') && !PLACEHOLDER.test(x)) out.push(addKey(conn, prev.replace(/^-+/, ''), x))
      else if (kv && KEYISH.test(kv[1]) && !PLACEHOLDER.test(kv[2])) out.push(`${kv[1]}=${addKey(conn, kv[1].replace(/^-+/, ''), kv[2])}`)
      else if (keyArg(x)) out.push(addKey(conn, `ARG${i}`, x))
      else out.push(x)
    })
    return out
  }
  /** A URL with its keys as placeholders: every query value, and a path part that looks like a key. */
  const maskUrl = (conn, url) => {
    const m = /^(https?:\/\/[^/?#]+)([^?#]*)(\?[^#]*)?/i.exec(url)
    if (!m) return null
    const pathPart = m[2].split('/').map((seg, i) => (keyArg(seg) ? addKey(conn, `PATH${i}`, seg) : seg)).join('/')
    const query = m[3] ? `?${m[3].slice(1).split('&').map(q => { const [k, ...v] = q.split('='); return v.length && v.join('=') !== '' && !PLACEHOLDER.test(v.join('=')) ? `${k}=${addKey(conn, k, v.join('='))}` : q }).join('&')}` : ''
    return `${m[1]}${pathPart}${query}`
  }
  for (const [name, s] of Object.entries(servers && typeof servers === 'object' ? servers : {}).sort(([a], [b]) => a.localeCompare(b)).slice(0, 200)) {
    if (!CONNECTOR_NAME.test(name) || !s || typeof s !== 'object') continue
    const rawUrl = typeof s.url === 'string' ? s.url.trim() : ''
    if (rawUrl) {
      // A login inside the URL (user:pass@host), or a helper program of that PC for its headers: it stays there.
      if (!/^https?:\/\//i.test(rawUrl) || /^https?:\/\/[^/?#]*@/i.test(rawUrl) || rawUrl === '<userinfo>' || s.headersHelper) {
        stay.push(name)
        continue
      }
      const url = maskUrl(name, rawUrl)
      if (!url) {
        stay.push(name)
        continue
      }
      const c = { source: 'url', type: s.type === 'sse' ? 'sse' : 'http', url }
      const hs = s.headers && typeof s.headers === 'object' ? Object.entries(s.headers).filter(([h]) => /^[A-Za-z0-9-]{1,100}$/.test(h)) : []
      if (hs.length) c.headers = Object.fromEntries(hs.map(([h, v]) => [h, typeof v === 'string' && PLACEHOLDER.test(v) ? v : addKey(name, h, v)]))
      else if (url === rawUrl) {
        c.login = 'login'
        signIn.push(name)
      }
      connectors[name] = c
      continue
    }
    const { cmd, args: rawArgs } = plainCommand(s.command, s.args)
    if (!cmd || /[\\/]/.test(cmd) || rawArgs.some(a => WIN_PATH.test(a) || POSIX_PATH.test(a)) || THIS_PC.test([cmd, ...rawArgs].join(' '))) {
      stay.push(name)
      continue
    }
    const args = maskArgs(name, rawArgs)
    const env = {}
    for (const [k, v] of Object.entries(s.env && typeof s.env === 'object' ? s.env : {})) {
      if (!ENV_NAME.test(k)) continue
      if (typeof v === 'string' && PLACEHOLDER.test(v)) env[k] = v
      else if (KEYISH.test(k) || (values && keyLike(v))) env[k] = addKey(name, k, v)
      else env[k] = values ? String(v ?? '') : ''
    }
    connectors[name] = { type: 'stdio', command: cmd, args, env, ...(PROGRAM.test(cmd) ? { requires: [cmd] } : {}) }
    run[name] = [cmd, ...args]
  }
  return { connectors, secrets, keys: sorted(Object.keys(owner).filter(k => owner[k] !== '\u0000taken')), signIn: sorted(signIn), stay: sorted(stay), missing: sorted(new Set(missing)), run }
}

/** The import's connectors: only those the person saw in the scan, a local one only when it starts the same as then. */
export function sameAsScan(conv, scan) {
  const out = { ...conv, connectors: {}, changed: [] }
  const names = new Set(scan?.names ?? [])
  for (const [n, c] of Object.entries(conv.connectors)) {
    // A local one only when it starts the same, a URL one only at the URL the scan showed (keys as placeholders, the
    // same on both sides; a scan from before urls were kept: by name).
    const local = c.type === 'stdio' || typeof c.command === 'string'
    const runs = [String(c.command ?? ''), ...(Array.isArray(c.args) ? c.args.map(String) : [])]
    const same = local ? JSON.stringify(scan?.run?.[n]) === JSON.stringify(runs) : !scan?.url || scan.url[n] === c.url
    if (names.has(n) && same) out.connectors[n] = c
    else out.changed.push(n)
  }
  const used = new Set(Object.values(out.connectors).flatMap(c => JSON.stringify(c).match(/\$\{([A-Za-z0-9_]+)\}/g) ?? []).map(p => p.slice(2, -1)))
  out.secrets = Object.fromEntries(Object.entries(conv.secrets).filter(([k]) => used.has(k)))
  out.signIn = conv.signIn.filter(n => out.connectors[n])
  out.missing = conv.missing.filter(k => used.has(k))
  return out
}

/** Where a memory file of the PC was: Claude Code's old folder (`memory`) or a project's (`projects/<name>`). */
const MEM_DIR = /^(memory|projects\/[^\\/:*?"<>|\u0000-\u001f]{1,200})$/

/**
 * Claude Code's memory files of the PC → the kit's memory bundle ({ list, files }, as computerBundle makes it), through
 * a temporary home folder and the kit's own import of Claude Code's memory. files: [{ dir, name, mtimeMs, content }]
 * (content base64). The temporary folder is gone afterwards.
 */
export function memoryFromClaudeFiles(files, { tmp = os.tmpdir() } = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'td-winmem-'))
  try {
    let n = 0
    for (const f of Array.isArray(files) ? files : []) {
      if (!f || typeof f.dir !== 'string' || typeof f.name !== 'string' || typeof f.content !== 'string') continue
      if (!MEM_DIR.test(f.dir) || f.dir.split('/').some(s => s === '.' || s === '..') || !MEMORY_NAME.test(f.name)) continue
      if (++n > 2000) break
      const dir = path.join(home, '.claude', ...f.dir.split('/'), ...(f.dir === 'memory' ? [] : ['memory']))
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, f.name)
      fs.writeFileSync(file, Buffer.from(f.content, 'base64'), { mode: 0o600 })
      const t = Number(f.mtimeMs) > 0 ? new Date(Number(f.mtimeMs)) : new Date()
      fs.utimesSync(file, t, t)
    }
    const dir = path.join(home, 'store')
    const store = new Store(dir, home)
    importClaude({ home, store, folders: claudeFolders(home, dir) })
    const list = listMemory(dir)
    return { list, files: readMemory(dir, Object.keys(list.files)) }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}
