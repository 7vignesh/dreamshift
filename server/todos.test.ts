// The to-do list: due dates, reminder steps and groups (web/todos.ts rules, server/todos.ts store and timer), and the
// same fields on a done card's to-dos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'UTC'; // the server runs in UTC; the person below is in Los Angeles
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-todos-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const rules = await import('../web/todos.ts');
const todos = await import('./todos.ts');
const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { dueZone } = await import('./cronzone.ts');
const { saveSettings } = await import('./settings.ts');

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

test('due dates: a day is due at 09:00, a time at that time; bad dates are refused', () => {
  assert.equal(rules.dueAt('2026-12-24'), local(2026, 12, 24, 9));
  assert.equal(rules.dueAt('2026-12-24T15:30'), local(2026, 12, 24, 15, 30));
  assert.equal(rules.cleanDue('2026-02-30'), null);
  assert.equal(rules.cleanDue('2026-12-24T25:00'), null);
  assert.equal(rules.cleanDue('24.12.2026'), null);
  assert.equal(rules.cleanDue(' 2026-12-24 '), '2026-12-24');
});

test('reminder steps: cleaned, the due one always fires, past ones are marked when set', () => {
  assert.deepEqual(rules.cleanRemind([60, '1440', 60, -5, 'x', 99999]), [1440, 60]);
  const fires = rules.fireTimes('2026-12-24T15:00', [60, 1440]);
  assert.deepEqual(fires.map((f) => f.before), [1440, 60, 0]);
  // Set at 14:30 on the day: the 1-day and 1-hour ones are past, the due one is ahead.
  assert.deepEqual(rules.pastFires('2026-12-24T15:00', [60, 1440], local(2026, 12, 24, 14, 30)), ['1440@2026-12-24T15:00', '60@2026-12-24T15:00']);
});

test('dueFires: sends what is due once; only the latest of several; a very late step is skipped, the due one not', () => {
  const due = '2026-12-24T15:00';
  let r = rules.dueFires(due, [60], [], local(2026, 12, 24, 14, 1));
  assert.deepEqual(r.send.map((f) => f.before), [60]);
  r = rules.dueFires(due, [60], ['60@' + due], local(2026, 12, 24, 15, 0));
  assert.deepEqual(r.send.map((f) => f.before), [0]);
  r = rules.dueFires(due, [60], [], local(2026, 12, 24, 15, 5));
  assert.deepEqual([r.send.map((f) => f.before), r.skip.map((f) => f.before)], [[0], [60]]);
  r = rules.dueFires(due, [60], [], local(2026, 12, 26, 15, 0));
  assert.deepEqual([r.send.map((f) => f.before), r.skip.map((f) => f.before)], [[0], [60]]);
});

test('labels and buckets', () => {
  const now = local(2026, 12, 1, 12);
  assert.deepEqual(rules.dueLabel('2026-12-01', now), { text: 'Today', tone: 'today' });
  assert.deepEqual(rules.dueLabel('2026-12-01T10:00', now), { text: 'Today 10:00', tone: 'overdue' });
  assert.deepEqual(rules.dueLabel('2026-12-02T08:00', now), { text: 'Tomorrow 08:00', tone: 'soon' });
  assert.deepEqual(rules.dueLabel('2026-11-28', now), { text: '3 days overdue', tone: 'overdue' });
  assert.equal(rules.dueLabel('2027-01-05', now).text, '5 Jan 2027');
  assert.equal(rules.bucketOf(null, now), 'No date');
  // By priority (the list's other grouping): urgent first, none last; a saved value or the default.
  assert.equal(rules.prioBucketOf(1), 'Urgent');
  assert.equal(rules.prioBucketOf(4), 'Low');
  assert.equal(rules.prioBucketOf(0), 'No priority');
  assert.equal(rules.prioBucketOf(undefined), 'No priority');
  assert.equal(rules.cleanGrouping('priority'), 'priority');
  assert.equal(rules.cleanGrouping(null), 'due');
  assert.equal(rules.bucketOf('2026-12-05', now), 'Next 7 days');
  assert.equal(rules.bucketOf('2026-12-20', now), 'Later');
  // By calendar day, like the label: a day is under one heading, whatever its time and the time now.
  assert.equal(rules.bucketOf('2026-12-07T23:00', now), 'Next 7 days');
  for (const due of ['2026-12-08T08:00', '2026-12-08T14:00']) assert.equal(rules.bucketOf(due, now), 'Later', due);
  const list = [{ due: null, at: 2 }, { due: '2026-12-05', at: 1 }, { due: '2026-11-30', at: 1 }, { due: null, at: 3 }];
  assert.deepEqual([...list].sort(rules.byDue).map((x) => x.due ?? x.at), ['2026-11-30', '2026-12-05', 3, 2]);
});

