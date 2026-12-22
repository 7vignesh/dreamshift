import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, fresh, IDLE_PING_MS, PONG_DEADLINE_MS, pinged, received, SILENCE_MS } from './liveprobe.ts';

const known = (now: number) => received(pinged(fresh(now), now), now, 'pong');

test('a quiet connection is asked after 10 s, a busy one never', () => {
  const p = known(0);
  assert.equal(check(p, IDLE_PING_MS - 1), 'ok');
  assert.equal(check(p, IDLE_PING_MS), 'ping');
  // Messages keep coming: never a ping.
  let q = p;
  for (let t = 0; t < 60_000; t += 3000) {
    q = received(q, t);
    assert.equal(check(q, t + 2000), 'ok');
  }
});

test('no answer within the deadline: dead, once the service is known to answer pings', () => {
  const p = pinged(known(0), IDLE_PING_MS);
  assert.equal(check(p, IDLE_PING_MS + PONG_DEADLINE_MS), 'ok');
  assert.equal(check(p, IDLE_PING_MS + PONG_DEADLINE_MS + 1), 'dead');
  // The pong (or any message) in time: fine, and quiet again for 10 s.
  const back = received(p, IDLE_PING_MS + 3000, 'pong');
  assert.equal(check(back, IDLE_PING_MS + 3000 + PONG_DEADLINE_MS + 1), 'ping');
});

test('an older service that ignores pings: only the old rule (50 s without a message while it sends heartbeats)', () => {
  let p = received(fresh(0), 0, 'hb');
  p = pinged(p, 0);
  assert.equal(check(p, 30_000), 'ok', 'a missing pong proves nothing yet');
  assert.equal(check(p, SILENCE_MS + 1), 'dead');
  // Without heartbeats (a much older service) never dead by silence.
  assert.equal(check(pinged(fresh(0), 0), 10 * SILENCE_MS), 'ok');
});

test('a probe asks at once with the same deadline, and never puts off a verdict', () => {
  const p = pinged(known(0), 2000);
  assert.equal(check(p, 2000 + PONG_DEADLINE_MS), 'ok', 'a server busy for a few seconds is not dropped');
  assert.equal(check(p, 2000 + PONG_DEADLINE_MS + 1), 'dead');
  // A ping waits since 10 s; a probe 8 s later keeps the ping's own time (verdict at 20 s, not 28 s).
  const later = pinged(pinged(known(0), 10_000), 18_000);
  assert.equal(later.pingAt, 10_000);
  assert.equal(check(later, 20_001), 'dead');
});

test('a probe on a connection that has answered a ping still waits its deadline after a long quiet', () => {
  // The old silence rule is only for a service that has not answered a ping: the probe after a sleep asks at once
  // and gets the same deadline.
  let p = received(fresh(0), 0, 'pong');
  p = received(p, 0, 'hb');
  const probing = pinged(p, 60_000);
  assert.equal(check(probing, 60_500), 'ok');
  assert.equal(check(probing, 70_000), 'ok');
  assert.equal(check(probing, 70_001), 'dead');
});

test('the dead connection is found within about 20 s of going quiet (was 50 s)', () => {
  let p = known(0);
  let t = 0;
  for (; t < 60_000; t += 2000) {
    const v = check(p, t);
    if (v === 'dead') break;
    if (v === 'ping') p = pinged(p, t);
  }
  assert.ok(t <= IDLE_PING_MS + PONG_DEADLINE_MS + 2000, `found after ${t} ms`);
});
