// Your connectors: kept in ~/.config/taskdesk/connectors.json and registered in Claude Code at user
// scope. Keys are filled in only when Claude Code connects: HTTP servers get their headers from
// `taskdesk headers <name>` (headersHelper), local servers are started by `taskdesk run <name>`.
// So ~/.claude.json never holds a key, and nothing depends on the claude.ai account.
import { mayCall, proxyHeaders, readLive } from './meshlive.mjs'
import { ownListener } from './loopowner.mjs'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { resolve } from './catalog.mjs'
import { FOREIGN_KEY_PREFIX, allManifests, builtinManifests, connectorFrom, isManifestRef, loadManifestRef, madeFrom, manifestOf, up } from './manifest.mjs'
import { providerOf } from './providers/index.mjs'
import { ms365Paths } from './providers/microsoft.mjs'
import { LOGIN_TEXT, loginMethod } from './probe.mjs'
import { applyPluginServersQuietly } from './plugins.mjs'
import { deleteSecret, getSecret, hasSecret, keychainRead, keychainWrite, promptSecret } from './secrets.mjs'
import { CONNECTOR_NAME, appConnector, isGithubMcp } from './github.mjs'
import { BIN, CACHE_DIR, CONFIG_DIR, HOME, NODE, UPDATING, expandKitPath, fail, fill, has, placeholders, readJson, slug, tryRun, writeJson } from './util.mjs'
import { googleAccount, renameSignin, signinState } from './signin.mjs'
import { defOf } from './credseal.mjs'
import { ms365Pin } from './msclient.mjs'
import { cloudScopes, launcherArgs } from './googleclient.mjs'

// `directory`: connectors added from Anthropic's connector directory before it was dropped as a source (2026-12-19).
const SOURCE_TEXT = { recipe: 'Dreamshift setup', team: 'team', registry: 'MCP Registry', url: 'added by URL', directory: 'connector directory' }

/** How a manifest's connector signs in, in words, when its kind says more than its keys do. */
const loginTextOf = m => (m?.thisMachine ? 'local app' : (providerOf(m)?.LOGIN_TEXT ?? null))

/**
 * One line on where a connector comes from and how it logs in, e.g. "MCP Registry com.notion · browser login". Works
 * without the entry it was made from (a setup that was dropped since: manifestOf is null).
 */
export function describe(c) {
  const who = c.registryName && c.source !== 'recipe' ? `${SOURCE_TEXT[c.source] ?? c.source} ${c.registryName.split('/')[0]}` : SOURCE_TEXT[c.source] ?? c.source ?? 'added by hand'
  const how = loginTextOf(manifestOf(c)) ?? (c.type === 'stdio' ? (secretsOf(c).length ? 'key' : 'local') : secretsOf(c).length ? 'key' : c.login ? LOGIN_TEXT[c.login] : 'OAuth')
  return `${who} · ${how}`
}

const FILE = path.join(CONFIG_DIR, 'connectors.json')

export const loadConnectors = () => readJson(FILE, { connectors: {} }).connectors
export const saveConnectors = connectors => writeJson(FILE, { connectors })
const save = saveConnectors

/** Every ${NAME} a connector needs from the Keychain. */
export function secretsOf(c) {
  const fields = [c.url, ...(c.args ?? []), ...Object.values(c.env ?? {}), ...Object.values(c.headers ?? {})]
  return [...new Set(fields.filter(Boolean).flatMap(placeholders))]
}

const missingSecrets = c => secretsOf(c).filter(n => !hasSecret(n))
/** Keys and tools a connector still waits for. */
// Server mode (`taskdesk use-server`): every connector is reached through the connector gateway on a server
// (lib/gateway.mjs), which owns the keys and logins. ~/.config/taskdesk/server.json: { "url": "http://host:7391" }.
export const GATEWAY_TOKEN = 'TASKDESK_KIT_GATEWAY_TOKEN'
const SERVER_FILE = path.join(CONFIG_DIR, 'server.json')
/** The gateway this machine uses, or null (connectors run here). */
export const serverMode = () => readJson(SERVER_FILE, null)?.url ?? null
export const setServerMode = url => (url ? writeJson(SERVER_FILE, { url, at: new Date().toISOString() }) : fs.rmSync(SERVER_FILE, { force: true }))

/** How to get a program a connector needs, after its name in "waits for …" (#5760: a missing cua-driver said
 *  "Node.js 20+"). Node and uv by their installers; Cua Driver comes with computer use; anything else by its name. Pure. */
export function installHint(t, platform = process.platform) {
  if (t === 'npx' || t === 'node' || t === 'npm') return platform === 'darwin' ? 'brew install node' : 'Node.js 20+'
  if (t === 'uvx' || t === 'uv') return platform === 'darwin' ? 'brew install uv' : 'uv: astral.sh/uv'
  if (t === 'cua-driver') return 'turn on computer use: Settings › Your computer'
  return `not found: install ${t}`
}
/** A connector that drives this machine itself (its Chrome, its apps; manifest `thisMachine`): it never moves to a gateway. */
export const thisMachine = c => Boolean(c && (c.thisMachine ?? manifestOf(c)?.thisMachine ?? false))
const viaGateway = c => Boolean(serverMode()) && !thisMachine(c)

export const blockers = c => c.protected ? [] : viaGateway(c) ? (hasSecret(GATEWAY_TOKEN) ? [] : [GATEWAY_TOKEN]) : [...(c.requires ?? []).filter(t => !has(t)).map(t => `${t} (${installHint(t)})`), ...missingSecrets(c)]

