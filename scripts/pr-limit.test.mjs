import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overLimit, counts } from './pr-limit.mjs';

const pr = (number, login, day, over = {}) => ({
  number, createdAt: `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`, isCrossRepository: true,
  authorAssociation: 'CONTRIBUTOR', author: { login, bot: false }, ...over,
});

test('an outside person keeps their two oldest open pull requests, every newer one is over the limit', () => {
  const prs = [pr(30, 'ann', 3), pr(10, 'ann', 1), pr(20, 'ann', 2), pr(40, 'ann', 4), pr(11, 'bob', 1), pr(12, 'bob', 2)];
  assert.deepEqual(overLimit(prs), [{ number: 30, login: 'ann', open: 4 }, { number: 40, login: 'ann', open: 4 }]);
});

test('team, collaborators, bots and same-repository branches never count', () => {
  assert.equal(counts(pr(1, 'jholterh', 1)), false);
  assert.equal(counts(pr(1, 'x', 1, { authorAssociation: 'MEMBER' })), false);
  assert.equal(counts(pr(1, 'x', 1, { authorAssociation: 'COLLABORATOR' })), false);
  assert.equal(counts(pr(1, 'dependabot[bot]', 1)), false);
  assert.equal(counts(pr(1, 'x', 1, { author: { login: 'x', bot: true } })), false);
  assert.equal(counts(pr(1, 'x', 1, { isCrossRepository: false })), false);
  assert.equal(counts(pr(1, 'x', 1, { author: null })), false);
  assert.equal(counts(pr(1, 'x', 1)), true);
});

test('an approved or queued pull request is kept first and never closed, also above the limit', () => {
  const prs = [pr(10, 'ann', 1), pr(20, 'ann', 2), pr(30, 'ann', 3, { reviewDecision: 'APPROVED' }),
    pr(40, 'ann', 4, { labels: ['queue'] }), pr(50, 'ann', 5, { labels: ['queue:hotfix'] })];
  assert.deepEqual(overLimit(prs).map((o) => o.number), [10, 20]);
  assert.deepEqual(overLimit([pr(10, 'bob', 1), pr(20, 'bob', 2), pr(30, 'bob', 3, { labels: ['queue'] })]).map((o) => o.number), [20]);
});