test('own to-dos and groups: add, find a group by name, edit, remove a group', () => {
  const g = todos.addGroup(null, '  Acme ');
  assert.equal(g.name, 'Acme');
  assert.equal(todos.addGroup(null, 'acme').id, g.id, 'same name: the same group');
  const p = todos.addGroup(null, 'Privat');
  assert.notEqual(p.color, g.color);
  assert.throws(() => todos.addTodo(null, { text: '' }), /needs a (text|title)/);
  assert.throws(() => todos.addTodo(null, { text: 'x', group: 'Nope' }), /No group/);
  assert.throws(() => todos.addTodo(null, { text: 'x', due: 'tomorrow' }), /due must be/);
  const t = todos.addTodo(null, { text: 'Physio-Rezept holen', group: 'privat', due: '2099-01-10', remind: [1440] });
  assert.equal(t.group, p.id);
  assert.deepEqual(t.fired, []);
  const u = todos.updateTodo(null, t.id, { due: null, done: true });
  assert.equal(u.due, undefined);
  assert.equal(u.done, true);
  assert.ok(u.doneAt);
  todos.removeGroup(null, p.id);
  assert.equal(todos.listTodos(null).todos.find((x) => x.id === t.id)?.group, undefined);
  todos.resetTodosCache();
  assert.equal(todos.listTodos(null).groups.length, 1, 'saved to the file');
  assert.deepEqual([rules.cleanTodoFilter(p.id, todos.listTodos(null).groups), rules.cleanTodoFilter(g.id, todos.listTodos(null).groups)], ['all', g.id], 'a removed group shows All (#4844)');
});

