// Dreamshift's GitHub App sign-in (lib/github.mjs): device flow, token record, renewal, the repo choice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { APP, APP_CONFIG, APP_TOKEN_KEY, DEFAULT_APP, INSTALL_URL, appFor, appProblem, appTokenAt, ghAccounts, guardRealGh, installUrl, isGithubMcp, login, logout, needsRenewal, onlyAppLogin, reachableRepos, record, refresh, setApp, tokenClientId } from '../lib/github.mjs'

// Every test injects a fake gh (`cli`, `gh`); should one miss it, gh still only sees a temp config folder.
process.env.GH_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-config-'))
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-')), 'github-app.json')
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A fake GitHub: `routes` maps "METHOD path" to a function of the form body (or nothing) → answer. */
function fakeGithub(routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const key = `${init.method ?? 'GET'} ${u.pathname}${u.search}`
    const body = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null
    calls.push({ key, body, auth: init.headers?.Authorization })
    const route = routes[key] ?? routes[`${init.method ?? 'GET'} ${u.pathname}`]
    if (!route) return json({ message: 'Not Found' }, 404)
    return json(route(body, calls))
  }
  return { fetchImpl, calls }
}

test('record keeps the times as epoch ms and the login', () => {
  const r = record({ access_token: 'ghu_a', expires_in: 28800, refresh_token: 'ghr_b', refresh_token_expires_in: 15897600 }, 1000, 'octo')
  assert.deepEqual(r, { client_id: APP.clientId, access_token: 'ghu_a', expires_at: 1000 + 28800_000, refresh_token: 'ghr_b', refresh_expires_at: 1000 + 15897600_000, login: 'octo' })
  assert.equal(record({ access_token: 'x' }, 5).expires_at, null)
})

test('renewal is due within the last hour of a token, never for one without an end', () => {
  assert.equal(needsRenewal({ expires_at: 10_000_000 }, 10_000_000 - 30 * 60_000), true)
  assert.equal(needsRenewal({ expires_at: 10_000_000 }, 10_000_000 - 2 * 3600_000), false)
  assert.equal(needsRenewal({ expires_at: null }, 0), false)
  assert.equal(needsRenewal(null, 0), false)
})

