// Linux / server: the file key store (lib/secrets.mjs), `export-to`'s bundle (lib/export.mjs collect) and the server
// side `_import`, plus `secret set --stdin`, `headers` and `run` on the file store. TASKDESK_KIT_SECRETS=file makes the
// Mac use the file store as Linux does; HOME / TASKDESK_KIT_HOME are temp folders, `claude` is a fake.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dreamshift')
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckserver-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
process.env.TASKDESK_KIT_SECRETS = 'file'
const secrets = await import('../lib/secrets.mjs')
const { collect, claudeServers, SERVER_MEMORY, REMOTE, gatewayInstall, layoutFor, pickPort } = await import('../lib/export.mjs')
const { loginsOf } = await import('../lib/connectors.mjs')

const mode = f => fs.statSync(f).mode & 0o777

test('file store: keys in one 600 file in a 700 folder, nothing in the Keychain', () => {
  assert.equal(secrets.secretBackend(), 'file')
  secrets.setSecret('LINEAR_API_KEY', 'lin_api_one')
  assert.deepEqual(secrets.setSecrets({ SLACK_USER_TOKEN: 'xoxp-two', EMPTY: '' }), ['SLACK_USER_TOKEN'])
  assert.equal(secrets.getSecret('LINEAR_API_KEY'), 'lin_api_one')
  assert.equal(secrets.hasSecret('SLACK_USER_TOKEN'), true)
  assert.equal(secrets.hasSecret('NOPE'), false)
  assert.deepEqual(secrets.listSecrets(), ['LINEAR_API_KEY', 'SLACK_USER_TOKEN'])
  assert.equal(secrets.STORE, path.join(process.env.TASKDESK_KIT_HOME, 'secrets.json'))
  assert.equal(mode(secrets.STORE), 0o600)
  assert.equal(mode(path.dirname(secrets.STORE)), 0o700)
  assert.equal(secrets.deleteSecret('SLACK_USER_TOKEN'), true)
  assert.equal(secrets.deleteSecret('SLACK_USER_TOKEN'), false)
  assert.throws(() => secrets.setSecrets({ 'bad name': 'x' }), /Not a key name/)
})

test("on Linux Claude Code's connector logins are read from ~/.claude/.credentials.json", () => {
  const creds = path.join(root, '.claude', '.credentials.json')
  fs.mkdirSync(path.dirname(creds), { recursive: true })
  fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: 'own' }, mcpOAuth: { 'notion|aa': { accessToken: 'n' }, 'vercel|bb': { accessToken: 'v' }, 'empty|cc': {} } }))
  assert.deepEqual(Object.keys(loginsOf(['vercel', 'empty'])), ['vercel|bb'])
})

