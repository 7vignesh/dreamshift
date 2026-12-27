// The Dreamshift network on this computer (docs/mesh.md): a server joined in the desktop app is reached only through the
// app's helper. While the app runs it writes mesh-live.json into its own folder (electron/mesh.cjs writeLive, 0600,
// gone when the app quits): { url: the proxy http://127.0.0.1:<port>, secret: the proxy's per-start secret, ssh: the
// loopback SSH forward 127.0.0.1:<port> to the server's sshd, name: the server's name on the network, hostKeys: the
// server's public SSH host keys, pid: the app }. Any program of this OS user can read it; other users cannot.
// The kit's commands that talk to the server use it on every platform (the Dreamshift network is the one way to a server):
//   - ssh (export-to, use-server, memory sync): a host whose name is the server's network name, and that the person's
//     ssh config does not send elsewhere, goes to the forward (HostName/Port as -o overrides, so the person's User,
//     IdentityFile … still apply), with the server's host keys pinned under that name (never trust on first use);
//   - the connector gateway: <proxy>/gateway/u/<person> (server/gatewayroute.ts) with the secret, and the gateway key
//     goes to that loopback address only while the app that owns it runs.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONFIG_DIR, writeFileAtomic } from './util.mjs'

/** The desktop app's own folder (Electron's userData: its productName "Taskdesk") on this platform. */
export function appDir({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Taskdesk')
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Taskdesk')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Taskdesk')
}

/** Where the live file may be: the app's folder, and on Linux (case matters there) also a build that kept the package
 *  name "taskdesk" (a development run). */
export function liveFiles(o = {}) {
  const dir = appDir(o)
  const files = [path.join(dir, 'mesh-live.json')]
  if ((o.platform ?? process.platform) === 'linux') files.push(path.join(path.dirname(dir), 'taskdesk', 'mesh-live.json'))
  return files
}

/** Whether `pid` is a process of this user that still runs (EPERM: another user's, so not the app that wrote the file). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const HOST_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,3}$/

/**
 * The live network of the running app, checked; null when no app runs a Dreamshift network now: no file, a broken one,
 * or one an app left behind when it crashed (its pid no longer runs: the ports it names may belong to anyone now).
 */
export function readLive({ file = null, files = file ? [file] : liveFiles(), alive = pidAlive } = {}) {
  for (const f of files) {
    let j
    try {
      j = JSON.parse(fs.readFileSync(f, 'utf8'))
    } catch {
      continue
    }
    if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(j.url) || !/^[0-9a-f]{32,128}$/i.test(j.secret) || !alive(j.pid)) continue
    return {
      url: j.url,
      secret: j.secret,
      ssh: typeof j.ssh === 'string' && /^127\.0\.0\.1:\d{2,5}$/.test(j.ssh) ? j.ssh : '',
      name: typeof j.name === 'string' && /^[a-z0-9.-]+$/i.test(j.name) ? j.name.toLowerCase() : '',
      hostKeys: Array.isArray(j.hostKeys) ? j.hostKeys.filter(k => typeof k === 'string' && HOST_KEY.test(k)) : [],
    }
  }
  return null
}

/** `[user@]name` → { user, name }. */
const split = host => {
  const at = String(host).lastIndexOf('@')
  return at < 0 ? { user: '', name: String(host) } : { user: String(host).slice(0, at), name: String(host).slice(at + 1) }
}

/** Whether `host` ([user@]name) names the server of the live network. */
export const onMesh = (host, live) => !!live?.name && split(host).name.toLowerCase() === live.name

/** What the person's ssh config makes of `host` (`ssh -G`): { hostname, proxyjump, proxycommand }, or null. */
export function sshConfigOf(host, run = spawnSync) {
  const r = run('ssh', ['-G', host], { encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0 || typeof r.stdout !== 'string') return null
  const cfg = {}
  for (const line of r.stdout.split('\n')) {
    const m = /^(hostname|proxyjump|proxycommand) (.+)$/.exec(line.trim())
    if (m) cfg[m[1]] = m[2].trim()
  }
  return cfg
}

/** The person's ssh config sends `name` somewhere of its own (another HostName, a ProxyJump or ProxyCommand). */
const configured = (cfg, name) =>
  !!cfg && ((cfg.hostname && cfg.hostname.toLowerCase() !== name) || (cfg.proxyjump && cfg.proxyjump !== 'none') || (cfg.proxycommand && cfg.proxycommand !== 'none'))

/** Writes the server's host keys for `name` into the kit's own known_hosts file (other names' lines stay); its path. */
export function pinHostKeys(name, keys, file = path.join(CONFIG_DIR, 'mesh-known-hosts')) {
  let lines = []
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l && l.split(' ')[0] !== name)
  } catch {}
  writeFileAtomic(file, `${[...lines, ...keys.map(k => `${name} ${k}`)].join('\n')}\n`)
  return file
}

/**
 * The ssh arguments that reach `host` ([user@]name) before the command. Through the app's SSH forward only when the host
 * is the server of the live network and the person's ssh config does not send that name elsewhere; then HostName and
 * Port as -o overrides (the person's User, IdentityFile … of a matching Host block still apply), the name as the
 * known_hosts alias (the forward's port changes per start) and the server's own host keys pinned (StrictHostKeyChecking
 * yes). Without host keys (an older server) the person's own known_hosts and checking decide. Else the host as it is.
 */
export function sshDest(host, live, { config = sshConfigOf, pin = pinHostKeys } = {}) {
  if (!onMesh(host, live) || !live.ssh) return [host]
  const { name } = split(host)
  const alias = name.toLowerCase()
  if (configured(config(host), alias)) return [host]
  const port = live.ssh.split(':')[1]
  const out = ['-o', 'HostName=127.0.0.1', '-o', `Port=${port}`, '-o', `HostKeyAlias=${alias}`]
  if (live.hostKeys?.length) out.push('-o', `UserKnownHostsFile=${pin(alias, live.hostKeys)}`, '-o', 'StrictHostKeyChecking=yes')
  return [...out, host]
}

/** A gateway address on the app's proxy (http://127.0.0.1:<port>/gateway/…). */
export const isProxyGateway = url => typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/gateway(\/|$)/.test(url)

/** The headers the app's proxy wants for `url` (the secret), when `url` goes to it; else none. */
export function proxyHeaders(url, live) {
  if (!live || typeof url !== 'string') return {}
  return url === live.url || url.startsWith(`${live.url}/`) ? { 'X-Taskdesk-Net': live.secret } : {}
}

/**
 * Whether a key may go to `url`: anywhere but the app's proxy address, and there only while the running app owns it
 * (else whatever listens on that loopback port now would get the gateway key).
 */
export const mayCall = (url, live) => !isProxyGateway(url) || !!live && url.startsWith(`${live.url}/`)

/** The person's gateway through the app's proxy (server/gatewayroute.ts): <proxy>/gateway. */
export const meshGatewayBase = live => `${live.url}/gateway`
