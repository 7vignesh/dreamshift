// lib/usage.mjs: the pure parsers, and what is recorded (in a home folder of its own). Run: node --test test/usage.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { currentUsage, overThreshold, parseRateLimits, parseWindows } from '../lib/usage.mjs'

const NOW = Date.parse('2026-11-20T12:00:00Z')
const inFuture = Math.floor(NOW / 1000) + 3600
const inPast = Math.floor(NOW / 1000) - 3600
const store = sessions => ({ sessions })
const at = ms => new Date(ms).toISOString()

test('parseRateLimits: null without rate limits', () => {
  assert.equal(parseRateLimits(undefined), null)
  assert.equal(parseRateLimits(null), null)
  assert.equal(parseRateLimits({}), null)
  assert.equal(parseRateLimits({ rate_limits: 'nope' }), null)
  assert.equal(parseRateLimits({ rate_limits: {} }), null)
})

test('parseRateLimits: reads both windows with their reset times', () => {
  const out = parseRateLimits({
    rate_limits: { five_hour: { used_percentage: 87, resets_at: 1800000000 }, seven_day: { used_percentage: 41.5, resets_at: 1800500000 } },
  })
  assert.deepEqual(out, { fiveHour: { used: 87, resetsAt: 1800000000 }, sevenDay: { used: 41.5, resetsAt: 1800500000 } })
})

test('parseRateLimits: clamps the percentage to 0-100', () => {
  const out = parseRateLimits({ rate_limits: { five_hour: { used_percentage: 130 }, seven_day: { used_percentage: -5 } } })
  assert.equal(out.fiveHour.used, 100)
  assert.equal(out.sevenDay.used, 0)
})

test('parseRateLimits: skips a window without a usable percentage, keeps the other', () => {
  const out = parseRateLimits({ rate_limits: { five_hour: { used_percentage: 'lots' }, seven_day: { used_percentage: 20 } } })
  assert.deepEqual(Object.keys(out), ['sevenDay'])
  assert.equal(parseRateLimits({ rate_limits: { five_hour: { used_percentage: NaN } } }), null)
})

test('parseRateLimits: a missing or invalid reset time becomes null', () => {
  const out = parseRateLimits({ rate_limits: { five_hour: { used_percentage: 10 }, seven_day: { used_percentage: 10, resets_at: -1 } } })
  assert.equal(out.fiveHour.resetsAt, null)
  assert.equal(out.sevenDay.resetsAt, null)
})

test('parseWindows: accepts a bare array, { windows } and { plan: { windows } }', () => {
  const list = [{ label: '5-hour', percentUsed: 30, resetsAt: 1800000000 }]
  const want = { fiveHour: { used: 30, resetsAt: 1800000000 } }
  assert.deepEqual(parseWindows(list), want)
  assert.deepEqual(parseWindows({ windows: list }), want)
  assert.deepEqual(parseWindows({ plan: { windows: list } }), want)
})

test('parseWindows: null for nothing usable', () => {
  assert.equal(parseWindows(undefined), null)
  assert.equal(parseWindows([]), null)
  assert.equal(parseWindows({ windows: 'x' }), null)
  assert.equal(parseWindows([{ label: 'Monthly', percentUsed: 50 }]), null) // label maps to no window
  assert.equal(parseWindows([{ label: 'Weekly', percentUsed: 'n/a' }]), null) // no percentage
  assert.equal(parseWindows([
    { label: '5-hour', percentUsed: null },
    { label: 'Weekly', percentUsed: '' },
    { label: '5-hour', percentUsed: '   ' },
    { label: 'Weekly', percentUsed: false },
    { label: '5-hour', percentUsed: [] },
  ]), null) // blank/non-numeric values must not become 0%
})

test('parseWindows: labels map to the two windows', () => {
  const out = parseWindows([
    { label: '5-hour', percentUsed: 10 },
    { label: 'Weekly · all models', percentUsed: 20 },
  ])
  assert.equal(out.fiveHour.used, 10)
  assert.equal(out.sevenDay.used, 20)
  assert.equal(parseWindows([{ label: 'Five hour', percentUsed: 1 }]).fiveHour.used, 1)
  assert.equal(parseWindows([{ label: '7-day', percentUsed: 2 }]).sevenDay.used, 2)
})

test('parseWindows: reset time in seconds, milliseconds or ISO ends up in seconds', () => {
  const secs = 1800000000
  assert.equal(parseWindows([{ label: 'week', percentUsed: 1, resetsAt: secs }]).sevenDay.resetsAt, secs)
  assert.equal(parseWindows([{ label: 'week', percentUsed: 1, resetsAt: secs * 1000 }]).sevenDay.resetsAt, secs)
  assert.equal(parseWindows([{ label: 'week', percentUsed: 1, resetsAt: new Date(secs * 1000).toISOString() }]).sevenDay.resetsAt, secs)
  assert.equal(parseWindows([{ label: 'week', percentUsed: 1, resetsAt: 'soon' }]).sevenDay.resetsAt, null)
  assert.equal(parseWindows([{ label: 'week', percentUsed: 1 }]).sevenDay.resetsAt, null)
})

