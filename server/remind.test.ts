// "Remind me" on cards: the quick picks and the agent's own "remind" steps and options set the task's reminder; when
// it is due the task comes back, or the agent goes on with the step's reply.
import { createECDH, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-remind-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { dreamshiftTools, callApi } = await import('./tools.ts');
const { fireReminders } = await import('./runner.ts');
const { resolveRemind, remindLabel } = await import('./routes/tasks.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { viewOf } = await import('../web/view.ts');
const { remindAtOf, cardPresets } = await import('../web/when.ts');

const H = 3600_000;
const newTask = () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { lastMode: 'wait', status: 'input', pending: 'done' });
  return t;
};
const tools = (taskId: string) => {
  const outcome = { ask: null, done: null };
  const all = dreamshiftTools(taskId, () => outcome as never);
  return (name: string) => all.find((t) => t.name === name)!;
};

test('remindAtOf: relative from the click, ISO, words; never the past', () => {
  const now = new Date(2026, 10, 20, 12, 8).getTime(); // Friday
  assert.equal(remindAtOf('+2h', now), now + 2 * H);
  assert.equal(remindAtOf('+30m', now), now + 30 * 60_000);
  const nine = (ms: number) => { const d = new Date(ms); d.setHours(9, 0, 0, 0); return d.getTime(); };
  assert.equal(remindAtOf('+3d', now), nine(now + 72 * H));
  assert.equal(remindAtOf('+1w', now), nine(now + 168 * H));
  assert.equal(remindAtOf('+1.5d', now), now + 36 * H);
  assert.equal(remindAtOf('2026-11-24T09:00:00+01:00', now), Date.parse('2026-11-24T09:00:00+01:00'));
  assert.equal(remindAtOf('2020-01-01T09:00:00Z', now), null);
  assert.equal(remindAtOf('tomorrow 9:00', now), new Date(2026, 10, 21, 9).getTime());
  assert.equal(remindAtOf('mon 9am', now), new Date(2026, 10, 23, 9).getTime());
  assert.equal(remindAtOf('soon', now), null);
  assert.equal(remindAtOf('+0h', now), null);
  const p = cardPresets(now);
  assert.deepEqual(p.map((x) => x.label), ['In 1 h', 'In 3 h', 'Tomorrow 9:00', 'Monday 9:00']);
  assert.equal(p[2].at, new Date(2026, 10, 21, 9).getTime());
  assert.equal(p[3].at, new Date(2026, 10, 23, 9).getTime());
});

test('report_done: a remind step needs a valid at; it is stored with the card', async () => {
  const t = newTask();
  const tool = tools(t.id);
  const bad = await tool('report_done').handler({ summary: 'Waiting on Telnyx', next_steps: [{ label: 'Remind me', description: 'x', kind: 'remind', at: 'whenever' }] });
  assert.equal(bad.isError, true);
  const ok = await tool('report_done').handler({ summary: 'Waiting on Telnyx', next_steps: [{ label: 'Check Monday', description: 'When the review window ends', kind: 'remind', at: '+2d', reply: 'Check the Telnyx ticket again' }] });
  assert.notEqual(ok.isError, true);
  const done = store.getEvents(t.id).find((e) => e.kind === 'done') as Extract<ReturnType<typeof store.getEvents>[number], { kind: 'done' }>;
  const { atMs, ...step } = done.nextSteps![0];
  assert.deepEqual(step, { label: 'Check Monday', description: 'When the review window ends', kind: 'remind', reply: 'Check the Telnyx ticket again', prompt: undefined, at: '+2d' });
  // The time the server read when the card went up: the phone apps' label ("Remind me Thu 9:00").
  assert.equal(new Date(atMs!).getHours(), 9);
  assert.ok(atMs! > Date.now());
});

