// Connectors are MCP `server.json` files (docs/connectors-catalog.md): Dreamshift has no format of its own. Every
// connector, wherever it comes from, is read by the one reader below (`fromRegistry`) into the entry the rest of the kit
// works with (`connectorFrom` turns that into what connectors.json keeps).
//   dreamshift  our setups, kit/connectors/<id>.json, named dev.dreamshift/<id> (kit/connectors/README.md)
//   team        server.json files in ~/.config/taskdesk/connectors.d (the person's own), $TASKDESK_TEAM_CONNECTORS_DIR
//               (the server's) and each set-up profile's connectors/ folder, and team registries (lib/sources.mjs)
//   registry    an MCP Registry entry (registry.modelcontextprotocol.io, a team registry)
// What the standard cannot say lives under _meta["dev.dreamshift/connector"] (META), read only for our setups and team
// files, never for a registry entry: category, auth (oauth-app, account + provider, step help), key labels and key
// pages, accounts, thisMachine, platforms, requires, note, serviceDomain, and for our setups why/reason/beats.
import fs from 'node:fs'
import path from 'node:path'
import { CONFIG_DIR, KIT, readJson, slug } from './util.mjs'
import { profileDir } from './profiles.mjs'
import { packageKey } from './popularity.mjs'

export const META = 'dev.dreamshift/connector'
export const SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
/** Our setups' namespace: a setup never takes the name of the service it connects to. */
export const NAMESPACE = 'dev.dreamshift'
export const CATEGORIES = ['work', 'tasks', 'code', 'cloud', 'sales', 'money', 'data', 'design', 'web', 'auto', 'other']
export const AUTH_KINDS = ['none', 'oauth', 'oauth-app', 'cimd', 'key', 'account']
export const PROVIDERS = ['google', 'microsoft', 'github']
/** Why a setup of ours exists (kit/connectors/README.md). */
export const WHY = ['account', 'key-guide', 'oauth-app', 'this-computer', 'more-power']
export const BUILTIN_DIR = path.join(KIT, 'connectors')
/** A setup's icon: a file of web/public/connectors, named by its address in this (public) repository. */
export const BUILTIN_ICONS = 'https://raw.githubusercontent.com/taskdeskdev/taskdesk/master/web/public/connectors/'
/** An exact package version: 1.2.3, with an optional pre-release or build suffix; never a range or "latest". */
export const EXACT_VERSION = /^\d+\.\d+\.\d+([-+.][0-9A-Za-z.+-]*)?$/
const NAME = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/
const UPPER = /^[A-Z][A-Z0-9_]*$/
/**
 * Every key of a server.json from outside Dreamshift and the team (a registry entry, a manifest from an address)
 * starts with this, and no setup or team file may name a key with it: such an entry never resolves to a key one of
 * ours or the team's uses (or one the kit makes, like GITHUB_APP_TOKEN), so Connect asks for it instead.
 */
export const FOREIGN_KEY_PREFIX = 'MCP_'
/** {NAME}s that are no key or value: filled in by the kit itself (lib/util.mjs fill). Only in our setups. */
const BUILTIN_PLACEHOLDERS = ['HOME', 'TASKDESK_KIT_HOME']
const META_FIELDS = ['category', 'auth', 'keys', 'accounts', 'thisMachine', 'platforms', 'requires', 'note', 'serviceDomain', 'why', 'reason', 'beats']
/** The computers a `thisMachine` setup runs on (Node's `process.platform`); without the field, every one. */
export const PLATFORMS = ['darwin', 'linux', 'win32']

const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x)
const strings = x => Array.isArray(x) && x.every(s => typeof s === 'string')
const placeholdersIn = s => [...String(s).matchAll(/\$\{([A-Za-z0-9_]+)\}/g)].map(m => m[1])
const bare = u => (u ?? '').replace(/\/+$/, '')

// ---------- Checking a server.json of ours or a team's ----------

/**
 * What is wrong with a server.json given as a setup ('builtin') or a team file ('team'), one line each (empty: fine).
 * The official schema's rules that matter here (kit/test/serverjson.test.mjs checks our setups against the schema
 * itself), our _meta rules, and whether the reader can run it. builtin: `file` is its path (the id is its name).
 */