const CONNECTORS = {
  linear: { source: 'recipe', recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' } },
  'slack-x': { source: 'recipe', recipe: 'slack', type: 'stdio', command: 'npx', args: ['-y', 'slack-mcp-server@1.3.0'], env: { SLACK_MCP_XOXP_TOKEN: '${SLACK_USER_TOKEN}' } },
  'google-a': { source: 'recipe', recipe: 'google', type: 'stdio', command: 'uvx', args: ['workspace-mcp'], env: { GOOGLE_OAUTH_CLIENT_ID: '${GOOGLE_OAUTH_CLIENT_ID}', WORKSPACE_MCP_CREDENTIALS_DIR: '${HOME}/.config/taskdesk/google', USER_GOOGLE_EMAIL: 'a@example.com' }, email: 'a@example.com', requires: ['uvx'] },
  'google-b': { source: 'recipe', recipe: 'google', type: 'stdio', command: 'uvx', args: ['workspace-mcp'], env: { GOOGLE_OAUTH_CLIENT_ID: '${GOOGLE_OAUTH_CLIENT_ID}', USER_GOOGLE_EMAIL: 'b@example.com' }, email: 'b@example.com', requires: ['uvx'] },
  'notion-x': { source: 'directory', type: 'http', url: 'https://mcp.notion.com/mcp', login: 'login' },
  'canva-x': { source: 'directory', type: 'http', url: 'https://mcp.canva.com/mcp', login: 'login' },
}

test('collect: keys, Google files, logins, the extra servers of ~/.claude.json, settings without hooks', () => {
  const vals = { LINEAR_API_KEY: 'k1', GOOGLE_OAUTH_CLIENT_ID: 'gid' }
  const { bundle, report } = collect({
    connectors: CONNECTORS,
    claudeJson: {
      mcpServers: {
        'stripe-y': { type: 'http', url: 'https://mcp.stripe.com' },
        'own-key': { type: 'http', url: 'https://x.example', headers: { Authorization: 'Bearer abc' } },
        local: { command: 'foo' },
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headersHelper: 'x' },
      },
    },
    secret: n => vals[n] ?? null,
    google: { 'a@example.com.json': '{"refresh_token":"r"}', 'oauth_states.json': '{}', 'notes.txt': 'x' },
    logins: { 'notion-x|11': { accessToken: 'n' }, 'stripe-y|22': { accessToken: 's' }, 'other|33': { accessToken: 'o' }, 'canva-x|44': { accessToken: 'c', serverUrl: 'https://elsewhere.example' } },
    settings: { permissions: { defaultMode: 'bypassPermissions' }, hooks: { Stop: [] }, statusLine: { command: 'mac' }, enabledPlugins: { 'a@b': true }, theme: 'dark' },
    marketplaces: { b: { source: { source: 'github', repo: 'o/b' }, installLocation: '/Users/x/.claude/plugins/marketplaces/b' } },
    claudeMd: '# Global\n\nRules.\n\n',
    addendum: '## On the server\n',
  })
  assert.deepEqual(report.extra, ['stripe-y'])
  assert.deepEqual(bundle.connectors['stripe-y'], { source: 'url', type: 'http', url: 'https://mcp.stripe.com', login: 'login' })
  assert.equal(bundle.connectors['own-key'], undefined, 'a server with its own key in ~/.claude.json is not copied')
  assert.deepEqual(bundle.secrets, vals)
  assert.deepEqual(report.missing, ['SLACK_USER_TOKEN'])
  assert.deepEqual(Object.keys(bundle.google), ['a@example.com.json'])
  assert.deepEqual(Object.keys(bundle.logins).sort(), ['notion-x', 'stripe-y'], 'one login per connector, for the gateway')
  assert.equal(bundle.logins['notion-x'].serverUrl, 'https://mcp.notion.com/mcp')
  assert.deepEqual(report.signIn, ['canva-x', 'google-b'])
  assert.deepEqual(bundle.settings, { permissions: { defaultMode: 'bypassPermissions' }, enabledPlugins: { 'a@b': true }, autoMemoryDirectory: SERVER_MEMORY })
  assert.equal(bundle.claudeMd, '# Global\n\nRules.\n\n## On the server\n')
  assert.deepEqual(bundle.marketplaces, { b: { source: { source: 'github', repo: 'o/b' } } }, 'marketplaces added by command go along, without Mac paths')
  assert.deepEqual(collect({ connectors: { 'notion-x': CONNECTORS['notion-x'] }, secret: () => null, logins: { 'notion-x|11': {} }, withLogins: false }).report.signIn, ['notion-x'])
})

test('claudeServers: user-wide first, then each project\'s; a taken name gets -2, the same setup comes once', () => {
  const claudeJson = {
    mcpServers: { 'stripe-y': { type: 'http', url: 'https://mcp.stripe.com' } },
    projects: {
      '/b': { mcpServers: { 'stripe-y': { url: 'https://mcp.stripe.com', type: 'http' }, 'notion-x': { type: 'http', url: 'https://mcp.notion.com/mcp' }, 'canva-x': { type: 'http', url: 'https://canva.example.com/mcp' }, docs: { type: 'sse', url: 'https://docs.example.com/sse' } } },
      '/a': { mcpServers: { 'stripe-y': { type: 'http', url: 'https://other.example.com/mcp' }, local: { command: 'foo' } } },
      '/c': 'not an object',
    },
  }
  assert.deepEqual(
    claudeServers(claudeJson, { 'notion-x': CONNECTORS['notion-x'], 'canva-x': CONNECTORS['canva-x'] }).map(([n, , o]) => [n, o]),
    [['stripe-y', 'stripe-y'], ['stripe-y-2', 'stripe-y'], ['local', 'local'], ['canva-x-2', 'canva-x'], ['docs', 'docs']],
    'folders sorted; the same setup (also the kit\'s at the same URL) once; a name another setup holds gets the next number',
  )
  assert.deepEqual(collect({ connectors: {}, claudeJson, secret: () => null }).report.extra, ['stripe-y'], 'export-to and use-server: user-wide servers only')
  assert.deepEqual(
    claudeServers({
      mcpServers: { api: { type: 'http', url: 'https://api.example.com/mcp', headersHelper: 'get-token' } },
      projects: { '/p': { mcpServers: { api: { type: 'http', url: 'https://api.example.com/mcp' } } } },
    }).map(([n]) => n),
    ['api', 'api-2'],
    'a server with headersHelper is not the same setup as one without at the same URL',
  )
})

