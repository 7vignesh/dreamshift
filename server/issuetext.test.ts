// Issues (server/issues.ts): long issue text and notes keep whole characters at their limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-isses-text-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
const issues = await import('./issues.ts');

test('addIssue keeps a long issue text and notes whole at their limits', () => {
  const i = issues.addIssue({ person: null }, { text: `${'t'.repeat(499)}\u{1F600}tail`, notes: `${'n'.repeat(19999)}\u{1F600}tail` });
  assert.equal(i.text, 't'.repeat(499));
  assert.equal(i.notes, 'n'.repeat(19999));
});
