// GitHub sign-in through Dreamshift's own GitHub App ("Dreamshift Agents", github.com/apps/taskdesk-agents) instead of the
// GitHub CLI's OAuth app. The CLI's login always asks for `repo` (every repository the person can reach), `read:org`
// and `gist`; a GitHub App's user token only reaches the repositories the person picks when they install the app, and
// only with the app's permissions (contents, pull requests, issues, workflows, actions, statuses: write; checks: read; repository creation; starring; no administration).
//
//   taskdesk github login     device code sign-in (prints the code and github.com/login/device), then the repo choice
//   taskdesk github refresh   renews the token when it ends within the hour (Dreamshift runs it every 30 minutes); on a
//                             server (--only-app) it also signs out any other GitHub login of gh: there the app is the
//                             only way (a security rule, so agents never hold unlimited GitHub access). A person's own
//                             computer keeps the login they chose.
//   taskdesk github status    who is signed in, until when, and which repositories the token reaches
//   taskdesk github app       which GitHub App the sign-in uses; `app set --slug <s> --client-id <id>` uses the
//                             person's own app instead (self-hosting), `app reset` goes back to Dreamshift Agents
//   taskdesk github logout    signs out: gh forgets every github.com account and the app's token file goes (Settings ›
//                             Connectors › GitHub › Sign out, the person's own click). git's credential helper stays
//                             (it only asks gh, which then has nothing: git cannot fall back to other saved
//                             credentials), and so do the GitHub App setting, the github connector (no token: it
//                             reaches nothing) and the repositories picked on GitHub; the next sign-in uses them again.
//
// The token goes to the GitHub CLI (`gh auth login --with-token`) and git uses it through `gh auth setup-git`, so every
// tool that used the CLI's login before keeps working. User tokens last 8 hours; the refresh token (6 months) renews
// them. A device flow token renews without the client secret, so nothing secret ships with Dreamshift.
//
// Own GitHub App: a person (or a self-hosted server's people) can use a GitHub App of their own instead of Dreamshift
// Agents: its slug and client ID (device flow enabled, no secret) in github-app-config.json next to the token. A token
// belongs to the app that issued it: changing the app drops the saved token (and gh's copy of it), and `refresh`
// never sends a refresh token to another client ID than the one recorded with it (`client_id` in the record; records
// from before it were made by Dreamshift Agents). docs/github-app.md.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { CONFIG_DIR } from './util.mjs'
import { DEFAULT_APP, appProblem, installUrl } from './githubapp.mjs'

export { DEFAULT_APP, appProblem, installUrl }
/** The default app (older name); `appFor()` gives the one a person uses. */
export const APP = DEFAULT_APP
/** The default app's install page. */
export const INSTALL_URL = installUrl(DEFAULT_APP)
export const TOKEN_FILE = path.join(CONFIG_DIR, 'github-app.json')
/** The person's own GitHub App (slug + client ID), next to the token file. */
export const APP_CONFIG = 'github-app-config.json'
const appConfigOf = (file = TOKEN_FILE) => path.join(path.dirname(file), APP_CONFIG)

/** The GitHub App the sign-in uses: the person's own when one is set (and valid), else Dreamshift Agents. */
export function appFor(file = TOKEN_FILE) {
  try {
    const c = JSON.parse(fs.readFileSync(appConfigOf(file), 'utf8'))
    const app = { slug: String(c?.slug ?? '').trim(), clientId: String(c?.clientId ?? '').trim() }
    if (!appProblem(app) && app.clientId !== DEFAULT_APP.clientId) return { ...app, own: true }
  } catch {}
  return { ...DEFAULT_APP, own: false }
}

/** The client ID a saved token belongs to (records from before `client_id` came from Dreamshift Agents). */
export const tokenClientId = t => (typeof t?.client_id === 'string' && t.client_id ? t.client_id : DEFAULT_APP.clientId)

/**
 * Sets the person's own GitHub App (`app` = { slug, clientId }) or goes back to Dreamshift Agents (`app` = null).
 * Another client ID than the one of the saved token signs out: the token file goes, and gh forgets the token when it
 * is the one gh holds (another app's token must not keep working in git and gh). Returns the app now in use, whether
 * it changed and `signedOut`.
 */
