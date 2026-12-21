// Emoji reactions: the agent's `react` tool puts its emoji on the person's newest message (or the one it names) and
// takes it back; the person's own reactions stay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-react-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { reactTool } = await import('./tools.ts');

test('react: newest person message, a named one, removal, refuses text', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const a = store.addEvent(t.id, { kind: 'user', text: 'Fix the login', by: 'person' } as never);
  store.addEvent(t.id, { kind: 'assistant', text: 'On it' } as never);
  const c = store.addEvent(t.id, { kind: 'user', text: 'Also the footer', by: 'person' } as never);
  const tool = reactTool(t.id, 'Alice');
  const r = (id: string) => store.getEvents(t.id).find((e) => e.id === id)?.reactions;

  await tool.handler({ emoji: '👍' });
  assert.deepEqual(r(c.id)?.map((x) => [x.emoji, x.by]), [['👍', 'agent']]);
  await tool.handler({ emoji: '👀', message: 'fix the login' });
  assert.deepEqual(r(a.id)?.map((x) => x.emoji), ['👀']);
  await tool.handler({ emoji: '👍', remove: true });
  assert.deepEqual(r(c.id), []);
  const bad = await tool.handler({ emoji: 'ok' });
  assert.equal(bad.isError, true);
  const none = await tool.handler({ emoji: '👍', message: 'nothing like it' });
  assert.equal(none.isError, true);
});

test('react: the quoted message cut at 60 characters keeps a whole emoji', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.addEvent(t.id, { kind: 'user', text: `${'x'.repeat(59)}\u{1F600}tail`, by: 'person' } as never);
  const res = await reactTool(t.id, 'Alice').handler({ emoji: '\u{1F44D}' });
  const out = res.content.map((c) => ('text' in c ? c.text : '')).join('');
  assert.equal(out, `Reacted with \u{1F44D} on "${'x'.repeat(59)}".`);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out));
});
