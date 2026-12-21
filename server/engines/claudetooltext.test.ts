// The Claude engine adapter (engines/claude/items.ts): a long tool result and subagent summary keep whole characters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeAdapter } from './claude/items.ts';

test('the Claude adapter keeps a long tool result and subagent summary whole at their limits', () => {
  const s = claudeAdapter.createSession({ now: () => 0 });
  s.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } } as never);
  const ended = s.feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: `${'r'.repeat(3999)}\u{1F600}tail` }] } } as never);
  const done = ended.find((u) => u.op === 'upsert' && u.item.type === 'command');
  assert.ok(done && done.op === 'upsert' && done.item.type === 'command');
  assert.equal(done.item.output, 'r'.repeat(3999));

  s.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { description: 'Check' } }] } } as never);
  s.feed({ type: 'system', subtype: 'task_started', task_id: 'sub-1', task_type: 'local_agent', tool_use_id: 'a1', description: 'Check' } as never);
  const prog = s.feed({ type: 'system', subtype: 'task_progress', task_id: 'sub-1', usage: { tool_uses: 2 }, summary: `${'s'.repeat(399)}\u{1F600}tail` } as never);
  const sub = prog.find((u) => u.op === 'upsert' && u.item.type === 'subagent');
  assert.ok(sub && sub.op === 'upsert' && sub.item.type === 'subagent');
  assert.equal(sub.item.result, 's'.repeat(399));
});