test('login: device code with the app\'s client id only (no secret), token to gh, then the repo choice', async () => {
  const file = tmp()
  let polls = 0
  const { fetchImpl, calls } = fakeGithub({
    'POST /login/device/code': () => ({ device_code: 'dev1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }),
    'POST /login/oauth/access_token': () => (++polls < 2 ? { error: 'authorization_pending' } : { access_token: 'ghu_tok', expires_in: 28800, refresh_token: 'ghr_ref', refresh_token_expires_in: 15897600 }),
    'GET /user': () => ({ login: 'octo' }),
    'GET /user/installations': (_, all) => ({ installations: all.filter((c) => c.key.startsWith('GET /user/installations')).length > 1 ? [{ id: 7 }] : [] }),
    'GET /user/installations/7/repositories': () => ({ repositories: [{ full_name: 'octo/app' }] }),
  })
  const lines = []
  const given = []
  const t = await login({ fetchImpl, file, log: (l) => lines.push(l), gh: (tok) => given.push(tok), cli: { token: () => 'ghu_tok', accounts: () => ['octo'], logout: () => assert.fail('nothing to sign out') }, pause: async () => {}, waitForRepos: true })
  assert.equal(t.login, 'octo')
  assert.deepEqual(given, ['ghu_tok'])
  for (const c of calls.filter((c) => c.body)) {
    assert.equal(c.body.client_id, APP.clientId)
    assert.equal(c.body.client_secret, undefined)
  }
  // The terminal shows the code after the word "code" and the device page (web/termlinks.ts reads both), then the app's install page.
  const out = lines.join('\n')
  assert.match(out, /code: ABCD-1234/)
  assert.match(out, /https:\/\/github\.com\/login\/device/)
  assert.ok(out.indexOf(INSTALL_URL) > out.indexOf('login/device'))
  assert.match(out, /Dreamshift can use 1 repository/)
  assert.match(out, /Bug reports work now/)
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.refresh_token, 'ghr_ref')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('login: a cancelled sign-in says so', async () => {
  const { fetchImpl } = fakeGithub({
    'POST /login/device/code': () => ({ device_code: 'd', user_code: 'A-B', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }),
    'POST /login/oauth/access_token': () => ({ error: 'access_denied' }),
  })
  await assert.rejects(login({ fetchImpl, file: tmp(), log: () => {}, gh: () => {}, pause: async () => {} }), /cancelled/)
})

test('refresh: renews near the end with the refresh token and the client id only, and hands the new token to gh', async () => {
  const file = tmp()
  const now = 1_000_000_000
  fs.writeFileSync(file, JSON.stringify({ access_token: 'ghu_old', expires_at: now + 10 * 60_000, refresh_token: 'ghr_old', refresh_expires_at: now + 1e9, login: 'octo' }))
  const { fetchImpl, calls } = fakeGithub({
    'POST /login/oauth/access_token': () => ({ access_token: 'ghu_new', expires_in: 28800, refresh_token: 'ghr_new', refresh_token_expires_in: 15897600 }),
  })
  const given = []
  assert.equal(await refresh({ fetchImpl, file, now, gh: (t) => given.push(t) }), 'renewed')
  assert.deepEqual(calls[0].body, { client_id: APP.clientId, grant_type: 'refresh_token', refresh_token: 'ghr_old' })
  assert.deepEqual(given, ['ghu_new'])
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.refresh_token, 'ghr_new')
  assert.equal(saved.login, 'octo')
})

test('refresh: nothing to do without a file or with a fresh token; a revoked one ends the sign-in', async () => {
  const none = await refresh({ file: tmp(), fetchImpl: () => assert.fail('no call'), gh: () => assert.fail('no gh') })
  assert.equal(none, 'none')
  const file = tmp()
  const now = 5_000_000_000
  fs.writeFileSync(file, JSON.stringify({ access_token: 'a', expires_at: now + 5 * 3600_000, refresh_token: 'r', refresh_expires_at: now + 1e9 }))
  assert.equal(await refresh({ file, now, fetchImpl: () => assert.fail('no call'), gh: () => {} }), 'fresh')
  const { fetchImpl } = fakeGithub({ 'POST /login/oauth/access_token': () => ({ error: 'bad_refresh_token' }) })
  assert.equal(await refresh({ file, now, force: true, fetchImpl, gh: () => assert.fail('no gh') }), 'expired')
})

test('gh auth status: every account on github.com by its whole login, a managed user\'s short code included', () => {
  const status = [
    'github.com',
    '  ✓ Logged in to github.com account alex_acme (keyring)',
    '  - Active account: true',
    '  ✓ Logged in to github.com account octo-cat (keyring)',
    '  - Active account: false',
  ].join('\n')
  assert.deepEqual(ghAccounts(status), ['alex_acme', 'octo-cat'])
  assert.deepEqual(ghAccounts(`${status}\n${status}`), ['alex_acme', 'octo-cat'])
  assert.deepEqual(ghAccounts('You are not logged into any GitHub hosts.'), [])
  // gh before 2.40: "Logged in to github.com as <login>".
  assert.deepEqual(ghAccounts('github.com\n  ✓ Logged in to github.com as octo-cat (oauth_token)'), ['octo-cat'])
})

test('one way only: a managed user signed in through the app keeps the login', () => {
  const file = tmp()
  fs.writeFileSync(file, JSON.stringify(record({ access_token: 'ghu_app', expires_in: 28800 }, Date.now(), 'alex_acme')))
  const out = []
  const cli = { token: () => 'ghu_app', accounts: () => ghAccounts('  ✓ Logged in to github.com account alex_acme (keyring)'), logout: (u) => out.push(u) }
  assert.equal(onlyAppLogin({ file, cli, gh: () => assert.fail('the token is already there') }), 'ok')
  assert.deepEqual(out, [])
})

/** A fake GitHub CLI: its active token, its accounts and what was signed out. */
function fakeCli(token, accounts) {
  const out = []
  return { out, cli: { token: () => token, accounts: () => accounts, logout: (u) => out.push(u) } }
}

test('one way only: a gh login that did not come through the app is signed out', () => {
  const file = tmp()
  const { cli, out } = fakeCli('gho_classic', ['octo', 'other'])
  assert.equal(onlyAppLogin({ file, cli, gh: () => assert.fail('no app token to hand over') }), 'removed')
  assert.deepEqual(out, ['octo', 'other'])
})

test('one way only: with the app\'s token saved, it replaces the old token of its account; other accounts go', () => {
  const file = tmp()
  fs.writeFileSync(file, JSON.stringify({ access_token: 'ghu_app', login: 'octo' }))
  const { cli, out } = fakeCli('ghp_pat', ['octo', 'other'])
  const given = []
  assert.equal(onlyAppLogin({ file, cli, gh: (t) => given.push(t) }), 'removed')
  assert.deepEqual(out, ['other'])
  assert.deepEqual(given, ['ghu_app'])
})

test('one way only: the app\'s own login stays; nothing to do without a login', () => {
  const file = tmp()
  fs.writeFileSync(file, JSON.stringify({ access_token: 'ghu_app', login: 'octo' }))
  const same = fakeCli('ghu_app', ['octo'])
  assert.equal(onlyAppLogin({ file, cli: same.cli, gh: () => assert.fail('no change') }), 'ok')
  assert.deepEqual(same.out, [])
  const none = fakeCli(null, [])
  assert.equal(onlyAppLogin({ file: tmp(), cli: none.cli }), 'none')
})

test('appTokenAt: the current token, none when missing or ended', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-'))
  assert.equal(appTokenAt(dir), null)
  fs.writeFileSync(path.join(dir, 'github-app.json'), JSON.stringify({ access_token: 'ghu_a', expires_at: 2000 }))
  assert.equal(appTokenAt(dir, 1000), 'ghu_a')
  assert.equal(appTokenAt(dir, 3000), null)
})

test('the gateway fills GITHUB_APP_TOKEN from the person\'s app login', async () => {
  const { storeAt } = await import('../lib/gateway.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-'))
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ taskdesk: { OTHER: 'x' } }))
  fs.writeFileSync(path.join(dir, 'github-app.json'), JSON.stringify({ access_token: 'ghu_live', expires_at: Date.now() + 3600_000 }))
  const s = storeAt(dir, 'alice')
  assert.equal(s.secret(APP_TOKEN_KEY), 'ghu_live')
  assert.equal(s.secret('OTHER'), 'x')
})

