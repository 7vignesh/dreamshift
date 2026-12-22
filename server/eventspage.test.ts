// A chat in pages and deltas (store.ts eventsPage, eventsSince, eventsVersion): the events route answers a long chat
// in parts, and a client that reconnects gets only what changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-eventspage-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { foldedPage, foldSteps } = await import('./foldedchat.ts');
const { slimEvents } = await import('./mobile.ts');
type ChatEvent = ReturnType<typeof store.getEvents>[number];

const card = { kind: 'ask' as const, question: 'Q?', options: [], links: [], commands: [] };
const done = { kind: 'done' as const, summary: 'Done.', links: [] };
const stack = { kind: 'stack' as const, title: 'Decisions', cards: [{ id: 'c1', question: 'Merge?', links: [], options: [{ label: 'Merge' }], rev: 1, state: 'done' as const }] };
const say = (taskId: string, text: string) => store.addEvent(taskId, { kind: 'assistant', text });
const texts = (evs: ChatEvent[]) => evs.map((e) => (e.kind === 'assistant' ? e.text : e.kind));

function chat(n: number) {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'm' });
  for (let i = 0; i < n; i++) say(t.id, `m${i}`);
  return t.id;
}

test("the chat's end: the last events, and how many are older", () => {
  const id = chat(10);
  const p = store.eventsPage(id, { limit: 3 });
  assert.deepEqual(texts(p.events), ['m7', 'm8', 'm9']);
  assert.equal(p.older, 7);
  assert.equal(p.version, store.eventsVersion(id));
  const all = store.eventsPage(id, { limit: 50 });
  assert.equal(all.events.length, 10);
  assert.equal(all.older, 0);
});

test('the end brings the newest older question and done card along, in chat order', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'm' });
  store.addEvent(t.id, card);
  store.addEvent(t.id, done);
  store.addEvent(t.id, card);
  for (let i = 0; i < 3; i++) say(t.id, `m${i}`);
  const p = store.eventsPage(t.id, { limit: 2 });
  assert.deepEqual(texts(p.events), ['done', 'ask', 'm1', 'm2']);
  assert.equal(p.older, 2);
  // The next older page starts before the page's own run, not before the cards it brought along.
  assert.equal(p.from, p.events[2].id);
  assert.deepEqual(texts(store.eventsPage(t.id, { limit: 10, before: p.from }).events), ['ask', 'done', 'ask', 'm0']);
  // No older card of a kind the page already has.
  store.addEvent(t.id, card);
  assert.deepEqual(texts(store.eventsPage(t.id, { limit: 2 }).events), ['done', 'm2', 'ask']);
});

test('the end also brings the newest older decision stack along, in chat order', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'm' });
  store.addEvent(t.id, stack);
  for (let i = 0; i < 4; i++) say(t.id, `m${i}`);
  const p = store.eventsPage(t.id, { limit: 2 });
  assert.deepEqual(texts(p.events), ['stack', 'm2', 'm3']);
  assert.equal(p.older, 2);
});

test('the end brings every older stack that still has work, not only the newest (a Bot with several rounds open)', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'm' });
  const open = (title: string) => ({ ...stack, title, cards: [{ ...stack.cards[0], state: 'open' as const }] });
  store.addEvent(t.id, open('Round 1'));
  store.addEvent(t.id, { ...stack, title: 'Finished' });
  store.addEvent(t.id, open('Round 2'));
  store.addEvent(t.id, { ...open('Closed'), closed: 'Closed by the person.' });
  store.addEvent(t.id, open('Round 3'));
  for (let i = 0; i < 4; i++) say(t.id, `m${i}`);
  const p = store.eventsPage(t.id, { limit: 2 });
  assert.deepEqual(p.events.map((e) => (e.kind === 'stack' ? e.title : texts([e])[0])), ['Round 1', 'Round 2', 'Round 3', 'm2', 'm3']);
  assert.equal(p.older, 4);
});