/** What Claude Code gets in ~/.claude.json for this connector (no secrets in it). */
// Absolute node + script paths: the desktop app may start Claude Code without Homebrew on the PATH.
// A kit with its own config folder (TASKDESK_KIT_HOME, e.g. one person's folder on a server) passes it on to the
// commands Claude Code runs, so they read that folder's keys.
// Every part quoted for the shell Claude Code runs it in: a name or path never becomes a command of its own.
// A plain name (NAME_RULE) needs no quotes, so the helpers already in ~/.claude.json stay as they are.
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`
/** A connector's name: what the gateway's path and Claude Code's server list take (`notion`, `notion-work`). */
export const NAME_RULE = /^[a-z0-9][a-z0-9-]{0,79}$/
const helper = name => `${process.env.TASKDESK_KIT_HOME ? `TASKDESK_KIT_HOME=${shq(CONFIG_DIR)} ` : ''}${shq(NODE)} ${shq(BIN)} headers ${NAME_RULE.test(name) ? name : shq(name)}`
function claudeConfig(name, c) {
  const gw = viaGateway(c) && serverMode()
  if (gw) return { type: 'http', url: `${gw.replace(/\/$/, '')}/mcp/${name}`, headersHelper: helper(name) }
  if (c.type === 'stdio') return { type: 'stdio', command: NODE, args: [BIN, 'run', name], ...(process.env.TASKDESK_KIT_HOME ? { env: { TASKDESK_KIT_HOME: CONFIG_DIR } } : {}) }
  const out = { type: c.type, url: c.url }
  if (Object.keys(c.headers ?? {}).length) out.headersHelper = helper(name)
  return out
}

// `claude mcp remove` also deletes the server's OAuth login, so a connector that is already registered
// the same way is left alone, and one that changes keeps its login when its URL stays the same.
// A JSON.stringify key allowlist is not enough here: it applies at every level, so `env`'s keys (not
// top-level names) would serialize as {} and a changed TASKDESK_KIT_HOME would read as "same". Objects
// are canonicalized by sorting keys recursively instead.
const canonical = v => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x))
export const same = (a, b) => canonical(a) === canonical(b)

/** keepLogins: keep the OAuth login in Claude Code's credentials even though the URL changes (switching to or from a gateway). */
export function register(name, c, { keepLogins = false } = {}) {
  const have = readJson(path.join(HOME, '.claude.json'), {}).mcpServers?.[name]
  // A protected connector (lib/protected.mjs) is never in ~/.claude.json: Dreamshift hands it to a task's session
  // itself, and only through an approval on the person's iPhone. One at "Never for agents" is not there either, nor
  // one at "Asks you": Dreamshift hands that to a task's session through its approval endpoint (server/vaultmcp.ts).
  if (c.protected || offForAgents(c) || asksFirst(c)) {
    if (have) tryRun('claude', ['mcp', 'remove', name, '-s', 'user'])
    return false
  }
  const want = claudeConfig(name, c)
  if (have && same({ ...have, type: have.type ?? 'stdio' }, want)) return false
  // Keeping the login means reading and writing Claude Code's Keychain item; Dreamshift's update never
  // touches the Keychain, so such a connector waits for a setup by hand.
  if (UPDATING && have && have.url && have.url === want.url) return 'deferred'
  const logins = have && (have.url === want.url || keepLogins) ? savedLogins(name) : {}
  tryRun('claude', ['mcp', 'remove', name, '-s', 'user'])
  const r = tryRun('claude', ['mcp', 'add-json', name, JSON.stringify(want), '-s', 'user'])
  if (!r.ok) throw new Error(`claude mcp add-json ${name}: ${(r.err || r.out).trim()}`)
  if (Object.keys(logins).length) restoreLogins(logins)
  return true
}

const CREDS = 'Claude Code-credentials'
/** applyAll's reason for a connector Dreamshift's update (TASKDESK_KIT_UPDATE=1) left to a setup by hand. */
export const SETUP_BY_HAND = 'taskdesk setup by hand (keeps its login)'
function savedLogins(name) {
  try {
    const all = JSON.parse(keychainRead(CREDS, process.env.USER) ?? '{}').mcpOAuth ?? {}
    return Object.fromEntries(Object.entries(all).filter(([k, v]) => k.startsWith(`${name}|`) && v.accessToken))
  } catch {
    return {}
  }
}
function restoreLogins(logins) {
  try {
    const blob = JSON.parse(keychainRead(CREDS, process.env.USER) ?? '{}')
    blob.mcpOAuth = { ...blob.mcpOAuth, ...logins }
    keychainWrite(CREDS, process.env.USER, JSON.stringify(blob))
  } catch {}
}

/** Claude Code's saved OAuth logins of these connectors ("name|hash" → login), from the Keychain or ~/.claude/.credentials.json. */
export function loginsOf(names) {
  const want = new Set(names)
  let all = {}
  try {
    all = JSON.parse(keychainRead(CREDS, process.env.USER) ?? '{}').mcpOAuth ?? {}
  } catch {}
  return Object.fromEntries(Object.entries(all).filter(([k, v]) => want.has(k.split('|')[0]) && v?.accessToken))
}

export function unregister(name) {
  return tryRun('claude', ['mcp', 'remove', name, '-s', 'user']).ok
}

/** Asks for every missing key of a connector; false when one stays missing. */
function ensureSecrets(c, help = {}) {
  for (const n of missingSecrets(c)) {
    if (!process.stdin.isTTY) return false
    if (!promptSecret(n, help[n] ? `\n${n}: ${help[n]}` : `\n${n}:`)) return false
  }
  return true
}

/** What the kit calls a remote server's sign-in (probe.mjs loginMethod) as a manifest's auth.kind. */
/** c and help with every key `${<from>…}` named `${<to>…}` instead (only foreign keys start with FOREIGN_KEY_PREFIX). */
function renameKeys(c, help, from, to) {
  const swap = n => (n.startsWith(from) ? `${to}${n.slice(from.length)}` : n)
  const next = JSON.parse(JSON.stringify(c).replace(/\$\{([A-Za-z0-9_]+)\}/g, (all, n) => `\${${swap(n)}}`))
  return { c: next, help: Object.fromEntries(Object.entries(help ?? {}).map(([n, v]) => [swap(n), v])) }
}

const KIND_OF_LOGIN = { login: 'oauth', 'own-app': 'oauth-app', cimd: 'cimd', open: 'none', unknown: 'oauth' }
const bareUrl = u => (u ?? '').replace(/\/+$/, '')

/**
 * Adds a connector by a setup's id, a team or MCP Registry name, a server.json (a .json file or https address of
 * one) or an MCP server's URL (`--name` for a URL). Keys and vars come from the entry (lib/manifest.mjs
 * connectorFrom); an account provider (lib/providers) adds what it needs. Remote servers without a key sign in with OAuth.
 * plan: says what it would need and saves nothing: { name, kind, keys, vars, missing: { keys, vars } }.
 * details: returns { name, kind, waitsFor } instead of the name.
 */
export async function addConnector(input, { name: wanted, account, email, clientId, clientSecretKey, level, vars = {}, plan = false, details = false, noPrompt = false, quiet = false } = {}) {
  const log = msg => quiet || plan || console.log(msg)
  if (level !== undefined && !LEVELS.includes(level)) throw new Error(`level: ${LEVELS.join(', ')}`)
  // A second (third, …) login to the same service: its own instance "<service>-<account>",
  // with its own keys (NAME_ACCOUNT) and, for OAuth, its own login in Claude Code.
  const label = account ? slug(account) : null
  // A name with no Latin letter or digit gives no label: it would be saved as the plain service, over that connector.
  if (account != null && !label) throw new Error(`--account ${account}: use a name with a Latin letter or digit (it becomes part of the connector's name, e.g. --account work)`)
  if (wanted !== undefined && !NAME_RULE.test(wanted)) throw new Error(`--name ${wanted}: use lower-case letters, digits and dashes.`)
  const named = base => wanted ?? (label ? `${base}-${label}` : base)
  let name
  let c
  let help = {}
  let note
  let m = null
  let missingVars = []
  // The service this add is an account of (madeFrom: the same recipe, registry entry or address) and its title.
  let sameService = () => false
  let title = input
  // A .json address that answers no manifest is an MCP server's address after all.
  if (isManifestRef(input)) m = await loadManifestRef(input)
  if (!m && /^https?:\/\//.test(input)) {
    // The address of an account provider's own server (GitHub's) is that provider's connector.
    m = allManifests().find(x => providerOf(x) && x.server.url && bareUrl(x.server.url) === bareUrl(input)) ?? null
    if (!m) {
      name = named(slug(new URL(input).hostname.replace(/^(mcp|api)\./, '').split('.')[0]))
      c = { source: 'url', type: 'http', url: input }
      sameService = o => !!o.url && !o.recipe && bareUrl(o.url) === bareUrl(input)
      title = new URL(input).hostname
    }
  } else if (!m) {
    m = await resolve(input)
    if (!m) throw new Error(`No connector "${input}" (or more than one). Search with: taskdesk search ${input}`)
  }
  if (m) {
    const provider = providerOf(m)
    if (provider?.add) {
      if (m.unsupported) throw new Error(`Cannot add ${m.title}: ${m.unsupported}`)
      const r = await provider.add({ plan, quiet })
      return plan ? r : details ? { name: r, kind: m.auth.kind, waitsFor: blockers(loadConnectors()[r] ?? {}) } : r
    }
    const built = connectorFrom(m, { label, email, vars })
    ;({ c, help } = built)
    missingVars = built.missingVars
    note = m.note
    name = named(m.id)
    sameService = o => madeFrom(m, o)
    title = m.title ?? m.id
    // A name nobody typed never takes the place of another service's connector: a registry server named like a
    // built-in (search lists it by its registry name, io.github.alice/slack-mcp → slack) gets the next free name.
    if (!wanted && !label) {
      const saved = loadConnectors()
      const same = o => (!!c.recipe && o.recipe === c.recipe) || (!!c.manifest && o.source === 'team' && o.manifest === c.manifest) || (!!m.registryName && o.registryName === m.registryName) || (!!m.server.url && !!o.url && bareUrl(o.url) === bareUrl(c.url))
      for (let n = 2; saved[name] && !same(saved[name]); n++) name = `${m.id}-${n}`
    }
    // A registry entry's keys carry the connector's own name (a second "Weather" saved as weather-2 reads
    // MCP_WEATHER_2_TOKEN, not MCP_WEATHER_TOKEN): two servers whose titles give the same id never share a key name,
    // and the second asks for its own. A label replaces the connector of that name, so its keys stay as connectorFrom
    // names them.
    if (!label && name !== m.id) ({ c, help } = renameKeys(c, help, `${FOREIGN_KEY_PREFIX}${up(m.id)}_`, `${FOREIGN_KEY_PREFIX}${up(name)}_`))
    provider?.planAdd?.(c, { name })
  } else if (Object.keys(vars).length) throw new Error('--var: only for a connector from the catalog (a server.json)')
  // One service, several accounts, the same rule for every connector: a service connected already under other names
  // takes another account only with a name of its own (--account), never by taking the plain name the first one left.
  // The connector of exactly this name is the same account added again (its sign-in or key replaced), as before.
  // --plan says it instead (`accounts`: every connector of the service), so Dreamshift asks for the name in its form.
  const saved = loadConnectors()
  const accounts = Object.keys(saved).filter(n => sameService(saved[n]))
  if (!plan && !wanted && !label && accounts.length && !saved[name]) throw new Error(`${title} is connected already as ${accounts.join(', ')}. Add another account with --account <short name>, like --account work.`)
  // A remote server whose sign-in the entry only guesses (the registry, a team entry, a pasted address): read it from
  // its metadata. Our setups say theirs.
  const guessed = !m || (m.source !== 'dreamshift' && m.auth.kind === 'oauth')
  const kindOf = login => (guessed && c.type !== 'stdio' && !secretsOf(c).length && login ? KIND_OF_LOGIN[login] : m.auth.kind)
  if (plan) {
    const keys = secretsOf(c)
    const login = guessed && c.type !== 'stdio' && !keys.length && !missingVars.length ? await loginMethod(c.url) : null
    return { name, kind: kindOf(login) ?? 'oauth', keys, vars: (m?.vars ?? []).map(v => v.name), accounts, missing: { keys: keys.filter(k => !hasSecret(k)), vars: missingVars } }
  }
  if (missingVars.length) throw new Error(`${name} needs ${missingVars.map(v => `--var ${v}=<value>`).join(' ')}${m.vars?.some(v => v.help) ? ` (${m.vars.filter(v => missingVars.includes(v.name) && v.help).map(v => `${v.name}: ${v.help}`).join('; ')})` : ''}`)
  // Recipes and URLs: what login the server asks for, so the hint below is the right one.
  if (c.type !== 'stdio' && !secretsOf(c).length) c.login = await loginMethod(c.url)
  if (label) c.account = label
  if (email) c.email = email
  // An OAuth app of your own (the service does not let apps register): its id here, its secret by key name.
  if (clientId) {
    if (c.type === 'stdio' || secretsOf(c).length) throw new Error('--client-id: only for a connector with a browser login')
    if (clientSecretKey && (!/^[A-Z][A-Z0-9_]*$/.test(clientSecretKey) || ['HOME', 'PATH', 'TASKDESK_KIT_HOME'].includes(clientSecretKey))) throw new Error('--client-secret-key: a key name like ZOOM_OAUTH_CLIENT_SECRET')
    c.oauthClient = { id: clientId, ...(clientSecretKey ? { secret: `\${${clientSecretKey}}` } : {}) }
  }
  for (const k of ['env', 'headers']) if (c[k] && !Object.keys(c[k]).length) delete c[k]
  // A level from the start (`protect move`: "Asks you"), so it is never registered for sessions in between.
  if (level && level !== 'free') c.level = level
  const connectors = loadConnectors()
  if (email) {
    const wantEmail = email.trim().toLowerCase()
    const normUrl = u => (typeof u === 'string' ? u.trim().replace(/\/+$/, '').toLowerCase() : '')
    const sameService = other =>
      (c.recipe && other.recipe === c.recipe) ||
      (c.registryName && other.registryName === c.registryName) ||
      (c.url && other.url && normUrl(c.url) === normUrl(other.url))
    for (const [otherName, other] of Object.entries(connectors)) {
      if (otherName === name || !sameService(other)) continue
      const existingEmail = (other.email || (m?.account ? other.env?.[m.account.env] : '') || '').trim().toLowerCase()
      if (existingEmail && existingEmail === wantEmail) {
        throw new Error(`${email} is already added as "${otherName}".`)
      }
    }
  }
  // Added again under its name: the level the person set (Asks you, Never for agents) stays unless this add names one,
  // and so does a sign-in sealed to their devices while it still fits (the same program or address, the same account;
  // like importBundle). Else the add would hand a connector the person closed back to agents, or drop its sealed sign-in.
  const prev = connectors[name]
  if (level === undefined && prev?.level && prev.level !== 'free') c.level = prev.level
  if (prev?.sealed && c.level && c.level !== 'free' && defOf(prev) === defOf(c) && (prev.email ?? '') === (c.email ?? '')) {
    c.sealed = prev.sealed
    if (prev.was) c.was = prev.was
  }
  connectors[name] = c
  save(connectors)
  dropGatewayLogin(name, c.url)
  const done = () => (details ? { name, kind: kindOf(c.login) ?? 'oauth', waitsFor: blockers(c) } : name)
  if (!noPrompt && !ensureSecrets(c, help)) {
    log(`Saved ${name}; missing key(s): ${missingSecrets(c).join(', ')}. Set them with taskdesk secret set NAME, then taskdesk apply.`)
    return done()
  }
  if (blockers(c).length) {
    log(`Saved ${name}; waits for: ${blockers(c).join(', ')}`)
    return done()
  }
  register(name, c)
  log(`+ ${name} (${describe(c)})`)
  if (level === undefined && c.level && c.level === prev?.level) log(`  Keeps its level: ${c.level === 'never' ? 'Never for agents' : 'Asks you'}.`)
  for (const l of applyPluginServersQuietly()) log(`  ${l}`)
  if (note) log(`  ${note}`)
  if (c.login === 'login' || c.login === 'unknown') log(`  Log in once: Dreamshift › Connectors → Sign in (or in Claude Code: /mcp → ${name} → Authenticate). The login stays on this machine.`)
  if (c.login === 'own-app' && !c.oauthClient) log(`  This service doesn't let apps register themselves, so the login needs an OAuth app of your own. See docs/connectors.md#own-oauth-app, or use a recipe if there is one (taskdesk search ${name}).`)
  if (c.login === 'cimd' && !c.oauthClient) log(`  This service takes a client metadata document (CIMD) instead of registering apps: publish one that names your sign-in's redirect at a public https address, then add the connector with --client-id <that address>. See docs/connectors.md#client-metadata-document.`)
  return done()
}

