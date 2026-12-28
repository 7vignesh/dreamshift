// Side chats (web/sidechats.ts): a task holds more chats as tabs. The agent opens one with open_side_chat, the person
// with N; archive puts them away with their main task and unarchive or undo brings them back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-sidechats-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { dreamshiftTools, callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { fireReminders } = await import('./runner.ts');

const newTask = () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { status: 'input', pending: 'done' });
  return t;
};
const sides = (id: string) => store.listTasks().filter((t) => t.sideOf === id);

test('the person opens an empty side chat: same folder, it waits for the first message and knows what it is', async () => {
  const main = newTask();
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, {});
  assert.equal(r.status, 200);
  const s = store.getTask((r.body as { newTaskId: string }).newTaskId)!;
  assert.equal(s.sideOf, main.id);
  assert.equal(s.cwd, main.cwd);
  assert.equal(s.title, 'Side chat 1');
  assert.equal(s.status, 'input');
  assert.equal(s.pending, null);
  assert.match(s.notes?.[0] ?? '', new RegExp(`side chat of the chat .*${main.id}`));
});

test("a side chat's agent gets the main chat's conversation as context; the side chat starts empty", async () => {
  const main = newTask();
  store.addEvent(main.id, { kind: 'user', text: 'Build the login page with passkeys' } as never);
  store.addEvent(main.id, { kind: 'assistant', text: 'The login page is in web/Login.tsx now.' } as never);
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, {});
  const id = (r.body as { newTaskId: string }).newTaskId;
  const note = store.getTask(id)!.notes?.[0] ?? '';
  assert.match(note, /The main chat so far/);
  assert.match(note, /Build the login page with passkeys/);
  assert.match(note, /web\/Login\.tsx/);
  assert.match(note, /Do only this side chat's part/);
  assert.equal(store.getEvents(id).filter((e) => e.kind === 'user' || e.kind === 'assistant').length, 0);
});

test('a side chat of a chat on Automatic is on Automatic too, in the same mode', async () => {
  const main = newTask();
  store.updateTask(main.id, { route: { pick: 'sonnet', mode: 'quality' } });
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, {});
  // The mode, and a pick of its own.
  assert.deepEqual(store.getTask((r.body as { newTaskId: string }).newTaskId)!.route, { pick: 'pending', mode: 'quality' });
});

test('a side chat of a side chat belongs to the main task', async () => {
  const main = newTask();
  const a = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, { title: 'A' });
  const b = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${(a.body as { newTaskId: string }).newTaskId}/side`, { title: 'B' });
  assert.equal(store.getTask((b.body as { newTaskId: string }).newTaskId)!.sideOf, main.id);
});

test('the agent tool opens a titled side chat in its own task', async () => {
  const main = newTask();
  const tool = dreamshiftTools(main.id, () => ({ ask: null, done: null }) as never).find((t) => t.name === 'open_side_chat')!;
  const r = await tool.handler({ title: 'Phase 5: Test calls' });
  assert.notEqual(r.isError, true);
  assert.deepEqual(sides(main.id).map((t) => t.title), ['Phase 5: Test calls']);
});

test('archive puts the open side chats away with the main task; unarchive brings back only those', async () => {
  const main = newTask();
  const kept = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, { title: 'kept' });
  const keptId = (kept.body as { newTaskId: string }).newTaskId;
  const until = Date.now() + 3_600_000;
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${keptId}/remind`, { until, title: 'kept' })).status, 200);
  const early = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, { title: 'closed before' });
  const earlyId = (early.body as { newTaskId: string }).newTaskId;
  store.updateTask(earlyId, { status: 'archived' });
  store.updateTask(earlyId, { archivedAt: Date.now() - 60_000 });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/archive`, {});
  assert.ok(sides(main.id).every((t) => t.status === 'archived'));
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/unarchive`, {});
  assert.deepEqual(sides(main.id).filter((t) => t.status !== 'archived').map((t) => t.title), ['kept']);
  assert.equal(store.getTask(keptId)?.remindAt, until);
});

