import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { client } from '../lib/login.mjs'

test('client fails fast on early child exit instead of hanging 120s', async () => {
  const mcp = client('google', () => spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: ['pipe', 'pipe', 'ignore'] }))
  const t0 = Date.now()
  await assert.rejects(() => mcp.start(), /google: exited early/)
  assert.ok(Date.now() - t0 < 2000, 'should fail fast instead of waiting 120s')
  // Subsequent calls on the dead client also reject immediately.
  await assert.rejects(() => mcp.tool('list_calendars', {}), /google: exited early/)
})

test('client handles spawn error without crashing', async () => {
  const mcp = client('google', () => spawn('/nonexistent/taskdesk-no-such-bin', [], { stdio: ['pipe', 'pipe', 'ignore'] }))
  await assert.rejects(() => mcp.start(), /google: could not start/)
})

test('client keeps a UTF-8 character split across output chunks whole', async () => {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (s) => {
      const req = JSON.parse(s)
      const line = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'hi 🚀 there' }] } })}\n`, 'utf8')
      const at = line.indexOf(Buffer.from('🚀', 'utf8')) + 2
      child.stdout.write(line.subarray(0, at))
      setImmediate(() => child.stdout.write(line.subarray(at)))
      return true
    },
  })
  const mcp = client('google', () => child)
  const res = await mcp.tool('probe', {})
  assert.equal(res.content[0].text, 'hi 🚀 there')
})
