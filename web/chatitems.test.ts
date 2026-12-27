import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ChatEvent } from './api.ts';
import { toItems, type Item } from './chatitems.ts';
import { liveThought } from '../shared/items/thinking.ts';
import { toolItem } from './toolitem.ts';

let n = 0;
const ev = (e: Record<string, unknown>): ChatEvent => ({ id: `e${++n}`, at: n, ...e }) as ChatEvent;
const user = (text: string) => ev({ kind: 'user', text, by: 'person', mode: 'continue' });
const said = (text: string) => ev({ kind: 'assistant', text });
const tool = (name: string) => ev({ kind: 'tool', name, summary: name, input: '{}', ...toolItem({ name, input: '{}' }) });
const ask = (extra: Record<string, unknown> = {}) => ev({ kind: 'ask', question: 'Which model?', options: [{ label: 'A' }], links: [], commands: [], ...extra });
const done = () => ev({ kind: 'done', summary: 'Done.', links: [], nextSteps: [] });
const orch = () => ev({ kind: 'orchestrator', action: 'escalate', text: '', reason: 'needs Tim' });

/** The agent texts the chat shows, in order, whole. */
const texts = (items: Item[]) => items.flatMap((it) => (it.type === 'event' && it.ev.kind === 'assistant' ? [it.ev.text] : []));

const LONG = `Sorry, here it is again.\n\n**How Hetzner does it**\n- KVM on big hosts\n- Own root per VM\n\n| Packing | Per host | Cost |\n|---|---|---|\n| 1:1 | 7 | ~€14 |\n| 2× | ~15 | ~€6.5 |\n\n1. Pilot\n2. Cloud\n3. Plan only\n\n${'More words. '.repeat(60)}`;

test('every agent text shows in full: before a tool, before a card, after a card, short and long', () => {
  const before = said('Research is done. Now I write the page.');
  const beforeCard = said(LONG);
  const shortAfter = said('Please choose on the card.');
  const longAfter = said(LONG);
  const afterDone = said('Merged and live.');
  const items = toItems([user('How?'), before, tool('Bash'), tool('Read'), beforeCard, ask(), shortAfter, longAfter, done(), afterDone]);
  assert.deepEqual(texts(items), [before, beforeCard, shortAfter, longAfter, afterDone].map((e) => (e as { text: string }).text));
  // As plain rows, never folded away.
  for (const it of items) assert.ok(it.type === 'event' || it.type === 'tools');
});

test('text right after a card (with or without the orchestrator between) is not dropped', () => {
  const a = said('Please choose the hosting model on the card.');
  const b = said('x'.repeat(401));
  assert.equal(texts(toItems([user('Go'), ask(), a])).length, 1);
  assert.equal(texts(toItems([user('Go'), ask(), orch(), a])).length, 1);
  assert.equal(texts(toItems([user('Go'), done(), b])).length, 1);
});

test('tool runs group into one line; plan bookkeeping and rewound events stay out', () => {
  const items = toItems([user('Go'), tool('Bash'), tool('TodoWrite'), tool('Read'), said('Found it.'), tool('Edit'), ev({ kind: 'assistant', text: 'old', hidden: 'rewound' })]);
  assert.deepEqual(items.map((it) => (it.type === 'tools' ? `tools:${it.tools.map((t) => (t.kind === 'tool' ? t.name : '')).join(',')}` : it.ev.kind)), ['user', 'tools:Bash,Read', 'assistant', 'tools:Edit']);
});

test('a thought that still runs is not a chat row; a finished one stays', () => {
  const think = (extra: Record<string, unknown>) => ev({ kind: 'tool', name: 'Thinking', summary: 'Thought', input: '{}', act: 'think', label: 'Thought', labelKey: 'Thought', icon: 'sparkle', ...extra });
  const running = think({ status: 'running' });
  const streaming = think({ result: 'Still writing', item: { type: 'reasoning', status: 'running' } });
  const done = think({ input: '{"ms":3000}', result: 'Looked it up.', status: 'completed', label: 'Thought for 3s', labelKey: 'Thought for {time}', labelVars: { time: '3s' } });
  const short = think({ result: 'Ok.', status: 'completed' });
  const phone = think({ running: true });
  const stopped = think({ status: 'interrupted' });
  const read = tool('Read');
  assert.equal(liveThought(running), true);
  assert.equal(liveThought(streaming), true);
  assert.equal(liveThought(phone), true);
  assert.equal(liveThought(done), false);
  assert.equal(liveThought(short), false);
  assert.equal(liveThought(stopped), false);
  assert.equal(liveThought(read), false);
  const names = toItems([user('Go'), running, read, done, short, streaming, phone]).flatMap((it) => (it.type === 'tools' ? it.tools.map((t) => (t.kind === 'tool' ? t.name : t.kind)) : []));
  assert.deepEqual(names, ['Read', 'Thinking', 'Thinking']);
});

// Every case of chatrows.cases.json, the same cases the iPhone (ChatRowsTests) and Android (ChatRowsTest) run.
const rowCases = JSON.parse(readFileSync(new URL('./chatrows.cases.json', import.meta.url), 'utf8')).cases as { name: string; rows: string[]; events: ChatEvent[] }[];
test('the chat rows in order (chatrows.cases.json)', () => {
  assert.ok(rowCases.length >= 8);
  for (const c of rowCases) {
    const ids = toItems(c.events).flatMap((it) => (it.type === 'tools' ? it.tools.map((t) => t.id) : [it.ev.id]));
    assert.deepEqual(ids, c.rows, c.name);
  }
});