test('picking a remind step hides the task, keeps the card open; when due the agent goes on with the reply', async () => {
  const t = newTask();
  await tools(t.id)('report_done').handler({ summary: 'Waiting', next_steps: [{ label: 'Check in 2 h', description: 'd', kind: 'remind', at: '+2h', reply: 'Check the ticket again' }] });
  const before = Date.now();
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/next`, { index: 0 });
  assert.equal(r.status, 200);
  const task = store.getTask(t.id)!;
  assert.ok(task.remindAt! >= before + 2 * H && task.remindAt! <= Date.now() + 2 * H);
  assert.deepEqual(task.remindThen, { reply: 'Check the ticket again' });
  const done = store.getEvents(t.id).find((e) => e.kind === 'done') as { chosen?: number };
  assert.equal(done.chosen, undefined); // the card stays open for when it comes back
  // Several at once never include a remind step.
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/next`, { indices: [0] })).status, 400);

  const sent: unknown[][] = [];
  fireReminders(task.remindAt! - 1, (async (...a: unknown[]) => void sent.push(a)) as never);
  assert.equal(sent.length, 0); // not yet
  fireReminders(task.remindAt!, (async (...a: unknown[]) => void sent.push(a)) as never);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], t.id);
  assert.match(String(sent[0][1]), /reminder .* is due\.\]\nCheck the ticket again$/);
  assert.deepEqual(sent[0].slice(2), ['continue', 'system', undefined]);
  assert.equal(store.getTask(t.id)!.remindAt, null);
  assert.equal(store.getTask(t.id)!.remindThen, null);
});

test('setting and clearing a reminder leaves a running task in Working', async () => {
  const t = newTask();
  store.updateTask(t.id, { status: 'working', busy: true, pending: null });
  const since = store.getTask(t.id)!.viewAt;
  const until = Date.now() + H;

  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { until })).status, 200);
  assert.equal(store.getTask(t.id)!.remindAt, until);
  assert.equal(viewOf(store.getTask(t.id)!), 'working');

  fireReminders(until);
  assert.equal(store.getTask(t.id)!.remindAt, null);
  assert.equal(viewOf(store.getTask(t.id)!), 'working');
  assert.equal(store.getTask(t.id)!.viewAt, since);
});

test('a quick pick (until) only brings the task back to Needs input', async () => {
  const t = newTask();
  const until = Date.now() + H;
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { until })).status, 200);
  assert.equal(store.getTask(t.id)!.remindAt, until);
  assert.equal(store.getTask(t.id)!.remindThen, null);
  const sent: unknown[] = [];
  fireReminders(until, (async (...a: unknown[]) => void sent.push(a)) as never);
  assert.equal(sent.length, 0);
  const back = store.getTask(t.id)!;
  assert.equal(back.remindAt, null);
  assert.equal(back.status, 'input');
  assert.equal(back.pending, 'done');
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { until: Date.now() - 1 })).status, 400);
});

