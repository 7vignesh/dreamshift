import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { until } from './testuntil.ts';

// The phone's push stream (GET /api/stream, mobilestream.ts) on a shared server: the bearer token as for every phone
// call, and only events about tasks the person may read (another person's WhatsApp chat never).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-mstream-data-'));
const homes = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-mstream-homes-')));
process.env.TASKDESK_DATA = data;
process.env.TASKDESK_PEOPLE_HOME = homes;
process.env.TASKDESK_STREAM_HEARTBEAT_MS = '150';
process.env.TASKDESK_STREAM_GAP_MS = '50';
process.env.TASKDESK_STREAM_LIST_GAP_MS = '50';
for (const u of ['td-ann', 'td-bob']) fs.mkdirSync(path.join(homes, u));
const person = (id: string) => ({ id, name: id, linuxUser: `td-${id}`, admin: false, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann'), person('bob')] }));
const work = path.join(homes, 'td-ann', 'work');
fs.mkdirSync(work);

const { reloadPeople } = await import('./people.ts');
const orig = console.error;
console.error = () => {};
reloadPeople();
console.error = orig;
const { addEvent, broadcast, createTask, deleteTask, updateTask } = await import('./store.ts');
const { mobileHandler, mobileTokenFor } = await import('./mobile.ts');
const { streamCount, MAX_PER_PERSON, MAX_CHUNK } = await import('./mobilestream.ts');

const server = http.createServer(mobileHandler(async () => {}, () => {}));
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as { port: number }).port;
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(homes, { recursive: true, force: true });
});