// The gateway's sign-in (lib/gateway.mjs) is kept by name. A leftover under the new name is not this connector's.
function renameGatewayLogin(from, to) {
  const file = path.join(CONFIG_DIR, 'gateway-logins.json')
  const all = readJson(file, {})
  if (!all[from] && !all[to]) return false
  const login = all[from]
  delete all[from]
  delete all[to]
  if (login) all[to] = login
  writeJson(file, all)
  return Boolean(login)
}

/** The service part of a connector's name: its recipe, else the name without its account (linear-acme → linear). */
export function serviceOf(name, c) {
  if (c?.recipe) return c.recipe
  return c?.account && name.endsWith(`-${c.account}`) ? name.slice(0, -(c.account.length + 1)) : name
}

/** `taskdesk rename <name> --account <short name>`: the name another account of its service gets (linear → linear-acme);
 *  an empty one gives back the plain service name. */
export function accountRename(from, account) {
  const c = loadConnectors()[from]
  if (!c) throw new Error(`No connector ${from}. See: taskdesk list`)
  const label = account ? slug(account) : ''
  if (account && !label) throw new Error(`--account ${account}: use a name with a Latin letter or digit (it becomes part of the connector's name, e.g. --account work)`)
  const base = serviceOf(from, c)
  return label ? `${base}-${label}` : base
}

