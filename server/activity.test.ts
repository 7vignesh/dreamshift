// Activity rows: what changes a task without a chat message leaves one quiet row there (activity.ts). Another task's
// agent is named with a link to its task, also in single-user mode. No Claude Code runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-activity-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });

const store = await import('./store.ts');
const { dreamshiftTools, closeQuestionTool, callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { serverTextIn } = await import('../web/i18n/server.ts');
const { register } = await import('./routes/tasks.ts');
const { Router } = await import('./routes/router.ts');
register(new Router());

const out = () => ({ ask: null, done: null });
const tools = (id: string) => Object.fromEntries([...dreamshiftTools(id, out), closeQuestionTool(id, 'Bob', out)].map((t) => [t.name, t.handler]));
const acts = (id: string) => store.getEvents(id).flatMap((e) => (e.kind === 'activity' ? [[e.act, e.text, e.ref?.id ?? null] as const] : []));
const task = (title: string) => {
  const t = store.createTask({ prompt: title, cwd: dir, model: 'opus', title });
  store.updateTask(t.id, { status: 'input', pending: 'reply' });
  return t;
};

test("another task's agent: rename, remind, unschedule, archive and unarchive name it with a link", async () => {
  const a = task('Landing page');
  const b = task('Cart bug');
  const ta = tools(a.id);
  store.updateTask(b.id, { workflow: { jobs: [{ id: 'j1', cron: '0 9 * * 1', prompt: 'x', nextRunAt: Date.now() + 1e6 }] } });
  for (const args of [
    { action: 'rename', title: 'Coupon bug' },
    { action: 'remind', until: Date.now() + 3600_000 },
    { action: 'unremind' },
    { action: 'unschedule' },
    { action: 'archive' },
    { action: 'unarchive' },
  ]) {
    const r = await ta.task_action({ taskId: b.id, ...args });
    assert.ok(!r.isError, `${args.action}: ${r.content[0].text}`);
  }
  const rows = acts(b.id);
  assert.deepEqual(rows.map((r) => r[0]), ['rename', 'remind', 'unremind', 'unschedule', 'archive', 'unarchive']);
  for (const r of rows) {
    assert.match(r[1], / by the agent of$/, `"${r[1]}" names the other agent`);
    assert.equal(r[2], a.id, 'with a link to its task');
  }
  assert.equal(rows[0][1], 'Renamed to “Coupon bug” by the agent of');
  assert.deepEqual(acts(a.id), [], 'nothing in the acting task');
});

test("the task's own agent: schedule and close_question leave a row without a link", async () => {
  const t = task('Digest');
  const own = tools(t.id);
  await own.schedule({ cron: '0 8 * * 1', prompt: 'Send the digest.' });
  store.addEvent(t.id, { kind: 'ask', question: 'Which image?', options: [], links: [], commands: [] });
  const r = await own.close_question({ questions: ['Which image'], reason: 'Bob picked one' });
  assert.ok(!r.isError, r.content[0].text);
  await own.unschedule({});
  const rows = acts(t.id);
  assert.deepEqual(rows.map((x) => x[0]), ['schedule', 'closed', 'unschedule']);
  assert.match(rows[0][1], /^Scheduled 0 8 \* \* 1 \(fresh sessions, no connectors\), next run /);
  assert.equal(rows[1][1], 'Closed “Which image?”: Bob picked one');
  assert.ok(rows.every((x) => x[2] === null));
});

test("a message from another task's agent gets a row right before it", async () => {
  const a = task('Sender');
  const b = task('Receiver');
  await tools(a.id).task_action({ taskId: b.id, action: 'reply', text: 'Use the brand tone.', mode: 'wait' });
  const evs = store.getEvents(b.id);
  const i = evs.findIndex((e) => e.kind === 'activity');
  assert.ok(i >= 0 && evs[i].kind === 'activity' && evs[i].text === 'Message from the agent of' && evs[i].ref?.id === a.id);
  const msg = evs.slice(i).find((e) => e.kind === 'user');
  assert.ok(msg && msg.kind === 'user' && msg.text.endsWith('\nUse the brand tone.') && msg.text.startsWith('[A note from the agent of the chat "Sender"'), 'the message follows');
  assert.equal(msg.kind === 'user' && msg.by, 'system', 'a note of another agent is not the person\'s message');
});

test("a note from another task's agent answers none of the person's open cards", async () => {
  const a = task('Sender 2');
  const b = task('Receiver 2');
  const card = store.addEvent(b.id, { kind: 'ask', question: 'Unlock your Mac?', options: [{ label: 'Unlocked' }], links: [], commands: [] });
  await tools(a.id).task_action({ taskId: b.id, action: 'reply', text: 'FYI: PR #1 is merged.', mode: 'continue' });
  const ask = store.getEvents(b.id).find((e) => e.id === card.id);
  assert.ok(ask && ask.kind === 'ask' && !ask.answered, 'the card stays open');
});

test('schedule: fresh with no connectors by default, a gate for more than hourly, the same cron keeps its job id', async () => {
  const t = store.createTask({ prompt: 'w', cwd: dir, model: 'opus' });
  const own = tools(t.id);
  const no = (await own.schedule({ cron: '*/10 * * * *', prompt: 'Check.' })) as { isError?: boolean; content: { text: string }[] };
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /more than once an hour/);
  await own.schedule({ cron: ' */10  * * * * ', prompt: 'Check.', gate: 'exit 1' });
  let job = store.getTask(t.id)!.workflow!.jobs[0];
  assert.equal(job.cron, '*/10 * * * *');
  assert.equal(job.fresh, true);
  assert.deepEqual(job.connectors, []);
  const id = job.id;
  store.updateTask(t.id, { workflow: { jobs: [{ ...job, cron: '*/10   * * * *', paused: Date.now(), failures: 3 }] } });
  await own.schedule({ cron: '*/10 * * * *', prompt: 'Check again.', gate: 'exit 1', connectors: ['slack-acme'] });
  job = store.getTask(t.id)!.workflow!.jobs[0];
  assert.equal(store.getTask(t.id)!.workflow!.jobs.length, 1);
  assert.equal(job.cron, '*/10 * * * *');
  assert.equal(job.id, id);
  assert.equal(job.paused ?? null, null);
  assert.deepEqual(job.connectors, ['slack-acme']);
  await own.schedule({ cron: '0 9 * * *', prompt: 'Daily.', fresh: false });
  const daily = store.getTask(t.id)!.workflow!.jobs.find((j) => j.cron === '0 9 * * *')!;
  assert.equal(daily.fresh, undefined);
  assert.equal(daily.connectors, undefined);
  store.updateTask(t.id, { workflow: { jobs: [job, { ...daily, cron: ' 0  9 * * *' }] } });
  await own.unschedule({ cron: '0\t9 * * *' });
  assert.deepEqual(store.getTask(t.id)!.workflow!.jobs.map((j) => j.cron), ['*/10 * * * *']);
  assert.match(((await own.run_input({})) as { content: { text: string }[] }).content[0].text, /No scheduled run/);
});

