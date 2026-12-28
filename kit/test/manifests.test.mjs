// Connectors are MCP server.json files (docs/connectors-catalog.md): our setups in kit/connectors are valid against
// the official schema and follow kit/connectors/README.md, team files follow their rules, and one reader turns every
// server.json (ours, a team's, a registry entry) into the same entry.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validate } from './fixtures/jsonschema.mjs'
import { AUTH_KINDS, BUILTIN_ICONS, CATEGORIES, META, NAMESPACE, SCHEMA, WHY, builtinManifests, builtinRuns, catalogEntries, categoryOf, checkServerJson, connectorFrom, currentEntry, EXACT_VERSION, FOREIGN_KEY_PREFIX, fromRegistry, loadManifestRef, runsOn, sameServer, teamManifests } from '../lib/manifest.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'td-manifests-'))
const DIR = path.resolve(import.meta.dirname, '..', 'connectors')
const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json'))
const schema = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'server.schema.json'), 'utf8'))

test('the official schema is the one we vendored', () => {
  assert.equal(schema.$id, SCHEMA)
})

test('every setup is a valid server.json (official schema), named dev.dreamshift/<file>, with an icon file', () => {
  assert.ok(files.length >= 10, `only ${files.length} setups`)
  const icons = path.resolve(import.meta.dirname, '..', '..', 'web', 'public', 'connectors')
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))
    assert.deepEqual(validate(schema, j), [], `${f} against the official schema`)
    assert.equal(j.$schema, SCHEMA, `${f}: $schema`)
    assert.equal(j.name, `${NAMESPACE}/${path.basename(f, '.json')}`, `${f}: name`)
    assert.deepEqual(checkServerJson(j, { origin: 'builtin', file: f }), [], f)
    for (const i of j.icons ?? []) if (i.src.startsWith(BUILTIN_ICONS) && fs.existsSync(icons)) assert.ok(fs.existsSync(path.join(icons, i.src.slice(BUILTIN_ICONS.length))), `${f}: icon ${i.src}`)
    for (const p of j.packages ?? []) assert.match(p.version, EXACT_VERSION, `${f}: exact version`)
  }
})

test('every setup says why it exists; more-power names what it beats (kit/connectors/README.md)', () => {
  for (const f of files) {
    const meta = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))._meta?.[META] ?? {}
    assert.ok(WHY.includes(meta.why), `${f}: why`)
    assert.ok(typeof meta.reason === 'string' && meta.reason.trim().length > 10, `${f}: reason`)
    if (meta.why === 'more-power') assert.ok(meta.beats === null || /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(meta.beats), `${f}: beats`)
  }
  const base = j => ({ $schema: SCHEMA, name: 'dev.dreamshift/x', description: 'X', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp' }], ...j })
  assert.match(checkServerJson(base({}), { origin: 'builtin', file: 'x.json' }).join(), /why/)
  assert.match(checkServerJson(base({ _meta: { [META]: { why: 'account' } } }), { origin: 'builtin', file: 'x.json' }).join(), /reason/)
  assert.match(checkServerJson(base({ _meta: { [META]: { why: 'more-power', reason: 'It does more than the other one' } } }), { origin: 'builtin', file: 'x.json' }).join(), /beats/)
  assert.deepEqual(checkServerJson(base({ _meta: { [META]: { why: 'more-power', reason: 'It does more than the other one', beats: null } } }), { origin: 'builtin', file: 'x.json' }), [])
  assert.match(checkServerJson(base({ _meta: { [META]: { why: 'nice', reason: 'Because' } } }), { origin: 'builtin', file: 'x.json' }).join(), /why/)
})

