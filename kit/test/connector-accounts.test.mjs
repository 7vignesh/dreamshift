// taskdesk add <service> --account <name> (lib/connectors.mjs): an account never replaces another connector.
// HOME / TASKDESK_KIT_HOME are temp folders, keys in a file.
// Run: node --test test/connector-accounts.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckacct-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
process.env.TASKDESK_KIT_SECRETS = 'file'
const { accountRename, addConnector, annotate, loadConnectors, renameConnector, saveConnectors, serviceOf } = await import('../lib/connectors.mjs')

test('an --account name with no Latin letter or digit is refused, and the existing connector stays as it was', async () => {
  const linear = { source: 'recipe', recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' }, email: 'first@example.com' }
  saveConnectors({ linear })
  await assert.rejects(addConnector('linear', { account: 'Работа', noPrompt: true, quiet: true }), /--account Работа: .*Latin letter or digit/)
  assert.deepEqual(loadConnectors(), { linear })
})

test('annotate: a level set while it waits for the network stays (#2737)', async () => {
  saveConnectors({ docs: { source: 'url', type: 'http', url: 'https://docs.example.com/mcp' } })
  const realFetch = globalThis.fetch
  let open
  const gate = new Promise(r => (open = r))
  globalThis.fetch = async () => {
    await gate
    throw new Error('offline')
  }
  try {
    const running = annotate()
    saveConnectors({ docs: { ...loadConnectors().docs, level: 'never' } })
    open()
    await running
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(loadConnectors().docs.level, 'never')
  assert.equal(loadConnectors().docs.login, 'unknown', 'annotate still fills in the login method')
})

test('adding a second connector for the same service with an already-used email is rejected', async () => {
  const first = { source: 'recipe', recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' }, email: 'same@example.com' }
  saveConnectors({ linear: first })
  await assert.rejects(
    addConnector('linear', { account: 'dup', email: 'SAME@example.com', noPrompt: true, quiet: true }),
    /SAME@example\.com is already added as "linear"/,
  )
  assert.equal(loadConnectors()['linear-dup'], undefined)
  await addConnector('linear', { account: 'second', email: 'other@example.com', noPrompt: true, quiet: true })
  assert.equal(loadConnectors()['linear-second']?.email, 'other@example.com')
})

test('one rule for every connector: a service connected under another name takes a new account only with its own name', async () => {
  const work = { source: 'recipe', recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' }, account: 'work' }
  saveConnectors({ 'linear-work': work })
  // The plain name the first account left is not free for a second one: it would share its key.
  await assert.rejects(addConnector('linear', { noPrompt: true, quiet: true }), /connected already as linear-work\. Add another account with --account/)
  // --plan names every account of the service, so Dreamshift's form asks for a name.
  assert.deepEqual((await addConnector('linear', { plan: true })).accounts, ['linear-work'])
  assert.deepEqual(Object.keys(loadConnectors()), ['linear-work'])
  // A pasted address follows the same rule.
  saveConnectors({ 'docs-a': { source: 'url', type: 'http', url: 'https://docs.example.com/mcp/', account: 'a' } })
  await assert.rejects(addConnector('https://docs.example.com/mcp', { noPrompt: true, quiet: true }), /docs\.example\.com is connected already as docs-a/)
  const plan = await addConnector('https://docs.example.com/mcp', { account: 'b', plan: true })
  assert.equal(plan.name, 'docs-b')
  assert.deepEqual(plan.accounts, ['docs-a'])
})

test('the connector of exactly that name is the same account added again (its key or sign-in replaced)', async () => {
  const linear = { source: 'recipe', recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' } }
  saveConnectors({ linear, 'linear-work': { ...linear, headers: { Authorization: 'Bearer ${LINEAR_API_KEY_WORK}' }, account: 'work' } })
  const plan = await addConnector('linear', { plan: true })
  assert.equal(plan.name, 'linear')
  assert.deepEqual(plan.accounts, ['linear', 'linear-work'])
})

test('rename by account: the name and the account follow, the keys stay as they are', () => {
  const linear = { source: 'recipe', recipe: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' } }
  saveConnectors({ linear })
  assert.equal(accountRename('linear', 'Private Mail'), 'linear-private-mail')
  assert.throws(() => accountRename('linear', 'Работа'), /Latin letter or digit/)
  renameConnector('linear', accountRename('linear', 'private'))
  const after = loadConnectors()
  assert.deepEqual(Object.keys(after), ['linear-private'])
  assert.equal(after['linear-private'].account, 'private')
  assert.equal(after['linear-private'].headers.Authorization, 'Bearer ${LINEAR_API_KEY}', 'its key keeps its name, level and vault')
  // Back to the plain service name: no account.
  assert.equal(accountRename('linear-private', ''), 'linear')
  renameConnector('linear-private', 'linear')
  assert.equal(loadConnectors().linear.account, undefined)
  // A pasted address: its service is the name without its account.
  assert.equal(serviceOf('docs-a', { source: 'url', account: 'a' }), 'docs')
  assert.equal(serviceOf('weather-2', { source: 'registry' }), 'weather-2')
})
