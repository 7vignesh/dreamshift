// Helpers shared by the popup, the confirm page and the service worker. No remote code, no eval.

/**
 * A bridge address we accept: the Dreamshift desktop app's relay ws://127.0.0.1:<port>/chromebridge/v2 (a server on the
 * Dreamshift network: challenge, no token on the wire, isRelay), or ws://<loopback>/chromebridge, the Dreamshift service on
 * this computer itself. Never a remote address: a server is reached only through the desktop app's relay.
 */
export function validServer(s) {
  const v = String(s || '').trim()
  return /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/chromebridge$/.test(v) || isRelay(v)
}

/** The desktop app's relay (v2): the extension never sends its token there, it answers the server's challenge. */
export function isRelay(s) {
  return /^ws:\/\/127\.0\.0\.1:\d{4,5}\/chromebridge\/v2$/.test(String(s || '').trim())
}

/**
 * The answer to the server's challenge (server/chromebridge.ts bridgeProof): HMAC-SHA256 with the token over the nonce
 * and the address connected to, as hex. Bound to that address, so a program on another port cannot pass it on.
 */
export async function bridgeProof(token, nonce, hostPort) {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(String(token)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`taskdesk-bridge-v2|${nonce}|${hostPort}`))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** The host a person recognizes (no scheme, no path). */
export function hostOf(server) {
  try { return new URL(String(server).replace(/^ws/, 'http')).host } catch { return '' }
}

/** Where the confirm page trades the code for a token: http://127.0.0.1:<port>/chromebridge[/v2]/pair. */
export function pairUrl(server) {
  return String(server).replace(/^ws/, 'http') + '/pair'
}

/** Reads a pasted connect code `tdc1.<base64url {s, c}>`; null when it is not one. */
export function parseCode(text) {
  const m = /^tdc1\.([A-Za-z0-9_-]+)$/.exec(String(text || '').trim())
  if (!m) return null
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/')
    const j = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)))
    if (!validServer(j.s) || !/^[0-9a-f]{32}$/.test(String(j.c))) return null
    return { server: j.s, code: j.c }
  } catch { return null }
}

/** The server as host:port, the port always shown, so the person sees exactly which server asks. */
export function originOf(server) {
  try {
    const u = new URL(String(server).replace(/^ws/, 'http'))
    return `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`
  } catch { return '' }
}

/** How long the confirm page keeps its Connect button off after it became visible (no fast-click into it). */
export const ARM_MS = 1000

/**
 * What the confirm page may show. It refuses inside a frame (a hostile page could lay it, invisible, over a button of
 * its own) and outside a tab of its own; `current` is the server this Chrome is connected to now ('' when none).
 */
export function confirmState({ framed, inTab, server, code, current }) {
  if (framed) return { state: 'framed' }
  if (!inTab) return { state: 'no-tab' }
  if (!validServer(server) || !/^[0-9a-f]{32}$/.test(String(code || ''))) return { state: 'bad' }
  const replaces = current && validServer(current) && originOf(current) !== originOf(server) ? originOf(current) : ''
  return replaces ? { state: 'replace', replaces } : { state: 'ask', replaces: '' }
}

/**
 * Why the bridge's last WebSocket ended (background.js keeps it for the popup and the confirm page): 'unauthorized'
 * (the server refused the key: close code 4001), 'replaced' (another Chrome of the same person took over: 4000), ''
 * when this Chrome closed it itself (4002 stale, 4003 config changed), else 'unreachable' (the desktop app's relay or
 * Dreamshift did not answer, refused the upgrade, or Chrome blocked the address: 1006 and the like).
 */
export function closeReason(code) {
  if (code === 4001) return 'unauthorized'
  if (code === 4000) return 'replaced'
  if (code === 4002 || code === 4003) return ''
  return 'unreachable'
}

/**
 * Whether the bridge should keep reconnecting on its own after closing with `reason` (from closeReason): false when
 * another Chrome took over (`replaced`: retrying would kick each other off in a loop) or the server refused this key
 * (`unauthorized`: needs a new Connect).
 */
export function shouldRetry(reason) {
  return reason !== 'replaced' && reason !== 'unauthorized'
}

/** Who answers at `server`, in the person's words: the desktop app's relay, or Dreamshift on this computer itself. */
const whoAt = (server) => (isRelay(server) ? 'the Dreamshift desktop app' : 'Dreamshift on this computer')

/** Where Chrome keeps this extension's site permissions (Local network access among them). */
export function permissionsPage(extOrigin) {
  return `chrome://settings/content/siteDetails?site=${encodeURIComponent(String(extOrigin || ''))}`
}

/**
 * What the person reads when the bridge is saved but not connected (`error` from closeReason), or '' when there is
 * nothing to say. The popup and the confirm page show the same text.
 */
export function bridgeErrorText(error, server) {
  const at = originOf(server)
  if (error === 'unauthorized') return `Dreamshift at ${at} did not accept this Chrome's key. Click Connect in Dreamshift again (Settings › Agent browser › Your Chrome).`
  if (error === 'replaced') return 'Another Chrome connected to the same Dreamshift account and took over. Only one Chrome can be connected at a time.'
  if (error === 'unreachable') return `Chrome cannot reach ${whoAt(server)} at ${at}. Check that it is open, and that Chrome allows Local network access for Dreamshift.`
  return ''
}

/**
 * What the confirm page says when its request to the pair address got no answer at all (fetch's TypeError "Failed to
 * fetch"): Chrome's Local network access (Chrome 142 and newer) blocks an extension page's requests to 127.0.0.1 until
 * the person allows it, and says only that. `lna` is that permission's state for this extension ('granted', 'denied',
 * 'prompt', or '' when Chrome does not say).
 */
export function fetchFailText(server, lna) {
  const at = originOf(server)
  const who = whoAt(server)
  if (lna === 'denied') return `Chrome blocks Local network access for Dreamshift, so this page cannot reach ${who} at ${at}. Open Chrome's settings for Dreamshift, set Local network access to Allow, then click Connect again.`
  if (lna === 'granted') return `Chrome could not reach ${who} at ${at}. Check that it is open on this computer, then click Connect again.`
  return `Chrome could not reach ${who} at ${at}. When Chrome asks whether Dreamshift may access devices on your local network, click Allow (or open Chrome's settings for Dreamshift and set Local network access to Allow). Check that ${who} is open on this computer, then click Connect again.`
}

/** How long the confirm page waits for the bridge to connect after pairing before it says what is wrong. */
export const CONNECT_WAIT_MS = 15_000

/**
 * The bridge as the popup and the confirm page read it (the service worker's status): connected only once the server
 * accepted this Chrome (through the relay: the challenge answered); an open socket it has not accepted yet is still
 * connecting. `readyState` is the WebSocket's, undefined without one.
 */
export function linkState(readyState, accepted) {
  return { connected: readyState === 1 && accepted, connecting: readyState !== undefined && readyState <= 1 && !accepted }
}

/**
 * After pairing: waits until `status()` (the service worker's) says the server accepted this Chrome on `server`; ''
 * then, else the reason: at once for one that is not retried, the last one (or unreachable) when the wait ends. The
 * pair call only proves the code; the bridge connection is a second way in, which Chrome, the desktop app or the
 * server can still refuse, so the confirm page shows Connected only on ''.
 */
export async function waitConnected(server, status, { wait = CONNECT_WAIT_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const until = now() + wait
  let s = null
  while (now() < until) {
    s = await status()
    if (s?.connected && s.server === server) return ''
    if (s?.error && !shouldRetry(s.error)) return s.error
    await sleep(400)
  }
  return s?.error || 'unreachable'
}
