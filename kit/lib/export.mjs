// `taskdesk export-to <ssh host>`: the same Claude setup on a Dreamshift server, for one person's own Linux user
// (td-<person>), and the server becomes the one owner of every connector. Runs on the Mac. It links the server's kit
// (/opt/taskdesk/kit, installed by Dreamshift's install-server.sh), copies the connectors, their keys from the Keychain, the Google logins, Claude Code's connector logins
// (mcpOAuth, into the gateway's own store), the global CLAUDE.md (plus a server addendum), the skills, the memory and
// the portable parts of ~/.claude/settings.json, and starts the connector gateway (lib/gateway.mjs) as a service.
// Keys travel only inside ssh's stdin, never as arguments and never on the screen. With --use-server the Mac then
// reaches every connector through the gateway (useServer below), so only the server ever refreshes a login.
// The server side is `taskdesk _import` (importBundle below): it writes everything, registers, and prints names.
import { importClaude, STORE_SETTING, Store, storeDir } from './memstore.mjs'
import { applyPluginServersQuietly } from './plugins.mjs'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { credFiles, defOf } from './credseal.mjs'
import { GATEWAY_TOKEN, blockers, thisMachine, loadConnectors, loginsOf, register, saveConnectors, secretsOf, serverMode, setServerMode } from './connectors.mjs'
import { DEFAULT_PORT, GATEWAY_FILE, LOGINS, loadLogins, validPerson, validPort } from './gateway.mjs'
import os from 'node:os'
import { getSecret, hasSecret, secretExists, setSecret, setSecrets } from './secrets.mjs'
import { CONFIG_DIR, HOME, KIT, PROGRAM_NAME, readJson, tryRun, writeJson } from './util.mjs'
import { mayCall, meshGatewayBase, onMesh, proxyHeaders, readLive, sshDest } from './meshlive.mjs'
import { INDEX, localSide, mergeIndex, planSync, remoteSide, saveMemoryConfig, sshRemote, syncSides, targetOf } from './memsync.mjs'
import { MEMORY_NAME, listMemory, readMemory, writeMemory } from './memory-io.mjs'
import { connectorsFromClaude, memoryFromClaudeFiles } from './wincomputer.mjs'

/** HTTP connectors that log in with OAuth in Claude Code (no key of ours in their headers). */
export const isOAuth = c => (c.type === 'http' || c.type === 'sse') && !secretsOf(c).length

/** Settings that make sense on a Linux server. Hooks are left out: the kit's are macOS-only (focus, lid-awake). */
const SETTINGS_KEYS = ['permissions', 'enabledPlugins', 'extraKnownMarketplaces', 'skipDangerousModePermissionPrompt', 'cleanupPeriodDays']
/** Skills not copied: the desktop app's own (synced per account) and Dreamshift's, which Dreamshift installs on the server. */
export const SKIP_SKILLS = ['synced', 'ui-walkthrough']
/** CLAUDE.md on the server: the Mac's, then this import of the server's kit (assets/server-claude.md). */
/** Where a Dreamshift server keeps its kit (install-server.sh, updated with every deploy). */
export const SERVER_KIT = '/opt/taskdesk/kit'
export const SERVER_ADDENDUM = `@${SERVER_KIT}/assets/server-claude.md\n`

/** The Mac's imports of the kit's profile rules (`@/Users/…/kit/profiles/<p>/CLAUDE.md`) point to a Mac path the
 *  server does not have; on a Dreamshift server the kit is at /opt/taskdesk/kit, so they point there (pure). */
export const serverImports = md => md.replace(/^@\S*\/profiles\/([A-Za-z0-9_-]+)\/CLAUDE\.md[ \t]*$/gm, `@${SERVER_KIT}/profiles/$1/CLAUDE.md`)

/** A path inside this kit (a skill linked by setup): its path relative to the kit, else null. */
export function kitPath(p, kit = KIT) {
  try {
    const real = fs.realpathSync(p)
    const k = fs.realpathSync(kit)
    return real.startsWith(`${k}${path.sep}`) ? path.relative(k, real) : null
  } catch {
    return null
  }
}
/** The memory folder every session on the server shares (settings.autoMemoryDirectory): the person's Dreamshift memory. */
export const SERVER_MEMORY = STORE_SETTING

const sameJson = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
const sortKeys = v => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v)

/**
 * Claude Code's MCP servers in ~/.claude.json (pure): the user-wide ones (`mcpServers`), then each project's own
 * (`projects.<folder>.mcpServers`, folders in sorted order). A project's server with a name already taken by another
 * setup gets the first free `<name>-2`, `-3`, …; the same setup under the same name comes once. taken: the connectors
 * there are already ({ name: connector }, the kit's; they win; one at the same URL without headers is the same).
 * → [[name, server, name in Claude Code]]
 */
export function claudeServers(claudeJson = {}, taken = {}) {
  const out = []
  const byName = new Map(Object.entries(taken))
  const same = (a, b) => !!a && (sameJson(a, b) || (typeof a.url === 'string' && a.url === b.url && !a.headers && !a.headersHelper && !b.headers && !b.headersHelper))
  const add = (name, s, scoped) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return
    let n = name
    if (scoped) {
      for (let i = 2; byName.has(n); i++) {
        if (same(byName.get(n), s)) return
        n = `${name}-${i}`
      }
    } else if (byName.has(n)) return
    byName.set(n, s)
    out.push([n, s, name])
  }
  for (const [name, s] of Object.entries(claudeJson.mcpServers ?? {})) add(name, s, false)
  const projects = claudeJson.projects && typeof claudeJson.projects === 'object' ? claudeJson.projects : {}
  for (const dir of Object.keys(projects).sort()) for (const [name, s] of Object.entries(projects[dir]?.mcpServers ?? {})) add(name, s, true)
  return out
}

/**
 * What goes to the server. Pure: everything it reads comes in as arguments.
 * connectors: the kit's; claudeJson: ~/.claude.json (for connectors added outside the kit); secret(name) → value;
 * google: { file name → content } of the Google login folder; creds: Claude Code's credentials item (parsed).
 */