test('adoptGithubConnector: one github connector, old ones and their own keys go', async () => {
  const { adoptGithubConnector } = await import('../lib/connectors.mjs')
  let all = {
    'github-acme': { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_TOKEN_ACME}' } },
    'github-x': { type: 'http', url: 'https://api.githubcopilot.com/mcp/x/', headers: { Authorization: 'Bearer ${SHARED}' } },
    linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${SHARED}' } },
  }
  const regs = [], unregs = [], dels = []
  const io = { load: () => structuredClone(all), store: a => (all = a), reg: c => regs.push(c), unreg: n => unregs.push(n), delKey: k => (dels.push(k), true) }
  const r = adoptGithubConnector(io)
  assert.deepEqual(Object.keys(all).sort(), ['github', 'linear'])
  assert.equal(all.github.headers.Authorization, 'Bearer ${GITHUB_APP_TOKEN}')
  assert.deepEqual(r.removed.sort(), ['github-acme', 'github-x'])
  assert.deepEqual(dels, ['GITHUB_TOKEN_ACME'])
  assert.equal(regs.length, 1)
  assert.ok(r.added)
  // A second run changes nothing.
  const again = adoptGithubConnector(io)
  assert.deepEqual(again, { added: false, updated: false, removed: [], keys: [] })
  assert.equal(regs.length, 1)
  // Its level is the person's: a refresh keeps "Asks you" (and "Never for agents").
  all.github.level = 'approval'
  assert.deepEqual(adoptGithubConnector(io), { added: false, updated: false, removed: [], keys: [] })
  assert.equal(all.github.level, 'approval')
  assert.equal(regs.length, 1)
})

test('isGithubMcp matches only GitHub\'s MCP host', () => {
  assert.ok(isGithubMcp({ url: 'https://api.githubcopilot.com/mcp/readonly' }))
  assert.ok(!isGithubMcp({ url: 'https://example.com/mcp' }))
  assert.ok(!isGithubMcp({ type: 'stdio' }))
})

// Own GitHub App (self-hosting): slug + client ID next to the token; the token belongs to the app that issued it.
const OWN = { slug: 'acme-agents', clientId: 'Iv23liAbCdEfGhIjKlMn' }
const loadSaved = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