// The CLI on the "server": its own HOME, the file store, a fake `claude` that registers servers in ~/.claude.json.
function server() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckserverhome-')))
  const bin = path.join(home, 'fakebin')
  fs.mkdirSync(bin)
  fs.writeFileSync(
    path.join(bin, 'claude'),
    `#!${process.execPath}
const fs = require('fs'), f = process.env.HOME + '/.claude.json', a = process.argv.slice(2)
fs.appendFileSync(process.env.HOME + '/claude-calls.log', a.join(' ') + '\\n')
const j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}
j.mcpServers ??= {}
if (a[0] === 'mcp' && a[1] === 'add-json') j.mcpServers[a[2]] = JSON.parse(a[3])
if (a[0] === 'mcp' && a[1] === 'remove') {
  delete j.mcpServers[a[2]]
  // Like Claude Code: removing a server also removes its OAuth login.
  const cf = process.env.HOME + '/.claude/.credentials.json'
  if (fs.existsSync(cf)) {
    const c = JSON.parse(fs.readFileSync(cf, 'utf8'))
    for (const k of Object.keys(c.mcpOAuth ?? {})) if (k.split('|')[0] === a[2]) delete c.mcpOAuth[k]
    fs.writeFileSync(cf, JSON.stringify(c))
  }
}
fs.writeFileSync(f, JSON.stringify(j))
`,
    { mode: 0o755 },
  )
  for (const t of ['npx', 'uvx']) fs.writeFileSync(path.join(bin, t), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const env = { ...process.env, HOME: home, TASKDESK_KIT_HOME: path.join(home, '.config', 'taskdesk'), TASKDESK_KIT_SECRETS: 'file', PATH: `${bin}:/usr/bin:/bin`, USER: 'taskdesk' }
  const kit = (args, input) => spawnSync(process.execPath, [BIN, ...args], { env, input, encoding: 'utf8' })
  kit.env = env
  return { home, kit }
}

