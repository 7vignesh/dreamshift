// One scheduled job added in code (addjob.ts): the agent's `schedule` tool and New task's Repeat share its rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-addjob-'));
process.env.HOME = dir;
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
fs.mkdirSync(process.env.TASKDESK_DATA, { recursive: true });

const { addJob, checkCron, isOneDateCron } = await import('./addjob.ts');
const store = await import('./store.ts');
const { callApi, dreamshiftTools } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

test('a cron is valid, recurring and at most once an hour without a gate', () => {
  const ok = checkCron(' 0  9 * * 1-5 ');
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.cron, '0 9 * * 1-5');
    assert.ok(ok.next > Date.now());
  }
  assert.deepEqual(checkCron('nope'), { ok: false, why: 'invalid' });
  assert.deepEqual(checkCron('0 9 24 12 *'), { ok: false, why: 'one-date' });
  assert.equal(isOneDateCron('0 9 24 12 *'), true);
  assert.equal(checkCron('0 9 1 12 1', undefined, 'UTC').ok, true, 'December 1 and every Monday in December');
  const often = checkCron('*/20 * * * *');
  assert.equal(often.ok, false);
  if (!often.ok) assert.equal(often.why, 'often');
  assert.equal(checkCron('*/20 * * * *', 'test -f /tmp/x').ok, true, 'a gate allows more than once an hour');
  assert.equal(checkCron('15 * * * *').ok, true, 'once an hour is fine');
});