/**
 * Renames a connector (e.g. notion → notion-acme) without losing its login: the new name is
 * registered first, the OAuth login is carried over (it is keyed by name and URL), then the old
 * name goes. Keys stay where they are: a key keeps its name, its level and its vault, so the
 * connector keeps working exactly as before; only its name and account change.
 */
export function renameConnector(from, to) {
  const all = loadConnectors()
  const c = all[from]
  if (!c) throw new Error(`No connector ${from}. See: taskdesk list`)
  if (from === to) return { registered: !blockers(c).length, login: false }
  if (all[to]) throw new Error(`${to} exists already.`)
  if (!NAME_RULE.test(to)) throw new Error('Use lower-case letters, digits and dashes.')
  const logins = savedLogins(from)
  const moved = Object.fromEntries(Object.entries(logins).map(([k, v]) => [`${to}|${k.split('|')[1]}`, v]))
  const base = serviceOf(from, c)
  all[to] = { ...c, ...(c.env ? { env: { ...c.env } } : {}) }
  // A Microsoft 365 connector keeps its cache in ms365/<name>/; rename moves it so reusing the old name never collides.
  if (c.recipe === 'ms365' && c.env) {
    const oldDir = path.join(CONFIG_DIR, 'ms365', from)
    const newDir = path.join(CONFIG_DIR, 'ms365', to)
    const nextPaths = ms365Paths(to)
    let movedDir = false
    for (const k of ['MS365_MCP_TOKEN_CACHE_PATH', 'MS365_MCP_SELECTED_ACCOUNT_PATH']) {
      if (c.env[k] && path.dirname(expandKitPath(c.env[k])) === oldDir) {
        all[to].env[k] = nextPaths[k]
        movedDir = true
      }
    }
    if (movedDir && fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
      fs.mkdirSync(path.dirname(newDir), { recursive: true, mode: 0o700 })
      fs.renameSync(oldDir, newDir)
    }
  }
  // A sealed sign-in stays sealed: Dreamshift keeps it under the connector's name and moves it to the new one on its
  // next read (server/connseal.ts sealWaiting), found by the names the connector had (`was`, newest last).
  if (c.sealed) all[to].was = [...(c.was ?? []).filter(n => n !== to), from].slice(-5)
  // The account follows the name: linear → linear-acme is the account "acme", linear-acme → linear has none.
  if (to.startsWith(`${base}-`)) all[to].account = to.slice(base.length + 1)
  else delete all[to].account
  delete all[from]
  save(all)
  const gatewayLogin = renameGatewayLogin(from, to)
  renameSignin(from, to)
  const registered = !blockers(c).length
  if (registered) register(to, all[to])
  if (Object.keys(moved).length) restoreLogins(moved)
  unregister(from)
  // Removing the old name must not take the carried-over login with it.
  if (Object.keys(moved).length && !Object.keys(savedLogins(to)).length) restoreLogins(moved)
  return { registered, login: gatewayLogin || Object.keys(moved).length > 0 }
}

