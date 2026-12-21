// The Codex engine adapter (engines/codex/items.ts): an error message and an MCP tool result keep whole characters at their limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codexAdapter } from './codex/items.ts';

test('a Codex error message and an MCP tool result cut at their limit keep whole characters', () => {
  const s = codexAdapter.createSession({ now: () => 0 });
  const err = s.feed({ type: 'item.completed', item: { id: 'e1', type: 'error', message: `${'m'.repeat(499)}\u{1F600}tail` } } as never);
  const note = err.find((u) => u.op === 'upsert' && u.item.type === 'error');
  assert.ok(note && note.op === 'upsert' && note.item.type === 'error');
  assert.equal(note.item.text, 'm'.repeat(499));

  const mcp = s.feed({
    type: 'item.completed',
    item: { id: 'm1', type: 'mcp_tool_call', server: 'linear', tool: 'get_issue', arguments: {}, result: { content: [{ type: 'text', text: `${'r'.repeat(3999)}\u{1F600}tail` }] }, status: 'completed' },
  } as never);
  const tool = mcp.find((u) => u.op === 'upsert' && u.item.type === 'dynamic_tool');
  assert.ok(tool && tool.op === 'upsert' && tool.item.type === 'dynamic_tool');
  assert.equal(tool.item.output, 'r'.repeat(3999));
});
