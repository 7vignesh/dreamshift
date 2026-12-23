import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { grantDir, grantEnv, grantOf, isLoopback, readOnlyTool } from '../lib/protected.mjs'

const BIN = fileURLToPath(new URL('../bin/taskdesk', import.meta.url))

test('readOnlyTool: only an exact readOnlyHint of true passes', () => {
  const cache = { tools: [{ name: 'read_thing', annotations: { readOnlyHint: true } }, { name: 'write_thing', annotations: { readOnlyHint: false } }, { name: 'plain_thing' }] }
  assert.equal(readOnlyTool(cache, 'read_thing'), true)
  assert.equal(readOnlyTool(cache, 'write_thing'), false)
  assert.equal(readOnlyTool(cache, 'plain_thing'), false)
  assert.equal(readOnlyTool(cache, 'missing_thing'), false)
  assert.equal(readOnlyTool(cache, undefined), false)
  assert.equal(readOnlyTool(null, 'read_thing'), false)
  assert.equal(readOnlyTool({}, 'read_thing'), false)
  for (const hint of [1, 'true'])
    assert.equal(readOnlyTool({ tools: [{ name: 'x', annotations: { readOnlyHint: hint } }] }, 'x'), false, String(hint))
})

test('grantOf: valid headers give a read grant, exact write mode gives write', () => {
  const req = headers => ({ headers })
  const good = { 'x-taskdesk-grant': 'abc123', 'x-taskdesk-grant-token': 'tokentokentoken' }
  assert.deepEqual(grantOf(req(good)), { id: 'abc123', token: 'tokentokentoken', mode: 'read', scopes: null, expiresAt: undefined })
  assert.equal(grantOf(req({ ...good, 'x-taskdesk-grant-mode': 'write' })).mode, 'write')
  assert.equal(grantOf(req({ ...good, 'x-taskdesk-grant-mode': 'WRITE' })).mode, 'read')
})

test('grantOf: scopes and expiry parse, bad values fall back', () => {
  const req = headers => ({ headers })
  const good = { 'x-taskdesk-grant': 'abc123', 'x-taskdesk-grant-token': 'tokentokentoken' }
  const g = grantOf(req({ ...good, 'x-taskdesk-grant-scopes': 'scope.read  scope.write ', 'x-taskdesk-grant-expires': '1893456000000' }))
  assert.deepEqual(g.scopes, ['scope.read', 'scope.write'])
  assert.equal(g.expiresAt, 1893456000000)
  assert.equal(grantOf(req({ ...good, 'x-taskdesk-grant-expires': 'soon' })).expiresAt, undefined)
})

test('grantOf: short or missing id/token is no grant', () => {
  const req = headers => ({ headers })
  const good = { 'x-taskdesk-grant': 'abc123', 'x-taskdesk-grant-token': 'tokentokentoken' }
  assert.equal(grantOf(req({})), null)
  assert.equal(grantOf(req({ ...good, 'x-taskdesk-grant': 'abc' })), null)
  assert.equal(grantOf(req({ ...good, 'x-taskdesk-grant': 'abc!23' })), null)
  assert.equal(grantOf(req({ ...good, 'x-taskdesk-grant-token': 'short' })), null)
})

test('isLoopback and grantOf: non-loopback sockets cannot carry approval headers', () => {
  const good = { 'x-taskdesk-grant': 'abc123', 'x-taskdesk-grant-token': 'tokentokentoken' }
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isLoopback({ socket: { remoteAddress: addr } }), true, addr)
    assert.equal(grantOf({ headers: good, socket: { remoteAddress: addr } })?.id, 'abc123', addr)
  }
  for (const addr of ['100.64.0.5', '192.168.1.10', 'fd7a:115c:a1e0::1', undefined]) {
    assert.equal(isLoopback({ socket: { remoteAddress: addr } }), false, String(addr))
    assert.equal(grantOf({ headers: good, socket: { remoteAddress: addr } }), null, String(addr))
  }
  assert.equal(isLoopback({}), false)
  assert.equal(isLoopback(null), false)
})

test('grantDir: the grant lives under the person folder', () => {
  assert.ok(grantDir('alice', 'abc123').endsWith(path.join('alice', 'abc123')))
  assert.ok(grantDir('bob-smith', 'grant-42').endsWith(path.join('bob-smith', 'grant-42')))
})

test('grantDir: characters outside a-z0-9_- never reach the path', () => {
  assert.ok(grantDir('alice', '../etc/passwd').endsWith(path.join('alice', 'etcpasswd')))
  assert.equal(path.basename(grantDir('alice', 'Ab_C-d9')), 'Ab_C-d9')
})

test('grantEnv: the Google token file keeps the address letter case (workspace-mcp looks it up exactly)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-grantenv-'))
  try {
    grantEnv({ env: { WORKSPACE_MCP_CREDENTIALS_DIR: '/g' } }, 'tok', { dir, account: 'Bob.Jones@Example.com' })
    assert.deepEqual(fs.readdirSync(dir), ['Bob.Jones@Example.com.json'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI protect move --never keeps the moved connector at level never', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-protect-move-'))
  try {
    const kitHome = path.join(tmp, 'kit')
    fs.mkdirSync(kitHome, { recursive: true })
    const connectorsFile = path.join(kitHome, 'connectors.json')
    fs.writeFileSync(
      connectorsFile,
      JSON.stringify({
        connectors: {
          work: { type: 'stdio', protected: { provider: 'microsoft', email: 'alice@example.com' } },
          personal: { type: 'stdio', protected: { provider: 'microsoft', email: 'bob@example.com' } },
        },
      }),
    )
    const env = { ...process.env, HOME: tmp, TASKDESK_KIT_HOME: kitHome, TASKDESK_KIT_SECRETS: 'file', TASKDESK_NO_COMPAT: '1' }
    execFileSync(process.execPath, [BIN, 'protect', 'move', 'work', '--never'], { env, stdio: 'pipe' })
    execFileSync(process.execPath, [BIN, 'protect', 'move', 'personal'], { env, stdio: 'pipe' })
    const saved = JSON.parse(fs.readFileSync(connectorsFile, 'utf8')).connectors
    assert.equal(saved.work.level, 'never')
    assert.equal(saved.personal.level, 'approval')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