export function checkServerJson(j, { origin = 'team', file } = {}) {
  const errors = []
  const no = msg => errors.push(msg)
  if (!isObj(j)) return ['not a JSON object']
  if (typeof j.name !== 'string' || !NAME.test(j.name) || j.name.length > 200) no('name: namespace/name (reverse DNS, e.g. com.example/weather)')
  if (typeof j.description !== 'string' || !j.description || j.description.length > 100) no('description: 1 to 100 characters')
  if (typeof j.version !== 'string' || !j.version || j.version.length > 255) no('version: missing')
  if (j.title !== undefined && (typeof j.title !== 'string' || !j.title || j.title.length > 100)) no('title: 1 to 100 characters')
  for (const k of ['websiteUrl']) if (j[k] !== undefined && !/^https?:\/\/\S+$/.test(String(j[k]))) no(`${k}: an address`)
  if (j.repository !== undefined && (!isObj(j.repository) || typeof j.repository.url !== 'string' || typeof j.repository.source !== 'string')) no('repository: { url, source }')
  if (j.icons !== undefined && (!Array.isArray(j.icons) || !j.icons.every(i => isObj(i) && typeof i.src === 'string' && /^https:\/\/\S+$/.test(i.src) && i.src.length <= 255))) no('icons: [{ src: an https address }]')
  for (const r of Array.isArray(j.remotes) ? j.remotes : j.remotes === undefined ? [] : [null]) {
    if (!isObj(r) || !['streamable-http', 'sse'].includes(r.type) || typeof r.url !== 'string' || !/^https?:\/\/[^\s]+$/.test(r.url)) no('remotes: [{ type: streamable-http | sse, url }]')
  }
  for (const p of Array.isArray(j.packages) ? j.packages : j.packages === undefined ? [] : [null]) {
    if (!isObj(p) || typeof p.registryType !== 'string' || typeof p.identifier !== 'string' || !isObj(p.transport)) no('packages: [{ registryType, identifier, transport }]')
    else if (['npm', 'pypi'].includes(p.registryType) && !EXACT_VERSION.test(String(p.version ?? ''))) no(`packages: ${p.identifier} needs an exact version (1.2.3)`)
  }
  const ns = typeof j.name === 'string' ? j.name.split('/')[0] : ''
  if (origin === 'builtin') {
    const id = typeof j.name === 'string' ? j.name.split('/')[1] : ''
    if (ns !== NAMESPACE || !ID.test(id ?? '')) no(`name: ${NAMESPACE}/<id> (lower-case letters, digits, dashes)`)
    if (file && path.basename(file) !== `${id}.json`) no(`name: ${NAMESPACE}/${path.basename(file, '.json')} (the file's name)`)
  } else if (ns === NAMESPACE || ns.startsWith(`${NAMESPACE}.`)) no(`name: ${NAMESPACE} is Dreamshift's own namespace`)

  const meta = j._meta?.[META]
  if (j._meta !== undefined && !isObj(j._meta)) no('_meta: an object')
  if (meta !== undefined) {
    if (!isObj(meta)) no(`_meta["${META}"]: an object`)
    else {
      for (const k of Object.keys(meta)) if (!META_FIELDS.includes(k) && k !== '$comment') no(`_meta: unknown field "${k}"`)
      if (meta.category !== undefined && !CATEGORIES.includes(meta.category)) no(`_meta.category: one of ${CATEGORIES.join(', ')}`)
      const a = meta.auth
      if (a !== undefined) {
        if (!isObj(a) || !['oauth-app', 'account'].includes(a.kind)) no('_meta.auth.kind: oauth-app or account')
        else {
          for (const k of Object.keys(a)) if (!['kind', 'provider', 'help', 'url'].includes(k)) no(`_meta.auth: unknown field "${k}"`)
          if (a.kind === 'account' && !PROVIDERS.includes(a.provider)) no(`_meta.auth.provider: ${PROVIDERS.join(', ')}`)
          if (a.kind !== 'account' && a.provider !== undefined) no('_meta.auth.provider: only with kind account')
          if (a.kind === 'account' && origin !== 'builtin') no('_meta.auth: account sign-ins are Dreamshift setups only')
          if (a.help !== undefined && typeof a.help !== 'string') no('_meta.auth.help: text')
          if (a.url !== undefined && !/^https:\/\/\S+$/.test(String(a.url))) no('_meta.auth.url: an https address')
        }
      }
      if (meta.keys !== undefined && (!isObj(meta.keys) || !Object.entries(meta.keys).every(([n, k]) => UPPER.test(n) && isObj(k) && Object.keys(k).every(f => ['label', 'help', 'url', 'shared'].includes(f)) && (k.url === undefined || /^https:\/\/\S+$/.test(k.url))))) no('_meta.keys: { NAME: { label, help, url (https), shared } }')
      // Several accounts are no switch: every connector with a sign-in takes them (server/connectorcatalog.ts
      // takesAccounts). `accounts` only names the env that pins one account's address (Google, Microsoft).
      if (meta.accounts !== undefined && !(isObj(meta.accounts) && UPPER.test(meta.accounts.env ?? '') && Object.keys(meta.accounts).length === 1)) no('_meta.accounts: { env: NAME } (the env that pins the account address); every connector with a sign-in takes several accounts without it')
      if (meta.thisMachine !== undefined) {
        const t = meta.thisMachine
        if (origin !== 'builtin') no('_meta.thisMachine: only Dreamshift setups')
        else if (t !== true && !(isObj(t) && typeof t.command === 'string' && /^[A-Za-z0-9._-]+$/.test(t.command) && (t.args === undefined || strings(t.args)) && (t.env === undefined || (isObj(t.env) && Object.values(t.env).every(v => typeof v === 'string'))) && (t.launchArgs === undefined || (isObj(t.launchArgs) && Object.values(t.launchArgs).every(strings)))))
          no('_meta.thisMachine: true, or { command, args, env, launchArgs } for a program on this computer')
        if (isObj(t) && (j.remotes?.length || j.packages?.length)) no('_meta.thisMachine.command: only for a server.json without remotes and packages')
      }
      if (meta.platforms !== undefined) {
        if (origin !== 'builtin' || meta.thisMachine === undefined) no('_meta.platforms: only Dreamshift setups that run on this computer (thisMachine)')
        else if (!strings(meta.platforms) || !meta.platforms.length || !meta.platforms.every(x => PLATFORMS.includes(x))) no(`_meta.platforms: some of ${PLATFORMS.join(', ')}`)
      }
      if (meta.requires !== undefined && !strings(meta.requires)) no('_meta.requires: a list of commands')
      if (meta.note !== undefined && typeof meta.note !== 'string') no('_meta.note: text')
      if (meta.serviceDomain !== undefined && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(String(meta.serviceDomain))) no('_meta.serviceDomain: a domain (example.com)')
      for (const k of ['why', 'reason', 'beats']) if (meta[k] !== undefined && origin !== 'builtin') no(`_meta.${k}: only Dreamshift setups`)
    }
  }
  if (origin === 'builtin') {
    if (!WHY.includes(meta?.why)) no(`_meta.why: one of ${WHY.join(', ')} (kit/connectors/README.md)`)
    if (typeof meta?.reason !== 'string' || !meta.reason.trim()) no('_meta.reason: one line on what this setup adds')
    if (meta?.why === 'more-power' && !(meta.beats === null || (typeof meta.beats === 'string' && NAME.test(meta.beats)))) no('_meta.beats: the registry entry this setup beats (its name), or null when the registries have none')
    if (meta?.why !== 'more-power' && meta?.beats !== undefined) no('_meta.beats: only with why more-power')
  }
  if (errors.length) return errors
  // The reader's own refusals (an unknown {NAME}, a server it cannot run).
  let m
  try {
    m = fromRegistry(j, { origin })
  } catch (e) {
    return [e.message]
  }
  if (m.unsupported) errors.push(`cannot run: ${UNSUPPORTED_TEXT[m.unsupported] ?? m.unsupported}`)
  return errors
}