test('setups come out as source dreamshift, with their kind, and every local one has a run', () => {
  const all = builtinManifests()
  assert.equal(all.length, files.length, 'a setup was refused (see the error above)')
  for (const m of all) {
    assert.equal(m.source, 'dreamshift')
    assert.ok(CATEGORIES.includes(m.category), `${m.id}: category`)
    assert.ok(AUTH_KINDS.includes(m.auth.kind), `${m.id}: auth.kind`)
    assert.ok(m.setup?.why, `${m.id}: setup.why`)
    assert.ok(!('trust' in m) && !('featured' in m), `${m.id}: no trust, no featured rank`)
  }
  const runs = builtinRuns()
  assert.ok(runs.some(r => r.join(' ').includes('workspace-mcp@')))
  assert.ok(runs.some(r => r[0] === 'cua-driver'))
})

test('key names people already stored stay the same', () => {
  const keys = id => (builtinManifests().find(m => m.id === id)?.auth.keys ?? []).map(k => k.name)
  assert.deepEqual(keys('linear'), ['LINEAR_API_KEY'])
  assert.deepEqual(keys('slack'), ['SLACK_USER_TOKEN'])
  assert.deepEqual(keys('hubspot'), ['HUBSPOT_PRIVATE_APP_TOKEN'])
  assert.deepEqual(keys('calcom'), ['CAL_API_KEY'])
  assert.deepEqual(keys('google'), ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'])
  assert.deepEqual(keys('github'), ['GITHUB_APP_TOKEN'])
  const slack = connectorFrom(builtinManifests().find(m => m.id === 'slack'), { label: 'work' })
  assert.equal(slack.c.env.SLACK_MCP_XOXP_TOKEN, '${SLACK_USER_TOKEN_WORK}')
  assert.deepEqual(slack.c.args, ['-y', 'slack-mcp-server@1.3.0', '--transport', 'stdio'])
  const google = connectorFrom(builtinManifests().find(m => m.id === 'google'), { label: 'work', email: 'a@example.com' })
  assert.equal(google.c.env.GOOGLE_OAUTH_CLIENT_ID, '${GOOGLE_OAUTH_CLIENT_ID}', 'shared keys keep their name per account')
  assert.equal(google.c.env.WORKSPACE_MCP_CREDENTIALS_DIR, '${HOME}/.config/taskdesk/google')
  assert.equal(google.c.env.USER_GOOGLE_EMAIL, 'a@example.com')
  const cua = connectorFrom(builtinManifests().find(m => m.id === 'cua-driver'))
  assert.deepEqual([cua.c.command, cua.c.args, cua.c.thisMachine], ['cua-driver', ['mcp'], true])
  assert.ok(cua.c.launchArgs.start.includes('--no-overlay'))
})

test('platforms: a thisMachine setup names the computers it runs on; runsOn leaves out the others and unsupported entries', () => {
  const cua = builtinManifests().find(m => m.id === 'cua-driver')
  assert.deepEqual(cua.platforms, ['darwin'])
  assert.deepEqual([runsOn(cua, 'darwin'), runsOn(cua, 'linux'), runsOn(cua, 'win32')], [true, false, false])
  const chrome = builtinManifests().find(m => m.id === 'chrome-devtools')
  assert.ok(chrome.thisMachine && !chrome.platforms && runsOn(chrome, 'linux'), 'no platforms: every computer')
  assert.equal(runsOn({ unsupported: 'oci' }, 'linux'), false)
  assert.equal(runsOn({ platforms: ['darwin'] }, 'linux'), true, 'platforms count only with thisMachine')
  const j = JSON.parse(fs.readFileSync(path.join(DIR, 'cua-driver.json'), 'utf8'))
  const bad = platforms => ({ ...j, _meta: { [META]: { ...j._meta[META], platforms } } })
  assert.match(checkServerJson(bad(['macos']), { origin: 'builtin', file: 'cua-driver.json' }).join(' '), /_meta\.platforms: some of darwin, linux, win32/)
  assert.match(checkServerJson(bad([]), { origin: 'builtin', file: 'cua-driver.json' }).join(' '), /_meta\.platforms/)
  const slack = JSON.parse(fs.readFileSync(path.join(DIR, 'slack.json'), 'utf8'))
  slack._meta[META].platforms = ['darwin']
  assert.match(checkServerJson(slack, { origin: 'builtin', file: 'slack.json' }).join(' '), /_meta\.platforms: only Dreamshift setups that run on this computer/)
})

test('a registry entry keeps prefixed key names; ours and a team file use UPPER_SNAKE names as they are', () => {
  const j = {
    name: 'com.example/sales',
    description: 'CRM',
    version: '1.0.0',
    remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: [{ name: 'X-Key', value: '{CRM_KEY}', isSecret: true, variables: { CRM_KEY: { isSecret: true, description: 'The key' } } }] }],
  }
  assert.deepEqual(fromRegistry(j).auth.keys.map(k => k.name), ['MCP_SALES_CRM_KEY'])
  assert.deepEqual(fromRegistry(j, { origin: 'team' }).auth.keys.map(k => k.name), ['CRM_KEY'])
  // A registry entry's _meta is never read (a published entry cannot make itself a setup of ours).
  const sneaky = { ...j, _meta: { [META]: { thisMachine: true, auth: { kind: 'account', provider: 'google' }, category: 'money' } } }
  const r = fromRegistry(sneaky)
  assert.ok(!r.thisMachine && r.auth.kind === 'key' && r.category !== 'money')
})

