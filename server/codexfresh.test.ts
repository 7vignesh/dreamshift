// Own Codex logins are renewed before Codex's 8 days, so a shared copy never renews the single-use refresh token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TASKDESK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'td-codexfresh-'));
const { needsRenewal, codexRenewal, freshBeforeCopy, renewNow, FRESH_DAYS, COPY_DAYS, SETTLE_READS, SETTLE_MS } = await import('./codexfresh.ts');
const { createRefreshService, FIRST_BACKOFF_MS } = await import('./auth/refresh.ts');
const { readAuthEvents, recordAuthEvent } = await import('./authevents.ts');
type Deps = Parameters<typeof codexRenewal>[0];

/** A refresh service of its own with only the Codex adapter on `deps` (the clock is deps.now; re-reads after a renewal
 *  do not wait). */
function serviceFor(deps: Deps) {
  const service = createRefreshService({ now: () => deps.now(), deadlineMs: 60_000, log: recordAuthEvent });
  service.register(codexRenewal({ wait: async () => {}, ...deps }));
  return service;
}
const freshRound = (deps: Deps, service = serviceFor(deps)) => service.round();

const DAY = 864e5;
const now = Date.now();
const own = (days: number | null) => ({ exists: true, hasRefreshToken: true, apiKey: false, lastRefresh: days === null ? null : now - days * DAY });

test('needsRenewal: only an own ChatGPT login whose last renewal is FRESH_DAYS old', () => {
  assert.equal(needsRenewal(own(FRESH_DAYS - 0.5), now), false);
  assert.equal(needsRenewal(own(FRESH_DAYS), now), true);
  assert.equal(needsRenewal(own(9), now), true);
  assert.equal(needsRenewal(own(null), now), true, 'no last_refresh: renew');
  assert.equal(needsRenewal({ ...own(9), authMode: 'apikey' }, now), false, 'an API key login has no refresh token to keep');
  assert.equal(needsRenewal({ ...own(9), apiKey: true, authMode: 'chatgpt' }, now), true, 'a ChatGPT login with an old exchanged key is still renewed');
  assert.equal(needsRenewal({ ...own(0), lastRefresh: now + DAY }, now), true, 'a time in the future: renew');
  assert.equal(needsRenewal(own(FRESH_DAYS), now, COPY_DAYS), false, 'the shared-turn check waits for COPY_DAYS');
  assert.equal(needsRenewal({ ...own(9), hasRefreshToken: false }, now), false);
  assert.equal(needsRenewal({ exists: false }, now), false, 'not signed in');
  assert.equal(needsRenewal({}, now), false, 'facts unreadable');
});

test('the round renews only the old logins, one after the other, and logs each result', async () => {
  const files = new Map<string, Record<string, string | number | boolean | null>>([
    ['tim/codex', own(7)],
    ['tim/codex-2', own(2)],
    ['ann/codex', own(8.5)],
    ['ann/codex-2', own(10)],
  ]);
  const renewed: string[] = [];
  let open = 0;
  const done = await freshRound({
    targets: () => [...files.keys()].map((k) => ({ id: k.split('/')[1], kind: 'codex', person: k.split('/')[0] })),
    facts: async (t: { id: string; person: string | null }) => files.get(`${t.person}/${t.id}`)!,
    renew: async (t: { id: string; person: string | null }) => {
      assert.equal(open++, 0, 'one renewal at a time');
      const key = `${t.person}/${t.id}`;
      renewed.push(key);
      // ann/codex-2: Codex answers but writes nothing (a refused refresh): logged as failed.
      if (key !== 'ann/codex-2') files.set(key, { ...files.get(key)!, lastRefresh: now });
      open--;
      return true;
    },
    now: () => now,
  });
  assert.deepEqual(renewed, ['tim/codex', 'ann/codex', 'ann/codex-2']);
  assert.deepEqual(done, ['codex/tim/codex', 'codex/ann/codex']);
  const rows = readAuthEvents(now - DAY, now + DAY, null);
  assert.deepEqual(rows.map((r) => `${r.person}/${r.account} ${r.kind}`), ['tim/codex renewed', 'ann/codex renewed', 'ann/codex-2 renew_failed']);
  assert.equal(rows[0].detail?.ageDays, 7);
  assert.equal(rows[0].detail?.by, 'codexfresh');
  assert.equal(rows[2].detail?.terminal, false, 'a passing failure: tried again later');
});

test('the round goes on after a failing check', async () => {
  const done = await freshRound({
    targets: () => [{ id: 'codex', kind: 'codex', person: 'a' }, { id: 'codex', kind: 'codex', person: 'b' }],
    facts: async (t: { person: string | null }) => {
      if (t.person === 'a') throw new Error('wrapper refused');
      return own(9);
    },
    renew: async () => true,
    now: () => now,
  });
  assert.deepEqual(done, [], 'b renewed in Codex but the file did not move: not counted');
});