test('parseWindows: several windows of one kind keep the highest, and values are clamped', () => {
  const out = parseWindows([
    { label: 'Weekly · all models', percentUsed: 40, resetsAt: 1800000000 },
    { label: 'Weekly · Opus', percentUsed: 68, resetsAt: 1800000100 },
    { label: 'Weekly · Sonnet', percentUsed: 12 },
  ])
  assert.deepEqual(out.sevenDay, { used: 68, resetsAt: 1800000100 })
  assert.equal(parseWindows([{ label: '5h', percentUsed: 250 }]).fiveHour.used, 100)
})

test('currentUsage: nothing stored gives an empty object', () => {
  assert.deepEqual(currentUsage(NOW, store({})), {})
})

test('currentUsage: takes the newest entry per window and tags its session and source', () => {
  const u = store({
    old: { entrypoint: 'cli', source: 'terminal', at: at(NOW - 60000), fiveHour: { used: 10, resetsAt: inFuture } },
    new: { entrypoint: 'claude-desktop', source: 'desktop', at: at(NOW - 1000), fiveHour: { used: 20, resetsAt: inFuture } },
  })
  const cur = currentUsage(NOW, u)
  assert.equal(cur.fiveHour.used, 20)
  assert.equal(cur.fiveHour.session, 'new')
  assert.equal(cur.fiveHour.source, 'desktop')
  assert.equal(cur.sevenDay, undefined)
})

test('recordUsage: an idle terminal repeating its old values does not hide what another session reported since', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'td-usage-'))
  const script = `
    import { currentUsage, recordUsage } from ${JSON.stringify(new URL('../lib/usage.mjs', import.meta.url).href)}
    const NOW = ${NOW}
    const used = []
    const say = (session_id, used_percentage, seconds) => {
      recordUsage({ session_id, rate_limits: { five_hour: { used_percentage, resets_at: ${inFuture} } } }, NOW + seconds * 1000)
      used.push(currentUsage(NOW + seconds * 1000).fiveHour.used)
    }
    say('idle', 40, 0)
    say('busy', 99, 30)
    say('idle', 40, 60) // the status line's timed re-run, no new answer
    say('idle', 100, 90) // a new answer
    console.log(JSON.stringify(used))`
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HOME: home, USERPROFILE: home, TASKDESK_KIT_HOME: home, DREAMSHIFT_KIT_HOME: home }, encoding: 'utf8' })
    assert.deepEqual(JSON.parse(out), [40, 99, 99, 100])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('currentUsage: drops windows that already reset, but keeps ones without a reset time', () => {
  const u = store({
    a: { at: at(NOW), fiveHour: { used: 90, resetsAt: inPast }, sevenDay: { used: 50, resetsAt: null } },
  })
  const cur = currentUsage(NOW, u)
  assert.equal(cur.fiveHour, undefined)
  assert.equal(cur.sevenDay.used, 50)
})

test('currentUsage: a window resetting exactly now is already over', () => {
  const u = store({ a: { at: at(NOW), fiveHour: { used: 90, resetsAt: NOW / 1000 } } })
  assert.equal(currentUsage(NOW, u).fiveHour, undefined)
})

test('currentUsage: ignores entries without a valid percentage; source falls back to the entrypoint', () => {
  const u = store({
    bad: { at: at(NOW), fiveHour: { used: 'x', resetsAt: inFuture } },
    desk: { at: at(NOW - 1000), entrypoint: 'claude-desktop', sevenDay: { used: 5, resetsAt: inFuture } },
    term: { at: at(NOW - 2000), entrypoint: 'cli', fiveHour: { used: 7, resetsAt: inFuture } },
  })
  const cur = currentUsage(NOW, u)
  assert.equal(cur.fiveHour.session, 'term')
  assert.equal(cur.fiveHour.source, 'terminal')
  assert.equal(cur.sevenDay.source, 'desktop')
})

test('overThreshold: nothing below the limit', () => {
  assert.deepEqual(overThreshold({ fiveHour: { used: 97.9 } }, 98), [])
  assert.deepEqual(overThreshold({}, 98), [])
})

test('overThreshold: a window exactly at the limit counts', () => {
  const over = overThreshold({ fiveHour: { used: 98, resetsAt: 1800000000, source: 'terminal' } }, 98)
  assert.equal(over.length, 1)
  assert.deepEqual(over[0], {
    key: 'fiveHour',
    used: 98,
    resetsAt: 1800000000,
    source: 'terminal',
    name: '5-hour limit',
    message: 'Usage at 98% of the 5-hour limit',
  })
})

test('overThreshold: lists both windows, floors the percentage in the message', () => {
  const over = overThreshold({ fiveHour: { used: 99.9 }, sevenDay: { used: 100 } }, 98)
  assert.deepEqual(over.map(o => o.key), ['fiveHour', 'sevenDay'])
  assert.equal(over[0].message, 'Usage at 99% of the 5-hour limit')
  assert.equal(over[1].message, 'Usage at 100% of the weekly limit')
})
