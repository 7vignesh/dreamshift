// A setup we dropped because a registry has an equal entry (notion, stripe …, docs/connectors-catalog.md) leaves the
// connectors people made from it as they were: their `recipe` names no setup any more (manifestOf is null), and list,
// describe, refreshFromRecipes, annotate, doctor and the gateway go on without one.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-dropped-')))
const kitHome = path.join(root, '.config', 'taskdesk')
process.env.HOME = process.env.USERPROFILE = root
process.env.TASKDESK_KIT_HOME = kitHome
process.env.TASKDESK_KIT_SECRETS = 'file'
after(() => fs.rmSync(root, { recursive: true, force: true }))

const { annotate, describe, loadConnectors, refreshFromRecipes, saveConnectors, thisMachine } = await import('../lib/connectors.mjs')
const { manifestOf } = await import('../lib/manifest.mjs')
const { startLogin } = await import('../lib/gateway.mjs')

const notion = { source: 'recipe', recipe: 'notion', trust: 'tested', type: 'http', url: 'https://mcp.notion.com/mcp', login: 'login' }
const stripe = { source: 'recipe', recipe: 'stripe', type: 'http', url: 'https://mcp.stripe.com', login: 'login', level: 'approval' }
const brave = { source: 'recipe', recipe: 'brave', type: 'stdio', command: 'npx', args: ['-y', '@brave/brave-search-mcp-server@2.2.0'], env: { BRAVE_API_KEY: '${BRAVE_API_KEY}' } }

test('saved connectors of dropped setups stay as saved, and every reader goes on', async t => {
  saveConnectors({ notion, stripe, brave })
  assert.equal(manifestOf(notion), null)
  assert.equal(describe(notion), 'Dreamshift setup · browser login')
  assert.equal(describe(brave), 'Dreamshift setup · key')
  assert.equal(thisMachine(brave), false)
  assert.deepEqual(refreshFromRecipes(), [])
  t.mock.method(globalThis, 'fetch', () => {
    throw new Error('no network in this test')
  })
  await annotate()
  assert.deepEqual(loadConnectors(), { notion, stripe, brave })
})

test('the CLI lists them (list, list --json, doctor)', () => {
  saveConnectors({ notion, stripe, brave })
  const env = { ...process.env, HOME: root, TASKDESK_KIT_HOME: kitHome, TASKDESK_KIT_SECRETS: 'file', TASKDESK_KIT_NO_UPDATE: '1' }
  const bin = path.join(import.meta.dirname, '..', 'bin', 'dreamshift')
  const json = spawnSync(process.execPath, [bin, 'list', '--json'], { env, encoding: 'utf8', input: '', timeout: 30000 })
  assert.equal(json.status, 0, json.stderr)
  const names = JSON.parse(json.stdout).connectors.map(c => [c.name, c.recipe])
  assert.deepEqual(names, [['brave', 'brave'], ['notion', 'notion'], ['stripe', 'stripe']])
  const plain = spawnSync(process.execPath, [bin, 'list'], { env, encoding: 'utf8', input: '', timeout: 30000 })
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /notion\s.*Dreamshift setup/)
  const line = (out, name) => out.split('\n').map(l => l.trim()).find(l => l.startsWith(`${name} `))
  const doctor = spawnSync(process.execPath, [bin, 'doctor'], { env, encoding: 'utf8', input: '', timeout: 60000 })
  assert.equal(doctor.status, 0, doctor.stderr)
  assert.match(doctor.stdout, /notion\s/)
  assert.match(doctor.stdout, /stripe\s+asks you \(through Dreamshift\)/)
  assert.doesNotMatch(doctor.stdout, /tested/)
  // One state rule for both (connectorState): doctor's row is list's row.
  for (const name of ['brave', 'notion', 'stripe']) assert.equal(line(doctor.stdout, name), line(plain.stdout, name), name)
})

test('the gateway still signs one in', async () => {
  saveConnectors({ notion })
  const issuer = { issuer: 'https://issuer.example.com', authorization_endpoint: 'https://issuer.example.com/consent', token_endpoint: 'https://issuer.example.com/token', registration_endpoint: 'https://issuer.example.com/clients' }
  const f = async (input, init = {}) => {
    const url = String(input)
    if (url.endsWith('/.well-known/oauth-protected-resource') || url.includes('/.well-known/oauth-protected-resource/')) return Response.json({ resource: notion.url, authorization_servers: [issuer.issuer] })
    if (url.includes('/.well-known/oauth-authorization-server')) return Response.json(issuer)
    if (url === issuer.registration_endpoint && init.method === 'POST') return Response.json({ client_id: 'test-client' }, { status: 201 })
    return new Response(null, { status: 404 })
  }
  const { url } = await startLogin('notion', { f })
  assert.equal(new URL(url).origin + new URL(url).pathname, issuer.authorization_endpoint)
})
