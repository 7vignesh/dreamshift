// The phone chat page sends a message's text once: in the event, not again in its item (a Bot's wake-up prompt is
// 6 KB, and its chat has one in every wake-up). The item's other fields stay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sentonce-'));
process.env.TASKDESK_DATA = dir;
const store = await import('./store.ts');
const { slimEvents } = await import('./mobile.ts');
const { withItems } = await import('../shared/items/chatitem.ts');
type ChatEvent = import('./store.ts').ChatEvent;
type Row = ChatEvent & { text?: string; summary?: string; item?: Record<string, unknown> };
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

test('a message, a status line, an error, an activity and a compaction: the item has no second copy of text or summary', () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const wake = `[Dreamshift: a scheduled run of the Bot OSS Manager]\n${'Check the open pull requests. '.repeat(200)}`;
  store.addEvent(t.id, { kind: 'user', text: wake, by: 'system', mode: 'wait' });
  store.addEvent(t.id, { kind: 'assistant', text: 'Done.' });
  store.addEvent(t.id, { kind: 'status', text: 'Dreamshift is choosing the folder…' });
  store.addEvent(t.id, { kind: 'error', text: 'API Error: 500' });
  store.addEvent(t.id, { kind: 'activity', act: 'stop', text: 'Stopped' });
  store.addEvent(t.id, { kind: 'compact', summary: 'The chat so far, short.' } as never);
  const all = store.getEvents(t.id);
  const web = withItems(all) as Row[];
  const slim = slimEvents(all) as Row[];
  assert.equal(slim.length, web.length);
  for (const [i, e] of slim.entries()) {
    const full = web[i].item!;
    assert.ok(e.item, `${e.kind} keeps its item`);
    assert.equal(e.item.type, full.type);
    assert.ok(!('text' in e.item) || e.item.text !== e.text, `${e.kind}: item.text left out`);
    assert.ok(!('summary' in e.item) || e.item.summary !== e.summary, `${e.kind}: item.summary left out`);
    // Everything else of the item is as the web gets it.
    const { text: _t, summary: _s, ...rest } = full;
    const { text: _t2, summary: _s2, ...slimRest } = e.item;
    assert.deepEqual(slimRest, rest, `${e.kind}: the other fields stay`);
  }
  const user = slim.find((e) => e.kind === 'user')!;
  assert.equal(user.text, wake, 'the event keeps the text');
  assert.deepEqual(user.item!.origin, { kind: 'automation' });
  assert.ok(JSON.stringify(slim).length < wake.length * 1.5, 'the wake-up prompt goes over the wire once');
});

