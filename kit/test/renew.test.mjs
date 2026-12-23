// Saved logins are renewed in time (lib/accounts.mjs renewSaved): only inactive accounts, only near the end
// of the access token, never the live login, and never while a switch holds the lock. Keychain and network
// are fakes; HOME / TASKDESK_KIT_HOME are temp folders.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckrenew-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, 'kit')
fs.mkdirSync(process.env.TASKDESK_KIT_HOME, { recursive: true })
const accounts = await import('../lib/accounts.mjs')

const H = 3600e3
const now = Date.parse('2026-11-17T16:00:00Z')
fs.writeFileSync(
  path.join(process.env.TASKDESK_KIT_HOME, 'accounts.json'),
  JSON.stringify({ active: 'a@example.com', accounts: ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com'].map(email => ({ email })) }),
)
const creds = (rt, expiresAt, extra = {}) => ({ claudeAiOauth: { accessToken: `at-${rt}`, refreshToken: rt, expiresAt, refreshTokenExpiresAt: now + 10 * 24 * H, scopes: ['user:inference', 'user:profile'], ...extra }, oauthAccount: { emailAddress: 'kept' } })

function world(slots, { status = 200, live = 'rt-a-live' } = {}) {
  const store = structuredClone(slots)
  const calls = []
  let locked = false
  return {
    store,
    calls,
    io: {
      read: e => store[e] ?? null,
      write: (e, v) => (store[e] = v),
      live: () => ({ refreshToken: live }),
      lock: () => (locked ? false : (locked = true)),
      unlock: () => (locked = false),
      fetch: async (url, init) => {
        const body = JSON.parse(init.body)
        calls.push({ url, body })
        if (status !== 200) return { status, json: async () => ({ error: 'invalid_grant', error_description: 'Refresh token not found or invalid' }) }
        return { status: 200, json: async () => ({ access_token: `new-at-${body.refresh_token}`, refresh_token: `new-${body.refresh_token}`, expires_in: 28800, refresh_token_expires_in: 30 * 86400, scope: body.scope }) }
      },
    },
  }
}

test('renews inactive accounts near the end of their access token, like Claude Code does', async () => {
  const w = world({
    'a@example.com': creds('rt-a-old', now - H), // active, stale slot: never touched
    'b@example.com': creds('rt-b', now - 5 * H), // expired access token: renewed
    'c@example.com': creds('rt-c', now + 6 * H), // still fresh: left alone
    'd@example.com': creds('rt-d', now + H), // ends within 2 h: renewed
  })
  const res = await accounts.renewSaved({ now, io: w.io })
  assert.deepEqual(res.map(r => [r.email, r.ok]), [['b@example.com', true], ['d@example.com', true]])
  assert.equal(w.calls[0].url, 'https://platform.claude.com/v1/oauth/token')
  assert.deepEqual(w.calls[0].body, { grant_type: 'refresh_token', refresh_token: 'rt-b', client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e', scope: 'user:inference user:profile' })
  const b = w.store['b@example.com']
  assert.equal(b.claudeAiOauth.accessToken, 'new-at-rt-b')
  assert.equal(b.claudeAiOauth.refreshToken, 'new-rt-b', 'the rotated refresh token is kept')
  assert.equal(b.claudeAiOauth.expiresAt, now + 8 * H)
  assert.equal(b.claudeAiOauth.refreshTokenExpiresAt, now + 30 * 24 * H)
  assert.deepEqual(b.oauthAccount, { emailAddress: 'kept' })
  assert.equal(w.store['a@example.com'].claudeAiOauth.refreshToken, 'rt-a-old')
  assert.equal(w.store['c@example.com'].claudeAiOauth.refreshToken, 'rt-c')
})

test('never renews the live login, even under another account name', async () => {
  const w = world({ 'b@example.com': creds('rt-live', now - H) }, { live: 'rt-live' })
  assert.deepEqual(await accounts.renewSaved({ now, io: w.io }), [])
  assert.equal(w.calls.length, 0)
})

test('a refused renewal is reported and leaves the slot as it was; an expired login is not tried', async () => {
  const w = world({ 'b@example.com': creds('rt-b', now - H), 'c@example.com': creds('rt-c', now - H, { refreshTokenExpiresAt: now - 1 }) }, { status: 400 })
  const res = await accounts.renewSaved({ now, io: w.io })
  assert.equal(res[0].ok, false)
  assert.match(res[0].err, /token renewal failed \(400: Refresh token not found or invalid\)/)
  assert.deepEqual(res[1], { email: 'c@example.com', ok: false, err: 'login expired, add it again' })
  assert.equal(w.calls.length, 1)
  assert.equal(w.store['b@example.com'].claudeAiOauth.refreshToken, 'rt-b')
})

test('skips the round while a switch holds the lock', async () => {
  const w = world({ 'b@example.com': creds('rt-b', now - H) })
  w.io.lock()
  assert.deepEqual(await accounts.renewSaved({ now, io: w.io }), [])
  assert.equal(w.calls.length, 0)
})

test('only: renews just the one account the service asks for, under the same lock and checks', async () => {
  const w = world({ 'b@example.com': creds('rt-b', now - H), 'd@example.com': creds('rt-d', now - H) })
  const res = await accounts.renewSaved({ now, force: true, only: 'd@example.com', io: w.io })
  assert.deepEqual(res.map(r => [r.email, r.ok]), [['d@example.com', true]])
  assert.deepEqual(w.calls.map(c => c.body.refresh_token), ['rt-d'])
  assert.equal(w.store['b@example.com'].claudeAiOauth.refreshToken, 'rt-b')
  // A switch (or the kit's own round) holds the lock: the service's renewal waits for the next time, no request.
  w.io.lock()
  assert.deepEqual(await accounts.renewSaved({ now, force: true, only: 'b@example.com', io: w.io }), [])
  assert.equal(w.calls.length, 1)
  // The active account and the live login are never renewed, also when asked for by name.
  w.io.unlock()
  assert.deepEqual(await accounts.renewSaved({ now, force: true, only: 'a@example.com', io: w.io }), [])
})

test('account add finds Claude Code by its full path (a fresh PATH often lacks ~/.local/bin)', () => {
  // The system places are temp paths too: a Claude Code installed by Homebrew or npm on the computer that runs the
  // tests (/opt/homebrew/bin/claude) must not change the answer.
  const system = path.join(root, 'system/claude')
  assert.equal(accounts.claudeCli({}, root, [system]), 'claude')
  fs.mkdirSync(path.dirname(system), { recursive: true })
  fs.writeFileSync(system, '#!/bin/sh\n', { mode: 0o755 })
  assert.equal(accounts.claudeCli({}, root, [system]), system)
  fs.mkdirSync(path.join(root, '.local/bin'), { recursive: true })
  fs.writeFileSync(path.join(root, '.local/bin/claude'), '#!/bin/sh\n', { mode: 0o755 })
  assert.equal(accounts.claudeCli({}, root, [system]), path.join(root, '.local/bin/claude'))
  assert.equal(accounts.claudeCli({ TASKDESK_CLAUDE: '/x/claude' }, root, [system]), '/x/claude')
  assert.match(accounts.CLAUDE_MISSING, /not installed/)
})

test.after(() => fs.rmSync(root, { recursive: true, force: true }))