test('appProblem: client IDs Iv1./Iv23…, slugs lowercase with single dashes', () => {
  assert.equal(appProblem(OWN), null)
  assert.equal(appProblem({ slug: 'old-app', clientId: 'Iv1.0123456789abcdef' }), null)
  assert.match(appProblem({ slug: '', clientId: OWN.clientId }), /slug is missing/)
  for (const slug of ['Acme', 'acme_agents', '-acme', 'acme-', 'acme--agents', 'a'.repeat(35), 'acme agents']) assert.match(appProblem({ slug, clientId: OWN.clientId }), /lowercase/, slug)
  assert.match(appProblem({ slug: 'acme', clientId: '' }), /client ID is missing/)
  for (const clientId of ['123456', 'Ov23liAbCdEfGhIjKlMn', 'iv23liAbCdEfGhIjKlMn']) assert.match(appProblem({ slug: 'acme', clientId }), /not a GitHub App client ID/, clientId)
  // The right start: the message names what is wrong (#1185), not the start it already has.
  for (const clientId of ['Iv1.0123', 'Iv23liAbCdEfGhIjKlM', 'Iv23li']) assert.match(appProblem({ slug: 'acme', clientId }), /too short/, clientId)
  for (const clientId of ['Iv23liAbCdEfGhIjKlMnO', 'Iv1.0123456789abcdef0']) assert.match(appProblem({ slug: 'acme', clientId }), /too long/, clientId)
  for (const clientId of ['Iv1.0123456789ABCDEF', 'Iv23li AbCdEfGhIjKlM', 'Iv23liAbCdEfGhIjKl-n']) assert.match(appProblem({ slug: 'acme', clientId }), /a character/, clientId)
})

test('appFor: Dreamshift Agents by default; the own app once set; a broken file means the default', () => {
  const file = tmp()
  assert.deepEqual(appFor(file), { ...DEFAULT_APP, own: false })
  assert.equal(installUrl(appFor(file)), INSTALL_URL)
  fs.writeFileSync(path.join(path.dirname(file), APP_CONFIG), JSON.stringify(OWN))
  assert.deepEqual(appFor(file), { ...OWN, own: true })
  assert.equal(installUrl(appFor(file)), 'https://github.com/apps/acme-agents/installations/new')
  fs.writeFileSync(path.join(path.dirname(file), APP_CONFIG), JSON.stringify({ slug: 'acme', clientId: 'nope' }))
  assert.equal(appFor(file).own, false)
  fs.writeFileSync(path.join(path.dirname(file), APP_CONFIG), '{not json')
  assert.equal(appFor(file).clientId, DEFAULT_APP.clientId)
})

test('logout: gh forgets every github.com account and the token file goes; the app setting stays', () => {
  const file = tmp()
  fs.writeFileSync(file, JSON.stringify({ client_id: OWN.clientId, access_token: 'ghu_own', login: 'alex-demo' }))
  setApp(OWN, { file, cli: fakeCli('ghu_own', ['alex-demo']).cli })
  const out = []
  let accounts = ['alex-demo', 'octo']
  const cli = { token: () => null, accounts: () => accounts, logout: (u) => { out.push(u); accounts = accounts.filter(a => a !== u) } }
  assert.deepEqual(logout({ file, cli }), { signedOut: true, login: 'alex-demo', left: [] })
  assert.deepEqual(out, ['alex-demo', 'octo'])
  assert.equal(fs.existsSync(file), false)
  assert.equal(appFor(file).own, true, 'the own GitHub App is a setting, not part of the sign-in')
  // Nothing to sign out: nothing happens. A login gh refuses to drop is reported.
  assert.deepEqual(logout({ file: tmp(), cli: fakeCli(null, []).cli }), { signedOut: false, login: null, left: [] })
  const stuck = fakeCli('gho_x', ['octo'])
  assert.deepEqual(logout({ file: tmp(), cli: stuck.cli }), { signedOut: true, login: 'octo', left: ['octo'] })
  // No account named, but gh still hands out a token (GH_TOKEN): not signed out.
  const envToken = fakeCli('ghp_env', [])
  const r = logout({ file: tmp(), cli: envToken.cli })
  assert.equal(r.signedOut, true)
  assert.equal(r.left.length, 1)
  assert.doesNotMatch(r.left[0], /ghp_env/, 'never the token itself')
  // gh cannot run (not installed): an error, never "signed out".
  const noGh = { token: () => null, accounts: () => { throw new Error('The GitHub CLI (gh) could not run: ENOENT') }, logout: () => assert.fail('no gh') }
  assert.throws(() => logout({ file: tmp(), cli: noGh }), /could not run/)
})