test('undo of an archive (restore) brings the side chats back too', async () => {
  const main = newTask();
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, { title: 's' });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/archive`, {});
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/restore`, { status: 'input', pending: 'done' });
  assert.equal(sides(main.id)[0].status, 'input');
});

test('undo restores a side chat reminder and delivers its follow-up once', async (t) => {
  const main = newTask();
  const opened = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, {});
  const id = (opened.body as { newTaskId: string }).newTaskId;
  const until = Date.now() + 3_600_000;
  const followUp = { reply: 'Check the deployment', askId: 'ask-42', by: 'bob' };
  store.updateTask(id, { remindAt: until, remindThen: followUp });

  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/archive`, {})).status, 200);
  assert.equal(store.getTask(id)?.remindAt, null);
  assert.equal(store.getTask(id)?.remindThen, undefined);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/restore`, { status: 'input', pending: 'done' })).status, 200);
  assert.equal(store.getTask(id)?.remindAt, until);
  assert.deepEqual(store.getTask(id)?.remindThen, followUp);

  const deliver = t.mock.fn<typeof import('./runner.ts').send>(async () => undefined);
  fireReminders(until, deliver);
  fireReminders(until, deliver);
  assert.deepEqual(deliver.mock.calls.filter((c) => c.arguments[0] === id).map((c) => c.arguments[1]), [
    '[The reminder bob set on this chat is due.]\nCheck the deployment',
  ]);
});

test('undo leaves a side chat follow-up canceled if it came due in Archive', async (t) => {
  const main = newTask();
  const opened = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, {});
  const id = (opened.body as { newTaskId: string }).newTaskId;
  const until = Date.now() + 3_600_000;
  store.updateTask(id, { remindAt: until, remindThen: { reply: 'Check the deployment' } });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/archive`, {});

  t.mock.method(Date, 'now', () => until + 1);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/restore`, { status: 'input' })).status, 200);
  assert.equal(store.getTask(id)?.status, 'input');
  assert.equal(store.getTask(id)?.remindAt, null);
  assert.equal(store.getTask(id)?.remindThen, undefined);
});

test('a reply that reopens an archived main task brings its side chats back, not the one closed before', async () => {
  const main = newTask();
  const kept = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, { title: 'kept' });
  const keptId = (kept.body as { newTaskId: string }).newTaskId;
  store.updateTask(keptId, { remindAt: Date.now() + 3_600_000, remindThen: { reply: 'Check the deployment' } });
  const early = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, { title: 'closed before' });
  const earlyId = (early.body as { newTaskId: string }).newTaskId;
  store.updateTask(earlyId, { status: 'archived' });
  store.updateTask(earlyId, { archivedAt: Date.now() - 60_000 });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/archive`, {});
  assert.ok(sides(main.id).every((t) => t.status === 'archived'));
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/reply`, { text: 'one more thing' });
  assert.equal(r.status, 200);
  assert.notEqual(store.getTask(main.id)!.status, 'archived');
  assert.deepEqual(sides(main.id).filter((t) => t.status !== 'archived').map((t) => t.title), ['kept']);
  assert.equal(store.getTask(keptId)?.remindAt, null);
  // Archiving the main task again takes the returned side chat along once more.
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/archive`, {});
  assert.ok(sides(main.id).every((t) => t.status === 'archived'));
});

test("an empty side chat takes its first message's start as its title, like a new task", async () => {
  const main = newTask();
  const opened = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, {});
  const id = (opened.body as { newTaskId: string }).newTaskId;
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${id}/reply`, { text: 'Fix login redirect\nDetails' });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${id}/reply`, { text: 'Second message' });
  const t = store.getTask(id)!;
  assert.deepEqual([t.prompt, t.title], ['Fix login redirect\nDetails', 'Fix login redirect']);
});

test('a side chat title cut at 90 never keeps half an emoji', async () => {
  const main = newTask();
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${main.id}/side`, { title: `${'a'.repeat(89)}😀 and more` });
  const title = store.getTask((r.body as { newTaskId: string }).newTaskId)!.title;
  assert.equal(title, 'a'.repeat(89));
  assert.ok(title.isWellFormed());
});
