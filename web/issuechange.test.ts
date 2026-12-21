// The To-dos page's change toast (web/issues.ts issueChangeText): a long issue text keeps whole characters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueChangeText } from './issues.ts';

test('issueChangeText keeps a long issue text whole at 39 characters', () => {
  const out = issueChangeText({ text: `${'t'.repeat(38)}\u{1F600}tail`, status: 'todo' } as never, { status: 'done' } as never);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), JSON.stringify(out));
  assert.ok(out.includes(`“${'t'.repeat(38)}…”`), JSON.stringify(out));
});