/**
 * One GitHub connector per person, signed in with the GitHub App's token (lib/github.mjs): adds or updates `github`,
 * and removes every other connector to GitHub's MCP server with the keys only they used (a personal access token
 * reaches every repository; the app's token only the picked ones). Runs after `taskdesk github login` and with each
 * refresh, so it is idempotent and quiet. Returns { added, updated, removed: [names], keys: [deleted key names] }.
 */
export function adoptGithubConnector({ load = loadConnectors, store = save, reg = c => register(CONNECTOR_NAME, c), unreg = unregister, delKey = deleteSecret } = {}) {
  const all = load()
  const had = all[CONNECTOR_NAME]
  // Its level (Asks you, Never for agents) is the person's: a refresh keeps it.
  const want = { ...appConnector(), ...(had?.level ? { level: had.level } : {}) }
  const updated = !!had && JSON.stringify(had) !== JSON.stringify(want)
  const removed = Object.keys(all).filter(n => n !== CONNECTOR_NAME && isGithubMcp(all[n]))
  if (had && !updated && !removed.length) return { added: false, updated: false, removed: [], keys: [] }
  const oldKeys = new Set([...removed.flatMap(n => secretsOf(all[n])), ...(updated ? secretsOf(had) : [])])
  for (const n of removed) delete all[n]
  all[CONNECTOR_NAME] = want
  for (const c of Object.values(all)) for (const k of secretsOf(c)) oldKeys.delete(k)
  store(all)
  reg(want)
  for (const n of removed) unreg(n)
  const keys = [...oldKeys].filter(k => delKey(k))
  return { added: !had, updated, removed, keys }
}

/**
 * A connector's level, as for passwords and secrets (docs/connectors.md "Levels"): "Fills at once" (free, the default),
 * "Asks you" (`level: 'approval'`: not in ~/.claude.json and not in the gateway's list; a task gets it only through
 * Dreamshift's approval endpoint, and the gateway runs a call only with approval headers (set by Dreamshift; it checks they are there); its key or sign-in stays
 * where it is) or "Never for agents" (`level: 'never'`: turned off for agents; the gateway refuses every call).
 * A protected connector (its sign-in on the phone) keeps its level in Dreamshift (server/vault.ts).
 */
export const LEVELS = ['free', 'approval', 'never']
export const offForAgents = c => c?.level === 'never'
/** "Asks you" for a connector whose key or sign-in the kit keeps (a protected one asks by its nature). */
export const asksFirst = c => c?.level === 'approval' && !c.protected

/** A connector's state, one rule for `taskdesk list` (its --json `state`) and `taskdesk doctor`: off (Never for
 *  agents), waiting (for a key or a tool), asks (Asks you), registered or not registered (in ~/.claude.json). */
export function connectorState(c, registered) {
  const waitsFor = blockers(c)
  const state = offForAgents(c) ? 'off' : waitsFor.length ? 'waiting' : asksFirst(c) ? 'asks' : registered ? 'registered' : 'not registered'
  const text = { off: 'off for agents', waiting: `waits for: ${waitsFor.join(', ')}`, asks: 'asks you (through Dreamshift)', registered: 'registered', 'not registered': 'not registered (taskdesk apply)' }[state]
  return { state, waitsFor, text }
}