test('ask_user: a remind option; its reply answers the card when due; unremind drops the follow-up', async () => {
  const t = newTask();
  const tool = tools(t.id);
  assert.equal((await tool('ask_user').handler({ question: 'Q', options: [{ label: 'Later', kind: 'remind' }] })).isError, true);
  await tool('ask_user').handler({ question: 'Telnyx replied?', options: [{ label: 'Yes' }, { label: 'Monday 9:00', kind: 'remind', at: 'mon 9:00', reply: 'Look at the ticket' }] });
  const ask = store.getEvents(t.id).find((e) => e.kind === 'ask')!;
  // Words only web/when.ts reads ("mon 9:00") come with the time read here, for the phone apps' label; other options get none.
  const opts = (ask as { options: { atMs?: number }[] }).options;
  assert.equal(opts[0].atMs, undefined);
  assert.equal(new Date(opts[1].atMs!).getDay(), 1);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { askId: ask.id, option: 0 })).status, 400); // not a remind option
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { askId: ask.id, option: 1 })).status, 200);
  const task = store.getTask(t.id)!;
  assert.equal(new Date(task.remindAt!).getDay(), 1);
  assert.deepEqual(task.remindThen, { reply: 'Look at the ticket', askId: ask.id });
  const sent: unknown[][] = [];
  fireReminders(task.remindAt!, (async (...a: unknown[]) => void sent.push(a)) as never);
  assert.equal(sent[0][4], ask.id);

  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { askId: ask.id, option: 1 });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/unremind`, {});
  assert.equal(store.getTask(t.id)!.remindThen, undefined);
});

test('resolveRemind: at text and until number', () => {
  const t = newTask();
  const now = Date.now();
  assert.deepEqual(resolveRemind(t, { at: '+1h', reply: 'go' }, now), { until: now + H, then: { reply: 'go' } });
  assert.deepEqual(resolveRemind(t, { until: now + 5 }, now), { until: now + 5, then: null });
  assert.deepEqual(resolveRemind(t, { until: String(now + 5) }, now), { until: now + 5, then: null });
  assert.ok('error' in resolveRemind(t, { step: 0 }, now));
});

test("an option in words keeps the time the app read in the person's zone; relative and ISO stay the server's (#949)", async () => {
  const t = newTask();
  await tools(t.id)('ask_user').handler({
    question: 'Q',
    options: [
      { label: 'Tomorrow', kind: 'remind', at: 'tomorrow 9:00', reply: 'Go on' },
      { label: 'Later', kind: 'remind', at: '+2h' },
      { label: 'ISO', kind: 'remind', at: '2099-01-01T09:00:00Z' },
    ],
  });
  const ask = store.getEvents(t.id).find((e) => e.kind === 'ask')!;
  const now = Date.now();
  // The browser in California read "tomorrow 9:00" as 9:00 there: that time is stored, not 9:00 in the server's zone.
  const inCalifornia = now + 17 * H;
  assert.deepEqual(resolveRemind(t, { askId: ask.id, option: 0, until: inCalifornia }, now), { until: inCalifornia, then: { reply: 'Go on', askId: ask.id } });
  // A click without a time (an older app, the API): the server's zone, as before.
  assert.equal((resolveRemind(t, { askId: ask.id, option: 0 }, now) as { until: number }).until, remindAtOf('tomorrow 9:00', now));
  // Relative and ISO times mean the same everywhere and count from the click: the app's value does not matter.
  assert.equal((resolveRemind(t, { askId: ask.id, option: 1, until: now + 5 * H }, now) as { until: number }).until, now + 2 * H);
  assert.equal((resolveRemind(t, { askId: ask.id, option: 2, until: now + 5 * H }, now) as { until: number }).until, Date.parse('2099-01-01T09:00:00Z'));
  // Still never the past.
  assert.ok('error' in resolveRemind(t, { askId: ask.id, option: 0, until: now - H }, now));

  // The whole route: the stored time is the app's, and the activity row names it in the app's zone.
  const at = Date.parse('2099-03-02T17:00:00Z'); // 09:00 in Los Angeles
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { askId: ask.id, option: 0, until: at, tz: 'America/Los_Angeles' })).status, 200);
  assert.equal(store.getTask(t.id)!.remindAt, at);
  const row = store.getEvents(t.id).find((e) => e.kind === 'activity' && e.act === 'remind') as { text: string };
  assert.match(row.text, /Mon,? 2 Mar 2099, 09:00/);
});

test("agent reminders use the person's zone for both card validation and saving", async (ctx) => {
  const { getSettings, saveSettings } = await import('./settings.ts');
  const originalZone = getSettings().timeZone;
  ctx.after(() => { saveSettings({ timeZone: originalZone }); });
  saveSettings({ timeZone: 'America/Los_Angeles' });
  ctx.mock.method(Date, 'now', () => Date.parse('2026-12-11T21:30:00Z'));
  const expected = Date.parse('2026-12-12T04:00:00Z');
  const task = newTask();
  const ask = await tools(task.id)('ask_user').handler({ question: 'When?', options: [
    { label: 'This evening', kind: 'remind', at: '8pm this evening' },
  ] });
  assert.notEqual(ask.isError, true);
  const ev = store.getEvents(task.id).find(e => e.kind === 'ask')!;
  const picked = await callApi(LOCAL_CTX, 'POST', '/api/tasks/' + task.id + '/remind', { askId: ev.id, option: 0 });
  assert.equal(picked.status, 200);
  assert.equal(store.getTask(task.id)!.remindAt, expected);
  const doneTask = newTask();
  const done = await tools(doneTask.id)('report_done').handler({ summary: 'Ready', next_steps: [
    { label: 'Review tonight', description: 'Review the result', kind: 'remind', at: 'today 20:00' },
  ] });
  assert.notEqual(done.isError, true);
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/tasks/' + doneTask.id + '/next', { index: 0 })).status, 200);
  assert.equal(store.getTask(doneTask.id)!.remindAt, expected);
  const row = store.getEvents(task.id).find(e => e.kind === 'activity' && e.act === 'remind') as { text: string };
  assert.match(row.text, /20:00/);
});

test('calendar card shorthand honors the clicked date and durations count from the click', async (ctx) => {
  const now = Date.parse('2027-03-27T22:30:00Z'); // 23:30 in Berlin on the eve of the clock change
  ctx.mock.method(Date, 'now', () => now);
  const t = newTask();
  const ask = await tools(t.id)('ask_user').handler({ question: 'When?', options: [
    { label: 'Next day', kind: 'remind', at: '+1d' },
    { label: 'After 24 hours', kind: 'remind', at: '+24h' },
  ] });
  assert.notEqual(ask.isError, true);
  const askId = store.getEvents(t.id).find(e => e.kind === 'ask')!.id;
  const berlinNine = Date.parse('2027-03-28T07:00:00Z');
  const californiaNine = Date.parse('2027-03-28T16:00:00Z');
  assert.equal((resolveRemind(t, { askId, option: 0, tz: 'Europe/Berlin' }, now) as { until: number }).until, berlinNine);
  assert.equal((resolveRemind(t, { askId, option: 1, until: californiaNine }, now) as { until: number }).until, now + 24 * H);
  const picked = await callApi(LOCAL_CTX, 'POST', '/api/tasks/' + t.id + '/remind', {
    askId, option: 0, until: californiaNine, tz: 'America/Los_Angeles',
  });
  assert.equal(picked.status, 200);
  assert.equal(store.getTask(t.id)!.remindAt, californiaNine);
});

test('a reminder in words picked on the iPhone is set: its until 0 counts as a click without a time', async () => {
  // ios/Dreamshift/TaskDetailView.swift remindFrom sends `until: RemindTime.of(at) ?? 0`, and RemindTime.of reads only
  // relative and ISO times, so a step or option in words comes with `until: 0`.
  const t = newTask();
  await tools(t.id)('report_done').handler({ summary: 'Waiting', next_steps: [{ label: 'Check tomorrow', description: 'd', kind: 'remind', at: 'tomorrow 9:00', reply: 'Check the ticket again' }] });
  const now = Date.now();
  assert.deepEqual(resolveRemind(t, { step: 0, until: 0 }, now), { until: remindAtOf('tomorrow 9:00', now), then: { reply: 'Check the ticket again' } });
  const before = Date.now();
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { step: 0, until: 0 })).status, 200);
  assert.equal(store.getTask(t.id)!.remindAt, remindAtOf('tomorrow 9:00', before));

  const o = newTask();
  await tools(o.id)('ask_user').handler({ question: 'Telnyx replied?', options: [{ label: 'Yes' }, { label: 'Monday 9:00', kind: 'remind', at: 'mon 9:00', reply: 'Look at the ticket' }] });
  const ask = store.getEvents(o.id).find((e) => e.kind === 'ask')!;
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${o.id}/remind`, { askId: ask.id, option: 1, until: 0 })).status, 200);
  assert.equal(new Date(store.getTask(o.id)!.remindAt!).getDay(), 1);
  assert.deepEqual(store.getTask(o.id)!.remindThen, { reply: 'Look at the ticket', askId: ask.id });

  // A plain `until: 0`, with no step or option to read, is still no time.
  assert.ok('error' in resolveRemind(t, { until: 0 }, now));
});

