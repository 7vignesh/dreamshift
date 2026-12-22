// Adding a connector again under its name (`taskdesk add` once more, as the setup text tells agents) keeps the level
// the person set ("Asks you", "Never for agents") unless the add names one, and keeps the sign-in sealed to the
// person's devices while it still fits the connector (the same program or address, the same account).
// HOME / TASKDESK_KIT_HOME are temp folders, keys in a file, a stand-in `claude` on the PATH.
// Run: node --test kit/test/connector-readd-level.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckreadd-')))
const bin = path.join(root, 'fakebin')
fs.mkdirSync(bin)
fs.writeFileSync(
  path.join(bin, 'claude'),
  `#!${process.execPath}
const fs = require('fs'), f = process.env.HOME + '/.claude.json', a = process.argv.slice(2)
const j = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}
j.mcpServers ??= {}
if (a[1] === 'add-json') j.mcpServers[a[2]] = JSON.parse(a[3])
if (a[1] === 'remove') delete j.mcpServers[a[2]]
fs.writeFileSync(f, JSON.stringify(j))
`,
  { mode: 0o755 },
)
process.env.PATH = `${bin}:${process.env.PATH}`
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
process.env.TASKDESK_KIT_SECRETS = 'file'
const { addConnector, loadConnectors, saveConnectors, setLevel } = await import('../lib/connectors.mjs')
const { defOf } = await import('../lib/credseal.mjs')

const registered = () => JSON.parse(fs.existsSync(path.join(root, '.claude.json')) ? fs.readFileSync(path.join(root, '.claude.json'), 'utf8') : '{}').mcpServers ?? {}
const add = (opts = {}) => addConnector('linear', { noPrompt: true, quiet: true, ...opts })

test('"Never for agents" stays after the same connector is added again', async () => {
  saveConnectors({})
  await add()
  setLevel('linear', 'never')
  await add()
  assert.equal(loadConnectors().linear.level, 'never')
  assert.equal(registered().linear, undefined, 'not handed to agents')
})

test('"Asks you" stays, and so does its sealed sign-in while the connector is the same', async () => {
  saveConnectors({})
  await add()
  setLevel('linear', 'approval')
  const all = loadConnectors()
  all.linear.sealed = { at: 1 }
  saveConnectors(all)
  await add()
  const c = loadConnectors().linear
  assert.equal(c.level, 'approval')
  assert.deepEqual(c.sealed, { at: 1 })
  assert.equal(registered().linear, undefined)
})

test('a sealed sign-in does not stay for another account or another program or address', async () => {
  saveConnectors({})
  await add({ email: 'a@example.com' })
  setLevel('linear', 'approval')
  let all = loadConnectors()
  all.linear.sealed = { at: 1 }
  saveConnectors(all)
  await add({ email: 'b@example.com' })
  assert.equal(loadConnectors().linear.level, 'approval', 'the level is the name\'s')
  assert.equal(loadConnectors().linear.sealed, undefined, 'another account')
  all = loadConnectors()
  Object.assign(all.linear, { email: 'b@example.com', sealed: { at: 2 }, url: 'https://old.example/mcp' })
  saveConnectors(all)
  assert.notEqual(defOf(all.linear), defOf({ type: 'http', url: 'https://mcp.linear.app/mcp' }))
  await add({ email: 'b@example.com' })
  assert.equal(loadConnectors().linear.sealed, undefined, 'another address')
})

test('a level the add names wins, and "Fills at once" drops the seal', async () => {
  saveConnectors({})
  await add()
  setLevel('linear', 'never')
  await add({ level: 'approval' })
  assert.equal(loadConnectors().linear.level, 'approval')
  const all = loadConnectors()
  all.linear.sealed = { at: 1 }
  saveConnectors(all)
  await add({ level: 'free' })
  const c = loadConnectors().linear
  assert.equal(c.level, undefined)
  assert.equal(c.sealed, undefined)
})