test('name-job checks the gate that will remain after the edit', async () => {
  const t = store.createTask({ prompt: 'Check', cwd: dir, model: 'sonnet' });
  const gate = 'echo TASKDESK_SKIP';
  addJob(t.id, { cron: '*/5 * * * *', gate, title: 'Check', prompt: 'Check', tz: 'UTC' });
  const job = () => store.getTask(t.id)!.workflow!.jobs[0];
  const before = { ...job() };
  const events = store.getEvents(t.id).length;
  const edit = (patch: Record<string, unknown>) => callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/name-job`, { jobId: before.id, ...patch });

  for (const patch of [{ gate: '' }, { gate: '  ' }, { gate: '', cron: '*/10 * * * *', title: 'Changed' }]) {
    const result = await edit(patch);
    assert.equal(result.status, 400, JSON.stringify(patch));
    assert.match((result.body as { error: string }).error, /more than once an hour/);
    assert.deepEqual(job(), before);
    assert.equal(store.getEvents(t.id).length, events, 'no success activity');
  }

  assert.equal((await edit({ title: 'Daily check', about: 'Check for changes' })).status, 200);
  assert.deepEqual(job(), { ...before, title: 'Daily check', about: 'Check for changes' });
  assert.equal((await edit({ cron: ' */10   * * * * ' })).status, 200);
  assert.equal(job().cron, '*/10 * * * *');
  assert.equal(job().gate, gate);
  assert.equal((await edit({ cron: '0 * * * *', gate: '' })).status, 200);
  assert.equal(job().gate, undefined);
  const hourly = { ...job() };
  assert.equal((await edit({ gate, tz: 'Europe/Berlin' })).status, 200);
  assert.deepEqual(job(), { ...hourly, gate });
  assert.equal((await edit({ gate: '' })).status, 200);
  assert.deepEqual(job(), hourly);
  assert.equal((await edit({ gate, cron: '*/5 * * * *' })).status, 200);
  assert.equal(job().gate, gate);
});

test('a person’s job: fresh runs with every connector; the same cron again replaces it and keeps its id', () => {
  const t = store.createTask({ prompt: 'Summarize my inbox', cwd: dir, model: 'sonnet' });
  addJob(t.id, { cron: '0 9 * * 1-5', prompt: 'Summarize my inbox', fresh: true, connectors: null, about: 'Summarizes the inbox', title: 'Inbox summary' });
  const j = store.getTask(t.id)!.workflow!.jobs;
  assert.equal(j.length, 1);
  assert.equal(j[0].fresh, true);
  assert.equal(j[0].connectors, undefined, 'no list: every connector of the task');
  assert.equal(j[0].about, 'Summarizes the inbox');
  assert.equal(j[0].title, 'Inbox summary');
  addJob(t.id, { cron: '0 9 * * 1-5', prompt: 'Summarize my inbox', connectors: [] });
  const again = store.getTask(t.id)!.workflow!.jobs;
  assert.equal(again.length, 1);
  assert.equal(again[0].id, j[0].id);
  assert.deepEqual(again[0].connectors, []);
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'activity' && e.text.startsWith('Scheduled 0 9 * * 1-5')));
});

test('New task’s Repeat is no forgotten monitor, also once the schedule tool changes it; a job the agent adds is', async () => {
  const { activeNonBotJobs } = await import('./straycron.ts');
  const t = store.createTask({ prompt: 'Summarize my inbox', cwd: dir, model: 'sonnet' });
  // What POST /api/tasks does with `repeat` (routes/tasks.ts).
  addJob(t.id, { cron: '0 9 * * 1-5', prompt: 'Summarize my inbox', fresh: true, connectors: null, ranNow: true });
  const schedule = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'schedule')!;
  await schedule.handler({ cron: '0 9 * * 1-5', prompt: 'Summarize my inbox and my calendar' });
  await schedule.handler({ cron: '0 * * * *', prompt: 'Check the CI run' });
  assert.deepEqual(store.getTask(t.id)!.workflow!.jobs.map((j) => j.prompt), ['Summarize my inbox and my calendar', 'Check the CI run']);
  // Only the agent's own job gets "call unschedule" (report_done, the turn's instructions, ask_user).
  assert.deepEqual(activeNonBotJobs(store.getTask(t.id)).map((j) => j.cron), ['0 * * * *']);
});

test('schedule tool: the same cron adds a connector to a frequent gated job and keeps its gate', async () => {
  const f = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  addJob(f.id, { cron: '*/15 * * * *', prompt: 'Watch', gate: 'echo TASKDESK_SKIP', fresh: true, connectors: ['slack'], title: 'Watch' });
  const schedule = dreamshiftTools(f.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'schedule')!;
  const added = await schedule.handler({ cron: '*/15 * * * *', prompt: 'Watch', connectors: ['slack', 'github'] });
  assert.notEqual((added as { isError?: boolean }).isError, true, JSON.stringify(added));
  const job = store.getTask(f.id)!.workflow!.jobs[0];
  assert.equal(job.gate, 'echo TASKDESK_SKIP');
  assert.deepEqual(job.connectors, ['slack', 'github']);
});

test('schedule keeps the routine model when a goal check comes first at the same time', async () => {
  const { botFrom } = await import('./bots.ts');
  const t = store.createTask({ prompt: 'Builds', cwd: dir, model: 'sonnet' });
  const bot = botFrom({ name: 'Builds', job: 'Keep builds fast' }, null, t.id);
  if ('error' in bot) throw new Error(bot.error);
  bot.goal = { id: 'goal1', metric: 'Duration', unit: 'min', source: 'CI', direction: 'down', target: 5, tracking: true, remaining: 0, paused: false, readings: [{ at: Date.now(), value: 13 }] };
  const cron = '0 9 * * *';
  const check = { id: bot.goal.id, cron, prompt: 'Measure', nextRunAt: Date.now() + 3_600_000, fresh: true };
  store.updateTask(t.id, { bot, workflow: { jobs: [{ ...check }] } });
  addJob(t.id, { cron, prompt: 'Report', title: 'Report', model: 'haiku' });
  const id = store.getTask(t.id)!.workflow!.jobs[1].id;
  const schedule = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'schedule')!;
  const result = await schedule.handler({ cron: '0  9 * * *', prompt: 'Updated report', title: 'Report' });
  assert.notEqual((result as { isError?: boolean }).isError, true, JSON.stringify(result));
  const jobs = store.getTask(t.id)!.workflow!.jobs;
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs.find((j) => j.id === check.id), check);
  const routine = jobs.find((j) => j.id === id)!;
  assert.equal(routine.prompt, 'Updated report');
  assert.equal(routine.model, 'haiku');
});

// Day of week in a cron: 0 and 7 are both Sunday (crontab(5)). From Monday 7 Dec 2026, 10:00 local time.
const { nextCron } = await import('./runner.ts');
const MONDAY = new Date(2026, 11, 7, 10, 0).getTime();
/** The weekdays (0 = Sunday) of the next `n` runs of `cron`. */
const weekdays = (cron: string, n: number) => {
  const out: number[] = [];
  let at = MONDAY;
  for (let i = 0; i < n; i++) {
    const next = nextCron(cron, at);
    if (next === null) break;
    out.push(new Date(next).getDay());
    at = next;
  }
  return out;
};

test('day of week: a range that ends at 7 reaches Sunday', async (t) => {
  const cases: [string, number[]][] = [
    ['0 9 * * 0-7', [2, 3, 4, 5, 6, 0, 1]],
    ['0 9 * * 6-7', [6, 0, 6, 0]],
    ['0 9 * * 5-7', [5, 6, 0]],
    ['0 9 * * 1-7/2', [3, 5, 0, 1]],
    ['0 9 * * 0-7/2', [2, 4, 6, 0]],
  ];
  for (const [cron, want] of cases) await t.test(cron, () => assert.deepEqual(weekdays(cron, want.length), want));
  await t.test('checkCron accepts 6-7', () => assert.equal(checkCron('0 10 * * 6-7').ok, true));
});

test('day of week: forms that already worked read the same', async (t) => {
  const cases: [string, number[]][] = [
    ['0 9 * * 7', [0, 0]],
    ['0 9 * * 7-7', [0, 0]],
    ['0 9 * * 7-1', [0, 1, 0]],
    ['0 9 * * 7/2', [2, 4, 6, 0]],
    ['0 9 * * 1/2', [3, 5, 1, 3]],
    ['0 9 * * */2', [2, 4, 6, 0]],
    ['0 9 * * 1-5', [2, 3, 4, 5, 1]],
  ];
  for (const [cron, want] of cases) await t.test(cron, () => assert.deepEqual(weekdays(cron, want.length), want));
  await t.test('out of range stays invalid', () => {
    assert.equal(nextCron('0 9 * * 8', MONDAY), null);
    assert.equal(nextCron('0 9 * * 0-8', MONDAY), null);
  });
});

test('schedule-title changes only the named routine, never its time or shell gate', async () => {
  const t = store.createTask({ prompt: 'Check', cwd: dir, model: 'sonnet' });
  addJob(t.id, { cron: '15 * * * *', title: 'Check', prompt: 'Check', tz: 'UTC' });
  const job = () => store.getTask(t.id)!.workflow!.jobs[0];
  const before = { ...job() };
  const edit = (patch: Record<string, unknown>) => callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/schedule-title`, { jobId: before.id, title: 'New', ...patch });
  for (const patch of [{ gate: 'echo bad' }, { cron: '0 * * * *' }, { jobId: '' }, { title: null }]) {
    assert.equal((await edit(patch)).status, 400);
    assert.deepEqual(job(), before);
  }
  assert.equal((await edit({})).status, 200);
  assert.deepEqual(job(), { ...before, title: 'New' });
});