/** Sets a connector's level and registers it again (or takes it out of Claude Code). Returns the new level. */
export function setLevel(name, level, { load = loadConnectors, store = save, reg = register, unreg = unregister } = {}) {
  if (!LEVELS.includes(level)) throw new Error(`level: ${LEVELS.join(', ')}`)
  const all = load()
  const c = all[name]
  if (!c) throw new Error(`No connector ${name}`)
  if (c.protected) throw new Error(`${name} keeps its sign-in on your phone: its level is set in Dreamshift › Connectors`)
  if (level === 'free') {
    delete c.level
    // At "Fills at once" nothing is sealed (lib/credseal.mjs): its sign-in is here in the clear, or it needs a new one.
    delete c.sealed
    delete c.was
  } else c.level = level
  store(all)
  if (level !== 'free') unreg(name)
  else if (!blockers(c).length) reg(name, c)
  return level
}

/**
 * The gateway keeps a connector's sign-in by name (lib/gateway.mjs, gateway-logins.json), but it was made at one
 * address: it goes with the connector, and when the name gets another address (`url`: the one it may stay for).
 * Else the gateway would send that token to whatever is added under the name next.
 */
function dropGatewayLogin(name, url) {
  const file = path.join(CONFIG_DIR, 'gateway-logins.json')
  const all = readJson(file, {})
  if (!all[name] || (url && (all[name].serverUrl ?? '').replace(/\/+$/, '') === url.replace(/\/+$/, ''))) return
  delete all[name]
  writeJson(file, all)
}

export function removeConnector(name) {
  const connectors = loadConnectors()
  const prev = connectors[name]
  const existed = name in connectors
  delete connectors[name]
  save(connectors)
  dropGatewayLogin(name)
  if (prev?.recipe === 'ms365' && prev.env?.MS365_MCP_TOKEN_CACHE_PATH) {
    const ownDir = path.join(CONFIG_DIR, 'ms365', name)
    const cacheDir = path.dirname(expandKitPath(prev.env.MS365_MCP_TOKEN_CACHE_PATH))
    const shared = Object.values(connectors).some(o => o.env?.MS365_MCP_TOKEN_CACHE_PATH && path.dirname(expandKitPath(o.env.MS365_MCP_TOKEN_CACHE_PATH)) === ownDir)
    if (cacheDir === ownDir && !shared) fs.rmSync(ownDir, { recursive: true, force: true })
  }
  const gone = unregister(name) || existed
  for (const l of applyPluginServersQuietly()) console.log(l)
  return gone
}

/**
 * Fills in where older connectors come from and how they log in (matched by URL against our setups), so
 * `doctor` and `list` can show it. Changes nothing Claude Code sees.
 */
export async function annotate() {
  const connectors = loadConnectors()
  const byUrl = Object.fromEntries(builtinManifests().filter(m => m.server.url && !providerOf(m)).map(m => [bareUrl(m.server.url), m.id]))
  let changed = false
  await Promise.all(
    Object.values(connectors).map(async c => {
      if (c.source === 'url' && c.url && byUrl[bareUrl(c.url)]) Object.assign(c, { source: 'recipe', recipe: byUrl[bareUrl(c.url)] }), (changed = true)
      if (c.type !== 'stdio' && !secretsOf(c).length && !c.login) (c.login = await loginMethod(c.url)), (changed = true)
    }),
  )
  if (!changed) return connectors
  // The waits above take seconds: read the file again and add only what was filled in, so a level, a removal or an
  // add another process made meanwhile (Settings › Connectors) stays (#2737).
  const fresh = loadConnectors()
  for (const [name, c] of Object.entries(fresh)) {
    const a = connectors[name]
    if (a?.url === c.url) for (const k of ANNOTATED) if (a[k] !== undefined) c[k] = a[k]
  }
  save(fresh)
  return fresh
}
const ANNOTATED = ['source', 'recipe', 'registryName', 'title', 'login']

/**
 * Brings connectors made from a manifest (built-in `recipe`, team `manifest`) up to date with it: command, arguments
 * (the pinned package version) and plain settings in env, or the address. Key placeholders (${…}) stay as they are, so
 * account suffixes survive; vars keep the values they were added with. Returns the names that changed.
 */