test('the end also brings a suggestion that still waits, before a newer question', () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'm' });
  const split = { ...card, proposal: { kind: 'split' as const, title: 'Docs', brief: 'b' } };
  store.addEvent(t.id, split);
  store.addEvent(t.id, { ...split, answered: true });
  store.addEvent(t.id, { ...card, answered: true });
  for (let i = 0; i < 3; i++) say(t.id, `m${i}`);
  const p = store.eventsPage(t.id, { limit: 1 });
  assert.deepEqual([p.events.map((e) => store.rawEvents(t.id).findIndex((x) => x.id === e.id)), p.older], [[0, 2, 5], 3]);
});

test('older pages: the events before an event, until the start', () => {
  const id = chat(10);
  const end = store.eventsPage(id, { limit: 4 });
  const prev = store.eventsPage(id, { limit: 4, before: end.events[0].id });
  assert.deepEqual(texts(prev.events), ['m2', 'm3', 'm4', 'm5']);
  assert.equal(prev.older, 2);
  const first = store.eventsPage(id, { limit: 4, before: prev.events[0].id });
  assert.deepEqual(texts(first.events), ['m0', 'm1']);
  assert.equal(first.older, 0);
  assert.deepEqual(store.eventsPage(id, { limit: 4, before: 'nope' }).events, []);
});

const step = { kind: 'tool' as const, name: 'Bash', summary: 's', input: '' };
const ask = (taskId: string, text: string) => store.addEvent(taskId, { kind: 'user', by: 'person', mode: 'continue', text });
const get = async (taskId: string, q: string) => (await callApi(LOCAL_CTX, 'GET', `/api/tasks/${taskId}/events?${q}`)).body as ReturnType<typeof store.eventsPage>;
const rows = (p: { events: ChatEvent[] }) => p.events.map((e) => ('text' in e ? e.text : e.kind));
const moved = 'Moved from Codex to Claude: Codex is out of quota';
/** Another provider takes over inside a turn: what Dreamshift tells the agent then shows nowhere and starts no turn. */
const move = (taskId: string) => {
  store.addEvent(taskId, { kind: 'activity', act: 'provider', text: moved });
  store.addEvent(taskId, { kind: 'user', by: 'system', mode: 'continue', text: 'Codex ran out of quota (limit). Dreamshift moved this chat to Claude. Continue where you stopped.' });
};

test('folded pages hold whole turns, and a short one reads on until it has enough rows', async () => {
  const id = chat(0);
  store.updateTask(id, { status: 'input' });
  for (const n of [1, 2, 3]) {
    ask(id, `q${n}`);
    store.addEvent(id, step);
    if (n === 2) move(id);
    store.addEvent(id, step);
    say(id, `a${n}`);
  }
  const end = await get(id, 'tail=3&folded=1');
  assert.deepEqual([rows(end), end.older], [['q3', 'fold', 'a3'], 10]);
  const before = await get(id, `limit=3&before=${end.from}&folded=1`);
  assert.deepEqual(rows(before), ['q2', 'fold', moved, 'a2']);
  assert.deepEqual(rows(await get(id, 'tail=4&folded=1')), ['q1', 'fold', 'a1', 'q2', 'fold', moved, 'a2', 'q3', 'fold', 'a3']);
  // A fold's id leads on without folding too, and opens its steps, the same on the phones.
  const fold = before.events[1].id;
  assert.deepEqual(rows(await get(id, `limit=2&before=${fold}`)), ['a1', 'q2']);
  assert.deepEqual([await get(id, `fold=${fold}`), foldSteps(store.getTask(id)!, fold, slimEvents)].map((l) => (l as ChatEvent[]).length), [2, 2]);
});

test("the phones' page: the chat's end in the phone's shape (a step without its input), folded like the web's", () => {
  const id = chat(0);
  store.updateTask(id, { status: 'input' });
  for (const n of [1, 2]) {
    ask(id, `q${n}`);
    store.addEvent(id, step);
    store.addEvent(id, step);
    say(id, `a${n}`);
  }
  const p = foldedPage(store.getTask(id)!, { limit: 3 }, slimEvents);
  assert.deepEqual([rows(p as { events: ChatEvent[] }), p.older], [['q2', 'fold', 'a2'], 4]);
  const whole = foldedPage({ ...store.getTask(id)!, busy: true, status: 'working' } as never, { limit: 2 }, slimEvents);
  assert.ok((whole.events as ChatEvent[]).some((e) => e.kind === 'tool' && !('input' in e)), 'a step of the running turn goes out slim');
});