test('the timer: a reminder that is due goes out once, with the group in the text', () => {
  const g = todos.addGroup(null, 'Examplecorp');
  const due = new Date(Date.now() + 30 * 60_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dueText = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}T${pad(due.getHours())}:${pad(due.getMinutes())}`;
  const t = todos.addTodo(null, { text: 'Cloudflare-Kosten prüfen', group: g.id, due: dueText, remind: [60] });
  assert.equal(t.fired?.length, 1, 'the 1-hour step was already past when it was set');
  const sent: string[] = [];
  todos.checkTodoReminders((n) => sent.push(`${n.title}|${n.body}`));
  assert.equal(sent.length, 0);
  const later = rules.dueAt(dueText) + 1000;
  todos.checkTodoReminders((n) => sent.push(`${n.title}|${n.body}`), later);
  todos.checkTodoReminders((n) => sent.push(`${n.title}|${n.body}`), later + 60_000);
  assert.deepEqual(sent, ['To-do due now|Cloudflare-Kosten prüfen · Examplecorp']);
});

test("due dates are the person's wall clock: in their zone on a server in UTC, across daylight saving time too", () => {
  const LA = dueZone('America/Los_Angeles');
  const iso = (t: number) => new Date(t).toISOString();
  // 15:00 in Los Angeles is 23:00 UTC in winter (PST), not 15:00 UTC (07:00 there).
  assert.equal(iso(rules.dueAt('2026-12-14T15:00', LA)), '2026-12-14T23:00:00.000Z');
  // A day without a time: 09:00 there.
  assert.equal(iso(rules.dueAt('2026-12-15', LA)), '2026-12-15T17:00:00.000Z');
  // Spring forward on Sun 14 Mar 2027: 9:00 is 17:00 UTC on Saturday, 16:00 UTC on Sunday; 2:30 (skipped) is 3:30 PDT.
  assert.equal(iso(rules.dueAt('2027-03-13T09:00', LA)), '2027-03-13T17:00:00.000Z');
  assert.equal(iso(rules.dueAt('2027-03-14', LA)), '2027-03-14T16:00:00.000Z');
  assert.equal(iso(rules.dueAt('2027-03-14T02:30', LA)), '2027-03-14T10:30:00.000Z');
  // Fall back on Sun 7 Nov 2027: 9:00 is 16:00 UTC on Saturday, 17:00 UTC on Sunday.
  assert.equal(iso(rules.dueAt('2027-11-06', LA)), '2027-11-06T16:00:00.000Z');
  assert.equal(iso(rules.dueAt('2027-11-07', LA)), '2027-11-07T17:00:00.000Z');
  // No zone known: the server's, as before.
  assert.equal(dueZone(null), undefined);
  assert.equal(iso(rules.dueAt('2026-12-14T15:00', dueZone('Not/AZone'))), '2026-12-14T15:00:00.000Z');
  // The steps count back from the due time in that zone.
  assert.deepEqual(rules.pastFires('2026-12-14T15:00', [60], Date.parse('2026-12-14T15:30:00Z'), LA), []);
  assert.deepEqual(rules.dueFires('2026-12-14T15:00', [60], [], Date.parse('2026-12-14T22:00:30Z'), LA).send.map((f) => f.before), [60]);
});

test("the timer: a person in Los Angeles gets a 15:00 to-do at 15:00 there, not at the server's 15:00", () => {
  saveSettings({ timeZone: 'America/Los_Angeles' });
  try {
    const sent: string[] = [];
    const tick = (iso: string) => todos.checkTodoReminders((n) => sent.push(`${iso} ${n.title}|${n.body}`), Date.parse(iso));
    todos.addTodo(null, { text: 'Call the dentist', due: '2099-12-14T15:00' });
    todos.addTodo(null, { text: 'Renew the passport', due: '2099-12-15' });
    tick('2099-12-14T15:00:30Z');
    tick('2099-12-14T23:00:30Z');
    tick('2099-12-15T09:00:30Z');
    tick('2099-12-15T17:00:30Z');
    assert.deepEqual(sent, ['2099-12-14T23:00:30Z To-do due now|Call the dentist', '2099-12-15T17:00:30Z To-do due now|Renew the passport']);

    // Made now, due in two hours on their clock (already past on the server's): its due reminder stays armed.
    const soon = Date.now() + 2 * 3600_000;
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(soon).map((x) => [x.type, x.value]));
    const t = todos.addTodo(null, { text: 'Pick up the keys', due: `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` });
    assert.deepEqual(t.fired, []);
    sent.length = 0;
    todos.checkTodoReminders((n) => sent.push(n.body), soon + 60_000);
    assert.deepEqual(sent, ['Pick up the keys']);
  } finally {
    saveSettings({ timeZone: null });
  }
});

test('card to-dos: the todo action sets due, remind and group; the timer reminds; ticking still works', async () => {
  // Card to-dos are issues (issues.ts `syncCardTodos`, started with the service): the issue reminds.
  (await import('./issues.ts')).watchTasks();
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'm', title: 'Card' });
  store.addEvent(task.id, { kind: 'done', summary: 'Done', links: [], todos: [{ text: 'Rechnung zahlen' }] } as never);
  const g = todos.listTodos(null).groups[0];
  const due = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10); // ahead of the real clock, which the service's own timer follows
  let r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${task.id}/todo`, { index: 0, due, remind: [1440], group: g.name });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const open = store.getTask(task.id)!.openTodos!;
  assert.deepEqual(open, [{ i: 0, text: 'Rechnung zahlen', due, remind: [1440], group: g.id }]);
  const sent: string[] = [];
  todos.checkTodoReminders((n) => sent.push(n.title), rules.dueAt(due) - 1440 * 60_000 + 1000);
  assert.deepEqual(sent, ['To-do due in 1 day']);
  r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${task.id}/todo`, { index: 0, due: 'soon' });
  assert.equal(r.status, 400);
  r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${task.id}/todo`, { index: 0, done: true });
  assert.equal(r.status, 200);
  assert.equal(store.getTask(task.id)!.openTodos, undefined);
  assert.equal(store.getTask(task.id)!.doneTodos?.[0].text, 'Rechnung zahlen');
});