export function collect({ connectors, claudeJson = {}, secret, google = {}, logins = {}, settings = {}, marketplaces = {}, claudeMd = null, addendum = '', withLogins = true }) {
  const out = { connectors: structuredClone(connectors), secrets: {}, google: {}, logins: {}, settings: {}, claudeMd: null }
  const report = { missing: [], signIn: [], extra: [] }
  // HTTP servers registered in Claude Code by hand (e.g. a second Stripe login): the same, as a URL connector. (The
  // import from a computer takes every kind of them, computerBundle.)
  for (const [name, s] of Object.entries(claudeJson.mcpServers ?? {})) {
    if (out.connectors[name] || !(s.type === 'http' || s.type === 'sse') || !s.url || s.headers || s.headersHelper) continue
    out.connectors[name] = { source: 'url', type: s.type, url: s.url, login: 'login' }
    report.extra.push(name)
  }
  for (const c of Object.values(out.connectors)) {
    for (const n of secretsOf(c)) {
      if (n in out.secrets) continue
      const v = secret(n)
      if (v == null || v === '') report.missing.push(n)
      else out.secrets[n] = v
    }
  }
  // On the server each person's Google logins sit in their own folder.
  for (const c of Object.values(out.connectors))
    for (const [k, v] of Object.entries(c.env ?? {})) if (typeof v === 'string') c.env[k] = v.replace('${HOME}/.config/taskdesk/', '${TASKDESK_KIT_HOME}/')
  const googleOnes = Object.entries(out.connectors).filter(([, c]) => c.recipe === 'google')
  if (googleOnes.length) {
    for (const [f, content] of Object.entries(google)) if (f.endsWith('.json') && f !== 'oauth_states.json') out.google[f] = content
    for (const [name, c] of googleOnes) if (c.email && !out.google[`${c.email}.json`]) report.signIn.push(name)
  }
  // Claude Code keys its logins "name|hash"; the gateway keeps one per connector: the one for its URL, the newest.
  const norm = u => (u ?? '').replace(/\/+$/, '')
  for (const [name, c] of Object.entries(out.connectors)) {
    if (!isOAuth(c)) continue
    const mine = withLogins ? Object.entries(logins).filter(([k, v]) => k.split('|')[0] === name && v?.accessToken && (!v.serverUrl || norm(v.serverUrl) === norm(c.url))) : []
    mine.sort(([, a], [, b]) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))
    if (mine.length) out.logins[name] = { serverUrl: c.url, ...mine[0][1] }
    else report.signIn.push(name)
  }
  for (const k of SETTINGS_KEYS) if (settings[k] !== undefined) out.settings[k] = settings[k]
  out.settings.autoMemoryDirectory = SERVER_MEMORY
  // Marketplaces added with `claude plugin marketplace add` live outside settings; the plugins need them too.
  out.marketplaces = { ...Object.fromEntries(Object.entries(marketplaces).map(([k, v]) => [k, { source: v.source }])), ...(settings.extraKnownMarketplaces ?? {}) }
  if (claudeMd != null) out.claudeMd = `${serverImports(claudeMd).replace(/\s*$/, '')}\n\n${addendum}`.replace(/\s*$/, '\n')
  report.signIn.sort()
  return { bundle: out, report }
}

/**
 * The server side: writes what collect() made, hands the logins to the gateway, registers the connectors (through
 * the gateway when b.gateway is set). Logins and Google files the server has already are kept (the server refreshes
 * them; the Mac's copies are older; also sealed ones, "Asks you"), unless b.force. Returns lines to print.
 */
export function importBundle(b, { claude = 'claude', plugins = true } = {}) {
  const lines = []
  const ok = (what, name) => lines.push(`  ✓ ${what} ${name}`)
  const bad = (what, name, why) => lines.push(`  ✗ ${what} ${name}: ${why}`)
  // One Linux user per person: this user is that person, its agents (Dreamshift's sessions: CLAUDE.md, settings,
  // connectors in ~/.claude.json) are theirs, gateway.json says so. Their connectors go through the gateway too.
  const forAgents = b.agents !== false
  if (!validPerson(b.person) || !validPort(b.port)) throw new Error('An import needs person and port.')
  writeJson(GATEWAY_FILE, { person: b.person, port: b.port })
  ok('gateway.json:', `${b.person}, port ${b.port}`)
  const stored = setSecrets(b.secrets ?? {})
  lines.push(`  ✓ ${stored.length} key(s) in the file store${stored.length ? `: ${stored.sort().join(', ')}` : ''}`)

  // A connector's level (Asks you, Never for agents) is set on the server, in Dreamshift › Connectors: an import keeps it.
  const here = loadConnectors()
  const connectors = { ...here, ...(b.connectors ?? {}) }
  for (const [n, c] of Object.entries(b.connectors ?? {})) if (here[n]?.level && c && typeof c === 'object' && !c.level) connectors[n] = { ...c, level: here[n].level }
  // So is the seal of an "Asks you" connector's sign-in (lib/credseal.mjs): only this server knows what it sealed.
  // Without the mark and with nothing in the clear, Dreamshift deletes the sealed sign-in as left over. A connector
  // that is now another program or URL does not keep it: the old sign-in does not fit it (defOf).
  const sealed = []
  for (const [n, c] of Object.entries(b.connectors ?? {})) {
    if (!c || typeof c !== 'object') continue
    const { sealed: _theirs, ...def } = connectors[n]
    const keep = here[n]?.sealed && defOf(here[n]) === defOf(def)
    connectors[n] = keep ? { ...def, level: here[n].level, sealed: here[n].sealed } : def
    if (keep) sealed.push(n)
  }
  saveConnectors(connectors)
  ok('connectors.json:', `${Object.keys(b.connectors ?? {}).length} connector(s)`)

  // Nor does it get this computer's older sign-in in the clear (Dreamshift would seal that one over the newer one).
  const sealedFiles = new Set(sealed.flatMap(n => credFiles(connectors[n]).map(f => f.path)))
  const gdir = path.join(CONFIG_DIR, 'google')
  if (Object.keys(b.google ?? {}).length) {
    fs.mkdirSync(gdir, { recursive: true, mode: 0o700 })
    fs.chmodSync(gdir, 0o700)
    for (const [f, content] of Object.entries(b.google)) {
      if (f !== path.basename(f)) throw new Error(`Bad file name: ${f}`)
      const dest = path.join(gdir, f)
      if ((fs.existsSync(dest) || sealedFiles.has(dest)) && !b.force) {
        ok('Google login', `${f.replace(/\.json$/, '')} (kept the server's)`)
        continue
      }
      fs.writeFileSync(`${dest}.tmp`, content, { mode: 0o600 })
      fs.renameSync(`${dest}.tmp`, dest)
      ok('Google login', f.replace(/\.json$/, ''))
    }
  }

  if (forAgents && b.claudeMd != null) {
    fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(HOME, '.claude', 'CLAUDE.md'), b.claudeMd, { mode: 0o644 })
    lines.push('  ✓ ~/.claude/CLAUDE.md')
  }
  const settingsFile = path.join(HOME, '.claude', 'settings.json')
  if (forAgents && Object.keys(b.settings ?? {}).length) {
    writeJson(settingsFile, { ...readJson(settingsFile, {}), ...b.settings }, { mode: 0o644 })
    ok('settings:', Object.keys(b.settings).join(', '))
  }

  const have = loadLogins()
  const fresh = Object.fromEntries(Object.entries(b.logins ?? {}).filter(([n]) => b.force || !(have[n]?.accessToken || sealed.includes(n))))
  if (Object.keys(fresh).length) writeJson(LOGINS, { ...have, ...fresh })
  for (const n of Object.keys(b.logins ?? {})) ok('login', `${n}${fresh[n] ? '' : " (kept the server's)"}`)
  if (!Object.keys(b.logins ?? {}).length) lines.push('  · no connector logins to add')

  if (b.gateway) {
    setServerMode(b.gateway)
    ok('connectors through the gateway', b.gateway)
  }
  // Like `apply`, but one connector that fails does not stop the others.
  for (const name of forAgents ? Object.keys(b.connectors ?? {}) : []) {
    const c = connectors[name]
    const missing = blockers(c)
    if (missing.length) {
      bad('connector', name, `waits for ${missing.join(', ')}`)
      continue
    }
    try {
      ok('connector', `${name}${register(name, c) ? '' : ' (already registered)'}`)
    } catch (e) {
      bad('connector', name, e.message.split('\n')[0])
    }
  }

  if (plugins && forAgents) {
    for (const [mk, m] of Object.entries(b.marketplaces ?? b.settings?.extraKnownMarketplaces ?? {})) {
      const src = m?.source?.repo ?? m?.source?.url ?? m?.source?.path
      if (!src) continue
      const r = tryRun(claude, ['plugin', 'marketplace', 'add', src])
      r.ok || /already/i.test(r.out + r.err) ? ok('plugin marketplace', mk) : bad('plugin marketplace', mk, (r.err || r.out).trim().split('\n').pop())
    }
    for (const [id, on] of Object.entries(b.settings?.enabledPlugins ?? {})) {
      if (!on) continue
      const r = tryRun(claude, ['plugin', 'install', id, '--scope', 'user'])
      r.ok || /already/i.test(r.out + r.err) ? ok('plugin', id) : bad('plugin', id, (r.err || r.out).trim().split('\n').pop())
    }
  }
  // A plugin may bring its own copy of a connector the gateway already has (lib/plugins.mjs): off by name.
  if (forAgents) for (const l of applyPluginServersQuietly()) lines.push(`  ${l.startsWith('!') ? '✗' : '✓'} ${l.slice(2)}`)
  return lines
}

