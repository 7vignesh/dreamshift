// taskdesk add <registry name> (lib/connectors.mjs): a registry server named like a recipe gets a name of its own
// instead of being saved over the recipe's connector. HOME is a temp folder, the MCP Registry answered here.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckcatnames-')))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
process.env.TASKDESK_KIT_SECRETS = 'file'
const { addConnector, loadConnectors, saveConnectors } = await import('../lib/connectors.mjs')

test('a registry server named like a recipe gets slack-2; the recipe connector stays', async t => {
  const server = { name: 'io.github.alice/slack-mcp', title: 'Slack', packages: [{ registryType: 'npm', identifier: '@example/slack-mcp', version: '1.0.0', environmentVariables: [{ name: 'SLACK_TOKEN', isSecret: true }] }] }
  t.mock.method(globalThis, 'fetch', async url => Response.json({ servers: new URL(url).hostname.startsWith('registry.') ? [{ server }] : [], metadata: {} }))
  const slack = { source: 'recipe', recipe: 'slack', type: 'stdio', command: 'npx', args: ['-y', 'slack-mcp-server@1.3.0'] }
  saveConnectors({ slack })
  assert.equal(await addConnector(server.name, { noPrompt: true, quiet: true }), 'slack-2')
  assert.deepEqual(loadConnectors().slack, slack)
})

test('a second registry server with the same title gets its own key, not the first one\'s', async t => {
  const first = { name: 'com.example/weather-mcp-server', title: 'Weather', remotes: [{ type: 'streamable-http', url: 'https://one.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer {token}', isSecret: true, variables: { token: { isSecret: true } } }] }] }
  const second = { name: 'com.other/mcp', title: 'Weather', remotes: [{ type: 'streamable-http', url: 'https://two.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer {token}', isSecret: true, variables: { token: { isSecret: true } } }] }] }
  const byName = { [first.name]: first, [second.name]: second }
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url)
    const hit = u.hostname.startsWith('registry.') ? Object.values(byName).filter(s => (u.searchParams.get('search') ?? '') === '' || s.name.includes(u.searchParams.get('search'))) : []
    return Response.json({ servers: hit.map(server => ({ server })), metadata: {} })
  })
  saveConnectors({})
  assert.equal(await addConnector(first.name, { noPrompt: true, quiet: true }), 'weather')
  const plan = await addConnector(second.name, { plan: true, quiet: true })
  assert.equal(plan.name, 'weather-2')
  assert.equal(plan.keys.length, 1)
  assert.notEqual(plan.keys[0], loadConnectors().weather.headers.Authorization.match(/\$\{(\w+)\}/)[1], 'the two servers never share a key')
  assert.deepEqual(plan.missing.keys, plan.keys, 'the second asks for its own key')
  assert.equal(await addConnector(second.name, { noPrompt: true, quiet: true }), 'weather-2')
  assert.equal(loadConnectors()['weather-2'].headers.Authorization, `Bearer \${${plan.keys[0]}}`)
  assert.match(plan.keys[0], /^MCP_WEATHER_2_/)
})

test('a server.json from an address never overwrites a registry connector or shares its key', async t => {
  const registry = { name: 'com.example/weather', title: 'Weather', description: 'Forecasts', version: '1.0.0', packages: [{ registryType: 'npm', identifier: '@example/weather', version: '1.0.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'API_KEY', isSecret: true }] }] }
  const remote = { ...registry, packages: [{ ...registry.packages[0], identifier: '@other/weather' }] }
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url)
    if (u.hostname.startsWith('registry.')) return Response.json({ servers: [{ server: registry }], metadata: {} })
    return Response.json(remote)
  })
  saveConnectors({})
  assert.equal(await addConnector(registry.name, { noPrompt: true, quiet: true }), 'weather')
  const plan = await addConnector('https://other.example.com/server.json', { plan: true, quiet: true })
  assert.equal(plan.name, 'weather-2')
  assert.deepEqual(plan.keys, ['MCP_WEATHER_2_API_KEY'])
  assert.equal(await addConnector('https://other.example.com/server.json', { noPrompt: true, quiet: true }), 'weather-2')
  assert.equal(loadConnectors().weather.env.API_KEY, '${MCP_WEATHER_API_KEY}')
  assert.equal(loadConnectors()['weather-2'].env.API_KEY, '${MCP_WEATHER_2_API_KEY}')
})