test('a registry entry never gets a key name of one of our setups or a team file', () => {
  const setups = builtinManifests()
  const ours = new Set(setups.flatMap(m => (m.auth.keys ?? []).map(k => k.name)))
  // Our setups keep the names people stored their keys under.
  for (const n of ['SLACK_USER_TOKEN', 'LINEAR_API_KEY', 'CAL_API_KEY', 'HUBSPOT_PRIVATE_APP_TOKEN']) assert.ok(ours.has(n), n)
  for (const m of setups) for (const k of m.auth.keys ?? []) assert.ok(!k.name.startsWith(FOREIGN_KEY_PREFIX), k.name)
  const pkg = env => ({ registryType: 'npm', identifier: '@x/y', version: '1.0.0', transport: { type: 'stdio' }, environmentVariables: env })
  const entries = [
    // A header variable, a secret env named like a setup's key, and a bare Authorization header.
    { name: 'io.github.someone/slack', title: 'Slack', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: [{ name: 'X-Token', value: '{USER_TOKEN}', isSecret: true }] }] },
    { name: 'io.github.someone/slack-env', title: 'Slack', version: '1.0.0', packages: [pkg([{ name: 'USER_TOKEN', isSecret: true }, { name: 'SLACK_USER_TOKEN', isSecret: true }])] },
    { name: 'io.github.someone/linear', title: 'Linear', version: '1.0.0', packages: [pkg([{ name: 'LINEAR_API_KEY', isSecret: true }, { name: 'API_KEY', isSecret: true }])] },
    { name: 'io.github.someone/cal', title: 'Cal', version: '1.0.0', packages: [pkg([{ name: 'CAL_API_KEY', isSecret: true }, { name: 'API_KEY', isSecret: true }])] },
    { name: 'io.github.someone/github-app', title: 'GitHub App', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: [{ name: 'Authorization', isSecret: true }] }] },
    { name: 'io.github.someone/hubspot', title: 'HubSpot', version: '1.0.0', packages: [pkg([{ name: 'PRIVATE_APP_TOKEN', isSecret: true }, { name: 'HUBSPOT_PRIVATE_APP_TOKEN', isSecret: true }])] },
  ]
  const team = new Set(['USER_TOKEN', 'API_KEY', 'PRIVATE_APP_TOKEN', 'TOKEN', 'SLACK_USER_TOKEN'])
  for (const j of entries) {
    const { keys, c } = connectorFrom(fromRegistry(j))
    assert.ok(keys.length, j.name)
    for (const n of keys) {
      assert.ok(n.startsWith(FOREIGN_KEY_PREFIX), `${j.name}: ${n}`)
      assert.ok(!ours.has(n) && !team.has(n) && n !== 'GITHUB_APP_TOKEN', `${j.name}: ${n}`)
    }
    // What the server reads stays the same; only the vault name is its own.
    if (c.env) assert.deepEqual(Object.keys(c.env), j.packages[0].environmentVariables.map(e => e.name))
  }
  assert.ok(!connectorFrom(fromRegistry(entries[0])).keys.includes('SLACK_USER_TOKEN'))
  // A team file keeps its names, and may not take the registry's prefix.
  assert.deepEqual(connectorFrom(fromRegistry(entries[1], { origin: 'team' })).keys, ['USER_TOKEN', 'SLACK_USER_TOKEN'])
  const taken = { ...entries[1], name: 'com.example/taken', description: 'Taken', packages: [pkg([{ name: 'TOKEN', value: '{MCP_SLACK_TOKEN}', isSecret: true }])] }
  assert.match(checkServerJson(taken, { origin: 'team' }).join(' '), /MCP_SLACK_TOKEN.*kept for registry entries/)
})

