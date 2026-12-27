// Who is at the other end of a loopback port (Linux; docs/security-model.md "Loopback ports on a shared server").
//
// On a server with several people every Linux user may bind a free loopback port at 1024 or above. A gateway or the
// service holds its port through a systemd socket (deploy/*.socket), so a restart never frees it; on top, every
// caller that sends a key (the gateway key, the kit key) first checks that root (systemd) or the expected user holds
// the listener, and the gateway takes an approval's headers only from the service's own user. Other systems (a Mac,
// Windows) have one person per computer here: nothing to check. Plain Node, no dependencies (the kit's rule).
import fs from 'node:fs'

const read = file => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
const tables = () => [read('/proc/net/tcp'), read('/proc/net/tcp6')]
const rows = text =>
  text
    .split('\n')
    .slice(1)
    .map(l => l.trim().split(/\s+/))
    .filter(f => f.length >= 10)

/** An IPv4 address and port as /proc/net/tcp writes them (address in host byte order, little endian here). */
export function tcpHex(ip, port) {
  const m = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip)
  if (!m) return null
  const bytes = [m[4], m[3], m[2], m[1]].map(b => Number(b).toString(16).padStart(2, '0'))
  return `${bytes.join('')}:${port.toString(16).padStart(4, '0')}`.toUpperCase()
}

/** The uids of every socket listening on `port` (any address, IPv4 and IPv6) in the /proc/net/tcp texts. Pure. */
export function listenerUids(texts, port) {
  const hex = `:${port.toString(16).toUpperCase().padStart(4, '0')}`
  const uids = new Set()
  for (const t of texts) for (const f of rows(t)) if (f[3] === '0A' && f[1].endsWith(hex)) uids.add(Number(f[7]))
  return uids
}

/**
 * May a key go to whatever listens on 127.0.0.1:`port`? Yes when every listener there belongs to root (the systemd
 * socket), to this user or to one of `allow` (uids), and when nothing listens (the call then finds no one); no when
 * another user holds it. Not Linux: yes.
 */
export function ownListener(port, { allow = [], platform = process.platform, uid = process.getuid?.(), texts } = {}) {
  if (platform !== 'linux') return true
  const uids = listenerUids(texts ?? tables(), port)
  const ok = new Set([0, uid, ...allow])
  return [...uids].every(u => ok.has(u))
}

/** The uid of the process at the other end of a loopback connection this process accepted (`sock`), or null. Linux. */
export function peerUid(sock, { texts } = {}) {
  const peer = tcpHex(sock?.remoteAddress ?? '', sock?.remotePort ?? 0)
  const local = tcpHex(sock?.localAddress ?? '', sock?.localPort ?? 0)
  if (!peer || !local) return null
  for (const t of texts ?? tables()) for (const f of rows(t)) if (f[1] === peer && f[2] === local && Number(f[9])) return Number(f[7])
  return null
}

/** A user's uid from /etc/passwd, or null. */
export function uidOf(user, passwd = read('/etc/passwd')) {
  if (!user) return null
  const line = passwd.split('\n').find(l => l.split(':')[0] === user)
  const n = Number(line?.split(':')[2])
  return line && Number.isInteger(n) ? n : null
}

/**
 * Did the service itself send this request (approvals, sealed credentials)? On a shared server the gateway unit names
 * the service's user (TASKDESK_SERVICE_USER) and only a process of that user counts; the person's own agents and other
 * people run as other users. Where the service runs as this same user (a computer, a server of one person) the
 * loopback check stays the only one, as before.
 */
export function fromServiceUser(sock, { user = process.env.TASKDESK_SERVICE_USER, platform = process.platform, uid = process.getuid?.(), passwd, texts } = {}) {
  if (platform !== 'linux' || !user) return true
  const want = uidOf(user, passwd)
  if (want === null) return false
  if (want === uid) return true
  return peerUid(sock, { texts }) === want
}

/**
 * The listening socket systemd hands over (socket activation, deploy/taskdesk.socket and taskdesk-gateway@.socket):
 * fd 3 when it is meant for this process, else null. systemd keeps the port while the process restarts, so no other
 * user can take it in between. Clears the variables, so the processes this one starts never take them for their own.
 */
export function systemdFd(env = process.env, pid = process.pid) {
  const mine = Number(env.LISTEN_PID) === pid && Number(env.LISTEN_FDS) >= 1
  for (const k of ['LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES']) delete env[k]
  return mine ? 3 : null
}