test("remindLabel: the app's time zone, else the server's", () => {
  const at = Date.parse('2099-03-02T17:00:00Z');
  assert.match(remindLabel(at, 'America/Los_Angeles'), /Mon,? 2 Mar 2099, 09:00/);
  assert.match(remindLabel(at, 'Europe/Berlin'), /Mon,? 2 Mar 2099, 18:00/);
  assert.equal(remindLabel(at, 'Not/AZone'), remindLabel(at));
  assert.equal(remindLabel(at, 42), remindLabel(at));
});

test('every quick pick of a done card hides the task in Reminders until then (Alice, 21.11.)', async () => {
  const { viewOf } = await import('./push.ts');
  for (const p of cardPresets()) {
    const t = newTask();
    await tools(t.id)('report_done').handler({ summary: 'Both done.' });
    assert.equal(viewOf(store.getTask(t.id)!), 'input');
    assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { until: p.at })).status, 200, p.label);
    const task = store.getTask(t.id)!;
    assert.equal(task.remindAt, p.at, p.label);
    assert.equal(viewOf(task), 'reminders', p.label);
    assert.ok(store.getEvents(t.id).some((e) => e.kind === 'activity' && e.act === 'remind'), p.label);
  }
});

test('a reminder renames the task to why it waits: the step or option title, or one from the model (Alice, 02.12.)', async () => {
  const t = newTask();
  await tools(t.id)('report_done').handler({
    summary: 'Waiting',
    next_steps: [{ label: 'Check Monday', description: 'd', kind: 'remind', at: '+2d', reply: 'Check the ticket', title: '  Check Telnyx ticket on DE number ' }],
  });
  const done = store.getEvents(t.id).find((e) => e.kind === 'done') as { nextSteps?: { title?: string }[] };
  assert.equal(done.nextSteps?.[0].title, 'Check Telnyx ticket on DE number');
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/next`, { index: 0 })).status, 200);
  assert.equal(store.getTask(t.id)!.title, 'Check Telnyx ticket on DE number');
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'activity' && e.act === 'rename' && /Renamed for Later/.test(e.text)));

  const u = newTask();
  await tools(u.id)('ask_user').handler({ question: 'Q', options: [{ label: 'Yes' }, { label: 'Mon', kind: 'remind', at: 'mon 9:00', title: 'Wait for Stripe answer' }] });
  const ask = store.getEvents(u.id).find((e) => e.kind === 'ask')!;
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${u.id}/remind`, { askId: ask.id, option: 1 })).status, 200);
  assert.equal(store.getTask(u.id)!.title, 'Wait for Stripe answer');

  // task_action remind with a title; a quick pick without one keeps the title when no model answers (none in tests).
  const v = newTask();
  const now = Date.now();
  assert.deepEqual(resolveRemind(v, { at: '+1h', title: 'Ask Bob about pricing' }, now), { until: now + H, then: null, title: 'Ask Bob about pricing' });
  const w = newTask();
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${w.id}/remind`, { until: Date.now() + H })).status, 200);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(store.getTask(w.id)!.title, w.title);
});

test('a workflow task keeps only its runs: a reminder with follow-up work becomes a task of its own (04.12.)', async () => {
  const w = newTask();
  store.updateTask(w.id, { title: 'Slack watch', workflow: { jobs: [{ id: 'j1', cron: '7 * * * *', prompt: 'watch', nextRunAt: Date.now() + H }] } });
  const until = Date.now() + 2 * H;
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${w.id}/remind`, { until, reply: 'Check the porting and cancel the contract' });
  assert.equal(r.status, 200);
  const id = (r.body as { newTaskId?: string }).newTaskId!;
  assert.ok(id, 'split off');
  // The workflow task is not hidden and keeps its runs.
  const after = store.getTask(w.id)!;
  assert.equal(after.remindAt ?? null, null);
  assert.equal(after.workflow?.jobs.length, 1);
  // The new task waits in Later, same folder, and starts with the follow-up when due.
  const next = store.getTask(id)!;
  assert.equal(next.remindAt, until);
  assert.equal(next.cwd, w.cwd);
  assert.equal(next.parentTaskId, w.id);
  assert.match(next.remindThen!.reply, /Check the porting/);
  assert.match(next.remindThen!.reply, /Slack watch/);
  const sent: [string, string][] = [];
  fireReminders(until + 1, (async (taskId: string, text: string) => void sent.push([taskId, text])) as never);
  assert.ok(sent.some(([t, text]) => t === id && /Check the porting/.test(text)));
  assert.ok(!sent.some(([t]) => t === w.id));
  // A plain quick pick (no follow-up) still only hides the workflow task.
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${w.id}/remind`, { until })).status, 200);
  assert.equal(store.getTask(w.id)!.remindAt, until);
});

test('task_action remind on a workflow task needs text; schedule refuses a one-date cron', async () => {
  const w = newTask();
  store.updateTask(w.id, { workflow: { jobs: [{ id: 'j1', cron: '7 * * * *', prompt: 'watch', nextRunAt: Date.now() + H }] } });
  const tool = tools(w.id);
  const bare = await tool('task_action').handler({ action: 'remind', until: Date.now() + H });
  assert.equal(bare.isError, true);
  const ok = await tool('task_action').handler({ action: 'remind', until: Date.now() + H, text: 'Check the deploy window' });
  assert.notEqual(ok.isError, true);
  assert.match(JSON.stringify(ok), /chat of its own/);
  const once = await tool('schedule').handler({ cron: '0 10 4 12 *', prompt: 'switch day' });
  assert.equal(once.isError, true);
  const monthly = await tool('schedule').handler({ cron: '0 10 3 * *', prompt: 'monthly check' });
  assert.notEqual(monthly.isError, true);
});

test('a remind step clicked again makes no second reminder; on a workflow task no second split task', async () => {
  const t = newTask();
  store.updateTask(t.id, { title: 'Runs', workflow: { jobs: [{ id: 'j1', cron: '7 * * * *', prompt: 'run', nextRunAt: Date.now() + H }] } });
  const report = () => tools(t.id)('report_done').handler({ summary: 'Waiting', next_steps: [{ label: 'Check in 2 d', description: 'd', kind: 'remind', at: '+2d', reply: 'Check the answer' }] });
  await report(); // refused once because of the running job; the same call again goes through
  assert.notEqual((await report()).isError, true);
  const asked = () => store.listTasks().filter((x) => x.parentTaskId === t.id);
  const first = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { step: 0 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(asked().length, 1);
  const again = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { step: 0 });
  assert.equal(again.status, 200);
  assert.equal(asked().length, 1); // the card remembers it
  const done = store.getEvents(t.id).find((e) => e.kind === 'done') as { reminded?: number[] };
  assert.deepEqual(done.reminded, [0]);
});

test("report_done keeps the agent's own follow-up reminder; one without a reply still ends (#101)", () => {
  const until = Date.now() + H;
  const own = newTask();
  store.updateTask(own.id, { status: 'working', busy: true, pending: null, remindAt: until, remindThen: { reply: 'Try again' } });
  store.updateTask(own.id, { status: 'input', busy: false, pending: 'done' });
  assert.equal(store.getTask(own.id)!.remindAt, until);
  assert.deepEqual(store.getTask(own.id)!.remindThen, { reply: 'Try again' });

  const plain = newTask();
  store.updateTask(plain.id, { status: 'working', busy: true, pending: null, remindAt: until, remindThen: null });
  store.updateTask(plain.id, { status: 'input', busy: false, pending: 'done' });
  assert.equal(store.getTask(plain.id)!.remindAt, null);
});

test("an error after the same turn's done report still ends the agent's own reminder", () => {
  const until = Date.now() + H;
  const t = newTask();
  store.updateTask(t.id, { status: 'working', busy: true, pending: null, remindAt: until, remindThen: { reply: 'Try again' } });
  store.updateTask(t.id, { pending: 'done' });
  assert.equal(store.getTask(t.id)!.remindAt, until);
  store.updateTask(t.id, { status: 'input', busy: false, pending: 'error' });
  assert.equal(store.getTask(t.id)!.remindAt, null);
});

test('rewinding past a reminder stops the agent from acting on the removed part of the chat', async () => {
  const { addProvider } = await import('./providers.ts');
  const provider = addProvider({ kind: 'antigravity' });
  const t = store.createTask({ prompt: 'Check the build', cwd: dir, model: '', provider: provider.id });
  const message = (text: string) => store.addEvent(t.id, { kind: 'user', text, by: 'person', mode: 'continue' });
  const before = message('Check the build');
  await tools(t.id)('ask_user').handler({
    question: 'The build is still running. Check again?',
    options: [{ label: 'In an hour', kind: 'remind', at: '+1h', reply: 'Check the build again' }, { label: 'No' }],
  });
  const ask = store.getEvents(t.id).find((e) => e.kind === 'ask')!;
  const post = (action: string, body: Record<string, unknown>) => callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/${action}`, body);
  assert.equal((await post('remind', { askId: ask.id, option: 0 })).status, 200);
  const due = store.getTask(t.id)!.remindAt!;
  const rewind = (eventId: string) => post('rewind', { eventId, code: false, conversation: true });
  assert.equal((await rewind(message('Which branch?').id)).status, 200);
  assert.equal(store.getTask(t.id)!.remindThen?.askId, ask.id, 'the reminder before the rewind point stays');
  assert.equal(store.getTask(t.id)!.remindAt, due);

  assert.equal((await rewind(before.id)).status, 200);
  assert.ok(!store.getEvents(t.id).some((e) => e.id === ask.id));
  assert.equal(store.getTask(t.id)!.remindAt, null);
  assert.equal(store.getTask(t.id)!.remindThen, null);
  const sent: string[] = [];
  fireReminders(due, async (id, text) => { if (id === t.id) sent.push(text); });
  assert.deepEqual(sent, []);
});

