// The coordinator's status page: `taskdesk dashboard serve` (the LaunchAgent runs it). Serves
// coordinator/dashboard/index.html and /api/status on 127.0.0.1 only. STATUS.json is read fresh on every
// request; for repos listed in it, open and recently merged PRs come from the GitHub CLI (cached 60 s,
// refreshed in the background so the page never waits). Read-only: it never writes anything.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { port, stateDir, statusFile } from './coordinator.mjs'
import { currentUsage, threshold, usageItem, usageLine } from './usage.mjs'
import { KIT, readJson } from './util.mjs'
import { clip } from './clip.mjs'

const INDEX = path.join(KIT, 'coordinator', 'dashboard', 'index.html')
const CACHE_MS = 60_000
const gh = {} // repo → { at, data, busy }

/** The last line of a failed command's answer, at most 200 characters, never half an emoji (a cut inside one goes
 *  one character earlier). */
export const errorLine = (errOut, message) => {
  const line = String(errOut || message || '').trim().split('\n').at(-1) ?? ''
  return clip(line, 200)
}
const ghJson = args =>
  new Promise(resolve =>
    execFile('gh', args, { timeout: 20_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } }, (err, out, errOut) => {
      if (err) return resolve({ error: errorLine(errOut, err.message) })
      try {
        resolve({ data: JSON.parse(out) })
      } catch {
        resolve({ error: 'unreadable answer from gh' })
      }
    }),
  )

// gh answers null for a PR without checks.
export function ci(rollup) {
  const checks = Array.isArray(rollup) ? rollup.filter(Boolean) : []
  let failed = 0
  let pending = 0
  for (const c of checks) {
    const status = (c.status ?? '').toUpperCase()
    const done = (c.conclusion ?? c.state ?? '').toUpperCase()
    if (status && status !== 'COMPLETED') pending++
    else if (['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS'].includes(done)) pending++
    else if (!['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(done)) failed++
  }
  return !checks.length ? 'none' : failed ? 'failed' : pending ? 'running' : 'green'
}

async function fetchRepo(repo) {
  const [open, merged] = await Promise.all([
    ghJson(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '50', '--json', 'number,title,url,isDraft,statusCheckRollup']),
    ghJson(['pr', 'list', '-R', repo, '--state', 'merged', '--limit', '30', '--json', 'number,title,url,mergedAt']),
  ])
  if (open.error) return { error: open.error }
  const since = Date.now() - 864e5
  return {
    open: open.data.map(p => ({ number: p.number, title: p.title, url: p.url, draft: p.isDraft, ci: ci(p.statusCheckRollup) })),
    merged: (merged.data ?? []).filter(p => Date.parse(p.mergedAt) > since).map(p => ({ number: p.number, title: p.title, url: p.url, mergedAt: p.mergedAt })),
  }
}

function repoData(repo) {
  const c = (gh[repo] ??= { at: 0, data: null, busy: false })
  if (!c.busy && Date.now() - c.at > CACHE_MS) {
    c.busy = true
    fetchRepo(repo)
      .then(d => Object.assign(c, { data: d, at: Date.now() }))
      .finally(() => (c.busy = false))
  }
  return c.data ?? { loading: true }
}

function status() {
  const file = statusFile()
  let s
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    return { file, error: err.code === 'ENOENT' ? 'No STATUS.json yet (taskdesk status add …)' : `STATUS.json: ${err.message}` }
  }
  const repos = Array.isArray(s.repos) ? s.repos.filter(r => /^[\w.-]+\/[\w.-]+$/.test(r)).slice(0, 5) : []
  return {
    file,
    status: s,
    handoff: s.handoff ? { name: path.basename(s.handoff), exists: handoffPath(s) !== null } : null,
    github: Object.fromEntries(repos.map(r => [r, repoData(r)])),
    usage: usage(),
  }
}

// setup --usage: the latest terminal usage and, at the threshold, an item for "Waiting for you".
function usage() {
  try {
    const cur = currentUsage()
    const line = usageLine(cur)
    return line ? { line, threshold: threshold(), item: usageItem(cur) } : null
  } catch {
    return null
  }
}

// Only a file named HANDOFF*.md is ever served, whatever STATUS.json says.
function handoffPath(s) {
  const f = typeof s?.handoff === 'string' ? s.handoff : ''
  return path.isAbsolute(f) && /^HANDOFF.*\.md$/i.test(path.basename(f)) && fs.existsSync(f) ? f : null
}

// Loopback host names only (DNS rebinding guard); a bare ".localhost" is not a host.
export const allowedHost = host => ['localhost', '127.0.0.1', '[::1]'].includes(host) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.localhost$/.test(host)

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
  res.end(body)
}

export function serve() {
  const p = port()
  const server = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
    if (!allowedHost(host)) return send(res, 403, 'forbidden host\n', 'text/plain')
    if (req.method !== 'GET') return send(res, 405, 'GET only\n', 'text/plain')
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/' || url.pathname === '/index.html') {
      try {
        return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8')
      } catch (err) {
        return send(res, 500, `index.html: ${err.message}\n`, 'text/plain')
      }
    }
    if (url.pathname === '/api/status') return send(res, 200, JSON.stringify(status()), 'application/json')
    if (url.pathname === '/handoff') {
      const f = handoffPath(readJson(statusFile(), {}))
      return f ? send(res, 200, fs.readFileSync(f), 'text/plain; charset=utf-8') : send(res, 404, 'No handoff file\n', 'text/plain')
    }
    if (url.pathname === '/healthz') return send(res, 200, '{"ok":true}', 'application/json')
    return send(res, 404, 'not found\n', 'text/plain')
  })
  server.listen(p, '127.0.0.1', () => console.log(`Status page on http://status.localhost:${p} (state ${stateDir()})`))
}