const sq = s => `'${String(s).replace(/'/g, `'\\''`)}'`

/** A command for ssh: runs `cmd` with bash as that user, in its home, with ~/.local/bin first on the PATH. */
export const asUser = (user, cmd) => `sudo -u ${sq(user)} -H env PATH="$(getent passwd ${sq(user)} | cut -d: -f6)/.local/bin:/usr/local/bin:/usr/bin:/bin" bash -c ${sq(`set -euo pipefail; cd ~; ${cmd}`)}`

/** What runs on the server (as the user), each with its stdin: skills and memory (tar). */
export const REMOTE = {
  // The kit of the server's Dreamshift (/opt/taskdesk/kit, updated with every Dreamshift deploy), `dreamshift` on the PATH.
  // dreamshift, and its old name taskdesk until CLI_COMPAT_UNTIL (cliname.mjs; the kit's start removes it after that).
  // A server from before the rename has only bin/taskdesk: it still gets that one.
  kit: 'K=/opt/taskdesk/kit; [ -x "$K/bin/taskdesk" ] || [ -x "$K/bin/dreamshift" ] || { echo "  ✗ no Dreamshift in $K: install Dreamshift on the server first (scripts/install-server.sh)"; exit 1; }; mkdir -p ~/.local/bin; [ ! -x "$K/bin/dreamshift" ] || ln -sfn "$K/bin/dreamshift" ~/.local/bin/dreamshift; ln -sfn "$K/bin/taskdesk" ~/.local/bin/taskdesk; echo "  ✓ dreamshift = the server\'s Dreamshift ($K, updated with every Dreamshift deploy; taskdesk still works)"',
  uv: 'if command -v uvx >/dev/null; then echo "  ✓ uv $(uv --version | cut -d" " -f2)"; else curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh >/dev/null 2>&1 && echo "  ✓ uv installed in ~/.local/bin"; fi',
  // Into the user's own ~/.config/taskdesk (700): the kit's normal layout there (docs/server.md › Several people).
  import: 'umask 077; mkdir -p ~/.config/taskdesk; chmod 700 ~/.config/taskdesk; K=/opt/taskdesk/kit/bin; node "$K/$([ -x "$K/dreamshift" ] && echo dreamshift || echo taskdesk)" _import',
  // The port this user's gateway has (gateway.json, no secret in it) and the ports in use: one JSON line.
  ports: 'g=$(cat ~/.config/taskdesk/gateway.json 2>/dev/null || echo null); u=$(ss -ltnH 2>/dev/null | awk \'{n=split($4,a,":"); print a[n]}\' | sort -un | paste -sd, -); echo "{\\"gateway\\":$g,\\"used\\":[$u]}"',
  // Skills of the kit itself (links into the kit on the Mac): links into the server's kit, so they update with it.
  // stdin: one "name<TAB>path in the kit" per line.
  skillLinks: 'd=~/.claude/skills; mkdir -p "$d"; while IFS="\t" read -r n rel; do [ -n "$n" ] || continue; case "$n/$rel" in *..*|*//*|*" "*|/*|*/*/*/*/*/*/*/*) echo "  ✗ skill $n: bad path"; continue;; esac; [ -e /opt/taskdesk/kit/"$rel" ] || { echo "  ✗ skill $n: not in the server\'s kit ($rel)"; continue; }; rm -rf "$d/$n" && ln -sfn /opt/taskdesk/kit/"$rel" "$d/$n" && echo "  ✓ skill $n → /opt/taskdesk/kit/$rel" || echo "  ✗ skill $n: could not link"; done',
  skills: 'd=~/.claude/skills; t=$(mktemp -d); tar -xf - -C "$t" --warning=no-unknown-keyword; mkdir -p "$d"; for s in "$t"/*; do n=$(basename "$s"); rm -rf "$d/$n"; mv "$s" "$d/$n"; done; rm -rf "$t"; echo "  ✓ skills: $(ls "$d" | tr "\\n" " ")"',
}

/**
 * Reads what export-to sends, on this Mac. Secret values stay in memory and go only into ssh's stdin.
 * names: a dry run reads no value at all (key names, Google file names; connector logins are not looked at).
 */
export function gatherLocal({ withLogins = true, names: namesOnly = false } = {}) {
  const gdir = path.join(CONFIG_DIR, 'google')
  const google = {}
  try {
    for (const f of fs.readdirSync(gdir)) if (f.endsWith('.json')) google[f] = namesOnly ? '' : fs.readFileSync(path.join(gdir, f), 'utf8')
  } catch {}
  const connectors = loadConnectors()
  const claudeJson = readJson(path.join(HOME, '.claude.json'), {})
  const names = [...new Set([...Object.keys(connectors), ...Object.keys(claudeJson.mcpServers ?? {})])]
  let claudeMd = null
  try {
    claudeMd = fs.readFileSync(path.join(HOME, '.claude', 'CLAUDE.md'), 'utf8')
  } catch {}
  return {
    connectors,
    claudeJson,
    secret: namesOnly ? n => (secretExists(n) ? '(set)' : null) : getSecret,
    google,
    logins: withLogins && !namesOnly ? loginsOf(names) : {},
    settings: readJson(path.join(HOME, '.claude', 'settings.json'), {}),
    marketplaces: readJson(path.join(HOME, '.claude', 'plugins', 'known_marketplaces.json'), {}),
    claudeMd,
    withLogins,
  }
}

/** This Mac's memory: its Dreamshift memory (lib/memstore.mjs), with Claude Code's own memory folders imported first. */
export function localMemory(_settings, _cwd = process.cwd()) {
  const store = new Store(storeDir(HOME))
  importClaude({ home: HOME, store })
  return store.dir
}

/** The port of a person's own gateway: --port, else the one it has, else the first free from 7391 (pure). */
export function pickPort({ asked, current, used = [] }) {
  if (asked !== undefined) {
    if (!validPort(asked)) throw new Error(`--port: not a port (1024-65535): ${asked}`)
    if (asked !== current && used.includes(asked)) throw new Error(`--port ${asked} is in use on the server.`)
    return asked
  }
  if (validPort(current)) return current
  let p = DEFAULT_PORT
  while (used.includes(p)) p++
  return p
}

/**
 * The gateway's address: the desktop app's proxy, <proxy>/gateway (server/gatewayroute.ts forwards to the person's own
 * gateway), for the server's name on the Dreamshift network while the app runs; a full http(s) address as it is. The
 * Dreamshift network is the one way to a server, so there is no other.
 */
export function gatewayUrl(host, { live = readLive() } = {}) {
  if (/^https?:\/\//.test(host)) return host.replace(/\/$/, '')
  if (onMesh(host, live)) return meshGatewayBase(live)
  throw new Error(`${host} is not the server's name on the Dreamshift network, or the desktop app is not running. Open the desktop app and use the server's name it shows (Settings › Environments).`)
}

/** This Mac's person on the server: --person, else the login name. */
export function defaultPerson() {
  const p = os.userInfo().username.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  if (!validPerson(p)) throw new Error('Give the person with --person <name> (a-z, 0-9, -).')
  return p
}

/** HTTP connectors registered in Claude Code by hand (not in connectors.json): taken into the kit, so they can switch too. */
function adoptExtras() {
  const connectors = loadConnectors()
  const { bundle, report } = collect({ connectors, claudeJson: readJson(path.join(HOME, '.claude.json'), {}), secret: () => null, withLogins: false })
  if (report.extra.length) saveConnectors({ ...connectors, ...Object.fromEntries(report.extra.map(n => [n, bundle.connectors[n]])) })
  return report.extra
}

/**
 * `taskdesk use-server <host|url>`: this Mac reaches every connector through the server's gateway. The local
 * definitions are replaced (re-registered as http to the gateway, key from `taskdesk headers`); nothing local is
 * deleted: the old logins stay unused in the Keychain and are listed, so they can be removed by hand later.
 */
export async function useServer(target, { person = defaultPerson(), say = console.log, f = fetch } = {}) {
  // The desktop app's proxy forwards to the person's own gateway, so its port (--port) does not matter here.
  const base = gatewayUrl(target)
  const url = /\/u\/[^/]+$/.test(base) ? base : `${base}/u/${person}`
  const token = getSecret(GATEWAY_TOKEN)
  if (!token) throw new Error(`No ${GATEWAY_TOKEN} on this Mac: run taskdesk export-to <host> first.`)
  let names
  const live = readLive()
  // The key goes to the app's proxy address only while the app that owns it runs.
  if (!mayCall(url, live)) throw new Error(`The gateway at ${url} is the desktop app's Dreamshift network: open the desktop app and try again.`)
  try {
    const r = await f(`${url}/connectors`, { headers: { authorization: `Bearer ${token}`, ...proxyHeaders(url, live) }, signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    names = (await r.json()).connectors
  } catch (e) {
    throw new Error(`The gateway at ${url} does not answer (${e.message}). Is the desktop app running (it connects this computer to the server over the Dreamshift network), and did export-to run?`)
  }
  const extra = adoptExtras()
  if (extra.length) say(`  taken into the kit: ${extra.join(', ')}`)
  setServerMode(url)
  const connectors = loadConnectors()
  for (const [name, c] of Object.entries(connectors)) {
    if (thisMachine(c)) {
      register(name, c, { keepLogins: true })
      say(`  · ${name}: stays on this Mac (it drives this machine)`)
      continue
    }
    if (!names.includes(name)) {
      say(`  ✗ ${name}: not on the server (run export-to again); it switches with the next apply`)
      continue
    }
    try {
      register(name, c, { keepLogins: true })
      say(`  ✓ ${name} → ${url}/mcp/${name}`)
    } catch (e) {
      say(`  ✗ ${name}: ${e.message.split('\n')[0]}`)
    }
  }
  const keys = [...new Set(Object.values(connectors).flatMap(secretsOf))].filter(n => n !== GATEWAY_TOKEN && hasSecret(n)).sort()
  const logins = [...new Set(Object.keys(loginsOf(Object.keys(connectors))).map(k => k.split('|')[0]))].sort()
  say(`\nThis Mac now uses the connectors on the server (${url}). Restart open Claude sessions and the desktop app, so they connect there too.`)
  say('Unused on this Mac from now on (kept; delete by hand once the server works, or keep them for taskdesk use-local):')
  if (keys.length) say(`  keys in the Keychain (service "taskdesk"): ${keys.join(', ')}  →  taskdesk secret rm NAME`)
  if (fs.existsSync(path.join(CONFIG_DIR, 'google'))) say(`  Google logins: ${path.join(CONFIG_DIR, 'google').replace(HOME, '~')}`)
  if (logins.length) say(`  connector logins in Claude Code's Keychain item: ${logins.join(', ')}`)
}

/** `taskdesk use-local`: back to connectors on this Mac (its own keys and logins; a login the server renewed since may ask again). */
export function useLocal({ say = console.log } = {}) {
  if (!serverMode()) return say('This Mac already runs its connectors itself.')
  setServerMode(null)
  for (const [name, c] of Object.entries(loadConnectors())) {
    const missing = blockers(c)
    if (missing.length) {
      say(`  ✗ ${name}: waits for ${missing.join(', ')}`)
      continue
    }
    try {
      register(name, c, { keepLogins: true })
      say(`  ✓ ${name} (on this Mac)`)
    } catch (e) {
      say(`  ✗ ${name}: ${e.message.split('\n')[0]}`)
    }
  }
  say('Restart open Claude sessions and the desktop app. A connector whose login the server renewed may ask for a login again (/mcp).')
}

/** One Linux user per person: the user td-<person> belongs to that person. Without --user: td-<--person or login name>. */
export function layoutFor(user, person) {
  if (!user) {
    const p = person ?? defaultPerson()
    if (!validPerson(p)) throw new Error('--person: a-z, 0-9 and -, up to 40 characters.')
    return { user: `td-${p}`, person: p }
  }
  const own = user.match(/^td-([a-z0-9][a-z0-9-]{0,39})$/)?.[1]
  if (!own) throw new Error(`--user ${user}: each person has their own Linux user td-<person> on the server.`)
  if (person && person !== own) throw new Error(`The user ${user} belongs to ${own}, not ${person}.`)
  return { user, person: own }
}

/** `taskdesk export-to <host> [--user td-<person>] [--port n] [--use-server] [--no-logins] [--force] [--restart] [--dry-run]` */
export async function exportTo(host, { user: askedUser, person: asked, port: askedPort, withLogins = true, restart = null, dryRun = false, memory, switchMac = false, force = false, agents = true } = {}) {
  const { user, person } = layoutFor(askedUser, asked)
  const say = s => console.log(s)
  // On the Dreamshift network: through the desktop app's SSH forward (meshlive.mjs); else the host as it is.
  const dest = sshDest(host, readLive())
  const ssh = (cmd, input, stdio = ['pipe', 'inherit', 'inherit']) => spawnSync('ssh', ['-o', 'ConnectTimeout=15', ...dest, cmd], { input, stdio, maxBuffer: 1 << 28 })
  const as = cmd => asUser(user, cmd)
  const local = gatherLocal({ withLogins, names: dryRun })
  // The server part of CLAUDE.md is an import of the server's own kit, so a kit update reaches it without an export.
  const addendum = SERVER_ADDENDUM
  const { bundle, report } = collect({ ...local, addendum })
  const memDir = memory ?? (dryRun ? storeDir(HOME) : localMemory(local.settings))
  const skillsDir = path.join(HOME, '.claude', 'skills')
  const allSkills = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).filter(s => !s.startsWith('.') && !SKIP_SKILLS.includes(s)) : []
  const kitSkills = Object.fromEntries(allSkills.map(s => [s, kitPath(path.join(skillsDir, s))]).filter(([, rel]) => rel))
  const skills = allSkills.filter(s => !kitSkills[s])

  say(`taskdesk export-to ${host} (user ${user}, person ${person})`)
  say(`  connectors: ${Object.keys(bundle.connectors).sort().join(', ')}`)
  if (report.extra.length) say(`  also (registered outside the kit): ${report.extra.join(', ')}`)
  say(`  keys: ${Object.keys(bundle.secrets).sort().join(', ') || '(none)'}`)
  if (report.missing.length) say(`  ✗ keys missing on this Mac (connectors that need them stay off): ${report.missing.join(', ')}`)
  say(`  Google logins: ${Object.keys(bundle.google).map(f => f.replace(/\.json$/, '')).join(', ') || '(none)'}`)
  say(`  connector logins: ${dryRun ? '(dry run: not read)' : Object.keys(bundle.logins).sort().join(', ') || '(none)'}`)
  say(`  skills: ${allSkills.join(', ') || '(none)'}${Object.keys(kitSkills).length ? ` (from the kit, linked: ${Object.keys(kitSkills).join(', ')})` : ''}; memory: ${memDir ? memDir.replace(HOME, '~') : '(none)'} ⇄ ${SERVER_MEMORY} (merged, the server's is the main copy)`)
  say(`  gateway: service taskdesk-gateway@${user} on 127.0.0.1 (the Dreamshift network reaches it through Dreamshift), port ${askedPort ?? 'its own (or the first free from 7391)'}, /u/${person}/${switchMac ? '; then this Mac switches to it' : ''}`)
  if (dryRun) return say('Dry run: no key, login or file content read, nothing sent.')

  const r = spawnSync('ssh', ['-o', 'ConnectTimeout=15', ...dest, asUser(user, REMOTE.ports)], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`The user ${user} on ${host} is not there or not reachable with sudo (exit ${r.status}).`)
  const s = JSON.parse(r.stdout)
  const port = pickPort({ asked: askedPort, current: s.gateway?.port, used: s.used })

  // The gateway's key: made here once, kept in this Mac's Keychain and in the server's store.
  if (!hasSecret(GATEWAY_TOKEN)) setSecret(GATEWAY_TOKEN, crypto.randomBytes(32).toString('base64url'))
  bundle.secrets[GATEWAY_TOKEN] = getSecret(GATEWAY_TOKEN)
  bundle.gateway = `http://127.0.0.1:${port}/u/${person}`
  bundle.person = person
  bundle.port = port
  bundle.agents = agents
  bundle.force = force

  const step = (label, r) => {
    if (r.status !== 0) throw new Error(`${label} failed (exit ${r.status ?? r.signal ?? r.error?.message})`)
  }
  say('\n1. kit')
  step('kit', ssh(as(REMOTE.kit), ''))
  if (Object.values(bundle.connectors).some(c => c.requires?.includes('uvx'))) step('uv', ssh(as(REMOTE.uv)))

  say('\n2. keys, connectors, logins, CLAUDE.md, settings')
  step('import', ssh(as(REMOTE.import), JSON.stringify(bundle)))

  say('\n3. skills and memory')
  if (Object.keys(kitSkills).length) {
    const list = Object.entries(kitSkills).map(([n, rel]) => `${n}\t${rel}\n`).join('')
    step('skill links', ssh(as(REMOTE.skillLinks), list))
  }
  if (skills.length) {
    const tar = spawnSync('tar', ['-C', skillsDir, '-chf', '-', '--no-xattrs', ...skills], { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 1 << 28 })
    step('tar skills', tar)
    step('skills', ssh(as(REMOTE.skills), tar.stdout))
  }
  // The server's memory is the main copy: never copied over, merged both ways (lib/memsync.mjs), and from now on
  // the Mac's sync job keeps the two the same.
  if (memDir && fs.existsSync(memDir)) {
    const lines = syncSides(localSide(memDir), remoteSide(sshRemote(host, user), SERVER_MEMORY), { target: targetOf(host, user, SERVER_MEMORY, memDir) })
    say(lines.length ? lines.map(l => `  ✓ memory: ${l}`).join('\n') : `  ✓ memory: the same on both sides (${SERVER_MEMORY})`)
    saveMemoryConfig({ host, user, remote: SERVER_MEMORY, local: memory ?? null })
    say(`  ✓ memory sync with ${host} (${user}) every 10 minutes from the sync job (taskdesk memory)`)
  }

  say('\n4. connector gateway')
  step('gateway', ssh(gatewayInstall(user, { port }), ''))

  if (restart) {
    say(`\n   restart ${restart}`)
    step('restart', ssh(`if systemctl cat ${sq(restart)} >/dev/null 2>&1; then sudo systemctl restart ${sq(restart)} && echo "  ✓ restarted"; else echo "  · no service ${restart}"; fi`))
  }
  if (switchMac) {
    say('\n5. this Mac → the gateway')
    await useServer(host, { person })
  } else say(`\nThis Mac still runs its connectors itself. Switch it with: taskdesk use-server ${host} --person ${person}`)
  if (report.signIn.length) {
    say(`\nSign in once on the server (no login on this Mac to copy): ${report.signIn.join(', ')}`)
    say(`  In a Dreamshift terminal (or ssh ${host}, then sudo -u ${user} -i): taskdesk gateway login <name>`)
  }
  return report
}

