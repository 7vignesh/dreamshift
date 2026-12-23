// Only free accounts are offered for a switch (lib/limits.mjs, lib/accounts.mjs nextFree, lib/watch.mjs):
// a limit is remembered per account with its reset time, blocked accounts are skipped, and when all are
// blocked the dialog names the one free first. HOME / TASKDESK_KIT_HOME are temp folders, osascript is fake.
// Run: node --test test/*.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cklimits-')))
process.env.HOME = root
process.env.TASKDESK_KIT_HOME = path.join(root, 'kit')
fs.mkdirSync(process.env.TASKDESK_KIT_HOME, { recursive: true })
const limits = await import('../lib/limits.mjs')
const accounts = await import('../lib/accounts.mjs')
const watch = await import('../lib/watch.mjs')

const H = 3600e3
const writeAccounts = (active, emails) =>
  fs.writeFileSync(path.join(process.env.TASKDESK_KIT_HOME, 'accounts.json'), JSON.stringify({ active, accounts: emails.map(email => ({ email })) }))
const clear = () => fs.rmSync(limits.LIMITS_FILE, { force: true })

test('parseReset reads the reset time of Claude Code limit messages', () => {
  const now = Date.parse('2026-11-17T14:00:00Z') // 15:00 in Berlin
  const iso = t => new Date(t).toISOString()
  assert.equal(iso(limits.parseReset("You've hit your 5-hour limit · resets 4:50pm (Europe/Berlin)", now)), '2026-11-17T15:50:00.000Z')
  assert.equal(iso(limits.parseReset("You've hit your 5-hour limit · resets 7:30am (Europe/Berlin)", now)), '2026-11-18T06:30:00.000Z', 'already past today: tomorrow')
  assert.equal(iso(limits.parseReset("You've hit your weekly limit · resets Nov 20 at 3am (Europe/Berlin)", now)), '2026-11-20T02:00:00.000Z')
  assert.equal(iso(limits.parseReset("You've hit your weekly limit · resets 8am (America/Los_Angeles)", now)), '2026-11-17T16:00:00.000Z', 'still ahead today in LA')
  assert.equal(iso(limits.parseReset('resets 12am (Europe/Berlin)', now)), '2026-11-17T23:00:00.000Z')
  assert.equal(iso(limits.parseReset('resets Jan 2 at 9am (Europe/Berlin)', Date.parse('2026-12-30T12:00:00Z'))), '2027-01-02T08:00:00.000Z')
  assert.equal(iso(limits.parseReset('resets Jul 1 at 12pm (Europe/Berlin)', now)), '2027-07-01T10:00:00.000Z', 'summer time')
  assert.equal(limits.parseReset('Usage limit reached', now), null)
  assert.equal(limits.parseReset(null, now), null)
})

test('parseReset reads the date Claude Code writes for a reset more than a day away', () => {
  const now = Date.parse('2026-12-23T14:00:00Z')
  const iso = t => new Date(t).toISOString()
  assert.equal(iso(limits.parseReset("You've hit your weekly limit · resets Dec 24, 11pm (Europe/Berlin)", now)), '2026-12-24T22:00:00.000Z')
  assert.equal(iso(limits.parseReset("You've hit your weekly limit · resets Jan 2, 2027, 9am (UTC)", now)), '2027-01-02T09:00:00.000Z', 'year written')
})

test('pickFree skips blocked accounts and names the one free first when all are blocked', () => {
  const now = 1e12
  const all = ['a', 'b', 'c'].map(email => ({ email }))
  assert.equal(limits.pickFree(all, 'a', { now, blocked: {} }).to.email, 'b')
  assert.equal(limits.pickFree(all, 'a', { now, blocked: { b: { until: now + H } } }).to.email, 'c')
  assert.equal(limits.pickFree(all, 'c', { now, blocked: { a: { until: now + H } } }).to.email, 'b', 'wraps around')
  const r = limits.pickFree(all, 'a', { now, blocked: { a: { until: now + 5 * H }, b: { until: now + 3 * H }, c: { until: now + 2 * H } } })
  assert.equal(r.to, null)
  assert.deepEqual(r.nextFree, { email: 'c', until: now + 2 * H })
  const own = limits.pickFree(all, 'a', { now, blocked: { a: { until: now + H }, b: { until: now + 3 * H }, c: { until: now + 2 * H } } })
  assert.deepEqual(own.nextFree, { email: 'a', until: now + H }, 'the active account counts when it frees up first')
  assert.equal(limits.pickFree([{ email: 'a' }], 'a', { now }).single, true)
})

test('block keeps the later known end, an estimate never overrides a known one, release frees', () => {
  clear()
  const now = Date.now()
  limits.block('a', now + 2 * H, '5-hour', now)
  limits.block('a', now + 1 * H, 'older line', now)
  assert.equal(limits.blockOf('a', now).until, now + 2 * H)
  limits.blockEstimated('a', now + 5 * H, 'grace', now)
  assert.equal(limits.blockOf('a', now).until, now + 2 * H)
  limits.blockEstimated('b', now + 5 * H, 'grace', now)
  limits.block('b', now + H, 'real reset', now)
  assert.equal(limits.blockOf('b', now).until, now + H, 'a real reset time replaces an estimate')
  assert.equal(limits.blockOf('a', now + 3 * H), null, 'free after its reset')
  assert.equal(limits.unblock('a', now), true)
  assert.equal(limits.blockOf('a', now), null)
})

