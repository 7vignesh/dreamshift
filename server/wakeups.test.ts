// The scheduler of waiting chats (wakeups.ts): one timer for the earliest wake, each wake once, a replaced or cancelled
// one never; the chat's record (Task.wakeups); and the small state files the limit books live in (fallback.ts LimitBook).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Wakeups, stateFile, triesOf, withTries, withWake, withoutWakes, type Clock, type Due } from './wakeups.ts';
import { LimitBook } from './fallback.ts';

/** A clock the test moves by hand; it counts the timers that are armed. */
function fakeClock(start = 1_000_000) {
  let now = start;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const clock: Clock = {
    now: () => now,
    set: (fn, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clear: (h) => void timers.delete(h as number),
  };
  return {
    clock,
    armed: () => timers.size,
    /** Moves the clock and runs the timers that are due, as Node would. */
    tick(ms: number) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at > now || !timers.has(id)) continue;
        timers.delete(id);
        t.fn();
      }
    },
  };
}

test('one timer for the earliest wake; each fires once, in order', () => {
  // Given
  const c = fakeClock();
  const fired: string[] = [];
  const w = new Wakeups((d: Due) => fired.push(`${d.taskId}:${d.reason}`), c.clock);
  // When
  w.set('b', { reason: 'reset', at: 1_000_000 + 5000 });
  w.set('a', { reason: 'retry', at: 1_000_000 + 1000 });
  w.set('c', { reason: 'return', at: 1_000_000 + 3000 });
  // Then
  assert.equal(c.armed(), 1, 'one timer, whatever the number of wakes');
  assert.equal(w.armedAt(), 1_000_000 + 1000);
  c.tick(1000);
  assert.deepEqual(fired, ['a:retry']);
  assert.equal(w.armedAt(), 1_000_000 + 3000);
  c.tick(5000);
  assert.deepEqual(fired, ['a:retry', 'c:return', 'b:reset']);
  assert.equal(c.armed(), 0);
  assert.deepEqual(w.list(), []);
});

test('a wake set again for the same chat and reason replaces the old one; cancel drops it', () => {
  // Given
  const c = fakeClock();
  const fired: Due[] = [];
  const w = new Wakeups((d) => fired.push(d), c.clock);
  w.set('a', { reason: 'retry', at: 1_000_000 + 1000, note: 'first' });
  w.set('a', { reason: 'retry', at: 1_000_000 + 2000, note: 'second' });
  w.set('a', { reason: 'reset', at: 1_000_000 + 4000 });
  w.set('b', { reason: 'retry', at: 1_000_000 + 3000 });
  // When
  w.cancel('b');
  c.tick(10_000);
  // Then
  assert.deepEqual(fired.map((d) => [d.taskId, d.reason, d.note]), [['a', 'retry', 'second'], ['a', 'reset', undefined]]);
});

test('arming again from records (a restart): a wake already due fires at once, a later one waits', () => {
  // Given: the records a stopped service left
  const c = fakeClock();
  const fired: string[] = [];
  const w = new Wakeups((d) => fired.push(d.taskId), c.clock);
  // When
  for (const [id, at] of [['late', 1_000_000 + 60_000], ['due', 1_000_000 - 5000]] as const) w.set(id, { reason: 'retry', at });
  c.tick(0);
  // Then
  assert.deepEqual(fired, ['due']);
  c.tick(60_000);
  assert.deepEqual(fired, ['due', 'late']);
});

test('a wake far ahead re-arms the one timer within a day; a failing wake does not stop the others', () => {
  // Given
  const c = fakeClock();
  const fired: string[] = [];
  const w = new Wakeups((d) => {
    if (d.taskId === 'bad') throw new Error('boom');
    fired.push(d.taskId);
  }, c.clock);
  w.set('far', { reason: 'reset', at: 1_000_000 + 40 * 86_400_000 });
  w.set('bad', { reason: 'retry', at: 1_000_000 + 10 });
  w.set('ok', { reason: 'retry', at: 1_000_000 + 10 });
  // When
  c.tick(10);
  // Then
  assert.deepEqual(fired, ['ok']);
  assert.ok(w.armedAt()! <= 1_000_000 + 10 + 24 * 3_600_000, 'no single wait longer than a day');
  for (let d = 0; d < 41; d++) c.tick(86_400_000);
  assert.deepEqual(fired, ['ok', 'far']);
});