// ---------- Loading our setups and the team's files ----------

const cache = new Map()
function readDir(dir) {
  let files = []
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  } catch {
    return []
  }
  return files.map(f => {
    const file = path.join(dir, f)
    try {
      return { file, j: JSON.parse(fs.readFileSync(file, 'utf8')) }
    } catch (e) {
      return { file, error: `not JSON (${e.message})` }
    }
  })
}

/** Our setups (kit/connectors/*.json), source "dreamshift". Read once. */
export function builtinManifests({ dir = BUILTIN_DIR } = {}) {
  if (cache.has(dir)) return cache.get(dir)
  const out = []
  for (const { file, j, error } of readDir(dir)) {
    const errors = error ? [error] : checkServerJson(j, { origin: 'builtin', file })
    // A broken setup is a bug of ours (kit/test/manifests.test.mjs fails on it): left out, never a crash.
    if (errors.length) console.error(`taskdesk: ${path.basename(file)}: ${errors.join('; ')}`)
    else out.push(fromRegistry(j, { origin: 'builtin' }))
  }
  cache.set(dir, out)
  return out
}

/** The folders team server.json files come from, in this order (the first file of a name wins). */
export function teamDirs({ env = process.env, configDir = CONFIG_DIR, profiles } = {}) {
  profiles ??= readJson(path.join(configDir, 'config.json'), {})?.profiles
  const dirs = [path.join(configDir, 'connectors.d')]
  const server = env.TASKDESK_TEAM_CONNECTORS_DIR
  if (server && path.isAbsolute(server)) dirs.push(server)
  for (const p of Array.isArray(profiles) ? profiles : []) {
    const d = profileDir(p)
    if (d) dirs.push(path.join(d, 'connectors'))
  }
  return [...new Set(dirs)]
}

/** Team files ({ manifests, problems }): valid ones with source "team"; problems names each file left out. */
export function teamManifests(opts = {}) {
  const manifests = []
  const problems = []
  const seen = new Set()
  for (const dir of opts.dirs ?? teamDirs(opts)) {
    for (const { file, j, error } of readDir(dir)) {
      const errors = error ? [error] : checkServerJson(j, { origin: 'team' })
      if (errors.length) {
        problems.push({ file, errors })
        continue
      }
      if (seen.has(j.name)) continue
      seen.add(j.name)
      manifests.push({ ...fromRegistry(j, { origin: 'team' }), file })
    }
  }
  return { manifests, problems }
}

/** Our setups, then the team's files. */
export function allManifests(opts = {}) {
  return [...builtinManifests(opts.builtinDir ? { dir: opts.builtinDir } : {}), ...teamManifests(opts).manifests]
}

/**
 * The entry a saved connector was made from (our setup by `recipe`, a team file by `manifest`), or null. Null is
 * normal: a setup we dropped because the registry has an equal entry (notion, stripe …) leaves its saved connectors
 * as they are, and everything that reads them (list, describe, refreshFromRecipes, doctor, the gateway) goes on
 * without one.
 */
export function manifestOf(c, opts) {
  if (!c) return null
  if (c.recipe) return builtinManifests(opts).find(m => m.id === c.recipe) ?? null
  if (c.source === 'team' && c.manifest) return teamManifests(opts).manifests.find(m => m.registryName === c.manifest || m.id === c.manifest) ?? null
  return null
}

/** Whether a saved connector (or catalog entry) was made from this entry: setup, team file, registry name or address. */
export function madeFrom(m, c) {
  const url = c.url ?? c.server?.url
  if (m.source === 'dreamshift') return c.recipe === m.id || (!!m.server.url && !!url && !c.recipe && bare(url).toLowerCase() === bare(m.server.url).toLowerCase())
  if (m.source === 'team' && c.source === 'team') return c.manifest === m.registryName || c.manifest === m.id
  const sameSource = c.source === m.source || (!!c.server && m.source === 'team' && c.source === 'registry')
  return (sameSource && !!m.registryName && c.registryName === m.registryName) || (!!m.server.url && !!url && bare(url).toLowerCase() === bare(m.server.url).toLowerCase())
}

/**
 * `taskdesk catalog --json`: our setups and the team's entries (files and team registries, `extra`), each with the
 * names it is connected as (`connected`).
 */
export function catalogEntries(_names, connectors = {}, opts = {}, extra = []) {
  return [...allManifests(opts), ...extra].map(m => {
    const connected = Object.entries(connectors)
      .filter(([, c]) => madeFrom(m, c))
      .map(([n]) => n)
    const { file: _file, ...rest } = m
    return { ...rest, connected }
  })
}

