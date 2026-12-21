import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitIssueKey } from './issuekey.ts';

test('splitIssueKey: the key at the start or end becomes a badge, the rest stays the title', () => {
  assert.deepEqual(splitIssueKey('LIN-39: rebase, merge and deploy'), { title: 'rebase, merge and deploy', key: 'LIN-39' });
  assert.deepEqual(splitIssueKey('[ENG-7] Fix login'), { title: 'Fix login', key: 'ENG-7' });
  assert.deepEqual(splitIssueKey('LIN-4 – new onboarding'), { title: 'new onboarding', key: 'LIN-4' });
  assert.deepEqual(splitIssueKey('Fix login (LIN-12)'), { title: 'Fix login', key: 'LIN-12' });
  assert.deepEqual(splitIssueKey('Fix login [LIN-12]'), { title: 'Fix login', key: 'LIN-12' });
  assert.deepEqual(splitIssueKey('Fix login (LIN-12]'), { title: 'Fix login (LIN-12]' });
  assert.deepEqual(splitIssueKey('Fix login [LIN-12)'), { title: 'Fix login [LIN-12)' });
  assert.deepEqual(splitIssueKey('Look at LIN-3 and LIN-4'), { title: 'Look at LIN-3 and LIN-4' });
  assert.deepEqual(splitIssueKey('LIN-39'), { title: 'LIN-39' });
  assert.deepEqual(splitIssueKey('LIN-531 call tests without caller history'), { title: 'call tests without caller history', key: 'LIN-531' });
});