test('a chat opened inside a running turn: a short page, and the older rows once that turn has ended and folded', async () => {
  const id = chat(0);
  ask(id, 'q1');
  const first = store.addEvent(id, step);
  say(id, 'a1');
  ask(id, 'q2');
  store.addEvent(id, step);
  store.addEvent(id, step);
  move(id); // the run that goes on now starts here, inside the turn
  for (const name of ['Bash', 'TodoWrite', 'Bash']) store.addEvent(id, { ...step, name });
  ask(id, 'read halfway');
  store.addEvent(id, step);
  store.rawEvents(id).forEach((e, i) => ((e as { at: number }).at = i));
  store.updateTask(id, { status: 'working', busy: true, turnStartedAt: 8 });
  const open = await get(id, 'tail=8&folded=1');
  assert.deepEqual(rows(open), ['tool', moved, 'tool', 'tool', 'read halfway', 'tool']);
  const short = await get(id, 'tail=4&folded=1');
  assert.deepEqual([rows(short), short.from], [['tool', 'read halfway', 'tool'], short.events[0].id], 'from is no plan step, which shows nowhere');
  assert.equal(((await get(id, `fold=${first.id}`)) as unknown as ChatEvent[]).length, 1, 'a finished turn opens meanwhile');
  store.updateTask(id, { status: 'input', busy: false });
  const up = await get(id, `limit=3&before=${open.from}&folded=1`);
  assert.deepEqual([rows(up), up.older], [['q1', 'fold', 'a1', 'q2', 'tool'], 0]);
  assert.deepEqual(rows(await get(id, `limit=2&before=${short.from}&folded=1`)), ['tool']);
});

test('hidden events are in no page and do not count', () => {
  const id = chat(6);
  const evs = store.getEvents(id);
  store.patchEvent(id, evs[4].id, { hidden: 'rewound' });
  store.patchEvent(id, evs[1].id, { hidden: 'cancelled' });
  const p = store.eventsPage(id, { limit: 3 });
  assert.deepEqual(texts(p.events), ['m2', 'm3', 'm5']);
  assert.equal(p.older, 1);
});

test('the version moves with every new or changed event', () => {
  const id = chat(2);
  const v1 = store.eventsVersion(id);
  const ev = say(id, 'x');
  const v2 = store.eventsVersion(id);
  assert.notEqual(v1, v2);
  store.patchEvent(id, ev.id, { text: 'y' });
  assert.notEqual(store.eventsVersion(id), v2);
});

test('a delta: new events, changed ones and hidden ones since a version', () => {
  const id = chat(5);
  const evs = store.getEvents(id);
  const v = store.eventsVersion(id);
  assert.deepEqual(store.eventsSince(id, v), { events: [], removed: [], version: v });
  store.patchEvent(id, evs[1].id, { text: 'changed' });
  store.patchEvent(id, evs[3].id, { hidden: 'rewound' });
  say(id, 'new');
  const d = store.eventsSince(id, v);
  assert.ok(!('reset' in d));
  assert.deepEqual(texts(d.events), ['changed', 'new']);
  assert.deepEqual(d.removed, [evs[3].id]);
  assert.equal(d.version, store.eventsVersion(id));
  // From the newest version: nothing.
  const again = store.eventsSince(id, d.version);
  assert.ok(!('reset' in again) && !again.events.length && !again.removed.length);
});

test('a delta survives the list leaving memory', () => {
  const id = chat(3);
  const v = store.eventsVersion(id);
  say(id, 'later');
  store.sweepEvents(0);
  const d = store.eventsSince(id, v);
  assert.ok(!('reset' in d));
  assert.deepEqual(texts(d.events), ['later']);
});

test('a version of another process or a bad one asks for a reload', () => {
  const id = chat(2);
  const rev = store.eventsVersion(id).split('.')[1];
  for (const bad of [`zzzzzzzz.${rev}`, 'nonsense', `${store.eventsVersion(id).split('.')[0]}.999999`, `${store.eventsVersion(id).split('.')[0]}.-1`]) {
    assert.ok('reset' in store.eventsSince(id, bad), bad);
  }
});
