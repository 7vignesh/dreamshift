// The built-in loop's adapter (engines/loop/items.ts): a long tool result keeps whole characters at 4000.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loopAdapter } from './loop/items.ts';

test('the loop adapter keeps a long tool result whole at 4000 characters', () => {
  const s = loopAdapter.createSession({ now: () => 0 });
  const ended = s.feed({ type: 'tool.end', id: 't1', name: 'Bash', input: { command: 'ls' }, result: { text: `${'r'.repeat(3999)}\u{1F600}tail` } } as never);
  const done = ended.find((u) => u.op === 'upsert' && u.item.type === 'command');
  assert.ok(done && done.op === 'upsert' && done.item.type === 'command');
  assert.equal(done.item.output, 'r'.repeat(3999));
  assert.ok(!/[\uD800-\uDBFF]$/.test(done.item.output ?? ''));
});