test('the API: list, add, edit, delete', async () => {
  let r = await callApi(LOCAL_CTX, 'POST', '/api/todos', { text: 'Testament aufsetzen', due: '2026-12-06' });
  assert.equal(r.status, 200);
  const id = (r.body as { id: string }).id;
  r = await callApi(LOCAL_CTX, 'POST', `/api/todos/${id}`, { notes: 'Notar?' });
  assert.equal((r.body as { notes: string }).notes, 'Notar?');
  r = await callApi(LOCAL_CTX, 'GET', '/api/todos');
  assert.ok((r.body as { todos: { id: string }[] }).todos.some((t) => t.id === id));
  r = await callApi(LOCAL_CTX, 'DELETE', `/api/todos/${id}`);
  assert.equal(r.status, 200);
  r = await callApi(LOCAL_CTX, 'POST', `/api/todos/${id}`, { done: true });
  assert.equal(r.status, 400);
});

test('a to-do handed to an agent: marked with its task, the prompt says how to tick it', async () => {
  const t = todos.addTodo(null, { text: 'Renew the domain', notes: 'at the registrar' });
  const marked = todos.updateTodo(null, t.id, { agentTask: 'abcd1234' });
  assert.equal(marked.agentTask, 'abcd1234');
  assert.equal(todos.updateTodo(null, t.id, { agentTask: 'not an id' }).agentTask, undefined);
  const { todoTaskPrompt } = await import('./prompts.ts');
  const p = todoTaskPrompt('Alice', { text: 'Renew the domain', notes: 'at the registrar' }, { path: `/api/todos/${t.id}`, body: '{"done": true}' }, { id: 'feed0001', title: 'Domains' }, 'use the company card');
  assert.match(p, /To-do: Renew the domain/);
  assert.match(p, /Notes: at the registrar/);
  assert.match(p, /Alice adds: use the company card/);
  assert.match(p, /GET \/api\/tasks\/feed0001\/events/);
  assert.match(p, new RegExp(`POST /api/todos/${t.id} with \\{"done": true\\}`));
  const { openTodosOf } = await import('./now.ts');
  const ev = { id: 'e1', at: 1, kind: 'done', summary: '', links: [], todos: [{ text: 'x', agentTask: 'abcd1234' }, { text: 'y', done: true }] } as unknown as import('./store.ts').ChatEvent;
  assert.deepEqual(openTodosOf([ev]), [{ i: 0, text: 'x', agentTask: 'abcd1234' }]);
});

test('reminder titles have German for every step, also steps the editors do not offer', async () => {
  const { serverTextIn } = await import('../web/i18n/server.ts');
  const de = (before: number) => serverTextIn('de', todos.noteText('Pay rent', { key: 'k', at: 0, before }).title);
  assert.equal(de(0), 'To-do jetzt fällig');
  assert.equal(de(15), 'To-do in 15 Min. fällig');
  assert.equal(de(60), 'To-do in 1 Stunde fällig');
  assert.equal(de(180), 'To-do in 3 Stunden fällig');
  assert.equal(de(1440), 'To-do in 1 Tag fällig');
  assert.equal(de(2880), 'To-do in 2 Tagen fällig');
  assert.equal(de(10080), 'To-do in 1 Woche fällig');
  assert.equal(de(90), 'To-do in 90 Min. fällig');
  assert.equal(de(300), 'To-do in 5 Stunden fällig');
  assert.equal(de(4320), 'To-do in 3 Tagen fällig');
  assert.equal(de(20160), 'To-do in 2 Wochen fällig');
  for (const s of rules.REMIND_STEPS) assert.ok(!/due/.test(de(s.min)), `${s.label}: ${de(s.min)}`);
  assert.equal(serverTextIn('en', todos.noteText('Pay rent', { key: 'k', at: 0, before: 2880 }).title), 'To-do due in 2 days');
});

test('cardTodoFields keeps a long card to-do text whole at 500 characters', () => {
  const fields = todos.cardTodoFields(null, {}, { text: `${'x'.repeat(499)}\u{1F600}tail` });
  assert.equal(fields.text, 'x'.repeat(499));
});