test('guardRealGh: inside a test gh may change a login only in a temp config folder', () => {
  const ctx = { NODE_TEST_CONTEXT: 'child' }
  assert.throws(() => guardRealGh({ ...ctx }), /Refused in a test/)
  assert.throws(() => guardRealGh({ ...ctx, GH_CONFIG_DIR: path.join(os.userInfo().homedir, '.config', 'gh') }), /Refused in a test/)
  assert.doesNotThrow(() => guardRealGh({ ...ctx, GH_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-guard-')) }))
})

test('refresh: a sign-out while GitHub answers keeps the person signed out', async () => {
  const file = tmp()
  const now = Date.now()
  fs.writeFileSync(file, JSON.stringify({ access_token: 'ghu_old', expires_at: now + 60_000, refresh_token: 'ghr_old', refresh_expires_at: now + 1e9, login: 'octo' }))
  const { fetchImpl } = fakeGithub({ 'POST /login/oauth/access_token': () => (fs.rmSync(file), { access_token: 'ghu_new', expires_in: 28800, refresh_token: 'ghr_new' }) })
  assert.equal(await refresh({ file, now, fetchImpl, gh: () => assert.fail('no token to gh after a sign-out') }), 'none')
  assert.equal(fs.existsSync(file), false)
})

test('setApp: another app drops the saved token and gh\'s copy of it; the same app keeps it', () => {
  const file = tmp()
  fs.writeFileSync(file, JSON.stringify({ access_token: 'ghu_old', login: 'octo', refresh_token: 'ghr_old' }))
  const { cli, out } = fakeCli('ghu_old', ['octo'])
  assert.deepEqual(setApp(OWN, { file, cli }), { app: { ...OWN, own: true }, changed: true, signedOut: true })
  assert.equal(fs.existsSync(file), false)
  assert.deepEqual(out, ['octo'])
  assert.equal(fs.statSync(path.join(path.dirname(file), APP_CONFIG)).mode & 0o777, 0o600)
  // Signed in again with the own app: setting the same app again keeps that sign-in.
  fs.writeFileSync(file, JSON.stringify({ client_id: OWN.clientId, access_token: 'ghu_own', login: 'octo' }))
  const same = fakeCli('ghu_own', ['octo'])
  assert.deepEqual(setApp({ slug: ' acme-agents ', clientId: OWN.clientId }, { file, cli: same.cli }), { app: { ...OWN, own: true }, changed: false, signedOut: false })
  assert.equal(loadSaved(file).access_token, 'ghu_own')
  assert.deepEqual(same.out, [])
  // Back to Dreamshift Agents: the own app's token goes; gh keeps a token that is not this one.
  const other = fakeCli('gho_mine', ['octo'])
  assert.deepEqual(setApp(null, { file, cli: other.cli }), { app: { ...DEFAULT_APP, own: false }, changed: true, signedOut: true })
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.existsSync(path.join(path.dirname(file), APP_CONFIG)), false)
  assert.deepEqual(other.out, [])
})

test('setApp: a wrong client ID or slug changes nothing', () => {
  const file = tmp()
  fs.writeFileSync(file, JSON.stringify({ access_token: 'ghu_old', login: 'octo' }))
  assert.throws(() => setApp({ slug: 'acme', clientId: '12345' }, { file, cli: fakeCli(null, []).cli }), /client ID/)
  assert.throws(() => setApp({ slug: 'Acme', clientId: OWN.clientId }, { file, cli: fakeCli(null, []).cli }), /lowercase/)
  assert.equal(appFor(file).own, false)
  assert.equal(loadSaved(file).access_token, 'ghu_old')
})

test('login and refresh use the own app\'s client ID and record it with the token', async () => {
  const file = tmp()
  setApp(OWN, { file, cli: fakeCli(null, []).cli })
  const { fetchImpl, calls } = fakeGithub({
    'POST /login/device/code': () => ({ device_code: 'd', user_code: 'AB-CD', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }),
    'POST /login/oauth/access_token': (b) => (b.grant_type === 'refresh_token' ? { access_token: 'ghu_2', expires_in: 28800, refresh_token: 'ghr_2' } : { access_token: 'ghu_1', expires_in: 28800, refresh_token: 'ghr_1' }),
    'GET /user': () => ({ login: 'octo' }),
    'GET /user/installations': () => ({ installations: [] }),
  })
  const lines = []
  await login({ fetchImpl, file, log: (l) => lines.push(l), gh: () => {}, cli: { token: () => 'ghu_1', accounts: () => ['octo'], logout: () => {} }, pause: async () => {} })
  const out = lines.join('\n')
  assert.match(out, /your GitHub App "acme-agents"/)
  assert.match(out, /github\.com\/apps\/acme-agents\/installations\/new/)
  assert.doesNotMatch(out, /Bug reports work now/)
  assert.equal(loadSaved(file).client_id, OWN.clientId)
  assert.equal(await refresh({ fetchImpl, file, force: true, gh: () => {} }), 'renewed')
  for (const c of calls.filter((c) => c.body)) assert.equal(c.body.client_id, OWN.clientId)
  assert.equal(tokenClientId(loadSaved(file)), OWN.clientId)
})

test('refresh never sends a refresh token to another client ID than the one that issued it', async () => {
  const file = tmp()
  const now = 1_000_000_000
  // A record from before client_id belongs to Dreamshift Agents; the app set now is another one.
  fs.writeFileSync(file, JSON.stringify({ access_token: 'ghu_old', expires_at: now + 60_000, refresh_token: 'ghr_old', refresh_expires_at: now + 1e9, login: 'octo' }))
  fs.writeFileSync(path.join(path.dirname(file), APP_CONFIG), JSON.stringify(OWN))
  assert.equal(await refresh({ file, now, fetchImpl: () => assert.fail('no call to GitHub'), gh: () => assert.fail('no gh') }), 'other-app')
  assert.equal(tokenClientId(loadSaved(file)), DEFAULT_APP.clientId)
  // The other way round: a token of the own app, back on Dreamshift Agents.
  const own = tmp()
  fs.writeFileSync(own, JSON.stringify({ client_id: OWN.clientId, access_token: 'ghu_own', expires_at: now + 60_000, refresh_token: 'ghr_own', refresh_expires_at: now + 1e9 }))
  assert.equal(await refresh({ file: own, now, fetchImpl: () => assert.fail('no call to GitHub'), gh: () => assert.fail('no gh') }), 'other-app')
})

test('refresh: a renewal another process made meanwhile is used, never read as "ended"; the request has a timeout', async () => {
  const file = tmp()
  const now = Date.now()
  fs.writeFileSync(file, JSON.stringify({ client_id: APP.clientId, access_token: 'a', expires_at: now + 60_000, refresh_token: 'r1', refresh_expires_at: now + 1e9 }), { mode: 0o600 })
  let signal
  const fetchImpl = async (u, init = {}) => {
    signal = init.signal
    // The other process renewed first: its new token is on disk, and GitHub refuses our (used) one.
    fs.writeFileSync(file, JSON.stringify({ client_id: APP.clientId, access_token: 'b', expires_at: now + 8 * 3600_000, refresh_token: 'r2', refresh_expires_at: now + 1e9 }))
    return json({ error: 'bad_refresh_token' })
  }
  assert.equal(await refresh({ file, now, fetchImpl, gh: () => assert.fail('no gh') }), 'fresh')
  assert.ok(signal instanceof AbortSignal)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refresh_token, 'r2')
})

test('reachableRepos reads every page: an app on all of an organization\'s 230 repositories names all of them', async () => {
  const page = (u) => Number(new URL(u, 'https://x').searchParams.get('page'))
  const { fetchImpl } = fakeGithub({
    'GET /user/installations': () => ({ total_count: 1, installations: [{ id: 1 }] }),
    'GET /user/installations/1/repositories': (_, all) => {
      const p = page(all.at(-1).key.slice(4))
      return { total_count: 230, repositories: Array.from({ length: p < 3 ? 100 : 30 }, (_, i) => ({ full_name: `acme/r${(p - 1) * 100 + i}` })) }
    },
  })
  const r = await reachableRepos('ghu_x', fetchImpl)
  assert.equal(r.repos.length, 230)
  assert.equal(r.repos.at(-1), 'acme/r229')
})

test('GitHub API requests set a timeout signal so a stalled response cannot hang', async () => {
  let signal
  const fetchImpl = async (_url, init = {}) => {
    signal = init.signal
    return json({ total_count: 0, installations: [] })
  }
  await reachableRepos('ghu_x', fetchImpl)
  assert.ok(signal instanceof AbortSignal)
})