test('a login file written a moment after Codex answers still counts as renewed', async () => {
  let reads = 0;
  let renewedAt: number | null = null;
  const waits: number[] = [];
  const deps = {
    targets: () => [{ id: 'codex-7', kind: 'codex', person: 'kim' }],
    // Codex answers before its new auth.json is on disk: the file moves on the third read after the renewal.
    facts: async () => (renewedAt !== null && ++reads >= 3 ? { ...own(0), lastRefresh: renewedAt } : own(9)),
    renew: async () => ((renewedAt = now), true),
    now: () => now,
    wait: async (ms: number) => void waits.push(ms),
  };
  const done = await freshRound(deps);
  assert.deepEqual(done, ['codex/kim/codex-7']);
  assert.deepEqual(waits, [SETTLE_MS, SETTLE_MS], 'two waits before the third read');
  const rows = readAuthEvents(now - DAY, now + DAY, null).filter((r) => r.account === 'codex-7');
  assert.deepEqual(rows.map((r) => r.kind), ['renewed']);
});

test('a login file that never moves after Codex answers is read SETTLE_READS more times, then fails', async () => {
  let reads = 0;
  let renewed = false;
  const deps = {
    targets: () => [{ id: 'codex-8', kind: 'codex', person: 'kim' }],
    facts: async () => (renewed && reads++, own(9)),
    renew: async () => ((renewed = true), true),
    now: () => now,
  };
  assert.deepEqual(await freshRound(deps), []);
  assert.equal(reads, SETTLE_READS + 1, 'one read right after the answer, then one after each wait');
});

test('a failed login waits before the next try, longer after each failure', async () => {
  let renews = 0;
  let clock = now;
  const deps = {
    targets: () => [{ id: 'codex-3', kind: 'codex', person: 'zed' }],
    facts: async () => own(9),
    renew: async () => (renews++, false),
    now: () => clock,
  };
  const service = serviceFor(deps);
  await freshRound(deps, service);
  await freshRound(deps, service);
  assert.equal(renews, 1, 'second round skipped by the back-off');
  clock += FIRST_BACKOFF_MS + 1;
  await freshRound(deps, service);
  assert.equal(renews, 2, 'tried again after the first back-off');
  clock += FIRST_BACKOFF_MS + 1;
  await freshRound(deps, service);
  assert.equal(renews, 2, 'the second back-off is twice as long');
});

test('freshBeforeCopy renews the owner of a shared Codex login only at COPY_DAYS, once for parallel turns', async () => {
  const owner = { linuxUser: 'td-owner' };
  let renews = 0;
  let age = 6.5;
  const deps = {
    targets: () => [],
    facts: async () => own(age),
    renew: async () => (renews++, (age = 0), true),
    now: () => now,
    personOf: (u: string) => (u === 'td-owner' ? 'owner' : undefined),
  };
  const service = serviceFor(deps);
  await freshBeforeCopy({ id: 'codex', kind: 'codex' }, owner.linuxUser, deps, service);
  assert.equal(renews, 0, '6.5 days: the copy is still younger than 8 days');
  age = 7.5;
  await Promise.all([freshBeforeCopy({ id: 'codex', kind: 'codex' }, owner.linuxUser, deps, service), freshBeforeCopy({ id: 'codex', kind: 'codex' }, owner.linuxUser, deps, service), renewNow({ id: 'codex', kind: 'codex' }, 'owner', service)]);
  assert.equal(renews, 1, 'two turns and the token broker at once: one renewal');
});

test('freshBeforeCopy ignores other kinds and unknown owners', async () => {
  let called = 0;
  const deps = { targets: () => [], facts: async () => (called++, own(9)), renew: async () => true, now: () => now, personOf: () => undefined };
  await freshBeforeCopy({ id: 'antigravity', kind: 'antigravity' }, 'td-nobody', deps, serviceFor(deps));
  await freshBeforeCopy({ id: 'codex', kind: 'codex' }, 'td-nobody', deps, serviceFor(deps));
  assert.equal(called, 0);
});

test('renewNow does not short-circuit on an in-flight age-gated round for a young login', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let age = 2; // younger than FRESH_DAYS (6), so round() skips it
  let renews = 0;
  let first = true;
  const deps = {
    targets: () => [{ id: 'codex', kind: 'codex' as const, person: 'owner' }],
    facts: async () => {
      if (first) {
        first = false;
        await gate;
      }
      return own(age);
    },
    renew: async () => (renews++, (age = 0), true),
    now: () => now,
  };
  const service = serviceFor(deps);
  const round = freshRound(deps, service);
  const broker = renewNow({ id: 'codex', kind: 'codex' }, 'owner', service);
  release();
  const [done, ok] = await Promise.all([round, broker]);
  assert.deepEqual(done, []);
  assert.equal(ok, true, 'broker renewNow succeeds while round() checks a young login');
  assert.equal(renews, 1);
});