/** `taskdesk add <x>`: a server.json file (a path to an existing .json) or an https address of one (ends in .json). */
export function isManifestRef(input) {
  if (typeof input !== 'string' || !/\.json$/i.test(input.split(/[?#]/)[0])) return false
  if (/^https:\/\//.test(input)) return true
  return !/^[a-z]+:\/\//i.test(input) && fs.existsSync(path.resolve(input))
}

/**
 * One server.json from a file or an https address, checked by the team rules; null when an address does not answer
 * a server.json (then it is an MCP server's address after all). Source "team" for a file, "url" for an address.
 */
export async function loadManifestRef(input, { f = fetch } = {}) {
  let j
  const remote = /^https:\/\//.test(input)
  if (remote) {
    try {
      const res = await f(input, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' }, redirect: 'error' })
      if (!res.ok) return null
      const text = await res.text()
      if (text.length > 256 * 1024) return null
      j = JSON.parse(text)
    } catch {
      return null
    }
    if (!isObj(j) || typeof j.name !== 'string' || !('version' in j)) return null
  } else {
    try {
      j = JSON.parse(fs.readFileSync(path.resolve(input), 'utf8'))
    } catch (e) {
      throw new Error(`${input}: not a server.json (${e.message})`)
    }
  }
  const errors = checkServerJson(j, { origin: 'team' })
  if (errors.length) throw new Error(`${input}: ${errors.join('; ')}`)
  // An address is anyone's: its keys get names of their own, like a registry entry's (FOREIGN_KEY_PREFIX).
  const m = fromRegistry(j, { origin: 'team', foreign: remote })
  return remote ? { ...m, source: 'url' } : { ...m, file: path.resolve(input) }
}

/** What `server/computerimport.ts` checks a local connector against: each setup's command and arguments. */
export function builtinRuns(opts) {
  return builtinManifests(opts)
    .map(m => (m.server.package || m.server.command ? (({ command, args }) => [command, ...args])(runOf(m.server)) : null))
    .filter(Boolean)
}

// ---------- An entry → a connector ----------

/** How a stdio server starts: npx/uvx with the pinned package, or a setup's own program. */
function runOf(s) {
  if (s.command) return { command: s.command, args: [...(s.args ?? [])] }
  const p = s.package
  const spec = `${p.name}@${p.version}`
  const named = a => a === p.name || a.startsWith(`${p.name}@`) || a.startsWith(`${p.name}==`)
  // Runtime arguments that name the package itself (npx -p pkg bin) get the pinned version instead of "latest".
  const rt = (s.runtimeArgs ?? []).filter(a => !(p.type === 'npm' && (a === '-y' || a === '--yes'))).map(a => (named(a) ? spec : a))
  const pkg = rt.includes(spec) ? [] : [spec]
  return p.type === 'npm' ? { command: 'npx', args: ['-y', ...rt, ...pkg, ...(s.args ?? [])] } : { command: 'uvx', args: [...rt, ...pkg, ...(s.args ?? [])] }
}

/** An entry's server in the shape connectors.json keeps (type, url and headers, or command, args, env, launchArgs). */
export function savedServer(s) {
  if (s.url) return { type: s.transport, url: s.url, ...(s.headers ? { headers: { ...s.headers } } : {}) }
  const run = runOf(s)
  return { type: 'stdio', command: run.command, args: run.args, ...(s.env ? { env: { ...s.env } } : {}), ...(s.launchArgs ? { launchArgs: structuredClone(s.launchArgs) } : {}) }
}

export const UNSUPPORTED_TEXT = {
  oci: 'it runs as a container image (oci), which Dreamshift does not start',
  mcpb: 'it comes as an MCP bundle (mcpb), which Dreamshift does not start',
  cargo: 'it comes as a Rust crate (cargo), which Dreamshift does not start',
  nuget: 'it comes as a .NET package (nuget), which Dreamshift does not start',
  'local-http': 'its package runs a local web server instead of stdio, which Dreamshift does not start',
  'key-in-url': 'it takes its key in the address, which Dreamshift does not store there',
  'loose-version': 'its package names no exact version, and Dreamshift only runs exact versions',
  none: 'it names neither a server address nor a package',
}
export const unsupportedText = m => `${m.title ?? m.id}: ${UNSUPPORTED_TEXT[m.unsupported] ?? `not supported (${m.unsupported})`}.`

const suffixOf = label => (label ? `_${label.toUpperCase().replace(/-/g, '_')}` : '')

/**
 * The connector (as connectors.json keeps it) an entry makes, without saving or asking anything:
 * { c, help: { KEY: help }, keys: [key names, account-suffixed], vars: [names], missingVars: [names] }.
 * label: the --account part (its own keys get _LABEL, shared keys stay); email: --email (an entry with
 * `account.env` pins it there); vars: { NAME: value } (--var).
 */
export function connectorFrom(m, { label = null, email, vars = {}, lenient = false } = {}) {
  if (m.unsupported) throw new Error(`Cannot add ${unsupportedText(m)}`)
  const defs = m.vars ?? []
  // lenient: a saved connector brought up to date (refreshFromRecipes) keeps going when its entry dropped a var.
  if (lenient) vars = Object.fromEntries(Object.entries(vars).filter(([n]) => defs.some(v => v.name === n)))
  for (const n of Object.keys(vars)) if (!defs.some(v => v.name === n)) throw new Error(`--var ${n}: ${m.id} takes ${defs.length ? defs.map(v => v.name).join(', ') : 'no vars'}`)
  const values = {}
  const missingVars = []
  // A value never becomes a key lookup (${OTHER_KEY} sent to this server) or a second line: neither one
  // typed in nor the entry's own default (an entry from the registry or an address is not ours).
  const unsafe = s => /\$\{|[\r\n\0]/.test(s)
  for (const v of defs) {
    const given = vars[v.name]
    if (given != null && given !== '') {
      const s = String(given)
      if (unsafe(s)) throw new Error(`--var ${v.name}: no "\${" and no line breaks`)
      if (v.choices?.length && !v.choices.includes(s)) throw new Error(`--var ${v.name}: one of ${v.choices.join(', ')}`)
      values[v.name] = s
    } else if (v.default != null) {
      if (unsafe(String(v.default))) throw new Error(`${m.id}: the default of ${v.name} has "\${" or a line break; give it with --var ${v.name}=…`)
      values[v.name] = String(v.default)
    } else if (v.required === false) values[v.name] = ''
    else missingVars.push(v.name)
  }
  const sfx = suffixOf(label)
  const own = new Set((m.auth.keys ?? []).filter(k => !k.shared).map(k => k.name))
  const sub = t => (typeof t === 'string' ? t.replace(/\$\{([A-Za-z0-9_]+)\}/g, (all, n) => (n in values ? values[n] : own.has(n) && sfx ? `\${${n}${sfx}}` : all)) : t)
  const subMap = o => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sub(v)]))
  const s = m.server
  const origin =
    m.source === 'dreamshift' ? { source: 'recipe', recipe: m.id } : m.source === 'team' ? { source: 'team', manifest: m.registryName, title: m.title } : m.source === 'url' ? { source: 'url', title: m.title } : { source: 'registry', registryName: m.registryName, title: m.title }
  if (m.source !== 'dreamshift' && m.registryName && !origin.registryName) origin.registryName = m.registryName
  let c
  if (s.url) {
    c = { ...origin, type: s.transport, url: sub(s.url) }
    if (s.headers && Object.keys(s.headers).length) c.headers = subMap(s.headers)
  } else {
    const run = runOf(s)
    c = { ...origin, type: 'stdio', command: run.command, args: run.args.map(sub) }
    if (s.env && Object.keys(s.env).length) c.env = subMap(s.env)
    if (s.launchArgs) c.launchArgs = structuredClone(s.launchArgs)
    const requires = m.requires ?? (s.package ? [run.command] : [])
    if (requires.length) c.requires = [...requires]
  }
  if (m.account) {
    // One sign-in per instance: the address pins it (Google: USER_GOOGLE_EMAIL, Microsoft: MS365_MCP_EXPECTED_USERNAME).
    if (label && !email) throw new Error(`${m.id} --account ${label} also needs --email <the address to log in with>`)
    if (email) c.env = { ...c.env, [m.account.env]: email }
  }
  if (m.thisMachine) c.thisMachine = true
  const help = {}
  for (const k of m.auth.keys ?? []) {
    const n = own.has(k.name) ? `${k.name}${sfx}` : k.name
    help[n] = [k.label, k.help].filter(Boolean).join(': ') + (k.url ? ` (${k.url})` : '')
  }
  const texts = [c.url, ...(c.args ?? []), ...Object.values(c.env ?? {}), ...Object.values(c.headers ?? {})].filter(Boolean)
  const keys = [...new Set(texts.flatMap(placeholdersIn))].filter(n => !BUILTIN_PLACEHOLDERS.includes(n) && !defs.some(v => v.name === n))
  if (Object.keys(values).length) c.vars = values
  return { c, help, keys, vars: defs.map(v => v.name), missingVars }
}

// ---------- The reader ----------

/**
 * The connector name for a registry entry: its title without "mcp"/"server" words (figma-mcp-server → figma), or,
 * when nothing is left (Cloudflare, Notion, Stripe … all have the title "mcp"), the publisher from the namespace
 * (com.cloudflare.mcp/mcp → cloudflare, io.github.zoom/… → zoom). Never the bare "mcp": a second such service would
 * overwrite the first.
 */
export function registryId(registryName, title = '') {
  const words = slug(title).split('-').filter(w => w && !['mcp', 'server', 'remote'].includes(w))
  if (words.length) return words.join('-').slice(0, 80).replace(/-+$/, '')
  const labels = (registryName.split('/')[0] ?? '').toLowerCase().split('.')
  const owner = registryName.startsWith('io.github.') ? labels[2] : labels[1]
  return slug(owner || registryName.split('/').pop() || registryName).slice(0, 80).replace(/-+$/, '') || 'connector'
}

/**
 * A readable title for an entry without one: its name part without "mcp"/"server" words, in title case
 * (com.example/figma-mcp-server → "Figma"); when nothing is left (com.notion/mcp), the publisher (→ "Notion").
 */
export function titleOf(registryName) {
  const part = registryName.split('/')[1] ?? ''
  const words = slug(part).split('-').filter(w => w && !['mcp', 'server', 'remote'].includes(w))
  const base = words.length ? words : [registryId(registryName)]
  return base.join(' ').replace(/\b[a-z]/g, c => c.toUpperCase())
}

/**
 * The publisher's name from a namespace (com.notion → notion, io.github.zoom → zoom) and, when the registry verified
 * a domain for it (DNS or HTTP; never io.github.*), that domain (com.notion → notion.com).
 */
export function publisherOf(registryName) {
  const ns = registryName.split('/')[0].toLowerCase()
  const labels = ns.split('.')
  const github = ns.startsWith('io.github.')
  const out = { name: (github ? labels[2] : labels[1]) || ns }
  if (!github && labels.length >= 2) out.domain = [...labels].reverse().join('.')
  return out
}

/**
 * An entry's category from words in its title, name and description; the first that fits wins, else "other". Only a
 * guess for the catalog's filter: a setup or team file names its own (_meta category).
 */
const CATEGORY_WORDS = [
  ['money', /\b(payments?|invoices?|invoicing|accounting|bank(ing)?|stripe|paypal|finance|financial|expenses?|billing|crypto|wallet|ledger)\b/],
  ['sales', /\b(crm|sales|leads?|hubspot|salesforce|pipedrive|zendesk|intercom|freshdesk|marketing|email campaigns?|newsletter|ads|advertising|seo|customer support|customer service|support tickets?|help ?desk|help ?center)\b/],
  ['code', /\b(github|gitlab|bitbucket|git|code|coding|repos?|repository|repositories|pull requests?|ci|cd|devops|sentry|debug(ging)?|ide|npm|pypi|compiler|lint)\b/],
  ['cloud', /\b(aws|azure|gcp|google cloud|cloudflare|vercel|netlify|kubernetes|k8s|docker|terraform|serverless|hosting|deploy(ments?)?|infrastructure|dns)\b/],
  ['data', /\b(databases?|sql|postgres(ql)?|mysql|mongodb|redis|supabase|bigquery|snowflake|analytics|data warehouse|spreadsheets?|csv|metrics|vector|monitoring|observability|logs|logging|dashboards?|traces|tracing|pagerduty|datadog|grafana|incidents?|on ?call)\b/],
  ['tasks', /\b(tasks?|todos?|issues?|tickets?|projects?|jira|linear|asana|trello|clickup|kanban|sprints?)\b/],
  ['design', /\b(design|figma|canva|images?|photos?|videos?|graphics|ui|ux|diagrams?|illustrations?)\b/],
  ['web', /\b(browser|web search|search engine|scrap(e|ing|er)|crawl(er|ing)?|websites?|urls?|news|weather|maps?)\b/],
  ['auto', /\b(automation|workflows?|zapier|n8n|make com|ifttt|integrations?|webhooks?)\b/],
  ['work', /\b(email|mail|calendar|meetings?|notes?|docs?|documents?|notion|slack|teams|chat|messages?|drive|files?|wiki|knowledge)\b/],
]
export function categoryOf(text) {
  // Dots, dashes and slashes become spaces before the words above are matched: make.com is matched as "make com".
  const t = String(text).toLowerCase().replace(/[-_/.]+/g, ' ')
  return CATEGORY_WORDS.find(([, re]) => re.test(t))?.[0] ?? 'other'
}

/** UPPER_CASE for a key or var name: "api-host" → API_HOST. */
export const up = s => {
  const x = String(s).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return /^[A-Z]/.test(x) ? x : `V_${x}`
}

/**
 * The one reader: a server.json (the `server` of a registry answer, the whole item `{ server, _meta }`, one of our
 * setups or a team file) as the entry the kit works with. A remote (streamable-http first, then sse) wins over a
 * package; npm and pypi packages run with npx/uvx at the published version. Template variables (`{name}` in a remote's
 * URL or headers, in package and runtime arguments, environment variables) become `vars` (a value the person gives)
 * or `auth.keys` (isSecret), instead of being dropped. A registry entry's key names carry its id and FOREIGN_KEY_PREFIX
 * (MCP_NOTION_TOKEN), so two servers never share a key and a registry entry never gets one of ours; in our setups
 * and team files an UPPER_SNAKE variable is the key's name as it is ({LINEAR_API_KEY}), so keys people already stored
 * keep their names. opts.foreign: a team-rules manifest from an address, keyed like a registry entry. An entry Dreamshift cannot start (only oci, mcpb,
 * cargo or nuget packages, …) is still read, marked `unsupported` with the reason, so a catalog can leave it out and
 * `add` refuses it with that reason. origin: 'registry' (the default; _meta is not read), 'team' or 'builtin'.
 */
export function fromRegistry(serverJson, opts = {}) {
  const origin = ['builtin', 'team'].includes(opts?.origin) ? opts.origin : 'registry'
  // foreign: a team-rules manifest whose source is outside the team (an https address), keyed like a registry entry.
  const foreign = origin === 'registry' || opts?.foreign === true
  const server = serverJson?.server && !serverJson.name ? serverJson.server : serverJson
  if (!isObj(server) || typeof server.name !== 'string') throw new Error('fromRegistry: not a server.json')
  const name = server.name
  const meta = origin === 'registry' ? {} : isObj(server._meta?.[META]) ? server._meta[META] : {}
  const title = server.title || titleOf(name)
  // Without a title, the name part names it as it names the title (io.github.alice/weather → weather, not alice).
  const id = origin === 'builtin' ? name.split('/')[1] : registryId(name, server.title || titleOf(name))
  const keys = new Map()
  const vars = new Map()
  // A foreign entry's key always carries its id (API_KEY → MCP_WEATHER_API_KEY, NOTES_TOKEN of notes → MCP_NOTES_NOTES_TOKEN),
  // so a second server that reads the same env name never gets the first one's key without asking.
  const keyName = x => (!foreign && UPPER.test(x) ? x : `${up(id)}_${up(x)}`)
  const key = (base, info = {}, raw = base) => {
    const n = foreign ? `${FOREIGN_KEY_PREFIX}${base}` : base
    if (!foreign && base.startsWith(FOREIGN_KEY_PREFIX)) throw new Error(`\${${base}}: key names starting with ${FOREIGN_KEY_PREFIX} are kept for registry entries`)
    if (!keys.has(n)) keys.set(n, { name: n, base, raw, ...(info.description ? { help: info.description } : {}) })
    return `\${${n}}`
  }
  const variable = (n, info = {}) => {
    if (!vars.has(n)) {
      const v = { name: n }
      if (info.description) v.help = info.description
      if (info.default != null) v.default = String(info.default)
      // A template variable must be filled unless it has a default or says it is optional.
      v.required = info.isRequired === true || (info.isRequired === undefined && info.default == null)
      if (Array.isArray(info.choices) && info.choices.length) v.choices = info.choices.map(String)
      vars.set(n, v)
    }
    return `\${${n}}`
  }
  /**
   * `{x}` in a value → ${KEY} or ${VAR}. defs: the input's own `variables`, then the remote's. secret: the whole
   * input is secret. Returns null when an optional part has no value (the argument is then left out).
   */
  const template = (value, defs, { secret = false, optional = false } = {}) => {
    const s = String(value)
    if (optional) {
      for (const [, x] of s.matchAll(/\{([A-Za-z0-9_.-]+)\}/g)) {
        if (origin === 'builtin' && BUILTIN_PLACEHOLDERS.includes(x)) continue
        const d = defs?.[x] ?? {}
        if (d.default == null && d.isRequired !== true) return null
      }
    }
    return s.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_, x) => {
      if (origin === 'builtin' && BUILTIN_PLACEHOLDERS.includes(x)) return `\${${x}}`
      const d = defs?.[x] ?? {}
      return secret || d.isSecret ? key(keyName(x), d, x) : variable(up(x), d)
    })
  }
  const remotes = Array.isArray(server.remotes) ? server.remotes : []
  const remote = remotes.find(r => r?.type === 'streamable-http') ?? remotes.find(r => r?.type === 'sse')
  const packages = Array.isArray(server.packages) ? server.packages : []
  const pkg = packages.find(p => ['npm', 'pypi'].includes(p?.registryType) && (p.transport?.type ?? 'stdio') === 'stdio')
  const machine = origin === 'builtin' && isObj(meta.thisMachine) ? meta.thisMachine : null
  let unsupported
  const s = {}
  if (machine && !remotes.length && !packages.length) {
    // A program on this computer (one of our setups only): the standard has no way to say "run this command".
    s.transport = 'stdio'
    s.command = machine.command
    if (machine.args?.length) s.args = [...machine.args]
    if (machine.env && Object.keys(machine.env).length) s.env = { ...machine.env }
    if (machine.launchArgs) s.launchArgs = structuredClone(machine.launchArgs)
  } else if (remote && typeof remote.url === 'string') {
    s.transport = remote.type === 'sse' ? 'sse' : 'http'
    const urlDefs = remote.variables ?? {}
    if (/\{[^}]+\}/.test(remote.url) && Object.entries(urlDefs).some(([x, d]) => d?.isSecret && remote.url.includes(`{${x}}`))) unsupported = 'key-in-url'
    s.url = template(remote.url, urlDefs)
    const headers = {}
    for (const h of Array.isArray(remote.headers) ? remote.headers : []) {
      if (!h?.name) continue
      const defs = { ...urlDefs, ...(h.variables ?? {}) }
      if (h.value != null && /\{[^}]+\}/.test(h.value)) {
        const v = template(h.value, defs, { secret: !!h.isSecret, optional: !h.isRequired && !h.isSecret })
        if (v != null) headers[h.name] = v
      } else if (h.value != null && !h.isSecret) headers[h.name] = String(h.value)
      // "Authorization" without a template is a bearer token: store just the token.
      else if (/^authorization$/i.test(h.name)) headers[h.name] = `Bearer ${key(`${up(id)}_TOKEN`, h)}`
      else if (h.isSecret) headers[h.name] = key(keyName(h.name), h, h.name)
      else if (h.isRequired || h.default != null) headers[h.name] = variable(up(h.name), h)
    }
    if (Object.keys(headers).length) s.headers = headers
  } else if (pkg) {
    s.transport = 'stdio'
    s.package = { type: pkg.registryType, name: String(pkg.identifier ?? ''), version: String(pkg.version ?? '') }
    // Supply chain: only an exact version runs (never "latest" or a range).
    if (!EXACT_VERSION.test(s.package.version)) unsupported = 'loose-version'
    const args = list => {
      const out = []
      for (const a of Array.isArray(list) ? list : []) {
        if (!isObj(a)) continue
        // The argument's own value, else its valueHint (positional) or flag name (named) as a variable to fill.
        const hint = a.type === 'named' ? String(a.name ?? '').replace(/^-+/, '') : a.valueHint
        const value = a.value != null ? String(a.value) : hint ? `{${hint}}` : null
        const defs = { ...(a.variables ?? {}), ...(a.value == null && hint ? { [hint]: a } : {}) }
        const v = value == null ? null : template(value, defs, { secret: !!a.isSecret, optional: a.isRequired !== true })
        if (v == null) continue
        if (a.type === 'named') out.push(String(a.name), v)
        else out.push(v)
      }
      return out
    }
    const rt = args(pkg.runtimeArguments)
    const pa = args(pkg.packageArguments)
    if (rt.length) s.runtimeArgs = rt
    if (pa.length) s.args = pa
    const env = {}
    for (const e of Array.isArray(pkg.environmentVariables) ? pkg.environmentVariables : []) {
      if (!e?.name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name)) continue
      const own = UPPER.test(e.name) ? e.name : up(e.name)
      if (e.value != null && /\{[^}]+\}/.test(e.value)) {
        const v = template(e.value, e.variables, { secret: !!e.isSecret, optional: !e.isRequired && !e.isSecret })
        if (v != null) env[e.name] = v
      } else if (e.value != null && !e.isSecret) env[e.name] = String(e.value)
      else if (e.isSecret) env[e.name] = key(keyName(e.name), e, e.name)
      else if (e.isRequired || e.default != null) env[e.name] = variable(own, e)
    }
    if (Object.keys(env).length) s.env = env
  } else {
    // Nothing Dreamshift can start: say what it is.
    const other = packages.find(p => p?.registryType)
    unsupported = other ? ((other.transport?.type ?? 'stdio') !== 'stdio' && ['npm', 'pypi'].includes(other.registryType) ? 'local-http' : String(other.registryType)) : 'none'
    s.transport = 'stdio'
    if (other) s.package = { type: String(other.registryType), name: String(other.identifier ?? ''), version: String(other.version ?? '') }
  }
  // A {NAME} our setup or a team file uses but never declares is a mistake there, not a value to ask for.
  if (origin !== 'registry') {
    const declared = new Set([...keys.keys(), ...vars.keys()])
    for (const n of new Set([s.url, ...Object.values(s.headers ?? {}), ...Object.values(s.env ?? {}), ...(s.args ?? []), ...(s.runtimeArgs ?? [])].filter(x => typeof x === 'string').flatMap(placeholdersIn)))
      if (!declared.has(n) && !(origin === 'builtin' && BUILTIN_PLACEHOLDERS.includes(n))) throw new Error(`\${${n}} is neither a secret nor a value`)
  }

  // Keys: their labels, key pages and sharing from _meta (the help is the standard's description).
  const keyMeta = isObj(meta.keys) ? meta.keys : {}
  const keyList = [...keys.values()].map(({ base, raw, ...k }) => {
    const x = keyMeta[raw] ?? keyMeta[base] ?? {}
    return { ...k, ...(x.label ? { label: x.label } : {}), ...(x.help && !k.help ? { help: x.help } : {}), ...(x.url ? { url: x.url } : {}), ...(x.shared ? { shared: true } : {}) }
  })
  const auth = { kind: keyList.length ? 'key' : s.url ? 'oauth' : 'none' }
  if (keyList.length) auth.keys = keyList
  if (isObj(meta.auth) && ['oauth-app', 'account'].includes(meta.auth.kind)) {
    auth.kind = meta.auth.kind
    if (meta.auth.kind === 'account' && origin === 'builtin' && PROVIDERS.includes(meta.auth.provider)) auth.provider = meta.auth.provider
    if (typeof meta.auth.help === 'string') auth.help = meta.auth.help
    if (typeof meta.auth.url === 'string' && /^https:\/\//.test(meta.auth.url)) auth.url = meta.auth.url
  }

  const iconSrc = (Array.isArray(server.icons) ? server.icons : []).find(i => typeof i?.src === 'string' && /^https:\/\/\S+$/.test(i.src) && (/^image\/(svg\+xml|png|jpeg|jpg|webp)$/.test(i.mimeType ?? '') || /\.(svg|png|jpe?g|webp)(\?|$)/i.test(i.src)))?.src
  const ownIcon = origin === 'builtin' && iconSrc?.startsWith(BUILTIN_ICONS) ? iconSrc.slice(BUILTIN_ICONS.length) : null
  const icon = ownIcon && /^[a-z0-9][a-z0-9._-]*\.(svg|png)$/.test(ownIcon) ? ownIcon : iconSrc
  const repository = isObj(server.repository) && typeof server.repository.url === 'string' && /^https:\/\/\S+$/.test(server.repository.url) ? server.repository.url : undefined
  const websiteUrl = typeof server.websiteUrl === 'string' && /^https?:\/\/\S+$/.test(server.websiteUrl) ? server.websiteUrl : undefined
  const thisMachine = origin === 'builtin' && (meta.thisMachine === true || !!machine)
  const publisher = publisherOf(name)
  const m = {
    id,
    title,
    about: String(server.description ?? '').slice(0, 300),
    publisher,
    ...(icon ? { icon } : {}),
    category: CATEGORIES.includes(meta.category)
      ? meta.category
      : [
          categoryOf(`${title} ${name.split('/')[1] ?? ''} ${publisher.domain ?? ''}`),
          categoryOf(server.description ?? ''),
        ].find(c => c !== 'other') ?? 'other',
    registryName: name,
    ...(server.version ? { version: String(server.version) } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(repository ? { repository } : {}),
    ...(typeof meta.serviceDomain === 'string' ? { serviceDomain: meta.serviceDomain } : {}),
    server: s,
    auth,
    ...(vars.size ? { vars: [...vars.values()] } : {}),
    ...(isObj(meta.accounts) && UPPER.test(meta.accounts.env ?? '') ? { account: { env: meta.accounts.env } } : {}),
    ...(thisMachine ? { thisMachine: true } : {}),
    ...(thisMachine && strings(meta.platforms) && meta.platforms.length ? { platforms: meta.platforms.filter(x => PLATFORMS.includes(x)) } : {}),
    ...(strings(meta.requires) && meta.requires.length ? { requires: [...meta.requires] } : {}),
    ...(typeof meta.note === 'string' ? { note: meta.note } : {}),
    ...(origin === 'builtin' && WHY.includes(meta.why) ? { setup: { why: meta.why, reason: String(meta.reason ?? ''), ...(meta.why === 'more-power' ? { beats: meta.beats ?? null } : {}) } } : {}),
    ...(unsupported ? { unsupported } : {}),
    source: origin === 'builtin' ? 'dreamshift' : origin,
  }
  return m
}

/** Whether a registry answer's item is a current one (isLatest and active); items without the registry's _meta count. */
export function currentEntry(item) {
  const o = item?._meta?.['io.modelcontextprotocol.registry/official']
  return !o || (o.isLatest !== false && (o.status ?? 'active') === 'active')
}

/**
 * Whether two entries are the same server: the same remote address or the same npm/pypi package. A setup of ours
 * stands in the catalog for the registry entries it is the same server as (the registry entry is left out there).
 */
export function sameServer(a, b) {
  const ua = bare(a?.server?.url).toLowerCase()
  if (ua && ua === bare(b?.server?.url).toLowerCase()) return true
  // packageKey reads a PyPI name as PyPI does (case insensitive, - _ . are one), so Workspace_MCP is workspace-mcp.
  const pa = packageKey(a?.server?.package)
  return !!pa && pa === packageKey(b?.server?.package)
}

/** Whether a manifest can run for a person whose connectors run on `platform` (Node's `process.platform`): never an
 *  `unsupported` one, and a `thisMachine` setup only on the platforms it names. */
export function runsOn(m, platform = process.platform) {
  if (!m || m.unsupported) return false
  return !m.thisMachine || !Array.isArray(m.platforms) || !m.platforms.length || m.platforms.includes(platform)
}
