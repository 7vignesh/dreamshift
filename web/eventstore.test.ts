import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changesFold, chatOf, endSync, finishSync, hasChat, setOlder, liveEvent, loadedChats, loadedVersion, patchStackEvent, resetChats, setChat, startSync, updateChat, versionOf, withLiveEvent } from './eventstore.ts';
import type { ChatEvent } from './api.ts';

const ev = (id: string, text = id): ChatEvent => ({ id, at: 1, kind: 'assistant', text });

test('a live event: new at the end, changed in place, hidden out', () => {
  const a = ev('a');
  const b = ev('b');
  const list = [a, b];
  assert.deepEqual(withLiveEvent(list, ev('c')).map((e) => e.id), ['a', 'b', 'c']);
  const b2 = ev('b', 'changed');
  const changed = withLiveEvent(list, b2);
  assert.equal(changed[1], b2);
  assert.equal(changed[0], a, 'the others stay the same objects');
  assert.deepEqual(withLiveEvent(list, { ...a, hidden: 'rewound' }).map((e) => e.id), ['b']);
  assert.equal(withLiveEvent(list, { ...ev('x'), hidden: 'cancelled' }), list, 'hiding one it does not have changes nothing');
});

test('a turn the service folded: a changed step gets no row, a new event always does, a rewind takes the turn away', () => {
  resetChats();
  // Its steps lie between 1 and 4: the first one is from 2, a later one from 1 (the clock went back).
  const list: ChatEvent[] = [ev('q'), { id: 'fold-s1', at: 2, start: 1, end: 4, kind: 'fold', foldId: 's1', from: 's1', to: 's3', ms: 2, stopped: true, count: 3 }];
  const at = (id: string, t: number): ChatEvent => ({ ...ev(id), at: t });
  assert.equal(withLiveEvent(list, at('s3', 1), true), list);
  // A new message in that time (the clock went back) still shows.
  assert.deepEqual(withLiveEvent(list, at('new', 3)).map((e) => e.id), ['q', 'fold-s1', 'new']);
  assert.deepEqual(withLiveEvent(list, { ...at('s1', 2), hidden: 'rewound' }, true).map((e) => e.id), ['q']);
  // A delta does not say which events are new: one in that time loads the chat again.
  setChat('t', list);
  assert.deepEqual([changesFold('t', { events: [at('s2', 3)] }), changesFold('t', { events: [ev('q'), at('new', 5)] })], [true, false]);
  // A chat loaded from `b` on: a change of an older event stays out, a new one with an older time (the clock) comes in.
  setChat('p', [at('b', 10), at('c', 11)]);
  setOlder('p', { older: 1, from: 'b' });
  liveEvent('p', at('a', 5), 'p.2', true);
  liveEvent('p', at('d', 8), 'p.3');
  assert.deepEqual(chatOf('p')?.map((e) => e.id), ['b', 'c', 'd']);
  // Also a change that comes while a reconnect's answer is on its way.
  const sync = startSync('t', 'p.1');
  liveEvent('t', at('s2', 3), 'p.3', true);
  finishSync('t', sync, { events: [], removed: [], version: 'p.2' });
  assert.equal(chatOf('t'), list);
});

test('a live event only reaches a loaded chat', () => {
  resetChats();
  liveEvent('t1', ev('a'));
  assert.equal(hasChat('t1'), false);
  setChat('t1', []);
  liveEvent('t1', ev('a'));
  assert.deepEqual(chatOf('t1')?.map((e) => e.id), ['a']);
  assert.deepEqual(loadedChats(), ['t1']);
});

test('the same list changes nothing', () => {
  resetChats();
  const list = [ev('a')];
  setChat('t2', list);
  updateChat('t2', (l) => l);
  assert.equal(chatOf('t2'), list);
  updateChat('t2', () => undefined);
  assert.equal(hasChat('t2'), false);
});