test('cancelling one job with different cron spacing renews the warning about the remaining schedule', async () => {
  const t = task('Two recurring jobs');
  const own = tools(t.id);
  await own.schedule({ cron: '0 9 * * *', prompt: 'First job', title: 'First' });
  const report = () => own.report_done({ summary: 'Finished' });
  assert.match((await report()).content[0].text, /still has an active recurring job/);

  await own.schedule({ cron: '0 12 * * *', prompt: 'Second job', title: 'Second' });
  const cancelled = await own.unschedule({ cron: '0  12 * * *' });
  assert.ok(!cancelled.isError, cancelled.content[0].text);
  assert.deepEqual(store.getTask(t.id)!.workflow!.jobs.map((job) => job.cron), ['0 9 * * *']);
  assert.match((await report()).content[0].text, /still has an active recurring job/);
});

test('undo (restore) leaves its own row: Archive then Undo shows Unarchived (undo)', async () => {
  const t = task('Undo me');
  const own = tools(t.id);
  assert.ok(!(await own.task_action({ taskId: t.id, action: 'archive' })).isError);
  const r = await own.task_action({ taskId: t.id, action: 'restore', status: 'input', pending: 'reply' });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(store.getTask(t.id)?.status, 'input');
  assert.deepEqual(acts(t.id).map((x) => x[0]), ['archive', 'unarchive']);
  assert.match(acts(t.id)[1][1], /^Unarchived \(undo\)/);
  // and the other way: undo of an unarchive archives it again
  assert.ok(!(await own.task_action({ taskId: t.id, action: 'unarchive' })).isError);
  store.updateTask(t.id, { status: 'input' });
  assert.ok(!(await own.task_action({ taskId: t.id, action: 'restore', status: 'archived' })).isError);
  assert.match(acts(t.id).at(-1)![1], /^Archived again \(undo\)/);
});