test('schedule tool: a job made fresh with the same cron gets no connectors, as the tool says (#3728)', async () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const schedule = dreamshiftTools(t.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'schedule')!;
  const said = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
  await schedule.handler({ cron: '0 9 * * 1-5', prompt: 'Write the report', fresh: false });
  assert.equal(store.getTask(t.id)!.workflow!.jobs[0].connectors, undefined, 'a run in the task session has no list');
  const r = await schedule.handler({ cron: '0 9 * * 1-5', prompt: 'Write the report', fresh: true });
  const job = store.getTask(t.id)!.workflow!.jobs[0];
  assert.equal(job.fresh, true);
  assert.deepEqual(job.connectors, [], 'no list would give its runs every connector');
  assert.match(said(r), /Fresh runs with no connectors/);

  // A fresh job without a list (New task's Repeat) keeps every connector, and the tool says so.
  const p = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  addJob(p.id, { cron: '0 9 * * 1-5', prompt: 'Write the report', fresh: true, connectors: null });
  const again = await dreamshiftTools(p.id, () => ({ ask: null, done: null }) as never).find((x) => x.name === 'schedule')!.handler({ cron: '0 9 * * 1-5', prompt: 'Write the report' });
  assert.equal(store.getTask(p.id)!.workflow!.jobs[0].connectors, undefined);
  assert.match(said(again), /Fresh runs with every connector of the task/);
});