export function setApp(app, { file = TOKEN_FILE, cli = ghCli } = {}) {
  const conf = appConfigOf(file)
  let next = null
  if (app) {
    next = { slug: String(app.slug ?? '').trim(), clientId: String(app.clientId ?? '').trim() }
    const bad = appProblem(next)
    if (bad) throw new Error(bad)
  }
  const before = appFor(file)
  if (next && next.clientId !== DEFAULT_APP.clientId) {
    fs.mkdirSync(path.dirname(conf), { recursive: true, mode: 0o700 })
    const tmp = `${conf}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, conf)
  } else {
    fs.rmSync(conf, { force: true })
  }
  const now = appFor(file)
  const t = loadToken(file)
  let signedOut = false
  if (t && tokenClientId(t) !== now.clientId) {
    signedOut = true
    try {
      if (t.login && cli.token() === t.access_token) cli.logout(t.login)
    } catch {}
    fs.rmSync(file, { force: true })
  }
  return { app: now, changed: before.clientId !== now.clientId || before.slug !== now.slug, signedOut }
}
const RENEW_BEFORE_MS = 60 * 60_000

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** How long one request to GitHub may take: a stalled one must not hold the renewal for good. */
const REQUEST_MS = 30_000

async function post(url, params, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    method: 'POST',
    signal: AbortSignal.timeout(REQUEST_MS),
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'taskdesk' },
    body: new URLSearchParams(params).toString(),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok && !body.error) throw new Error(`GitHub answered ${res.status}`)
  return body
}

async function api(token, route, fetchImpl = fetch) {
  const res = await fetchImpl(`https://api.github.com${route}`, {
    signal: AbortSignal.timeout(REQUEST_MS),
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'taskdesk', 'X-GitHub-Api-Version': '2022-11-28' },
  })
  if (!res.ok) throw new Error(`GitHub ${route}: ${res.status}`)
  return res.json()
}

/** The saved token record, or null. */
export function loadToken(file = TOKEN_FILE) {
  try {
    const t = JSON.parse(fs.readFileSync(file, 'utf8'))
    return t && typeof t.access_token === 'string' ? t : null
  } catch {
    return null
  }
}

