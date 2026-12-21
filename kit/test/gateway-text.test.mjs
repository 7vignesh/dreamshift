// Gateway error texts (lib/gateway.mjs): a long error keeps whole characters at its limit.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gw-text-'))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, '.config', 'taskdesk')
process.env.TASKDESK_KIT_SECRETS = 'file'
const gw = await import('../lib/gateway.mjs')

test('checkConnector keeps a long error whole at 300 characters', async () => {
  const msg = `${'m'.repeat(299)}\u{1F600}tail`
  const f = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: msg } }), { status: 200, headers: { 'content-type': 'application/json' } })
  const r = await gw.checkConnector('c1', { port: 1, person: 'ann', token: 't', f })
  assert.deepEqual(r, { name: 'c1', ok: false, error: 'm'.repeat(299) })
})