test('secret set --stdin, headers and run read the file store', () => {
  const { home, kit } = server()
  assert.equal(kit(['secret', 'set', 'MY_KEY', '--stdin'], 'v-123\n').status, 0)
  assert.equal(kit(['secret', 'list']).stdout.trim(), 'MY_KEY')
  assert.match(kit(['secret', 'where']).stdout, /secrets\.json/)
  const cdir = path.join(home, '.config', 'taskdesk')
  fs.writeFileSync(
    path.join(cdir, 'connectors.json'),
    JSON.stringify({
      connectors: {
        h: { type: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${MY_KEY}' } },
        s: { type: 'stdio', command: process.execPath, args: ['-e', 'process.stdout.write(process.env.T + "|" + process.argv[1])', '${MY_KEY}'], env: { T: '${MY_KEY}' } },
      },
    }),
  )
  assert.equal(kit(['headers', 'h']).stdout, '{"Authorization":"Bearer v-123"}')
  assert.equal(kit(['run', 's']).stdout, 'v-123|v-123')
})

test('headers --gateway: the gateway key also for a connector this kit runs itself (a fresh run on a server)', () => {
  const { home, kit } = server()
  assert.equal(kit(['secret', 'set', 'TASKDESK_KIT_GATEWAY_TOKEN', '--stdin'], 'gw-1\n').status, 0)
  assert.equal(kit(['secret', 'set', 'MY_KEY', '--stdin'], 'v-123\n').status, 0)
  fs.writeFileSync(
    path.join(home, '.config', 'taskdesk', 'connectors.json'),
    JSON.stringify({
      connectors: {
        g: { type: 'stdio', command: process.execPath, args: ['-e', ''] },
        h: { type: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${MY_KEY}' } },
      },
    }),
  )
  // Without the flag: the connector's own headers (none for a local server), as Claude Code here needs them.
  assert.equal(kit(['headers', 'g']).stdout, '{}')
  assert.equal(kit(['headers', 'h']).stdout, '{"Authorization":"Bearer v-123"}')
  // With it: what the person's gateway takes, for every kind of connector.
  assert.equal(kit(['headers', 'g', '--gateway']).stdout, '{"Authorization":"Bearer gw-1"}')
  assert.equal(kit(['headers', 'h', '--gateway']).stdout, '{"Authorization":"Bearer gw-1"}')
})

test('_import: keys, connectors, Google files, logins for the gateway, CLAUDE.md, settings; prints no value', () => {
  const { home, kit } = server()
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: ['server-own'] } }))
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'server-own' } }))
  const { bundle } = collect({
    connectors: CONNECTORS,
    secret: n => ({ LINEAR_API_KEY: 'SECRET-LIN', SLACK_USER_TOKEN: 'SECRET-SLACK', GOOGLE_OAUTH_CLIENT_ID: 'SECRET-GID' })[n],
    google: { 'a@example.com.json': '{"token":"SECRET-GTOKEN"}' },
    logins: { 'notion-x|11': { accessToken: 'SECRET-NOTION', serverUrl: 'https://mcp.notion.com/mcp' } },
    settings: { permissions: { defaultMode: 'bypassPermissions' }, hooks: { Stop: ['mac-only'] } },
    claudeMd: '# Mac rules\n',
    addendum: '## On the server\n',
  })
  const own = { person: 'alice', port: 7391 }
  const r = kit(['_import'], JSON.stringify({ ...bundle, ...own }))
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /SECRET-/, 'no value on the screen')
  assert.match(r.stdout, /✓ 3 key\(s\) in the file store: GOOGLE_OAUTH_CLIENT_ID, LINEAR_API_KEY, SLACK_USER_TOKEN/)
  assert.match(r.stdout, /✓ login notion-x/)
  const store = path.join(home, '.config', 'taskdesk', 'secrets.json')
  assert.equal(mode(store), 0o600)
  assert.equal(JSON.parse(fs.readFileSync(store, 'utf8'))['taskdesk'].LINEAR_API_KEY, 'SECRET-LIN')
  const g = path.join(home, '.config', 'taskdesk', 'google', 'a@example.com.json')
  assert.equal(fs.readFileSync(g, 'utf8'), '{"token":"SECRET-GTOKEN"}')
  assert.equal(mode(g), 0o600)
  assert.equal(mode(path.dirname(g)), 0o700)
  const registered = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers
  assert.deepEqual(Object.keys(registered).sort(), Object.keys(CONNECTORS).sort())
  assert.match(registered.linear.headersHelper, /dreamshift' headers linear$/)
  assert.deepEqual(registered['slack-x'].args.slice(-2), ['run', 'slack-x'])
  assert.doesNotMatch(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'), /SECRET-/, 'no key in ~/.claude.json')
  const creds = JSON.parse(fs.readFileSync(path.join(home, '.claude', '.credentials.json'), 'utf8'))
  assert.deepEqual(creds, { claudeAiOauth: { accessToken: 'server-own' } }, "Claude Code's credentials untouched: the gateway owns connector logins")
  const gl = path.join(home, '.config', 'taskdesk', 'gateway-logins.json')
  assert.equal(JSON.parse(fs.readFileSync(gl, 'utf8'))['notion-x'].accessToken, 'SECRET-NOTION')
  assert.equal(mode(gl), 0o600)
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '# Mac rules\n\n## On the server\n')
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'))
  assert.deepEqual(settings, { model: 'opus', hooks: { Stop: ['server-own'] }, permissions: { defaultMode: 'bypassPermissions' }, autoMemoryDirectory: SERVER_MEMORY })
  // Again: same result, nothing registered twice.
  const calls = () => fs.readFileSync(path.join(home, 'claude-calls.log'), 'utf8').split('\n').filter(l => l.startsWith('mcp add-json')).length
  const before = calls()
  assert.equal(kit(['_import'], JSON.stringify({ ...bundle, ...own })).status, 0)
  assert.equal(calls(), before)

  // Later, with the gateway: the server's renewed login and Google file stay; everything registers through the gateway.
  fs.writeFileSync(gl, JSON.stringify({ 'notion-x': { accessToken: 'SERVER-NEWER', refreshToken: 'r2' } }))
  fs.writeFileSync(g, 'server-google')
  const again = kit(['_import'], JSON.stringify({ ...bundle, ...own, secrets: { ...bundle.secrets, TASKDESK_KIT_GATEWAY_TOKEN: 'SECRET-GW' }, gateway: 'http://127.0.0.1:7391' }))
  assert.equal(again.status, 0, again.stderr)
  assert.doesNotMatch(again.stdout, /SECRET-/)
  assert.match(again.stdout, /login notion-x \(kept the server's\)/)
  assert.equal(JSON.parse(fs.readFileSync(gl, 'utf8'))['notion-x'].accessToken, 'SERVER-NEWER')
  assert.equal(fs.readFileSync(g, 'utf8'), 'server-google')
  const via = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers
  for (const n of Object.keys(CONNECTORS)) {
    assert.equal(via[n].type, 'http')
    assert.equal(via[n].url, `http://127.0.0.1:7391/mcp/${n}`)
    assert.match(via[n].headersHelper, new RegExp(`headers ${n}$`))
  }
  assert.equal(kit(['headers', 'slack-x']).stdout, '{"Authorization":"Bearer SECRET-GW"}')
})

test('one Linux user per person (td-<person>): their own folder, gateway.json, their own agents', () => {
  const mk = (who, key) => {
    const b = collect({ connectors: { 'google-a': CONNECTORS['google-a'], linear: CONNECTORS.linear }, secret: n => ({ LINEAR_API_KEY: key, GOOGLE_OAUTH_CLIENT_ID: 'gid' })[n], google: { 'a@example.com.json': `{"who":"${who}"}` }, claudeMd: `# ${who}\n`, addendum: '' }).bundle
    b.secrets.TASKDESK_KIT_GATEWAY_TOKEN = `${who}-GW`
    return { ...b, person: who, port: who === 'alice' ? 7392 : 7393, gateway: `http://127.0.0.1:${who === 'alice' ? 7392 : 7393}/u/${who}` }
  }
  for (const who of ['alice', 'bob']) {
    // Each person is a user of their own: a home of their own, no TASKDESK_KIT_HOME (the kit's normal folder).
    const { home, kit } = server()
    const env = { ...kit.env }
    delete env.TASKDESK_KIT_HOME
    const r = spawnSync(process.execPath, [BIN, '_import'], { env, input: JSON.stringify(mk(who, `${who}-KEY`)), encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.stdout, /-KEY|-GW/, 'no value printed')
    assert.doesNotMatch(r.stdout, /left as they are/, 'the agents of this user are always this person\'s')
    const cdir = path.join(home, '.config', 'taskdesk')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cdir, 'gateway.json'), 'utf8')), { person: who, port: who === 'alice' ? 7392 : 7393 })
    assert.equal(fs.existsSync(path.join(cdir, 'people')), false, 'no people/ layer')
    assert.equal(fs.existsSync(path.join(cdir, 'agents-person.json')), false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(cdir, 'secrets.json'), 'utf8'))['taskdesk'].LINEAR_API_KEY, `${who}-KEY`)
    assert.equal(fs.readFileSync(path.join(cdir, 'google', 'a@example.com.json'), 'utf8'), `{"who":"${who}"}`)
    assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), `# ${who}\n`)
    const reg = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers
    assert.equal(reg.linear.url, `http://127.0.0.1:${who === 'alice' ? 7392 : 7393}/u/${who}/mcp/linear`)
    assert.doesNotMatch(reg.linear.headersHelper, /TASKDESK_KIT_HOME/, 'the normal folder, no override')
    const h = spawnSync('/bin/sh', ['-c', reg.linear.headersHelper], { env, encoding: 'utf8' })
    assert.equal(h.stdout, `{"Authorization":"Bearer ${who}-GW"}`)
    // The kit's commands for this user need no --person; another person is refused.
    assert.equal(spawnSync(process.execPath, [BIN, 'gateway', 'status', '--person', who === 'alice' ? 'bob' : 'alice'], { env, encoding: 'utf8' }).status, 1)
    const st = spawnSync(process.execPath, [BIN, 'gateway', 'status', '--json'], { env, encoding: 'utf8' })
    assert.equal(st.status, 0, st.stderr)
    const sj = JSON.parse(st.stdout)
    assert.equal(sj.person, who)
    assert.equal(sj.port, who === 'alice' ? 7392 : 7393)
    assert.deepEqual(sj.connectors.map(c => [c.name, c.kind]), [['google-a', 'local'], ['linear', 'key']])
    const sl = JSON.parse(spawnSync(process.execPath, [BIN, 'secret', 'list', '--json'], { env, encoding: 'utf8' }).stdout)
    assert.deepEqual({ backend: sl.backend, names: sl.names }, { backend: 'file', names: ['GOOGLE_OAUTH_CLIENT_ID', 'LINEAR_API_KEY', 'TASKDESK_KIT_GATEWAY_TOKEN'] })
    assert.deepEqual(sl.items.map(i => `${i.service}/${i.name}`), ['taskdesk/GOOGLE_OAUTH_CLIENT_ID', 'taskdesk/LINEAR_API_KEY', 'taskdesk/TASKDESK_KIT_GATEWAY_TOKEN'])
    const ls = spawnSync(process.execPath, [BIN, 'list', '--json'], { env, encoding: 'utf8' })
    assert.doesNotMatch(ls.stdout, /-KEY|-GW/)
    assert.deepEqual(JSON.parse(ls.stdout).connectors.map(c => [c.name, c.kind, c.state]), [['google-a', 'local', 'registered'], ['linear', 'key', 'registered']])
  }
  const { kit } = server()
  const bad = spawnSync(process.execPath, [BIN, '_import'], { env: kit.env, input: JSON.stringify({ person: 'alice' }), encoding: 'utf8' })
  assert.notEqual(bad.status, 0, 'an import needs its port')
})