function saveToken(t, file = TOKEN_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(t, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/**
 * The key name connectors use for the app's token: `Authorization: Bearer ${GITHUB_APP_TOKEN}`. It is not in the key
 * store; the kit and the gateway read it from the person's github-app.json each call (`appTokenAt`), so the connector
 * always gets the token Dreamshift renewed last and reaches the same repositories as gh and git.
 */
export const APP_TOKEN_KEY = 'GITHUB_APP_TOKEN'

/** The app's current access token in a person's config folder, or null when there is none or it has ended. */
export function appTokenAt(dir = CONFIG_DIR, now = Date.now()) {
  const t = loadToken(path.join(dir, 'github-app.json'))
  if (!t) return null
  return t.expires_at && t.expires_at <= now ? null : t.access_token
}

/** GitHub's own MCP server, signed in with the app's token: the one GitHub connector of a person. */
export const CONNECTOR_NAME = 'github'
export const MCP_URL = 'https://api.githubcopilot.com/mcp/'
export const appConnector = () => ({
  source: 'github-app',
  registryName: 'io.github.github/github-mcp-server',
  trust: 'vendor',
  title: 'GitHub',
  type: 'http',
  url: MCP_URL,
  headers: { Authorization: `Bearer \${${APP_TOKEN_KEY}}` },
})

/** A connector that talks to GitHub's MCP server (any name, any key). */
export const isGithubMcp = c => {
  try {
    return new URL(c?.url ?? '').host === new URL(MCP_URL).host
  } catch {
    return false
  }
}

/** A token answer from GitHub → the record we keep (times as epoch ms). */
export function record(answer, now = Date.now(), login = null, clientId = DEFAULT_APP.clientId) {
  return {
    client_id: clientId,
    access_token: answer.access_token,
    expires_at: answer.expires_in ? now + answer.expires_in * 1000 : null,
    refresh_token: answer.refresh_token ?? null,
    refresh_expires_at: answer.refresh_token_expires_in ? now + answer.refresh_token_expires_in * 1000 : null,
    login,
  }
}

/** True when the token ends within `before` ms (a token without an end never needs it). */
export const needsRenewal = (t, now = Date.now(), before = RENEW_BEFORE_MS) => !!t?.expires_at && t.expires_at - now < before

/** The real GitHub CLI config folder of this user (not $HOME: tests point HOME elsewhere), resolved through links. */
function realGhConfig() {
  let home
  try {
    home = os.userInfo().homedir
  } catch {
    home = os.homedir()
  }
  const dir = path.join(home, '.config', 'gh')
  try {
    return fs.realpathSync(dir)
  } catch {
    return dir
  }
}

/** Inside a test run (node --test sets NODE_TEST_CONTEXT, its children inherit it) gh may only change a login in a
 *  config folder of the test's own: a test that reached the user's real `gh` would sign this machine out of GitHub.
 *  Throws before any gh call that writes (login, logout) unless GH_CONFIG_DIR is set and is not the real folder. */
export function guardRealGh(env = process.env) {
  if (!env.NODE_TEST_CONTEXT && !process.env.NODE_TEST_CONTEXT) return
  const dir = env.GH_CONFIG_DIR
  let resolved = dir ? path.resolve(dir) : ''
  try {
    if (resolved) resolved = fs.realpathSync(resolved)
  } catch {}
  if (!resolved || resolved === realGhConfig()) throw new Error('Refused in a test: gh would change the real GitHub login of this user. Set GH_CONFIG_DIR to a temp folder (and a fake gh first on PATH).')
}

/** Hands the token to the GitHub CLI (its token store) and sets git's credential helper to it. */
function giveToGh(token, env = process.env) {
  guardRealGh(env)
  const r = spawnSync('gh', ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--with-token'], { input: token, encoding: 'utf8', env: { ...env, GH_PROMPT_DISABLED: '1' } })
  if (r.error) throw new Error('The GitHub CLI (gh) is not installed.')
  if (r.status !== 0) throw new Error(`gh auth login failed: ${(r.stderr || '').trim().slice(0, 300)}`)
  spawnSync('gh', ['auth', 'setup-git', '--hostname', 'github.com'], { stdio: 'ignore', env })
}

/** The accounts `gh auth status` names on github.com: "account <login>" (gh 2.40 and newer) or "as <login>" (older). */
export const ghAccounts = out => [...new Set([...String(out).matchAll(/github\.com (?:account|as) ([A-Za-z0-9-]+(?:_[A-Za-z0-9]+)?)/g)].map(m => m[1]))]

/** The GitHub CLI's state on github.com, run with `env` (the service passes its cleanEnv(): the PATH sessions use).
 *  `accounts` throws when gh cannot run at all (not installed): "no accounts" must not read as "signed out". */
export function ghCliFor(env = process.env) {
  const run = (args, opts = {}) => spawnSync('gh', args, { encoding: 'utf8', env: { ...env, GH_PROMPT_DISABLED: '1' }, ...opts })
  return {
    token() {
      const r = run(['auth', 'token', '--hostname', 'github.com'])
      return r.status === 0 ? r.stdout.trim() || null : null
    },
    accounts() {
      const r = run(['auth', 'status', '--hostname', 'github.com'])
      if (r.error) throw new Error(`The GitHub CLI (gh) could not run: ${r.error.code ?? r.error.message}`)
      return ghAccounts(`${r.stdout}\n${r.stderr}`)
    },
    logout(user) {
      guardRealGh(env)
      // gh before 2.40 has no --user: then the plain logout (it had one account per host).
      const r = run(['auth', 'logout', '--hostname', 'github.com', '--user', user], { stdio: 'ignore' })
      if (r.status !== 0) run(['auth', 'logout', '--hostname', 'github.com'], { stdio: 'ignore' })
    },
  }
}

/** The GitHub CLI with this process's environment. */
export const ghCli = {
  token: () => ghCliFor().token(),
  accounts: () => ghCliFor().accounts(),
  logout: user => ghCliFor().logout(user),
}

/** Signs the person out of GitHub: gh forgets every account on github.com (the row in Settings shows gh's login,
 *  whichever it is) and the app's token file goes, so the renewal has nothing to renew. Returns who was signed in
 *  (`login`), whether anything was (`signedOut`) and the accounts gh still holds afterwards (`left`: should be none). */
export function logout({ file = TOKEN_FILE, cli = ghCli } = {}) {
  const t = loadToken(file)
  // The token file goes first: a renewal running now must not hand it back to gh (refresh checks it is still there).
  fs.rmSync(file, { force: true })
  const accounts = cli.accounts()
  const hadToken = !!cli.token()
  for (const a of accounts) cli.logout(a)
  // Look again, whatever gh said: an account still listed, or a token gh still hands out (GH_TOKEN, a login the
  // status did not name), means agents still reach GitHub.
  const left = cli.accounts()
  if (!left.length && cli.token()) left.push('(a token gh still uses, e.g. GH_TOKEN)')
  return { signedOut: !!t || accounts.length > 0 || hadToken, login: t?.login ?? accounts[0] ?? null, left }
}

/** One way only (a security rule): the GitHub CLI may hold only the token of Dreamshift's GitHub App. Any other login
 *  on github.com (the GitHub CLI's own `gh auth login` with `repo` over every repository, a personal access token) is
 *  signed out; with the app's token saved, that token goes back to gh instead. Returns what it did. */
export function onlyAppLogin({ file = TOKEN_FILE, cli = ghCli, gh = giveToGh } = {}) {
  const current = cli.token()
  if (!current) return 'none'
  const t = loadToken(file)
  if (t && current === t.access_token) {
    // Other accounts next to the app's one are signed out too.
    const others = cli.accounts().filter(a => a !== t.login)
    for (const a of others) cli.logout(a)
    return others.length ? 'removed' : 'ok'
  }
  for (const a of cli.accounts()) if (!t || a !== t.login) cli.logout(a)
  // The app's own token (when there is one) takes the place of the old one for its account.
  if (t) gh(t.access_token)
  return 'removed'
}

/** The device code sign-in: prints the code and the page, waits for the person, saves the token, then the repo choice. */
export async function login({ log = console.log, fetchImpl = fetch, file = TOKEN_FILE, waitForRepos = false, gh = giveToGh, cli = ghCli, pause = sleep } = {}) {
  const app = appFor(file)
  const start = await post('https://github.com/login/device/code', { client_id: app.clientId }, fetchImpl)
  if (start.error) throw new Error(`GitHub refused the sign-in: ${start.error_description || start.error}`)
  log('Sign in to GitHub for Dreamshift.')
  log(`Your one-time code: ${start.user_code}`)
  log(`Type it at ${start.verification_uri} (on any device), then authorize ${app.own ? `your GitHub App "${app.slug}"` : '"Dreamshift Agents"'}.`)
  let interval = (start.interval || 5) * 1000
  const until = Date.now() + (start.expires_in || 900) * 1000
  let answer = null
  while (Date.now() < until) {
    await pause(interval)
    const a = await post('https://github.com/login/oauth/access_token', { client_id: app.clientId, device_code: start.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }, fetchImpl)
    if (a.access_token) { answer = a; break }
    if (a.error === 'authorization_pending') continue
    if (a.error === 'slow_down') { interval = (a.interval || interval / 1000 + 5) * 1000; continue }
    throw new Error(a.error === 'access_denied' ? 'The sign-in was cancelled on GitHub.' : a.error === 'expired_token' ? 'The code ran out. Start the sign-in again.' : `GitHub: ${a.error_description || a.error}`)
  }
  if (!answer) throw new Error('The code ran out. Start the sign-in again.')
  const user = await api(answer.access_token, '/user', fetchImpl)
  const t = record(answer, Date.now(), user.login, app.clientId)
  saveToken(t, file)
  gh(t.access_token)
  onlyAppLogin({ file, cli, gh })
  log(`Signed in as ${user.login}.`)
  await repoChoice(t.access_token, { log, fetchImpl, wait: waitForRepos, pause, app })
  return t
}

/** Every page of a GitHub list (`key` holds the page's items): 100 a page, until a short page or `total_count`. */
async function allPages(token, route, key, fetchImpl, maxPages = 50) {
  const all = []
  for (let page = 1; page <= maxPages; page++) {
    const r = await api(token, `${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`, fetchImpl)
    const items = Array.isArray(r?.[key]) ? r[key] : []
    all.push(...items)
    if (items.length < 100 || (typeof r.total_count === 'number' && all.length >= r.total_count)) break
  }
  return all
}

/** The repositories the token reaches (through the installations the person can see), every page of both lists: an
 *  app installed on all of an organization's repositories reaches more than the 100 of one page. */
export async function reachableRepos(token, fetchImpl = fetch) {
  const installations = await allPages(token, '/user/installations', 'installations', fetchImpl)
  const repos = []
  for (const i of installations) {
    const r = await allPages(token, `/user/installations/${i.id}/repositories`, 'repositories', fetchImpl)
    repos.push(...r.map(x => x.full_name))
  }
  return { installations, repos }
}

/** After the sign-in: when the app is installed nowhere yet, the person picks the repositories on GitHub; waits for it. */
async function repoChoice(token, { log, fetchImpl, wait, pause = sleep, app = DEFAULT_APP }) {
  const url = installUrl(app)
  let r = await reachableRepos(token, fetchImpl)
  if (r.installations.length) {
    log(`Dreamshift can use ${r.repos.length} repositor${r.repos.length === 1 ? 'y' : 'ies'}. Add or remove some at https://github.com/settings/installations`)
    return
  }
  // Dreamshift Agents is installed on Dreamshift's own repository; an own app is not, so bug reports go privately.
  if (!app.own) log('Bug reports work now: Dreamshift opens issues on its own repository as you.')
  log('')
  log('Agents should code for you too? Pick the repositories they may work in (optional, all or only some):')
  log(url)
  if (!wait) return
  const until = Date.now() + 15 * 60_000
  while (Date.now() < until) {
    await pause(5000)
    r = await reachableRepos(token, fetchImpl).catch(() => r)
    if (r.installations.length) {
      log(`Done: Dreamshift can use ${r.repos.length} repositor${r.repos.length === 1 ? 'y' : 'ies'}.`)
      return
    }
  }
  log(`No repositories picked yet. Pick them any time at ${url}`)
}

/** Renews the token when it ends within the hour (or always with `force`). Returns what happened. */
export async function refresh({ fetchImpl = fetch, file = TOKEN_FILE, force = false, now = Date.now(), gh = giveToGh } = {}) {
  const t = loadToken(file)
  if (!t) return 'none'
  if (!force && !needsRenewal(t, now)) return 'fresh'
  if (!t.refresh_token) return 'no-refresh-token'
  if (t.refresh_expires_at && t.refresh_expires_at < now) return 'expired'
  // A refresh token goes only to the app that issued it: after a change of the app, only a new sign-in helps.
  const clientId = tokenClientId(t)
  if (clientId !== appFor(file).clientId) return 'other-app'
  // GitHub's refresh tokens are single use. Another process (a session, the gateway) may renew at the same time:
  // read the file again right before sending, and once more on bad_refresh_token, and use its renewal.
  const renewedElsewhere = () => {
    const latest = loadToken(file)
    return latest && latest.refresh_token !== t.refresh_token && !needsRenewal(latest, now)
  }
  if (renewedElsewhere()) return 'fresh'
  const a = await post('https://github.com/login/oauth/access_token', { client_id: clientId, grant_type: 'refresh_token', refresh_token: t.refresh_token }, fetchImpl)
  if (!a.access_token) {
    if (a.error === 'bad_refresh_token' && renewedElsewhere()) return 'fresh'
    // bad_refresh_token: revoked on GitHub, or used twice; only a new sign-in helps.
    if (a.error === 'bad_refresh_token') return 'expired'
    throw new Error(`GitHub: ${a.error_description || a.error || 'no token'}`)
  }
  const next = record(a, now, t.login, clientId)
  // Signed out while GitHub answered (`logout` deleted the file): the new token must not bring the sign-in back.
  if (!loadToken(file)) return 'none'
  saveToken(next, file)
  gh(next.access_token)
  return 'renewed'
}

/** The person's one GitHub connector follows the app login (adoptGithubConnector in lib/connectors.mjs). */
async function connector({ log = false } = {}) {
  if (!loadToken()) return
  try {
    const { adoptGithubConnector } = await import('./connectors.mjs')
    const r = adoptGithubConnector()
    if (r.added) console.log(`GitHub connector "${CONNECTOR_NAME}" added: it uses this sign-in, so it reaches the same repositories.`)
    for (const n of r.removed) console.log(`Removed the GitHub connector ${n} (it used its own key; ${CONNECTOR_NAME} replaces it).`)
    if (r.keys.length) console.log(`Deleted keys only those used: ${r.keys.join(', ')}`)
    else if (log && !r.added && !r.removed.length) console.log(`GitHub connector "${CONNECTOR_NAME}" uses this sign-in.`)
  } catch (e) {
    console.error(`Could not set up the GitHub connector: ${e.message}`)
  }
}

export async function githubCommand(sub, flags = {}) {
  if (sub === 'login') {
    await login({ waitForRepos: !!flags.wait })
    await connector({ log: true })
    return
  }
  if (sub === 'refresh') {
    // On a server (the service passes --only-app every 30 minutes) any GitHub login that did not come through the app
    // is signed out. The person's own computer keeps whatever login they chose there (gh auth login, VS Code, ...).
    const dropped = flags.onlyApp ? onlyAppLogin() : 'ok'
    if (dropped === 'removed') console.log('Signed out a GitHub login that did not come through Dreamshift\'s GitHub App (only that way is allowed).')
    const r = await refresh({ force: !!flags.force })
    const ended = r === 'expired' || r === 'other-app'
    if (!flags.quiet || ended) console.log(r === 'expired' ? 'The GitHub sign-in ended: sign in again (taskdesk github login).' : r === 'other-app' ? 'The GitHub sign-in ended: it was made with another GitHub App than the one set now. Sign in again (taskdesk github login).' : r)
    if (ended) process.exitCode = 2
    else await connector({ log: !flags.quiet })
    return
  }
  if (sub === 'status' || !sub) {
    const t = loadToken()
    const app = appFor()
    console.log(app.own ? `GitHub App: ${app.slug} (your own, client ID ${app.clientId})` : 'GitHub App: Dreamshift Agents (taskdesk-agents)')
    if (!t) return console.log('Not signed in through the GitHub App (taskdesk github login).')
    const ends = t.expires_at ? new Date(t.expires_at).toLocaleString() : 'never'
    console.log(`${t.login ?? '?'} · token until ${ends}`)
    const r = await reachableRepos(t.access_token).catch(e => ({ error: e.message }))
    if (r.error) console.log(`Could not list repositories: ${r.error}`)
    else console.log(r.repos.length ? r.repos.join('\n') : `No repositories yet: ${installUrl(app)}`)
    return
  }
  if (sub === 'app') return appCommand(flags)
  if (sub === 'logout') {
    let r
    try {
      r = logout()
    } catch (e) {
      if (!flags.json) throw e
      console.log(JSON.stringify({ ok: false, error: e.message }))
      process.exitCode = 1
      return
    }
    const error = r.left.length ? `gh is still signed in: ${r.left.join(', ')}: run gh auth logout --hostname github.com` : null
    if (flags.json) console.log(JSON.stringify({ ok: !error, ...r, ...(error ? { error } : {}) }))
    else console.log(error ?? (r.signedOut ? `Signed out of GitHub${r.login ? ` (${r.login})` : ''}. Sign in again with taskdesk github login.` : 'Not signed in to GitHub.'))
    if (error) process.exitCode = 1
    return
  }
  throw new Error('taskdesk github login | logout | refresh [--quiet] [--force] | status | app [set --slug <slug> --client-id <id> | reset] [--json]')
}

/** `taskdesk github app [set --slug s --client-id id | reset] [--json]`: which GitHub App the sign-in uses. */
function appCommand(flags) {
  const out = (r, text) => console.log(flags.json ? JSON.stringify(r) : text)
  const view = (app, extra = {}) => ({ ok: true, slug: app.slug, clientId: app.clientId, own: app.own, installUrl: installUrl(app), signedIn: !!loadToken(), ...extra })
  try {
    if (flags.action === 'set' || flags.action === 'reset') {
      const r = setApp(flags.action === 'set' ? { slug: flags.slug, clientId: flags.clientId } : null)
      const words = r.app.own ? `Uses your GitHub App ${r.app.slug} now.` : 'Uses Dreamshift Agents now.'
      return out(view(r.app, { changed: r.changed, signedOut: r.signedOut }), r.signedOut ? `${words} The old sign-in belonged to the other app and is gone: sign in again (taskdesk github login).` : words)
    }
    if (flags.action) throw new Error('taskdesk github app [set --slug <slug> --client-id <id> | reset] [--json]')
    const app = appFor()
    return out(view(app), `${app.own ? `Your own GitHub App: ${app.slug} (client ID ${app.clientId})` : 'Dreamshift Agents (the default)'}\nRepositories: ${installUrl(app)}`)
  } catch (e) {
    if (!flags.json) throw e
    console.log(JSON.stringify({ ok: false, error: e.message }))
    process.exitCode = 1
  }
}