export function refreshFromRecipes() {
  const connectors = loadConnectors()
  const changed = []
  for (const [name, c] of Object.entries(connectors)) {
    const m = manifestOf(c)
    if (!m || m.unsupported) continue
    let fresh
    try {
      const built = connectorFrom(m, { label: c.account ?? null, email: c.email ?? (m.account ? c.env?.[m.account.env] : undefined), vars: c.vars ?? {}, lenient: true })
      if (built.missingVars.length) continue
      fresh = built.c
    } catch {
      continue
    }
    if (fresh.type !== c.type) continue
    const before = JSON.stringify(c)
    if (fresh.type === 'stdio') {
      if (fresh.command) c.command = fresh.command
      if (fresh.args) c.args = [...fresh.args]
      if (fresh.launchArgs) c.launchArgs = JSON.parse(JSON.stringify(fresh.launchArgs))
      for (const [k, v] of Object.entries(fresh.env ?? {})) if (!/\$\{/.test(String(v))) (c.env ??= {})[k] = v
    } else if (fresh.url) c.url = fresh.url
    if (JSON.stringify(c) !== before) changed.push(name)
  }
  if (changed.length) save(connectors)
  return changed
}

/** Registers every saved connector whose keys are present; returns [registered, skipped]. */
export function applyAll() {
  const done = []
  const skipped = []
  for (const [name, c] of Object.entries(loadConnectors())) {
    const missing = blockers(c)
    if (missing.length) {
      skipped.push([name, missing])
      continue
    }
    const r = register(name, c)
    if (r === 'deferred') skipped.push([name, [SETUP_BY_HAND]])
    else if (r) done.push(name)
  }
  // Plugin connectors these connectors cover (lib/plugins.mjs): third, so callers that take two still work.
  return [done, skipped, applyPluginServersQuietly()]
}

/**
 * The headers for the gateway: its key, and on the Dreamshift network (the gateway is the desktop app's proxy,
 * lib/meshlive.mjs) the proxy's secret, read at every call (Claude Code runs the helper at each connect; the secret
 * changes with every start of the app).
 */
export function gatewayHeaders(token, { url = serverMode(), live = readLive() } = {}) {
  // The app's proxy address with no running app behind it: whatever listens there now must not get the key.
  if (!mayCall(url, live)) throw new Error('taskdesk: the gateway is the desktop app\'s Dreamshift network; open the desktop app')
  return { Authorization: `Bearer ${token}`, ...proxyHeaders(url, live) }
}

/**
 * headersHelper: prints the connector's headers as JSON. `gateway`: the headers for this person's own gateway
 * (`taskdesk headers <name> --gateway`), whatever the connector is here: a Dreamshift server points a session at the
 * gateway also for connectors this kit runs itself (a fresh scheduled run, a folder rule), and the gateway only
 * takes its bearer key.
 */
export function printHeaders(name, { gateway = false, gatewayPort = null } = {}) {
  if (gateway || viaGateway(loadConnectors()[name] ?? {})) {
    const token = getSecret(GATEWAY_TOKEN) ?? fail(`taskdesk: key ${GATEWAY_TOKEN} missing`, 3)
    // On the server itself the gateway is this user's own (or root's systemd socket): the key never goes to a port
    // another user holds (lib/loopowner.mjs).
    const port = gatewayPort && !serverMode() ? gatewayPort() : null
    if (port !== null && !ownListener(port)) fail(`taskdesk: 127.0.0.1:${port} is not your gateway right now (another user holds the port)`, 3)
    let headers
    try {
      headers = gatewayHeaders(token)
    } catch (e) {
      fail(e.message, 3)
    }
    return process.stdout.write(JSON.stringify(headers))
  }
  const c = loadConnectors()[name] ?? fail(`taskdesk: no connector ${name}`, 2)
  const headers = {}
  for (const [k, v] of Object.entries(c.headers ?? {})) headers[k] = fill(v, n => getSecret(n) ?? fail(`taskdesk: key ${n} missing`, 3))
  process.stdout.write(JSON.stringify(headers))
}

/** Per-connector file paths for Microsoft 365 (lib/providers/microsoft.mjs). */
export { ms365Paths }

/** Saves `id` as the Microsoft app of ms365 connector `name` (its sign-in is bound to it from now on); returns it. */
export function pinMs365Client(name, id) {
  const all = loadConnectors()
  if (all[name]) {
    ;(all[name].env ??= {}).MS365_MCP_CLIENT_ID = id
    save(all)
  }
  return id
}

/** Starts a local (stdio) connector with its keys in the environment. */
export function runServer(name) {
  const c = loadConnectors()[name] ?? fail(`taskdesk: no connector ${name}`, 2)
  if (c.type !== 'stdio') fail(`taskdesk: ${name} is not a local server`, 2)
  // A Google account past its maximum age starts without its sign-in (signin.mjs deletes the token file).
  signinState(name, c)
  // A protected connector runs only inside an approval: the gateway passes that approval's access in
  // TASKDESK_KIT_GRANT_ENV (lib/protected.mjs), it needs no key from the store.
  // A sealed connector's approval (lib/credseal.mjs, the gateway's sealedCall) brings its keys along: they are at
  // "Asks you" in the vaults, which open only with that approval.
  let grantKeys = {}
  try {
    grantKeys = c.sealed ? JSON.parse(process.env.TASKDESK_KIT_GRANT_KEYS || '{}') : {}
  } catch {}
  const lookup = n => (typeof grantKeys[n] === 'string' ? grantKeys[n] : null) ?? getSecret(n) ?? (c.protected ? '' : fail(`taskdesk: key ${n} missing (taskdesk secret set ${n})`, 3))
  const env = { ...process.env }
  delete env.TASKDESK_KIT_GRANT_ENV
  delete env.TASKDESK_KIT_GRANT_KEYS
  delete env.TASKDESK_GOOGLE_LOGIN_DIR
  delete env.TASKDESK_MS365_LOGIN_DIR
  // The desktop app may start this without the shell's PATH; make Homebrew, ~/.local/bin and node findable.
  env.PATH = [path.dirname(NODE), '/opt/homebrew/bin', '/usr/local/bin', path.join(process.env.HOME ?? '', '.local', 'bin'), env.PATH].filter(Boolean).join(':')
  for (const [k, v] of Object.entries(c.env ?? {})) env[k] = fill(v, lookup)
  // A browser login gets a private subdirectory. A different Google account must never replace a sibling's token.
  const loginDir = process.env.TASKDESK_GOOGLE_LOGIN_DIR
  if (loginDir && googleAccount(c)) {
    if (!/^\.login-[a-zA-Z0-9]{6}$/.test(loginDir)) fail('taskdesk: invalid Google sign-in folder', 2)
    env.WORKSPACE_MCP_CREDENTIALS_DIR = path.join(env.WORKSPACE_MCP_CREDENTIALS_DIR, loginDir)
  }
  const msLoginDir = process.env.TASKDESK_MS365_LOGIN_DIR
  if (msLoginDir && c.recipe === 'ms365' && !c.protected && env.MS365_MCP_TOKEN_CACHE_PATH) {
    if (!/^\.login-[a-zA-Z0-9]{6}$/.test(msLoginDir)) fail('taskdesk: invalid Microsoft sign-in folder', 2)
    const stageDir = path.join(path.dirname(env.MS365_MCP_TOKEN_CACHE_PATH), msLoginDir)
    env.MS365_MCP_TOKEN_CACHE_PATH = path.join(stageDir, 'token-cache.json')
    if (env.MS365_MCP_SELECTED_ACCOUNT_PATH) env.MS365_MCP_SELECTED_ACCOUNT_PATH = path.join(stageDir, 'selected-account.json')
  }
  // An open Microsoft connector not signed in yet signs in through Dreamshift's own Entra app (lib/msclient.mjs).
  const ms = ms365Pin(c, env, { fresh: Boolean(msLoginDir) })
  if (ms) env.MS365_MCP_CLIENT_ID = msLoginDir ? ms : pinMs365Client(name, ms)
  if (c.protected || c.sealed) {
    let grant = {}
    try {
      grant = JSON.parse(process.env.TASKDESK_KIT_GRANT_ENV || '{}')
    } catch {}
    for (const [k, v] of Object.entries(grant)) if (typeof v === 'string') env[k] = v
  }
  let args = [...(c.args ?? []), ...launchArgs(name, c, env)].map(a => fill(a, lookup))
  // Google with Dreamshift Cloud's own client: ask Google for exactly the scopes that app is verified for, and offer
  // only the tools they run (lib/google-scopes.py, docs/cloud-clients.md).
  const gscopes = cloudScopes(c, env)
  const scoped = gscopes && c.command === 'uvx' ? launcherArgs(args, gscopes) : null
  if (scoped) {
    args = scoped
    env.TASKDESK_GOOGLE_SCOPES = gscopes.join(' ')
  }
  // `npx -y pkg@1.2.3` keeps an npm process (~40-150 MB) alive next to the server; start the installed bin instead.
  const direct = c.command === 'npx' ? npxBin(args) : null
  // With the exec helper (Linux, a server: scripts/install-server.sh) this process becomes the server: no Node process
  // of ~55 MB stays in front of each connector. The helper first undoes what Node leaves (non-blocking stdio, ignored
  // signals; native/go/cmd/taskdesk-exec). Without it, this process stays the parent as before.
  const run = direct ?? { command: c.command, args }
  const helper = execHelper(process.env) // never from a connector's own env
  if (helper) process.execve(helper, [helper, run.command, ...run.args], env)
  const child = direct ? spawn(direct.command, direct.args, { env, stdio: 'inherit' }) : spawn(c.command, args, { env, stdio: 'inherit' })
  // A command that is not there (npx, uvx not installed): one clear line instead of a crash with a stack trace.
  child.on('error', e => fail(`taskdesk: ${name}: could not start ${direct?.command ?? c.command} (${e.code ?? e.message})`, 127))
  child.on('exit', code => process.exit(code ?? 1))
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
}

/** The exec helper to hand over to, or null: Linux only, Node with process.execve, the helper installed (an executable
 *  file: a failed execve aborts Node instead of throwing), and not turned off with TASKDESK_RUN_EXEC=0. */
export function execHelper(env, { platform = process.platform, can = typeof process.execve === 'function', paths = [env.TASKDESK_EXEC_HELPER, '/usr/local/libexec/taskdesk-exec'] } = {}) {
  if (platform !== 'linux' || !can || env.TASKDESK_RUN_EXEC === '0') return null
  for (const f of paths) {
    if (!f || !path.isAbsolute(f)) continue
    try {
      fs.accessSync(f, fs.constants.X_OK)
      if (fs.statSync(f).isFile()) return f
    } catch {}
  }
  return null
}

/**
 * `launchArgs: { check, args }`: args that only a newly launched shared daemon accepts (cua-driver's
 * `--grant`). `command …check` exits 0 while the daemon runs; then they are left out. When none runs,
 * the first session (a lock in the cache dir) passes them; sessions that start at the same moment wait
 * up to `waitMs` for that daemon, so they do not pass them too and fail.
 * `launchArgs.start` (argv): how the first session starts the daemon itself, for flags the MCP command cannot
 * pass on (cua-driver's `serve --no-overlay`). Once it runs, nothing is added; if it does not come up within
 * `waitMs`, the args are passed as before and the MCP command starts the daemon.
 */
export function launchArgs(name, c, env, { lockDir = path.join(CACHE_DIR, `${name}.launch`), waitMs = 15000, staleMs = 30000 } = {}) {
  const l = c.launchArgs
  if (!l?.args?.length) return []
  const running = () => spawnSync(c.command, l.check ?? [], { env, stdio: 'ignore', timeout: 5000 }).status === 0
  if (running()) return []
  try {
    fs.mkdirSync(path.dirname(lockDir), { recursive: true })
    // A stale lock is renamed first, so two sessions cannot both remove it and both win.
    if (Date.now() - (fs.statSync(lockDir, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > staleMs) {
      const old = `${lockDir}.${process.pid}`
      fs.renameSync(lockDir, old)
      fs.rmSync(old, { recursive: true, force: true })
    }
    fs.mkdirSync(lockDir)
  } catch {
    return waitFor(running, waitMs) ? [] : l.args
  }
  if (Array.isArray(l.start) && l.start.length) {
    const r = spawnSync(l.start[0], l.start.slice(1), { env, stdio: 'ignore', timeout: 10000 })
    if (r.status === 0 && waitFor(running, waitMs)) return []
  }
  return l.args
}

/** Waits up to `ms` for `ok()`; true once it holds. Blocks: this runs before the server starts. */
function waitFor(ok, ms) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
    if (ok()) return true
  }
  return false
}

/**
 * The bin npx already installed for `npx [-y] pkg@version args…`, so it can start without npm.
 * Only an exact version that npx installed before (~/.npm/_npx); else null and npx runs as usual.
 */
export function npxBin(args, root = path.join(HOME, '.npm', '_npx')) {
  let i = 0
  while (args[i] === '-y' || args[i] === '--yes') i++
  const spec = args[i]
  const m = spec && /^(@?[^@\s]+)@(\d+\.\d+\.\d+[^\s]*)$/.exec(spec)
  if (!m || args.slice(i + 1).some(a => a === '-p' || a === '--package' || a.startsWith('--package='))) return null
  const [, name, version] = m
  let dirs = []
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
  } catch {
    return null
  }
  for (const d of dirs) {
    const dir = path.join(root, d)
    // npm 9 names the spec in `_npx.packages`; npm 10 only writes `dependencies: { name: "^1.2.3" }`. The installed
    // version below must still be exactly the pinned one.
    const meta = readJson(path.join(dir, 'package.json'), {})
    const dep = meta.dependencies?.[name]
    if (!meta._npx?.packages?.includes(spec) && !['', '^', '~', '='].some(p => dep === `${p}${version}`)) continue
    const pkg = readJson(path.join(dir, 'node_modules', name, 'package.json'), null)
    if (pkg?.version !== version) continue
    const bins = typeof pkg.bin === 'string' ? { [name.split('/').pop()]: pkg.bin } : pkg.bin ?? {}
    const keys = Object.keys(bins)
    const bin = keys.length === 1 ? keys[0] : keys.find(k => k === name.split('/').pop())
    const file = bin && path.join(dir, 'node_modules', '.bin', bin)
    if (file && fs.existsSync(file)) return { command: file, args: args.slice(i + 1) }
  }
  return null
}