test('rewinding an older reminder leaves a newer follow-up and a plain snooze alone', async () => {
  const t = newTask();
  const remind = (reply?: string) => callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/remind`, { until: Date.now() + H, reply });
  await remind('Check the build');
  const older = store.getEvents(t.id).find((e) => e.kind === 'activity' && e.act === 'remind')!;
  await remind('Check the release');
  store.patchEvent(t.id, older.id, { hidden: 'rewound' });
  assert.equal(store.getTask(t.id)!.remindThen?.reply, 'Check the release');
  await remind();
  const snooze = store.getEvents(t.id).findLast((e) => e.kind === 'activity' && e.act === 'remind')!;
  const due = store.getTask(t.id)!.remindAt;
  store.patchEvent(t.id, snooze.id, { hidden: 'rewound' });
  assert.equal(store.getTask(t.id)!.remindAt, due);
});

test('a reminder that came due while Dreamshift was off still notifies', async (ctx) => {
  const { startPush } = await import('./push.ts');
  const { addWebSub } = await import('./webpush.ts');
  const pushed: string[] = [];
  ctx.mock.method(globalThis, 'fetch', async (url: string) => (pushed.push(url), new Response(null, { status: 201 })));
  const key = createECDH('prime256v1').generateKeys();
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
  addWebSub({ endpoint, keys: { p256dh: key.toString('base64url'), auth: randomBytes(16).toString('base64url') } }, null);
  store.updateTask(newTask().id, { remindAt: Date.now() - H });
  startPush();
  fireReminders();
  await until('due reminder push', () => pushed.length > 0, 5000);
  assert.deepEqual(pushed, [endpoint]);
});