test('ui open_artifact / open_browser leave one page row with the address and where it opened', async () => {
  const a = task('Pages');
  const t = tools(a.id);
  await t.ui({ action: 'open_artifact', url: 'https://box.example.com:5300/', label: 'Plan page' });
  await t.ui({ action: 'open_artifact', url: 'https://box.example.com:5300/', label: 'Plan page' });
  await t.ui({ action: 'open_browser', url: 'https://example.com/' });
  const pages = store.getEvents(a.id).flatMap((e) => (e.kind === 'activity' && e.act === 'page' ? [[e.text, e.url, e.where, e.label]] : []));
  assert.deepEqual(pages, [
    ['Opened box.example.com:5300 in the local browser', 'https://box.example.com:5300/', 'local-browser', 'Plan page'],
    ['Opened example.com in the browser', 'https://example.com/', 'browser', ''],
  ]);
});

test('widget: one row with the title and the html; empty or too big is refused', async () => {
  const a = task('Widgets');
  const t = tools(a.id);
  const ok = await t.widget({ title: 'Calls per month', html: '<input type="range">', folded: true });
  assert.ok(!ok.isError);
  const bad = await t.widget({ title: 'x', html: '  ' });
  assert.ok(bad.isError);
  const big = await t.widget({ title: 'x', html: 'a'.repeat(201 * 1024) });
  assert.ok(big.isError);
  const rows = store.getEvents(a.id).flatMap((e) => (e.kind === 'activity' && e.act === 'widget' ? [[e.text, e.title, e.html, e.folded]] : []));
  assert.deepEqual(rows, [['Made a visual: Calls per month', 'Calls per month', '<input type="range">', true]]);
});

test("archive without a named task is refused: a misnamed id field never ends the agent's own task", async () => {
  const t = task('Keep me');
  const own = tools(t.id);
  const r = await own.task_action({ task: 'other', action: 'archive' } as never);
  assert.equal(r.isError, true);
  assert.notEqual(store.getTask(t.id)!.status, 'archived');
  assert.ok(!(await own.task_action({ taskId: 'self', action: 'archive' })).isError, 'self names this task');
  assert.equal(store.getTask(t.id)!.status, 'archived');
});

test('a title cut at its limit never ends in half an emoji (the iPhone cannot read a lone surrogate)', async () => {
  const long = `${'a'.repeat(89)}😀 and more`;
  const b = task('Cart bug');
  const r = await tools(task('Landing page').id).task_action({ taskId: b.id, action: 'rename', title: long });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(store.getTask(b.id)!.title, 'a'.repeat(89), 'rename: the emoji goes whole');
  const fresh = store.createTask({ prompt: 'Fix the cart', cwd: dir, model: 'opus' });
  await tools(fresh.id).set_title({ title: long });
  assert.equal(store.getTask(fresh.id)!.title, 'a'.repeat(89), 'set_title: the emoji goes whole');
  assert.doesNotMatch(store.getTask(fresh.id)!.title, /[\ud800-\udbff]$/);
});

test('a blank title is refused: the chat keeps its name and can still be named', async () => {
  const fresh = store.createTask({ prompt: 'Fix the cart', cwd: dir, model: 'opus' });
  const was = store.getTask(fresh.id)!.title;
  assert.match((await tools(fresh.id).set_title({ title: '  ' })).content[0].text, /empty/);
  assert.equal(store.getTask(fresh.id)!.title, was, 'set_title: the automatic name stays');
  await tools(fresh.id).set_title({ title: 'Cart checkout fix' });
  assert.equal(store.getTask(fresh.id)!.title, 'Cart checkout fix', 'a real name still works afterwards');
  const b = task('Cart bug');
  await tools(task('Landing page').id).task_action({ taskId: b.id, action: 'rename', title: '  ' });
  assert.equal(store.getTask(b.id)!.title, 'Cart bug', 'rename: the name stays');
});

test('clearing the conversation leaves the row the app says, in German too', async () => {
  const t = task('Long chat');
  store.updateTask(t.id, { sessionId: 's-1' });
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/clear`, {})).status, 200);
  const row = acts(t.id).find((r) => r[0] === 'clear');
  assert.equal(row?.[1], 'Conversation cleared: the next message starts a new chat');
  assert.equal(serverTextIn('de', row![1]), 'Unterhaltung geleert: die nächste Nachricht startet einen neuen Chat');
});
