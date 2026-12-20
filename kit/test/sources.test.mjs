// Team registries (lib/sources.mjs, `taskdesk sources`): any server with the MCP Registry API; its entries come out as
// source "team". HOME is a temp folder; the registry answers here.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-sources-')))
process.env.HOME = process.env.USERPROFILE = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
after(() => fs.rmSync(root, { recursive: true, force: true }))
const { addSource, listSources, removeSource, sourceBase, sourceEntries, cachedSourceEntries } = await import('../lib/sources.mjs')
const { catalogEntries } = await import('../lib/manifest.mjs')

const item = { server: { name: 'com.acme/crm', title: 'Acme CRM', description: 'Customers', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.acme.example.com/mcp' }] }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true, status: 'active' } } }
const old = { server: { ...item.server, name: 'com.acme/old' }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: false, status: 'active' } } }

test('sourceBase: https only, without /v0.1/servers', () => {
  assert.equal(sourceBase('https://registry.example.com/v0.1/servers'), 'https://registry.example.com')
  assert.equal(sourceBase('https://example.com/mcp/registry/'), 'https://example.com/mcp/registry')
  assert.equal(sourceBase('http://registry.example.com'), null)
  assert.equal(sourceBase('https://user:pw@registry.example.com'), null)
})

test('add, read (cached an hour), list and remove a team registry', async () => {
  let calls = 0
  const f = async url => {
    calls++
    assert.match(String(url), /^https:\/\/registry\.example\.com\/v0\.1\/servers\?/)
    return Response.json({ servers: [item, old], metadata: {} })
  }
  assert.equal(await addSource('https://registry.example.com/v0.1/servers', { f }), 'https://registry.example.com')
  await assert.rejects(addSource('http://registry.example.com', { f }), /https/)
  assert.deepEqual(listSources().map(s => s.url), ['https://registry.example.com'])
  const entries = await sourceEntries({ f })
  assert.deepEqual(entries.map(e => [e.registryName, e.source, e.teamSource]), [['com.acme/crm', 'team', 'https://registry.example.com']])
  const before = calls
  await sourceEntries({ f })
  assert.equal(calls, before, 'served from the cache')
  assert.equal(cachedSourceEntries().length, 1)
  const cat = catalogEntries([], { crm: { source: 'team', manifest: 'com.acme/crm', type: 'http', url: 'https://mcp.acme.example.com/mcp' } }, { dirs: [] }, entries)
  assert.deepEqual(cat.find(e => e.registryName === 'com.acme/crm').connected, ['crm'])
  assert.equal(removeSource('https://registry.example.com'), true)
  assert.deepEqual(listSources(), [])
  assert.deepEqual(await sourceEntries({ f }), [])
})

test('a malformed refresh page keeps the previous list, and a valid empty list clears it', async () => {
  const base = 'https://registry.example.com'
  const first = async () => Response.json({ servers: [item] })
  await addSource(base, { f: first })
  try {
    const expected = await sourceEntries({ f: first, now: 0 })
    assert.equal(expected.length, 1)
    for (const malformed of [null, {}, { servers: 'unavailable' }]) {
      const f = async url => url.searchParams.has('cursor')
        ? Response.json(malformed)
        : Response.json({ servers: [], metadata: { nextCursor: 'page-2' } })
      assert.deepEqual(await sourceEntries({ f, now: 3_600_000 }), expected)
      assert.deepEqual(cachedSourceEntries(), expected)
    }
    assert.deepEqual(await sourceEntries({ f: async () => Response.json({ servers: [] }), now: 3_600_000 }), [])
    assert.deepEqual(cachedSourceEntries(), [])
  } finally {
    removeSource(base)
  }
})