test('export-to: the layout from --user, the port, the per-user unit', () => {
  assert.deepEqual(layoutFor('td-alice'), { user: 'td-alice', person: 'alice' })
  assert.deepEqual(layoutFor('td-bob', 'bob'), { user: 'td-bob', person: 'bob' })
  assert.deepEqual(layoutFor(undefined, 'bob'), { user: 'td-bob', person: 'bob' }, 'without --user: the person\'s own user')
  assert.throws(() => layoutFor('td-bob', 'alice'), /belongs to bob/)
  assert.throws(() => layoutFor('taskdesk', 'alice'), /own Linux user td-<person>/)

  assert.equal(pickPort({ used: [22, 7391] }), 7392, 'the first free from 7391')
  assert.equal(pickPort({ used: [] }), 7391)
  assert.equal(pickPort({ current: 7400, used: [7391, 7400] }), 7400, 'its own port stays (it is in use by itself)')
  assert.equal(pickPort({ asked: 7400, current: 7400, used: [7400] }), 7400)
  assert.throws(() => pickPort({ asked: 7391, used: [7391] }), /in use/)
  assert.throws(() => pickPort({ asked: 80 }), /not a port/)

  assert.doesNotMatch(REMOTE.import, /people|TASKDESK_KIT_HOME/)
  const unit = gatewayInstall('td-alice', { port: 7392 })
  assert.match(unit, /\[ -f \/etc\/systemd\/system\/taskdesk-gateway@\.service \] \|\| \{ echo .*install-server\.sh/, "Dreamshift's own unit; the Mac installs none")
  assert.match(unit, /sudo systemctl enable 'taskdesk-gateway@td-alice'/)
  assert.match(unit, /sudo systemctl restart 'taskdesk-gateway@td-alice'/)
  assert.match(unit, /127\.0\.0\.1:7392\/health/)
  // Every health check has a time limit: a port systemd holds while the gateway does not serve it never answers.
  assert.doesNotMatch(unit, /curl (?!-m \d)/)
})

test("the server's kit is Dreamshift's (a link, never copied); kit skills become links; CLAUDE.md imports the addendum", async () => {
  const { kitPath, SERVER_ADDENDUM } = await import('../lib/export.mjs')
  const home = fs.mkdtempSync(path.join(root, 'clone-'))
  assert.match(REMOTE.kit, /K=\/opt\/taskdesk\/kit; \[ -x "\$K\/bin\/taskdesk" \] \|\| \[ -x "\$K\/bin\/dreamshift" \] \|\| \{ echo .*install-server\.sh/)
  // The command's name and its old one (kit/lib/cliname.mjs); a server from before the rename has only the old one.
  assert.match(REMOTE.kit, /\[ ! -x "\$K\/bin\/dreamshift" \] \|\| ln -sfn "\$K\/bin\/dreamshift" ~\/\.local\/bin\/dreamshift/)
  assert.match(REMOTE.kit, /ln -sfn "\$K\/bin\/taskdesk" ~\/\.local\/bin\/taskdesk/)
  assert.doesNotMatch(REMOTE.kit, /tar |git pull/, 'nothing copied or pulled')

  const kit = path.join(home, 'kit')
  fs.mkdirSync(path.join(kit, 'profiles', 'p', 'skills', 's'), { recursive: true })
  fs.symlinkSync(path.join(kit, 'profiles', 'p', 'skills', 's'), path.join(home, 'linked'))
  fs.mkdirSync(path.join(home, 'own'))
  assert.equal(kitPath(path.join(home, 'linked'), kit), path.join('profiles', 'p', 'skills', 's'))
  assert.equal(kitPath(path.join(home, 'own'), kit), null)
  assert.equal(SERVER_ADDENDUM, '@/opt/taskdesk/kit/assets/server-claude.md\n')
})

test("the Mac's imports of the kit's profile rules point to the server's kit", async () => {
  const { serverImports, collect } = await import('../lib/export.mjs')
  const mac = '# Mine\n\n<!-- taskdesk:start -->\n@/Users/alice/.taskdesk/app/kit/profiles/team/CLAUDE.md\n@/Users/alice/.taskdesk/app/kit/profiles/acme/CLAUDE.md\n<!-- taskdesk:end -->\n@/Users/alice/notes.md\n'
  const out = serverImports(mac)
  assert.match(out, /^@\/opt\/taskdesk\/kit\/profiles\/team\/CLAUDE\.md$/m)
  assert.match(out, /^@\/opt\/taskdesk\/kit\/profiles\/acme\/CLAUDE\.md$/m)
  assert.match(out, /^@\/Users\/alice\/notes\.md$/m, 'other imports stay')
  assert.match(collect({ connectors: {}, secret: () => null, claudeMd: mac, addendum: '@x\n' }).bundle.claudeMd, /^@\/opt\/taskdesk\/kit\/profiles\/team\/CLAUDE\.md$/m)
})

test('hidden prompt: says how many characters arrived, never the value (#1827)', () => {
  assert.equal(secrets.secretReceived('sk-abc'), '6 characters received.')
  assert.equal(secrets.secretReceived('x'), '1 character received.')
  assert.equal(secrets.secretReceived(''), 'Nothing received.')
  assert.doesNotMatch(secrets.secretReceived('sk-abc'), /sk-abc/)
})

test('a second export-to leaves a sealed "Asks you" connector sealed, with no sign-in of this computer', async () => {
  const { importBundle } = await import('../lib/export.mjs')
  const { loadConnectors, saveConnectors } = await import('../lib/connectors.mjs')
  const { LOGINS, loadLogins } = await import('../lib/gateway.mjs')
  const remote = { source: 'directory', type: 'http', url: 'https://mcp.notion.com/mcp', login: 'login' }
  saveConnectors({ sealed: { ...remote, level: 'approval', sealed: { at: 1 } } })
  fs.mkdirSync(path.dirname(LOGINS), { recursive: true })
  fs.writeFileSync(LOGINS, JSON.stringify({ sealed: { serverUrl: remote.url } }))
  const bundle = { person: 'alice', port: 4711, agents: false, connectors: { sealed: remote }, logins: { sealed: { serverUrl: remote.url, accessToken: 'old' } } }
  importBundle(bundle, { plugins: false })
  assert.deepEqual(loadConnectors().sealed.sealed, { at: 1 })
  assert.equal(loadLogins().sealed.accessToken, undefined)
})