type Open = { status: number; type: string | undefined; text: () => string; events: () => { event: string; data: string }[]; end: () => void; ended: () => boolean };
function open(token: string | null, query = ''): Promise<Open> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/api/stream${query}`, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
      let text = '';
      let ended = false;
      res.setEncoding('utf8');
      res.on('data', (c: string) => (text += c));
      res.on('end', () => (ended = true));
      res.on('close', () => (ended = true));
      resolve({
        status: res.statusCode ?? 0,
        type: res.headers['content-type'],
        text: () => text,
        events: () =>
          text
            .split('\n\n')
            .slice(0, -1) // what follows the last blank line is a message still on its way
            .map((b) => ({ event: /^event: (.+)$/m.exec(b)?.[1] ?? '', data: /^data: (.+)$/m.exec(b)?.[1] ?? '' }))
            .filter((e) => e.event),
        end: () => req.destroy(),
        ended: () => ended,
      });
    });
    req.on('error', reject);
  });
}
const has = (s: Open, event: string, data?: unknown) => s.events().some((e) => e.event === event && (data === undefined || e.data === JSON.stringify(data)));

test('no token or a wrong one: refused like every phone call', async () => {
  const none = await open(null);
  assert.equal(none.status, 401);
  const wrong = await open('x'.repeat(43));
  assert.equal(wrong.status, 401);
  await until('refused requests end', () => none.ended() && wrong.ended(), 2000);
  assert.equal(streamCount(), 0);
});

test("the stream says when the list or a readable task's chat changes, never another person's WhatsApp chat; heartbeats; close cleans up", async () => {
  const task = createTask({ prompt: 'p', cwd: work, model: 'sonnet', owner: 'ann' });
  const chat = createTask({ prompt: 'chat', cwd: work, model: 'sonnet', owner: 'ann', channel: 'whatsapp' });
  const ann = await open(mobileTokenFor('ann'));
  const bob = await open(mobileTokenFor('bob'));
  assert.equal(ann.status, 200);
  assert.match(ann.type ?? '', /^text\/event-stream/);
  await until('both streams say hello', () => has(ann, 'hello') && has(bob, 'hello'), 3000);
  assert.match(ann.text(), /^retry: \d+$/m);
  await until('a heartbeat comes', () => bob.text().includes(': hb'), 3000);

  // A teammate's task: the list changed and its chat changed (a teammate may read it, like on the web).
  updateTask(task.id, { title: 'new title' });
  addEvent(task.id, { kind: 'assistant', text: 'hi' } as never);
  await until('bob hears of the list and the chat', () => has(bob, 'tasks') && has(bob, 'task', { id: task.id }), 3000, { detail: () => bob.text() });

  // The WhatsApp chat is ann's alone: she hears of it, bob never.
  addEvent(chat.id, { kind: 'assistant', text: 'secret' } as never);
  await until('ann hears of her WhatsApp chat', () => has(ann, 'task', { id: chat.id }), 3000, { detail: () => ann.text() });
  // Bob's stream got its batch for the same change round (a later marker change reaches him), never the chat's id.
  addEvent(task.id, { kind: 'assistant', text: 'marker' } as never);
  const before = bob.events().filter((e) => e.event === 'task').length;
  await until('bob gets the marker', () => bob.events().filter((e) => e.event === 'task').length > before, 3000);
  assert.ok(!bob.text().includes(chat.id), "bob never hears of ann's WhatsApp chat");

  // A deleted task changes the list of everyone who could read it.
  const listBefore = bob.events().filter((e) => e.event === 'tasks').length;
  deleteTask(task.id);
  await until('a deleted task changes the list', () => bob.events().filter((e) => e.event === 'tasks').length > listBefore, 3000);

  // A task that leaves the list (an Inbox conversation no longer listed; its owner's alone) changes the list of its owner.
  const conv = createTask({ prompt: 'conv', cwd: work, model: 'sonnet', owner: 'ann', channel: 'inbox' });
  const count = () => ann.events().filter((e) => e.event === 'tasks').length;
  const hiddenBefore = count();
  updateTask(conv.id, { listed: true });
  await until('a listed conversation changes the list', () => count() > hiddenBefore, 3000);
  const shownBefore = count();
  updateTask(conv.id, { listed: false });
  await until('a task that left the list changes it', () => count() > shownBefore, 3000, { detail: () => ann.text() });
  // No server-wide counter in what goes out.
  assert.ok(!/"v"/.test(bob.text()), bob.text());

  assert.equal(streamCount(), 2);
  ann.end();
  bob.end();
  await until('closed streams are let go', () => streamCount() === 0, 3000);
});

test('the service about to restart: every stream hears it at once, with whether an update installs', async () => {
  const ann = await open(mobileTokenFor('ann'));
  const bob = await open(mobileTokenFor('bob'));
  await until('hello', () => has(ann, 'hello') && has(bob, 'hello'), 3000);
  broadcast({ type: 'server-restart', update: true });
  await until('both hear the update', () => has(ann, 'restart', { update: true }) && has(bob, 'restart', { update: true }), 3000, { detail: () => ann.text() });
  broadcast({ type: 'server-restart', update: false });
  await until('a plain restart says so', () => has(ann, 'restart', { update: false }), 3000);
  ann.end();
  bob.end();
  await until('let go', () => streamCount() === 0, 3000);
});

test('a revoked token ends its open stream at the next heartbeat', async () => {
  const s = await open(mobileTokenFor('bob'));
  await until('hello', () => has(s, 'hello'), 3000);
  fs.writeFileSync(path.join(data, 'mobile-tokens', 'bob'), `${'n'.repeat(43)}\n`, { mode: 0o600 });
  await until('the stream ends', () => s.ended(), 3000);
  await until('let go', () => streamCount() === 0, 3000);
});

test(`at most ${MAX_PER_PERSON} streams per person: a new one ends the oldest, which hears it was replaced`, async () => {
  const token = mobileTokenFor('ann');
  const list: Open[] = [];
  for (let i = 0; i < MAX_PER_PERSON; i++) list.push(await open(token));
  await until('all say hello', () => list.every((s) => has(s, 'hello')), 3000);
  const other = await open(mobileTokenFor('bob'));
  const extra = await open(token);
  await until('the oldest stream ends', () => list[0].ended(), 3000);
  assert.ok(has(list[0], 'replaced'), list[0].text());
  assert.equal(streamCount(), MAX_PER_PERSON + 1, "the other person's stream stays");
  assert.ok(!list[1].ended() && !other.ended());
  for (const s of [...list, other, extra]) s.end();
  await until('all let go', () => streamCount() === 0, 3000);
});

// The agent's text of the open chat (`?task=`), as the web shows it while the agent writes (runner.ts `delta`).
type Delta = { id: string; at: number; text: string };
const deltas = (s: Open, id?: string) =>
  s
    .events()
    .filter((e) => e.event === 'delta')
    .map((e) => JSON.parse(e.data) as Delta)
    .filter((d) => !id || d.id === id);
/** The text as the app puts it together (at 0 starts a new one). */
const joined = (s: Open, id: string) => deltas(s, id).reduce((t, d) => (d.at === 0 ? d.text : d.at === t.length ? t + d.text : t), '');
const say = (taskId: string, text: string) => broadcast({ type: 'delta', taskId, text });

test("the open chat's agent text streams to a stream that watches it and may read it, batched, with an end", async () => {
  const task = createTask({ prompt: 'p', cwd: work, model: 'sonnet', owner: 'ann' });
  const other = createTask({ prompt: 'other', cwd: work, model: 'sonnet', owner: 'ann' });
  const chat = createTask({ prompt: 'chat', cwd: work, model: 'sonnet', owner: 'ann', channel: 'whatsapp' });
  const ann = await open(mobileTokenFor('ann'), `?task=${task.id}`);
  const plain = await open(mobileTokenFor('ann'));
  const bobChat = await open(mobileTokenFor('bob'), `?task=${chat.id}`);
  await until('hello', () => [ann, plain, bobChat].every((s) => has(s, 'hello')), 3000);

  // Many small pieces in one go: one event with all of them (at most one write per DELTA_GAP_MS).
  const words = Array.from({ length: 30 }, (_, i) => `w${i} `);
  for (const w of words) say(task.id, w);
  say(other.id, 'not watched');
  say(chat.id, 'secret');
  await until('ann gets the text', () => joined(ann, task.id) === words.join(''), 3000, { detail: () => ann.text() });
  assert.equal(deltas(ann).length, 1, 'batched into one event');
  assert.deepEqual(deltas(ann)[0], { id: task.id, at: 0, text: words.join('') });
  // More: only the new part, at the end of what went out.
  say(task.id, 'more');
  await until('the rest', () => joined(ann, task.id) === `${words.join('')}more`, 3000);
  assert.equal(deltas(ann).at(-1)?.at, words.join('').length);

  // The text became a message: the part not sent yet and the end come at once; a new text starts at 0.
  say(task.id, ' tail');
  broadcast({ type: 'delta-clear', taskId: task.id });
  await until('the end', () => has(ann, 'delta-end', { id: task.id }), 3000);
  assert.equal(joined(ann, task.id), `${words.join('')}more tail`);
  say(task.id, 'second');
  await until('a new text', () => deltas(ann).at(-1)?.text === 'second', 3000);
  assert.equal(deltas(ann).at(-1)?.at, 0);

  // A stream opened while the agent writes gets what it wrote so far at once (a reconnect misses nothing).
  const late = await open(mobileTokenFor('bob'), `?task=${task.id}`);
  await until('the late stream gets the text so far', () => joined(late, task.id) === 'second', 3000, { detail: () => late.text() });

  // Never another task's text, nor a task the person may not read, nor to a stream that watches nothing.
  assert.ok(!ann.text().includes('not watched') && !ann.text().includes('secret'));
  assert.equal(deltas(plain).length, 0);
  assert.equal(deltas(bobChat).length, 0);
  assert.ok(!bobChat.text().includes('secret'));
  broadcast({ type: 'delta-clear', taskId: task.id });
  broadcast({ type: 'delta-clear', taskId: other.id });
  broadcast({ type: 'delta-clear', taskId: chat.id });
  await until('the late stream hears the end', () => has(late, 'delta-end'), 3000);
  assert.ok(!has(plain, 'delta-end') && !has(bobChat, 'delta-end'));
  for (const s of [ann, plain, bobChat, late]) s.end();
  await until('let go', () => streamCount() === 0, 3000);
});

test('a long text goes out in pieces of at most MAX_CHUNK; a task the person can no longer read stops it', async () => {
  const chat = createTask({ prompt: 'chat', cwd: work, model: 'sonnet', owner: 'ann', channel: 'whatsapp' });
  const ann = await open(mobileTokenFor('ann'), `?task=${chat.id}`);
  await until('hello', () => has(ann, 'hello'), 3000);
  // Emoji (surrogate pairs) across the piece boundaries: no piece ends inside one.
  const long = 'a' + '\u{1F600}'.repeat(MAX_CHUNK);
  say(chat.id, long);
  await until('the whole text', () => joined(ann, chat.id) === long, 5000, { detail: () => `${deltas(ann).length} pieces` });
  assert.ok(deltas(ann).length >= 2);
  for (const d of deltas(ann)) {
    assert.ok(d.text.length <= MAX_CHUNK);
    assert.ok(!/[\ud800-\udbff]$/.test(d.text), 'no piece ends in half a pair');
  }
  // The WhatsApp chat is now bob's: ann's stream gets nothing more of it.
  const before = deltas(ann).length;
  updateTask(chat.id, { owner: 'bob' });
  say(chat.id, 'for bob only');
  broadcast({ type: 'delta-clear', taskId: chat.id });
  say(chat.id, 'and more');
  await new Promise((r) => setTimeout(r, 300)); // allow: proving nothing more arrives (three write rounds)
  assert.equal(deltas(ann).length, before);
  assert.ok(!ann.text().includes('for bob only') && !ann.text().includes('and more') && !has(ann, 'delta-end'));
  assert.ok(!ann.ended());
  ann.end();
  await until('let go', () => streamCount() === 0, 3000);
});