test('the record: one wake per reason, tries per ladder, nothing left is null', () => {
  // Given
  let rec = withWake(null, { reason: 'retry', at: 1, note: 'a' });
  rec = withWake(rec, { reason: 'retry', at: 2, note: 'b' });
  rec = withWake(rec, { reason: 'reset', at: 3, provider: 'codex' });
  rec = withTries(rec, 'crash', 2)!;
  // Then
  assert.deepEqual(rec.due, [{ reason: 'retry', at: 2, note: 'b' }, { reason: 'reset', at: 3, provider: 'codex' }]);
  assert.equal(triesOf(rec, 'crash'), 2);
  assert.equal(triesOf(rec, 'credits'), 0);
  const noRetry = withoutWakes(rec, ['retry'])!;
  assert.deepEqual(noRetry.due, [{ reason: 'reset', at: 3, provider: 'codex' }]);
  assert.deepEqual(withoutWakes(rec), { tries: { crash: 2 } });
  assert.equal(withTries(withoutWakes(rec), 'crash', null), null);
});

test('a state file: missing is empty, written atomically, one that does not read is set aside and the start goes on', () => {
  // Given
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-wakeups-'));
  const file = path.join(dir, 'sub', 'state.json');
  const f = stateFile<number[]>(file, () => []);
  // Then
  assert.deepEqual(f.read(), []);
  f.write([1, 2]);
  assert.deepEqual(f.read(), [1, 2]);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json'], 'no temporary file left');
  // When: the file is broken
  fs.writeFileSync(file, '{not json');
  const errors: unknown[] = [];
  const old = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    // Then
    assert.deepEqual(f.read(), []);
  } finally {
    console.error = old;
  }
  assert.equal(errors.length, 1, 'one line in the log');
  assert.ok(fs.readdirSync(path.dirname(file)).some((n) => n.startsWith('state.json.broken-')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a LimitBook with a store survives a restart: per person and provider, passed limits left out, junk ignored', () => {
  // Given
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-limitbook-'));
  const file = path.join(dir, 'limits.json');
  const now = Date.now();
  const a = new LimitBook(stateFile<unknown>(file, () => []));
  a.mark('sam', 'codex', now + 60_000);
  a.mark(null, 'claude', now + 120_000);
  a.mark('ann', 'codex', now + 30_000);
  a.clear('ann', 'codex');
  // When: the service starts again
  const b = new LimitBook(stateFile<unknown>(file, () => []));
  // Then
  assert.equal(b.until('sam', 'codex'), now + 60_000);
  assert.equal(b.until(null, 'claude'), now + 120_000);
  assert.equal(b.until('ann', 'codex'), null);
  assert.equal(b.until('ann', 'claude'), null, 'per person');
  // When: one limit passed meanwhile, and the file holds junk next to it
  fs.writeFileSync(file, JSON.stringify([{ person: 'sam', provider: 'codex', until: now - 1 }, { provider: 7 }, null, { person: 'sam', provider: 'agy', until: now + 5000 }]));
  const c = new LimitBook(stateFile<unknown>(file, () => []));
  // Then
  assert.equal(c.until('sam', 'codex'), null);
  assert.equal(c.until('sam', 'agy'), now + 5000);
  // A book without a store stays in memory only, as before.
  const mem = new LimitBook();
  mem.mark('sam', 'codex', now + 1000);
  assert.equal(mem.limited('sam', 'codex'), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('stateFile: a folder at the path is set aside, not written over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wakeups-'));
  const file = path.join(dir, 'provider-limits.json');
  fs.mkdirSync(file);
  assert.deepEqual(stateFile<string[]>(file, () => []).read(), []);
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('provider-limits.json.broken-')));
  fs.rmSync(dir, { recursive: true, force: true });
});