/**
 * Root part of export-to: Dreamshift's template unit taskdesk-gateway@.service (scripts/install-server.sh), instance =
 * the user (its home must be /home/<user>; the port comes from the user's gateway.json), enabled and (re)started,
 * then where it listens.
 */
export function gatewayInstall(user, { port = DEFAULT_PORT } = {}) {
  const u = `taskdesk-gateway@${user}`
  return (
    `set -e; [ -f /etc/systemd/system/taskdesk-gateway@.service ] || { echo "  ✗ taskdesk-gateway@.service is not installed: install Dreamshift on the server first (scripts/install-server.sh)"; exit 1; }; ` +
    `[ "$(getent passwd ${sq(user)} | cut -d: -f6)" = /home/${user} ] || { echo "  ✗ the home of ${user} is not /home/${user}"; exit 1; }; ` +
    `sudo systemctl enable ${sq(u)} >/dev/null 2>&1; sudo systemctl restart ${sq(u)}; ` +
    `for i in $(seq 20); do curl -m 5 -fsS -o /dev/null http://127.0.0.1:${port}/health 2>/dev/null && break; sleep 0.5; done; ` +
    `curl -m 5 -fsS -o /dev/null http://127.0.0.1:${port}/health && echo "  ✓ ${u} running" || { echo "  ✗ ${u} does not answer: journalctl -u ${u}"; exit 1; }; ` +
    `echo "  ✓ listens on: $(ss -ltnH "sport = :${port}" | awk '{print $4}' | tr '\\n' ' ')"`
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Import from the computer (Dreamshift's "Import from your computer", server/computerimport.ts): the same setup as
// export-to, but pulled by the server over the computer channel instead of pushed over SSH. Two halves:
//   computerBundle()     on the computer (`taskdesk _export-bundle --json`): what is there; `names` reads no value.
//   importFromComputer() on the server, as the person (`taskdesk _import-from-computer --json`): merges it in.
// What it never carries: Claude Code's own login, connector OAuth logins and Google login files. Their refresh tokens
// belong to one machine (two machines that refresh one login log each other out), so those connectors are signed in
// again on the server (listed as `signIn`). API keys are plain values and travel as with export-to.

/** The parts of a computer import that the kit handles. */
export const COMPUTER_PARTS = ['connectors', 'memory', 'claudeMd']
const CONNECTOR_NAME = /^[a-z0-9][a-z0-9._-]{0,79}$/i

/** On the computer: what it has for the server. names: only names and counts (the scan), no value read. */
export function computerBundle({ names = false, parts = COMPUTER_PARTS, home = HOME } = {}) {
  const out = { v: 1 }
  if (parts.includes('connectors')) {
    const local = gatherLocal({ withLogins: false, names })
    // Connectors that drive this computer itself (Cua Driver, its Chrome) stay here; Google login files never go.
    const connectors = Object.fromEntries(Object.entries(local.connectors).filter(([, c]) => !thisMachine(c)))
    const { bundle, report } = collect({ ...local, claudeJson: {}, connectors, google: {}, withLogins: false, claudeMd: null })
    delete bundle.secrets[GATEWAY_TOKEN]
    // Claude Code's own servers (user-wide and each project's) and Claude's desktop app's, those the kit does not have:
    // the same rule as from a Windows PC (kit/lib/wincomputer.mjs), keys into the key store under the connector's name.
    // Their values are read here also for the scan, which shows only names.
    const servers = Object.fromEntries(claudeServers(claudeConfigs(home), local.connectors).map(([n, s]) => [n, s]))
    const kitKeys = Object.values(local.connectors).flatMap(c => secretsOf(c))
    const conv = connectorsFromClaude(servers, { values: true, takenKeys: [...kitKeys, GATEWAY_TOKEN] })
    const all = { ...bundle.connectors, ...conv.connectors }
    const secrets = { ...bundle.secrets, ...conv.secrets }
    const missing = [...new Set([...report.missing, ...conv.missing])].sort()
    const signIn = [...new Set([...report.signIn, ...conv.signIn])].sort()
    out.connectors = names
      ? { names: Object.keys(all).sort(), keys: [...new Set([...Object.keys(bundle.secrets), ...conv.keys])].sort(), missing, signIn, stay: [...Object.keys(local.connectors).filter(n => !connectors[n]), ...conv.stay].sort(), run: runOf(all), url: urlsOf(all) }
      : { connectors: all, secrets, signIn, missing }
  }
  if (parts.includes('memory')) {
    const dir = storeDir(home)
    // What Claude Code on this computer wrote into its own folders comes in first, as with export-to.
    if (!names) {
      try {
        importClaude({ home, store: new Store(dir) })
      } catch {}
    }
    const list = listMemory(dir)
    out.memory = names ? { notes: Object.keys(list.files).filter(n => n !== 'MEMORY.md').length } : { list, files: readMemory(dir, Object.keys(list.files)) }
  }
  if (parts.includes('claudeMd')) {
    let text = null
    try {
      text = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8')
    } catch {}
    out.claudeMd = text == null ? null : names ? { bytes: Buffer.byteLength(text) } : { text }
  }
  return out
}

/** Each URL connector's URL (keys as placeholders): the import takes it only at the URL the scan showed. */
export const urlsOf = cs => Object.fromEntries(Object.entries(cs).flatMap(([n, c]) => (c && typeof c.url === 'string' ? [[n, c.url]] : [])))

/** Claude's own MCP setup on this computer: Claude's desktop app first, then Claude Code (its name wins), with Claude
 *  Code's projects. The desktop app's file: macOS Application Support, Linux the XDG config folder. */
export function claudeConfigs(home = HOME, platform = process.platform, env = process.env) {
  const readJson = (f, fb) => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'))
    } catch {
      return fb
    }
  }
  const dir = env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : null
  const cc = (dir && readJson(path.join(dir, '.claude.json'), null)) || readJson(path.join(home, '.claude.json'), {})
  const desktopDir = platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude') : path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, '.config'), 'Claude')
  const desktop = readJson(path.join(desktopDir, 'claude_desktop_config.json'), {})
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
  return { mcpServers: { ...obj(desktop?.mcpServers), ...obj(cc?.mcpServers) }, projects: obj(cc?.projects) }
}

/** What each local (stdio) connector starts: command and arguments, so the person sees what would run on the server. */
const runOf = cs => Object.fromEntries(Object.entries(cs).filter(([, c]) => c && (c.type === 'stdio' || c.command)).map(([n, c]) => [n, [String(c.command ?? ''), ...(Array.isArray(c.args) ? c.args.map(String) : [])]]))

/** Limits the server checks again (the computer's own checks do not count): CLAUDE.md and memory sizes. */
export const IMPORT_LIMITS = { claudeMd: 190_000, note: 64 * 1024, notes: 1000, memory: 4 * 1024 * 1024 }

const blocksOf = t => t.replace(/\r\n/g, '\n').split(/\n[ \t]*\n+/).map(b => b.replace(/\s+$/, '')).filter(b => b.trim())
const normBlock = b => b.replace(/\s+/g, ' ').trim()

/**
 * The person's CLAUDE.md on the server after an import (pure). Never replaces what is there: an empty or missing file
 * gets the computer's rules (the kit's profile imports pointed at the server's kit) plus the server addendum; a file
 * with rules keeps them and gets only the computer's paragraphs it does not have yet, under one marked heading, each
 * with the heading of its section (also one the server has already: else it would read as part of the section before).
 * → { text, added: paragraphs added, changed }
 */
export function mergeClaudeMd(server, computer, { from = 'your computer', date = '', addendum = SERVER_ADDENDUM } = {}) {
  const incoming = blocksOf(serverImports(computer ?? ''))
  const have = (server ?? '').trim()
  if (!incoming.length) return { text: server ?? '', added: 0, changed: false }
  if (!have) return { text: `${incoming.join('\n\n')}\n\n${addendum}`.replace(/\s*$/, '\n'), added: incoming.length, changed: true }
  const known = new Set(blocksOf(have).map(normBlock))
  const fresh = []
  let added = 0
  let section = null // the heading above, when the server has it and it is not in `fresh` yet
  let code = false // a "# comment" in a code block is no heading
  for (const b of incoming) {
    const isNew = !known.has(normBlock(b))
    if (!code && /^#{1,6}\s/.test(b)) section = isNew ? null : b.split('\n')[0]
    else if (isNew && section) {
      fresh.push(section)
      section = null
    }
    if (isNew) {
      fresh.push(b)
      added++
    }
    if ((b.match(/^\s*(```|~~~)/gm) ?? []).length % 2) code = !code
  }
  if (!added) return { text: server, added: 0, changed: false }
  const head = `## From ${from}${date ? ` (imported ${date})` : ''}`
  return { text: `${have}\n\n${head}\n\n${fresh.join('\n\n')}\n`, added, changed: true }
}

/**
 * Memory from the computer into this store (the server's, the main copy). One direction only: per note the newer one
 * wins (the server's stays when it is newer), notes forgotten here stay forgotten, MEMORY.md is merged; a note it
 * replaces goes to ~/.claude/backups/memory-import/<time>/ first. → { added, updated, kept }
 */
export function mergeMemoryIn(dir, incoming, now = new Date()) {
  const files = incoming?.files ?? {}
  const theirs = incoming?.list?.files ?? {}
  for (const n of Object.keys(theirs)) if (!MEMORY_NAME.test(n)) throw new Error(`Not a memory file name: ${n}`)
  const sizes = Object.entries(files).map(([n, f]) => [n, typeof f?.content === 'string' ? Buffer.byteLength(f.content, 'base64') : 0])
  if (sizes.length > IMPORT_LIMITS.notes) throw new Error(`More than ${IMPORT_LIMITS.notes} memory files`)
  const big = sizes.find(([, b]) => b > IMPORT_LIMITS.note)
  if (big) throw new Error(`${big[0]} is larger than ${IMPORT_LIMITS.note / 1024} KB`)
  if (sizes.reduce((a, [, b]) => a + b, 0) > IMPORT_LIMITS.memory) throw new Error(`The memory is larger than ${IMPORT_LIMITS.memory / 1024 / 1024} MB`)
  fs.mkdirSync(dir, { recursive: true })
  const mine = listMemory(dir)
  const plan = planSync(theirs, mine.files, {}, incoming?.list?.tombstones ?? {}, mine.tombstones ?? {})
  const backup = path.join(HOME, '.claude', 'backups', 'memory-import', stampOf(now))
  const push = plan.push.filter(n => files[n])
  const r = push.length ? writeMemory(dir, { files: push.map(n => ({ name: n, content: files[n].content, mtimeMs: files[n].mtimeMs, expect: mine.files[n]?.sha ?? null })), backup }) : {}
  const written = push.filter(n => r[n] === 'ok')
  const idx = files[INDEX]
  if (plan.index && idx) {
    const here = readMemory(dir, [INDEX])[INDEX]
    const text = mergeIndex(Buffer.from(here?.content ?? '', 'base64').toString('utf8'), Buffer.from(idx.content, 'base64').toString('utf8'), !!here && idx.mtimeMs > here.mtimeMs)
    writeMemory(dir, { files: [{ name: INDEX, content: Buffer.from(text).toString('base64'), mtimeMs: now.getTime(), expect: here?.sha ?? null }], backup })
  }
  // Notes only: the index (MEMORY.md) is not a note, as in the scan's count.
  const notes = written.filter(n => n !== INDEX)
  return { added: notes.filter(n => !mine.files[n]).length, updated: notes.filter(n => mine.files[n]).length, kept: plan.pull.filter(n => theirs[n] && n !== INDEX).length }
}

const stampOf = d => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
const part = (state, detail) => ({ state, detail })
const names = (a, n = 6) => (a.length > n ? `${a.slice(0, n).join(', ')} and ${a.length - n} more` : a.join(', '))
const count = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`

/** The connectors part on the server: new connectors and keys only; what the server has already stays as it is. */
function importConnectorsPart(b) {
  const have = loadConnectors()
  // `requires` names programs the kit looks up with a shell: only plain names, else the connector is refused.
  const okRequires = c => c.requires === undefined || (Array.isArray(c.requires) && c.requires.length <= 10 && c.requires.every(r => typeof r === 'string' && PROGRAM_NAME.test(r)))
  const offered = Object.entries(b.connectors ?? {})
    .filter(([n, c]) => CONNECTOR_NAME.test(n) && c && typeof c === 'object' && !thisMachine(c))
    .sort(([a], [b]) => a.localeCompare(b))
  const refused = offered.filter(([, c]) => !okRequires(c)).map(([n]) => n)
  const incoming = offered.filter(([n]) => !refused.includes(n))
  if (!incoming.length) return refused.length ? part('failed', `refused ${names(refused)}: not a plain program name in "requires"`) : part('skipped', 'No connectors on the computer')
  const added = incoming.filter(([n]) => !have[n]).map(([n]) => n)
  const keptConn = incoming.filter(([n]) => have[n]).map(([n]) => n)
  const values = Object.fromEntries(Object.entries(b.secrets ?? {}).filter(([n, v]) => n !== GATEWAY_TOKEN && /^[A-Za-z0-9_]+$/.test(n) && typeof v === 'string' && v))
  const newKeys = Object.keys(values).filter(n => !hasSecret(n))
  const keptKeys = Object.keys(values).length - newKeys.length
  setSecrets(Object.fromEntries(newKeys.map(n => [n, values[n]])))
  if (added.length) saveConnectors({ ...have, ...Object.fromEntries(incoming.filter(([n]) => added.includes(n))) })
  const all = loadConnectors()
  const waits = []
  const failed = []
  for (const n of added) {
    if (blockers(all[n]).length) {
      waits.push(n)
      continue
    }
    try {
      register(n, all[n])
    } catch (e) {
      failed.push(`${n} (${e.message.split('\n')[0].slice(0, 120)})`)
    }
  }
  const signIn = (b.signIn ?? []).filter(n => typeof n === 'string' && added.includes(n))
  const bits = [
    added.length ? `added ${names(added)}` : '',
    keptConn.length ? `kept the server's ${names(keptConn)}` : '',
    newKeys.length ? count(newKeys.length, 'key') : '',
    keptKeys ? `${count(keptKeys, 'key')} already here` : '',
    waits.length ? `waits for a key: ${names(waits)}` : '',
    signIn.length ? `sign in here: ${names(signIn)}` : '',
    failed.length ? `could not add ${names(failed)}` : '',
    refused.length ? `refused ${names(refused)} (not a plain program name in "requires")` : '',
  ].filter(Boolean)
  const state = failed.length && failed.length === added.length ? 'failed' : added.length || newKeys.length ? 'done' : 'skipped'
  return { ...part(state, bits.join('; ')), signIn }
}

/** git's user.name and user.email on the server, only where they are not set yet. */
function importGitPart(g, { git = 'git' } = {}) {
  const set = []
  const kept = []
  for (const [k, raw] of [['user.name', g?.name], ['user.email', g?.email]]) {
    const v = typeof raw === 'string' ? raw.trim() : ''
    if (!v || v.length > 200 || /[\0\n\r]/.test(v)) continue
    const now = spawnSync(git, ['config', '--global', '--get', k], { encoding: 'utf8' })
    const cur = now.status === 0 ? now.stdout.trim() : ''
    if (cur) {
      kept.push(cur === v ? `${k} already ${cur}` : `kept the server's ${k} ${cur}`)
      continue
    }
    const r = spawnSync(git, ['config', '--global', k, v], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git config ${k}: ${(r.stderr || '').trim().split('\n').pop()}`)
    set.push(`${k} ${v}`)
  }
  if (!set.length && !kept.length) return part('skipped', 'No git name or email on the computer')
  return part(set.length ? 'done' : 'skipped', [...set.map(x => `set ${x}`), ...kept].join('; '))
}

/**
 * On the server, as the person (`taskdesk _import-from-computer --json`, the bundle on stdin): each part the person
 * ticked on its own (one that fails does not stop the others). Returns names and counts only, never a value.
 * b: { from, connectors?: computerBundle().connectors, memory? (or { claudeFiles } from a Windows PC), claudeMd?: { text }, git?: { name, email } }
 */
export function importFromComputer(b, { git = 'git', home = HOME, now = new Date() } = {}) {
  const parts = {}
  const run = (id, fn) => {
    try {
      parts[id] = fn()
    } catch (e) {
      parts[id] = part('failed', String(e?.message ?? e).split('\n')[0].slice(0, 300))
    }
  }
  if (b.connectors) run('connectors', () => importConnectorsPart(b.connectors))
  if (b.memory)
    run('memory', () => {
      // A Windows PC sends Claude Code's own memory files (no kit there): the same import as on a Mac, here.
      const incoming = Array.isArray(b.memory?.claudeFiles) ? memoryFromClaudeFiles(b.memory.claudeFiles) : b.memory
      const r = mergeMemoryIn(storeDir(home), incoming, now)
      const bits = [r.added ? `${count(r.added, 'new note')}` : '', r.updated ? `${r.updated} updated` : '', r.kept ? `${r.kept} kept (newer here)` : ''].filter(Boolean)
      return part(r.added || r.updated ? 'done' : 'skipped', bits.join(', ') || 'Already the same here')
    })
  if (b.claudeMd !== undefined)
    run('claudeMd', () => {
      const text = typeof b.claudeMd?.text === 'string' ? b.claudeMd.text : ''
      if (!text.trim()) return part('skipped', 'No CLAUDE.md on the computer')
      if (Buffer.byteLength(text) > IMPORT_LIMITS.claudeMd) return part('failed', `CLAUDE.md is larger than ${IMPORT_LIMITS.claudeMd / 1000} KB`)
      const file = path.join(home, '.claude', 'CLAUDE.md')
      let before = null
      try {
        before = fs.readFileSync(file, 'utf8')
      } catch {}
      const from = typeof b.from === 'string' && b.from.trim() ? b.from.trim().replace(/[\r\n#]/g, ' ').slice(0, 80) : 'your computer'
      const m = mergeClaudeMd(before, text, { from, date: now.toISOString().slice(0, 10) })
      if (!m.changed) return part('skipped', 'Already the same here')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      // Owner only (0600), or the file's own mode when that is stricter still.
      let mode = 0o600
      try {
        mode = fs.statSync(file).mode & 0o600
      } catch {}
      let kept = ''
      if (before?.trim()) {
        kept = `${file}.before-import-${stampOf(now)}`
        fs.writeFileSync(kept, before, { mode })
        fs.chmodSync(kept, mode)
      }
      fs.rmSync(`${file}.tmp`, { force: true })
      fs.writeFileSync(`${file}.tmp`, m.text, { mode, flag: 'wx' })
      fs.chmodSync(`${file}.tmp`, mode)
      fs.renameSync(`${file}.tmp`, file)
      return part('done', kept ? `${count(m.added, 'paragraph')} added under “From ${from}”; the file before is ${kept.replace(home, '~')}` : 'Your rules, plus the server part')
    })
  if (b.git) run('git', () => importGitPart(b.git, { git }))
  return { parts }
}