test('after a reconnect, live events that come before the answer stay below the missed ones', () => {
  resetChats();
  setChat('t', [ev('a'), ev('b')]);
  const sync = startSync('t', 'p.2');
  liveEvent('t', ev('e'), 'p.5'); // in the answer too
  liveEvent('t', ev('f'), 'p.6'); // newer than the answer
  assert.equal(finishSync('t', sync, { events: [ev('c'), ev('d'), ev('e')], removed: [], version: 'p.5' }), true);
  assert.deepEqual(chatOf('t')?.map((e) => e.id), ['a', 'b', 'c', 'd', 'e', 'f']);
});

test('an answer older than a live change never takes it back', () => {
  resetChats();
  setChat('t', [ev('card', 'open')]);
  const sync = startSync('t', 'p.1');
  liveEvent('t', ev('card', 'answered'), 'p.4');
  liveEvent('t', { ...ev('b'), hidden: 'cancelled' }, 'p.5'); // missed while away, hidden before the answer came
  finishSync('t', sync, { events: [ev('card', 'asked again'), ev('b')], removed: [], version: 'p.3' });
  assert.deepEqual(chatOf('t'), [ev('card', 'answered')]);
});

test('a second drop during a sync asks from where the first one did', () => {
  resetChats();
  setChat('t', [ev('a')]);
  const first = startSync('t', 'p.1');
  liveEvent('t', ev('c'), 'p.3');
  const second = startSync('t', 'p.3'); // the live event moved the chat's version past the missed `b`
  assert.equal(second.since, 'p.1');
  assert.equal(endSync('t', first), false, 'the first answer does not count any more');
  finishSync('t', second, { events: [ev('b'), ev('c'), ev('d')], removed: [], version: 'p.4' });
  assert.deepEqual(chatOf('t')?.map((e) => e.id), ['a', 'b', 'c', 'd']);
});

test('a live message hidden again before the answer does not keep the missed ones below', () => {
  resetChats();
  setChat('t', [ev('a')]);
  const sync = startSync('t', 'p.1');
  liveEvent('t', ev('c'), 'p.3');
  liveEvent('t', ev('d'), 'p.4'); // cancelled at p.5: the answer says so before its live event comes
  finishSync('t', sync, { events: [ev('b'), ev('c')], removed: ['d'], version: 'p.5' });
  assert.deepEqual(chatOf('t')?.map((e) => e.id), ['a', 'b', 'c']);
});

test('a reopened stack loses its closed field', () => {
  resetChats();
  const stack: ChatEvent = { id: 's1', at: 1, kind: 'stack', title: 'PRs', cards: [], closed: 'Done.' };
  setChat('t1', [stack]);
  patchStackEvent('t1', 's1', { stack: { id: 's1', title: 'PRs', cards: [] } as never });
  const reopened = chatOf('t1')![0] as { closed?: string };
  assert.equal(reopened.closed, undefined);
  assert.equal('closed' in reopened, false, 'the field goes, not just its value');
});

test("a chat's version moves with its load, its live events and a sync's answer", () => {
  resetChats();
  // An event while the first load runs: kept, and the older answer asks for what it missed.
  liveEvent('v', ev('x'), 'p.6', false, true);
  assert.equal(versionOf('v'), 'p.6');
  assert.equal(loadedVersion('v', 'p.5'), true);
  assert.equal(versionOf('v'), 'p.5');
  // A chat nobody loads keeps no version.
  liveEvent('w', ev('x'), 'p.6');
  assert.equal(versionOf('w'), undefined);
  setChat('v', [ev('a')]);
  liveEvent('v', ev('b'), 'p.7');
  assert.equal(versionOf('v'), 'p.7');
  // A sync's answer moves it on only when the answer is newer than what came live.
  const sync = startSync('v', 'p.7');
  liveEvent('v', ev('c'), 'p.9');
  finishSync('v', sync, { events: [ev('c')], removed: [], version: 'p.8' });
  assert.equal(versionOf('v'), 'p.9');
  const again = startSync('v', 'p.9');
  finishSync('v', again, { events: [ev('d')], removed: [], version: 'p.10' });
  assert.equal(versionOf('v'), 'p.10');
});