test('a title or about cut at its limit keeps a whole emoji', () => {
  const t = store.createTask({ prompt: 'Emoji', cwd: dir, model: 'sonnet' });
  addJob(t.id, { cron: '0 9 * * *', prompt: 'Check', tz: 'UTC', title: `${'a'.repeat(47)}📅`, about: `${'b'.repeat(199)}📅` });
  const job = store.getTask(t.id)!.workflow!.jobs[0];
  assert.equal(job.title, 'a'.repeat(47));
  assert.equal(job.about, 'b'.repeat(199));
});

test('a routine about set when creating or editing the task keeps a whole emoji', async () => {
  const about = `${'b'.repeat(199)}📅`;
  const kept = 'b'.repeat(199);
  // New task's Repeat: the task API passes the about to addJob (repeatOf in routes/tasks.ts).
  const created = await callApi(LOCAL_CTX, 'POST', '/api/tasks', { prompt: 'Morning summary', cwd: dir, provider: 'claude', model: 'opus', repeat: { cron: '0 9 * * *', about } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const repeatJob = store.getTask((created.body as { id: string }).id)!.workflow!.jobs[0];
  assert.equal(repeatJob.about, kept);
  // Editing a routine's about from the task API (name-job).
  const t = store.createTask({ prompt: 'Check', cwd: dir, model: 'sonnet' });
  addJob(t.id, { cron: '0 9 * * *', prompt: 'Check', tz: 'UTC' });
  const edited = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/name-job`, { jobId: store.getTask(t.id)!.workflow!.jobs[0].id, about });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(store.getTask(t.id)!.workflow!.jobs[0].about, kept);
});

test('moving a routine twice keeps its original state even when a rename would fail', async () => {
  const { stateFileOf } = await import('./runner.ts');
  const chat = () => store.createTask({ prompt: 'Check', cwd: dir, model: 'sonnet' });
  const first = chat();
  const second = chat();
  const third = chat();
  addJob(first.id, { cron: '0 9 * * *', prompt: 'Check', title: 'Check' });
  const job = store.getTask(first.id)!.workflow!.jobs[0];
  const file = stateFileOf(first, job.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'last report 42');
  // A directory at the destination prevents renaming a file over it.
  fs.mkdirSync(stateFileOf(second, job.id));
  for (const [from, to] of [[first, second], [second, third]]) {
    const result = await callApi(LOCAL_CTX, 'POST', '/api/tasks/' + from.id + '/move-job', { jobId: job.id, to: to.id });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(store.getTask(from.id)!.workflow, null);
    const moved = store.getTask(to.id)!.workflow!.jobs[0];
    assert.equal(moved.id, job.id);
    assert.equal(moved.nextRunAt, job.nextRunAt);
    assert.equal(moved.stateTaskId, first.id);
    assert.equal(fs.readFileSync(stateFileOf(to, moved.id, moved.stateTaskId), 'utf8'), 'last report 42');
  }
});