test('watcher: a limit line blocks its account; nextFree then offers only free ones', () => {
  clear()
  writeAccounts('a@example.com', ['a@example.com', 'b@example.com', 'c@example.com'])
  const now = Date.now()
  // A reset two days ahead, so the line never lies in the past (it named a fixed date before).
  const reset = new Date(now + 2 * 24 * H)
  const month = reset.toLocaleString('en-US', { month: 'short', timeZone: 'Europe/Berlin' })
  const day = reset.toLocaleString('en-US', { day: 'numeric', timeZone: 'Europe/Berlin' })
  watch.recordLimit('cli', `You've hit your weekly limit · resets ${month} ${day} at 3am (Europe/Berlin)`, now)
  assert.ok(limits.blockOf('a@example.com', now))
  limits.block('b@example.com', now + H, 'test', now)
  assert.equal(accounts.nextFree().to.email, 'c@example.com')
  limits.block('c@example.com', now + 30 * 60e3, 'test', now)
  const r = accounts.nextFree()
  assert.equal(r.to, null)
  assert.equal(r.nextFree.email, 'c@example.com')
  assert.match(r.text, /^All 3 saved accounts are at their usage limit\. The next one is free again on \w{3} \d+ \w{3}, \d\d:\d\d \(c@example\.com\)\. /)
  assert.match(r.text, /reset early: check claude\.ai\/settings\/usage .* taskdesk use <account> --force$/, 'hints that a limit may be reset early')
  assert.throws(() => accounts.assertFree({ email: 'b@example.com' }), /b@example\.com is at its usage limit until .* All saved accounts .*reset early.* taskdesk use b@example\.com --force$/)
  accounts.assertFree({ email: 'b@example.com' }, { force: true })
})

test('watcher: grace notice without a reset time blocks for an estimate', () => {
  clear()
  writeAccounts('a@example.com', ['a@example.com', 'b@example.com'])
  const now = Date.now()
  const b = watch.recordLimit('cli', null, now)
  assert.equal(b.until, now + limits.FALLBACK_MS)
})

async function withFakeOsascript(answer, fn) {
  const bin = path.join(root, 'fakebin')
  fs.mkdirSync(bin, { recursive: true })
  const calls = path.join(root, 'calls.log')
  fs.rmSync(calls, { force: true })
  fs.writeFileSync(path.join(bin, 'osascript'), `#!/bin/sh\necho "osascript $*" >> '${calls}'\ncase "$*" in *"display dialog"*) echo "button returned:${answer}, gave up:false";; esac\n`, { mode: 0o755 })
  const PATH = process.env.PATH
  process.env.PATH = `${bin}:${PATH}`
  try {
    await fn()
  } finally {
    process.env.PATH = PATH
  }
  return fs.readFileSync(calls, 'utf8')
}

test('watcher dialog: all accounts blocked → no switch button, the next free time instead', async () => {
  clear()
  writeAccounts('a@example.com', ['a@example.com', 'b@example.com'])
  const now = Date.now()
  limits.block('a@example.com', now + 4 * H, 'test', now)
  limits.block('b@example.com', now + 2 * H, 'test', now)
  const log = await withFakeOsascript('OK', async () => assert.equal(await watch._onLimit('cli', 'Hit the 5-hour limit'), 'shown'))
  assert.match(log, /display dialog .*All 2 saved accounts are at their usage limit\. The next one is free again on .*\(b@example\.com\)/s)
  assert.match(log, /buttons \{"OK"\}/)
  assert.match(log, /reset early/)
  assert.doesNotMatch(log, /Switch to/)
})

test('watcher dialog: a blocked account is skipped for the next free one', async () => {
  clear()
  writeAccounts('a@example.com', ['a@example.com', 'b@example.com', 'c@example.com'])
  limits.block('b@example.com', Date.now() + H, 'test')
  const log = await withFakeOsascript('Not now', async () => assert.equal(await watch._onLimit('desktop', 'Hit the 5-hour limit'), 'shown'))
  assert.match(log, /Switch to c@example\.com\?/)
  assert.doesNotMatch(log, /b@example\.com/)
})

test.after(() => fs.rmSync(root, { recursive: true, force: true }))