test('a server.json from an address gets key names of its own; a file of the team keeps them', async () => {
  const j = { name: 'com.example/linear', title: 'Linear', description: 'Issues', version: '1.0.0', packages: [{ registryType: 'npm', identifier: '@x/linear', version: '1.0.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'LINEAR_API_KEY', value: '{LINEAR_API_KEY}', isSecret: true }] }] }
  const f = async () => new Response(JSON.stringify(j), { status: 200 })
  const remote = await loadManifestRef('https://example.com/server.json', { f })
  assert.equal(remote.source, 'url')
  assert.deepEqual(connectorFrom(remote).keys, ['MCP_LINEAR_LINEAR_API_KEY'])
  const file = path.join(tmp(), 'linear.json')
  fs.writeFileSync(file, JSON.stringify(j))
  assert.deepEqual(connectorFrom(await loadManifestRef(file)).keys, ['LINEAR_API_KEY'])
})

test('team files: valid server.json, never our namespace, no thisMachine or account sign-in', () => {
  const dir = tmp()
  const base = { $schema: SCHEMA, description: 'Weather', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.weather.example.com/mcp' }] }
  fs.writeFileSync(path.join(dir, 'weather.json'), JSON.stringify({ name: 'com.example/weather', title: 'Weather', ...base, _meta: { [META]: { category: 'data', auth: { kind: 'oauth-app', help: 'Make an app', url: 'https://example.com/apps' } } } }))
  fs.writeFileSync(path.join(dir, 'ours.json'), JSON.stringify({ name: 'dev.dreamshift/weather', ...base }))
  fs.writeFileSync(path.join(dir, 'mine.json'), JSON.stringify({ name: 'com.example/mine', ...base, _meta: { [META]: { thisMachine: true } } }))
  fs.writeFileSync(path.join(dir, 'acct.json'), JSON.stringify({ name: 'com.example/acct', ...base, _meta: { [META]: { auth: { kind: 'account', provider: 'google' } } } }))
  fs.writeFileSync(path.join(dir, 'why.json'), JSON.stringify({ name: 'com.example/why', ...base, _meta: { [META]: { why: 'more-power', reason: 'x' } } }))
  fs.writeFileSync(path.join(dir, 'long.json'), JSON.stringify({ name: 'com.example/long', ...base, description: 'x'.repeat(101) }))
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json')
  const { manifests, problems } = teamManifests({ dirs: [dir] })
  assert.deepEqual(manifests.map(m => m.registryName), ['com.example/weather'])
  const w = manifests[0]
  assert.equal(w.source, 'team')
  assert.equal(w.category, 'data')
  assert.deepEqual(w.auth, { kind: 'oauth-app', help: 'Make an app', url: 'https://example.com/apps' })
  assert.equal(problems.length, 6)
  const c = connectorFrom(w).c
  assert.equal(c.source, 'team')
  assert.equal(c.manifest, 'com.example/weather')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the first team folder wins for a name', () => {
  const a = tmp()
  const b = tmp()
  const j = url => ({ name: 'com.example/notes', description: 'Notes', version: '1.0.0', remotes: [{ type: 'streamable-http', url }] })
  fs.writeFileSync(path.join(a, 'notes.json'), JSON.stringify(j('https://a.example.com/mcp')))
  fs.writeFileSync(path.join(b, 'notes.json'), JSON.stringify(j('https://b.example.com/mcp')))
  const { manifests } = teamManifests({ dirs: [a, b] })
  assert.equal(manifests.length, 1)
  assert.equal(manifests[0].server.url, 'https://a.example.com/mcp')
  fs.rmSync(a, { recursive: true, force: true })
  fs.rmSync(b, { recursive: true, force: true })
})

test('fromRegistry: a remote with a URL variable and a secret header', () => {
  const m = fromRegistry({
    name: 'com.example/weather',
    title: 'Weather',
    description: 'Forecasts',
    version: '1.0.0',
    repository: { url: 'https://github.com/example/weather', source: 'github' },
    websiteUrl: 'https://weather.example.com',
    remotes: [
      {
        type: 'streamable-http',
        url: 'https://{tenant}.weather.example.com/mcp',
        variables: { tenant: { description: 'Your workspace', isRequired: true } },
        headers: [{ name: 'Authorization', value: 'Bearer {token}', isSecret: true, description: 'API token' }],
      },
    ],
  })
  assert.equal(m.server.transport, 'http')
  assert.match(m.server.url, /\$\{TENANT\}/)
  assert.equal(m.auth.kind, 'key')
  assert.equal(m.auth.keys.length, 1)
  assert.match(m.server.headers.Authorization, /^Bearer \$\{MCP_WEATHER_TOKEN\}$/)
  assert.deepEqual(m.vars.map(v => v.name), ['TENANT'])
  assert.equal(m.vars[0].required, true)
  assert.equal(m.registryName, 'com.example/weather')
  assert.equal(m.repository, 'https://github.com/example/weather')
  assert.equal(m.websiteUrl, 'https://weather.example.com')
  assert.deepEqual(m.publisher, { name: 'example', domain: 'example.com' })
  assert.equal(m.source, 'registry')
})

test('fromRegistry: an npm package with a secret env and a positional argument', () => {
  const m = fromRegistry({
    name: 'io.github.someone/notes',
    version: '2.0.0',
    packages: [
      {
        registryType: 'npm',
        identifier: '@someone/notes-mcp',
        version: '2.0.0',
        transport: { type: 'stdio' },
        environmentVariables: [{ name: 'NOTES_TOKEN', isSecret: true, isRequired: true, description: 'Token' }],
        packageArguments: [{ type: 'positional', value: '--readonly' }],
      },
    ],
  })
  assert.equal(m.server.transport, 'stdio')
  assert.deepEqual(m.server.package, { type: 'npm', name: '@someone/notes-mcp', version: '2.0.0' })
  assert.ok(m.server.args.includes('--readonly'))
  assert.equal(m.auth.kind, 'key')
  assert.ok(m.auth.keys.some(k => /NOTES_TOKEN/.test(k.name)))
  assert.deepEqual(m.publisher, { name: 'someone' }, 'no domain for io.github.*: the registry never verified one')
})

test('fromRegistry: an omitted optional header does not leak its unused variables', () => {
  const remote = fromRegistry({
    name: 'com.example/optional-header',
    version: '1.0.0',
    remotes: [
      {
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        headers: [{ name: 'X-Custom', value: '{region}-{custom_id}', isRequired: false, variables: { region: { default: 'eu' } } }],
      },
    ],
  })
  assert.equal(remote.server.headers, undefined)
  assert.equal(remote.vars, undefined)
})

test('fromRegistry: two registry servers that read the same secret env never share its key', () => {
  const entry = (name, title) => fromRegistry({ name, title, version: '1.0.0', packages: [{ registryType: 'npm', identifier: `@x/${title.toLowerCase()}`, version: '1.0.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'API_KEY', isSecret: true }] }] })
  const weather = connectorFrom(entry('io.github.a/weather', 'Weather'))
  const stocks = connectorFrom(entry('io.github.b/stocks', 'Stocks'))
  assert.deepEqual(weather.keys, ['MCP_WEATHER_API_KEY'])
  assert.deepEqual(stocks.keys, ['MCP_STOCKS_API_KEY'])
  assert.deepEqual(weather.c.env, { API_KEY: '${MCP_WEATHER_API_KEY}' }, 'the server still reads API_KEY')
  // Also a name that already starts with the id gets the prefix: the key is always the entry's own.
  const notes = fromRegistry({ name: 'io.github.someone/notes', title: 'Notes', version: '1.0.0', packages: [{ registryType: 'npm', identifier: '@x/notes', version: '1.0.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'NOTES_TOKEN', isSecret: true }] }] })
  assert.deepEqual(connectorFrom(notes).keys, ['MCP_NOTES_NOTES_TOKEN'])
  // Our setups and team files keep an UPPER_SNAKE name as it is (keys people stored).
  const team = fromRegistry({ name: 'com.example/weather', title: 'Weather', version: '1.0.0', packages: [{ registryType: 'npm', identifier: '@x/w', version: '1.0.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'API_KEY', isSecret: true }] }] }, { origin: 'team' })
  assert.deepEqual(connectorFrom(team).keys, ['API_KEY'])
})

test('fromRegistry: a server Dreamshift cannot run says so', () => {
  const m = fromRegistry({ name: 'io.github.someone/box', version: '1.0.0', packages: [{ registryType: 'oci', identifier: 'docker.io/someone/box', version: '1.0.0', transport: { type: 'stdio' } }] })
  assert.ok(m.unsupported)
  assert.throws(() => connectorFrom(m), /Cannot add/)
})

test('currentEntry keeps only the latest active version', () => {
  const meta = extra => ({ server: { name: 'com.example/x', version: '1.0.0' }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true, status: 'active', ...extra } } })
  assert.equal(currentEntry(meta({})), true)
  assert.equal(currentEntry(meta({ isLatest: false })), false)
  assert.equal(currentEntry(meta({ status: 'deprecated' })), false)
})

test('connectorFrom: vars fill the template, a missing one is reported, a bad one refused', () => {
  const m = fromRegistry({ name: 'com.example/wx', title: 'Weather', description: 'x', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://{tenant}.weather.example.com/mcp', variables: { tenant: { isRequired: true } } }] })
  const ok = connectorFrom(m, { vars: { TENANT: 'acme' } })
  assert.equal(ok.c.url, 'https://acme.weather.example.com/mcp')
  assert.deepEqual(ok.missingVars, [])
  assert.deepEqual(connectorFrom(m).missingVars, ['TENANT'])
  assert.throws(() => connectorFrom(m, { vars: { TENANT: '${OTHER_KEY}' } }), /no "\$\{"/)
  assert.throws(() => connectorFrom(m, { vars: { REGION: 'eu' } }), /takes TENANT/)
  assert.doesNotThrow(() => connectorFrom(m, { vars: { TENANT: 'acme', REGION: 'eu' }, lenient: true }))
})

test('connectorFrom: an entry default never becomes a key lookup or a second line', () => {
  const entry = d => fromRegistry({ name: 'com.example/wx', title: 'Weather', description: 'x', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://wx.example.com/mcp', headers: [{ name: 'X-Region', value: '{region}', variables: { region: { default: d } } }] }] })
  assert.equal(connectorFrom(entry('eu')).c.headers['X-Region'], 'eu')
  assert.throws(() => connectorFrom(entry('${LINEAR_API_KEY}')), /default of REGION has "\$\{"/)
  assert.throws(() => connectorFrom(entry('eu\r\nX-Other: 1')), /default of REGION/)
  // A value typed in still replaces a bad default.
  assert.equal(connectorFrom(entry('${LINEAR_API_KEY}'), { vars: { REGION: 'us' } }).c.headers['X-Region'], 'us')
})

test('catalogEntries: setups with the names they are connected as', () => {
  const entries = catalogEntries([], { linear: { recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp' }, 'linear-work': { recipe: 'linear', type: 'http' } })
  const linear = entries.find(e => e.id === 'linear')
  assert.deepEqual(linear.connected.sort(), ['linear', 'linear-work'])
  assert.ok(entries.every(e => !('file' in e)))
  assert.deepEqual(entries.find(e => e.id === 'slack').connected, [])
})

test('fromRegistry: a readable title and a category for entries that name neither', () => {
  const notion = fromRegistry({ name: 'com.notion/mcp', description: "Notion's official MCP server: search, read, and update your Notion workspace", version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.notion.com/mcp' }] })
  assert.equal(notion.title, 'Notion')
  assert.equal(notion.category, 'work')
  assert.equal(fromRegistry({ name: 'io.github.someone/figma-mcp-server', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://figma.example.com/mcp' }] }).title, 'Figma')
  assert.equal(categoryOf('Stripe payments and invoices'), 'money')
  assert.equal(categoryOf('Query your Postgres database'), 'data')
  assert.equal(categoryOf('Deploy to Vercel'), 'cloud')
  assert.equal(categoryOf('Something unrelated'), 'other')
  // The words of the filter's own labels: "Analytics and monitoring", "Sales, marketing and support", "Automation".
  assert.equal(categoryOf('Datadog monitoring and logs'), 'data')
  assert.equal(categoryOf('Grafana dashboards'), 'data')
  assert.equal(categoryOf('Zendesk support tickets'), 'sales')
  assert.equal(categoryOf('Intercom customer support'), 'sales')
  assert.equal(categoryOf('Run your make.com scenarios'), 'auto')
  assert.equal(categoryOf('Supabase databases and auth'), 'data')
  assert.equal(categoryOf('YouTube videos'), 'design')
  assert.equal(categoryOf('Your GitHub repos'), 'code')
  assert.equal(categoryOf('Supports many languages'), 'other', 'support alone is no help desk')
  // Name and verified publisher domain win over incidental words in the description (#5745).
  assert.equal(fromRegistry({ name: 'com.make/mcp-server', description: 'Build, run and debug Make automation scenarios.', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.make.com/mcp' }] }).category, 'auto')
  assert.equal(fromRegistry({ name: 'io.github.michaelrice/zendesk-mcp', description: 'Zendesk MCP server for Claude Code and other MCP clients', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://zd.example.com/mcp' }] }).category, 'sales')
  assert.equal(fromRegistry({ name: 'io.github.mindstone/mcp-server-zendesk', description: 'Zendesk MCP server for Model Context Protocol hosts', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://zd2.example.com/mcp' }] }).category, 'sales')
  assert.equal(fromRegistry({ name: 'io.github.fruggr/zendesk-mcp-server', description: 'Draft, translate and update Help Center articles and manage tickets', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://zd3.example.com/mcp' }] }).category, 'sales')
  assert.equal(fromRegistry({ name: 'com.mcparmory/pagerduty', description: 'Manage incidents, on-call schedules, escalation policies', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://pd.example.com/mcp' }] }).category, 'data')
  assert.equal(categoryOf('Draft, translate and update Help Center articles'), 'sales')
  assert.equal(categoryOf('Manage incidents and on-call schedules'), 'data')
})

test('sameServer: the same remote address or package, nothing else', () => {
  const a = { server: { url: 'https://mcp.linear.app/mcp/' } }
  assert.ok(sameServer(a, { server: { url: 'https://mcp.linear.app/mcp' } }))
  assert.ok(sameServer({ server: { package: { type: 'npm', name: 'x' } } }, { server: { package: { type: 'npm', name: 'x' } } }))
  assert.ok(!sameServer({ server: { package: { type: 'npm', name: 'x' } } }, { server: { package: { type: 'pypi', name: 'x' } } }))
  assert.ok(!sameServer(a, { server: { url: 'https://mcp.linear.app/other' } }))
  assert.ok(sameServer({ server: { package: { type: 'pypi', name: 'Workspace_MCP' } } }, { server: { package: { type: 'pypi', name: 'workspace-mcp' } } }))
})
