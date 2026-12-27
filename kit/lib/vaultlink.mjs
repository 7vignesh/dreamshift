// The kit's call to the Dreamshift service for the person's secrets (server/kitlink.ts, docs/secrets.md "How the kit
// reaches the vault"). The link (address + the person's key) is TASKDESK_KIT_VAULT in the kit's own local store; the
// call goes to 127.0.0.1 only. Synchronous on purpose: getSecret is synchronous everywhere it is used (headers, run, the
// gateway, export), so the request runs in a short child `node` and this process waits for it.
import { spawnSync } from 'node:child_process'
import { ownListener } from './loopowner.mjs'

export const LINK_NAME = 'TASKDESK_KIT_VAULT'

/** The link from its stored JSON, or null (none, or not one Dreamshift wrote). */
export function parseLink(raw) {
  if (!raw) return null
  try {
    const j = JSON.parse(raw)
    if (j?.v !== 1 || typeof j.key !== 'string' || typeof j.url !== 'string') return null
    const u = new URL(j.url)
    // Loopback only: the key never goes anywhere else.
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return null
    return { url: u.origin, key: j.key }
  } catch {
    return null
  }
}

// Runs in the child: reads {url, key, path, method, body} on stdin, prints {status, body}. status 0: no answer.
const CHILD = `
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (raw += d))
process.stdin.on('end', async () => {
  const q = JSON.parse(raw)
  try {
    const r = await fetch(q.url + q.path, { method: q.method, headers: { authorization: 'Bearer ' + q.key, 'content-type': 'application/json' }, ...(q.body ? { body: JSON.stringify(q.body) } : {}), redirect: 'manual', signal: AbortSignal.timeout(q.timeout) })
    const body = await r.json().catch(() => null)
    process.stdout.write(JSON.stringify({ status: r.status, body }))
  } catch (e) {
    process.stdout.write(JSON.stringify({ status: 0, body: { error: String(e && e.name === 'TimeoutError' ? 'timeout' : 'no answer') } }))
  }
})
`

/** One call; { status, body }, status 0 when Dreamshift did not answer. `run` is replaceable for tests. */
export function callLink(link, path, { method = 'POST', body, timeoutMs = 10_000, run = spawnSync, owned = ownListener } = {}) {
  // The key goes only to Dreamshift: root's socket (deploy/taskdesk.socket) or this user's own service. Another user
  // on the port (it took it while the service restarted): no answer, nothing sent.
  if (!owned(Number(new URL(link.url).port) || 80)) return { status: 0, body: { error: 'not Dreamshift on this port' } }
  const r = run(process.execPath, ['--input-type=module', '-e', CHILD], {
    input: JSON.stringify({ url: link.url, key: link.key, path, method, body, timeout: timeoutMs }),
    encoding: 'utf8',
    timeout: timeoutMs + 5_000,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  try {
    const j = JSON.parse(r.stdout || '')
    return { status: Number(j.status) || 0, body: j.body ?? null }
  } catch {
    return { status: 0, body: null }
  }
}