test('live usage: a full 5-hour or weekly window blocks until it resets, an empty one frees again', () => {
  clear()
  const now = Date.now()
  const iso = t => new Date(t).toISOString()
  const usage = (five, week, extra = { is_enabled: false }) => ({
    five_hour: five === null ? null : { utilization: five, resets_at: iso(now + 2 * H) },
    seven_day: { utilization: week, resets_at: iso(now + 50 * H) },
    seven_day_opus: null,
    extra_usage: extra,
  })
  const p = limits.parseLiveUsage(usage(100, 40))
  assert.deepEqual(p.windows.map(w => [w.label, w.used]), [['5h', 100], ['week', 40]])
  assert.equal(limits.applyLive('a', p, now), 'blocked')
  assert.equal(limits.blockOf('a', now).until, now + 2 * H, 'the 5-hour reset')
  assert.match(limits.blockOf('a', now).reason, /5-hour limit at 100%/)
  assert.equal(limits.applyLive('a', limits.parseLiveUsage(usage(100, 100)), now), 'blocked')
  assert.equal(limits.blockOf('a', now).until, now + 50 * H, 'both full: until the later reset')
  assert.equal(limits.applyLive('a', limits.parseLiveUsage(usage(100, 100)), now - 500), null, 'no change (reset time jitter)')
  assert.equal(limits.applyLive('a', limits.parseLiveUsage(usage(10, 50)), now + 5 * 60e3), 'freed', 'reset early')
  assert.equal(limits.blockOf('a', now), null)
  assert.equal(limits.liveBlock(limits.parseLiveUsage(usage(null, 100, { is_enabled: true, spend_limit_reached: false }))), null, 'extra usage with budget left')
  assert.ok(limits.liveBlock(limits.parseLiveUsage(usage(null, 100, { is_enabled: true, spend_limit_reached: true }))))
  // A block from a limit message seconds ago is not undone by live data that lags behind.
  limits.block('b', now + H, 'message', now)
  assert.equal(limits.applyLive('b', limits.parseLiveUsage(usage(null, 50)), now + 30e3), null)
  assert.ok(limits.blockOf('b', now))
})

test('checkAccountsUsage reads every account with its own login: live for the active one, saved for the others', async () => {
  clear()
  writeAccounts('a@example.com', ['a@example.com', 'b@example.com', 'c@example.com'])
  const now = Date.now()
  const seen = []
  const res = await accounts.checkAccountsUsage({
    now,
    io: {
      live: () => ({ accessToken: 'live-a', expiresAt: now + H }),
      read: e => ({ 'b@example.com': { claudeAiOauth: { accessToken: 'saved-b', expiresAt: now + H } }, 'c@example.com': { claudeAiOauth: { accessToken: 'old-c', expiresAt: now - H } } })[e],
      save: () => {},
      fetch: async (url, init) => {
        seen.push([url, init.headers.Authorization])
        const full = init.headers.Authorization === 'Bearer saved-b'
        return { status: 200, json: async () => ({ five_hour: { utilization: full ? 100 : 5, resets_at: new Date(now + H).toISOString() }, seven_day: { utilization: 20, resets_at: new Date(now + 90 * H).toISOString() } }) }
      },
    },
  })
  assert.deepEqual(seen, [['https://api.anthropic.com/api/oauth/usage', 'Bearer live-a'], ['https://api.anthropic.com/api/oauth/usage', 'Bearer saved-b']])
  assert.deepEqual(res.map(r => [r.email, r.ok, r.ok ? r.change : r.err]), [['a@example.com', true, null], ['b@example.com', true, 'blocked'], ['c@example.com', false, 'no valid access token right now']])
  assert.equal(limits.blockOf('b@example.com', now).until, now + H)
})

test('extra usage whose budget is spent does not keep a full account usable (#6825)', () => {
  const usage = extra => ({ five_hour: { utilization: 100, resets_at: new Date(Date.now() + H).toISOString() }, extra_usage: extra })
  const open = extra => limits.parseLiveUsage(usage(extra)).extraOpen
  assert.equal(open({ is_enabled: true, monthly_limit: 10000, used_credits: 10000, utilization: 100 }), false, 'budget spent')
  assert.equal(open({ is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25, disabled_reason: null }), true, 'budget left')
  assert.equal(open({ is_enabled: true, monthly_limit: null, used_credits: 900, utilization: null }), true, 'no monthly limit')
})

test('an inconclusive usage response leaves an existing account block in place', () => {
  clear()
  const now = Date.now()
  limits.block('a', now + H, '5-hour limit', now)
  for (const usage of [{}, { five_hour: { utilization: 100, resets_at: null } }]) {
    assert.equal(limits.applyLive('a', limits.parseLiveUsage(usage), now + 5 * 60e3), null)
    assert.equal(limits.blockOf('a', now).until, now + H)
  }
  assert.equal(limits.applyLive('a', limits.parseLiveUsage({ five_hour: { utilization: 10 } }), now + 5 * 60e3), 'freed')
})

test('watcher drops a buffered half line when a transcript shrinks', () => {
  clear()
  writeAccounts('a@example.com', ['a@example.com'])
  const file = path.join(root, 'shrink.jsonl')
  fs.writeFileSync(file, '{"half')
  watch._check(file)
  fs.writeFileSync(file, '')
  watch._check(file)
  fs.appendFileSync(file, JSON.stringify({ error: 'rate_limit', isApiErrorMessage: true, message: { content: "You've hit your 5-hour limit" } }) + '\n')
  watch._check(file)
  assert.ok(limits.blockOf('a@example.com', Date.now()))
})
