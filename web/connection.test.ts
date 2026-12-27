import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backoff, budget, failureOfAnswer, failureOfError, plan, removedAnswer, type Failure } from './connection.ts';

const cases = JSON.parse(fs.readFileSync(new URL('./connection.cases.json', import.meta.url), 'utf8')) as {
  budget: { read: number; send: number };
  cases: { name: string; method: string; keyed: boolean; failure: Failure; attempt: number; elapsed: number; settling: boolean; want: { retry: boolean; wait: number; restart: string } }[];
};

test('every case of the shared request rule (the iPhone and Android run the same)', () => {
  for (const c of cases.cases) assert.deepEqual(plan(c), c.want, c.name);
});

test('the budgets are the shared ones', () => {
  assert.equal(budget('GET'), cases.budget.read);
  assert.equal(budget('POST'), cases.budget.send);
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(backoff), [0, 500, 1000, 2000, 3000, 3000]);
});

test('a failed fetch may have gone out, unless the browser has no network at all', () => {
  assert.equal(failureOfError(new TypeError('Failed to fetch')), 'noAnswer');
  assert.equal(failureOfError(new TypeError('Failed to fetch'), false), 'noNetwork');
  const t = new Error('signal timed out');
  t.name = 'TimeoutError';
  assert.equal(failureOfError(t), 'noAnswer');
  // The caller's own abort, or any other error, is no failure of the connection.
  const a = new Error('aborted');
  a.name = 'AbortError';
  assert.equal(failureOfError(a), null);
  assert.equal(failureOfError('x'), null);
});

test("a proxy's 502/503/504 is a failure, the service's own error answer is not", () => {
  // The Dreamshift network's proxy says whether anything went out.
  assert.equal(failureOfAnswer(502, 'unreachable', false), 'unreachable');
  assert.equal(failureOfAnswer(502, 'broken', false), 'noAnswer');
  assert.equal(failureOfAnswer(502, 'removed', false), 'removed');
  // Another proxy (tailscale serve, a reverse proxy) while the service is away: it may have gone out.
  for (const s of [502, 503, 504]) assert.equal(failureOfAnswer(s, null, false), 'noAnswer');
  // The service itself answered with its error text: its answer.
  assert.equal(failureOfAnswer(503, null, true), null);
  assert.equal(failureOfAnswer(500, null, false), null);
  assert.equal(failureOfAnswer(409, null, true), null);
  assert.equal(failureOfAnswer(200, null, false), null);
});

test('removedAnswer: only the network proxy\'s 502 "removed" says this device was removed from the server', () => {
  assert.equal(removedAnswer(502, 'removed'), true);
  assert.equal(removedAnswer(502, 'unreachable'), false);
  assert.equal(removedAnswer(502, null), false);
  assert.equal(removedAnswer(401, 'removed'), false);
});
