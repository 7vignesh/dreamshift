// A "new" next step on the done card starts the follow-up task and leaves this task open: the person may still want
// to go on here, so Archive stays its own click.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-nextstep-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { dreamshiftTools, callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

const doneTask = async (steps: { label: string; kind: 'here' | 'new'; prompt?: string; reply?: string }[], extra: Record<string, unknown> = {}) => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { lastMode: 'wait', status: 'input', pending: 'done' });
  const outcome = { ask: null, done: null };
  const report = dreamshiftTools(t.id, () => outcome as never).find((x) => x.name === 'report_done')!;
  await report.handler({ summary: 'Done', next_steps: steps.map((s) => ({ ...s, description: 'd' })), ...extra } as never);
  return t;
};

test('a "new" next step starts the follow-up and does not archive this task', async () => {
  const t = await doneTask([{ label: 'Fix the cache', kind: 'new', prompt: 'Fix the prompt cache.' }]);
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/next`, { index: 0 });
  assert.equal(r.status, 200);
  const newId = (r.body as { newTaskId?: string }).newTaskId;
  assert.ok(newId && store.getTask(newId), 'the follow-up task exists');
  assert.notEqual(store.getTask(t.id)?.status, 'archived');
});

test('several "new" next steps at once: each starts a task, this task stays open', async () => {
  const t = await doneTask([
    { label: 'One', kind: 'new', prompt: 'Do one.' },
    { label: 'Two', kind: 'new', prompt: 'Do two.' },
  ]);
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/next`, { indices: [0, 1] });
  assert.equal(r.status, 200);
  const body = r.body as { newTaskIds?: string[]; archived?: boolean };
  assert.equal(body.newTaskIds?.length, 2);
  assert.equal(body.archived, false);
  assert.notEqual(store.getTask(t.id)?.status, 'archived');
});

test('alternatives (one_of): the card says so, and only one of its steps can start', async () => {
  const t = await doneTask([{ label: 'Fix it (option A)', kind: 'here' }, { label: 'Fix it (option B)', kind: 'here' }], { one_of: true });
  const done = store.getEvents(t.id).findLast((e) => e.kind === 'done');
  assert.equal(done?.kind === 'done' && done.oneOf, true);
  const both = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/next`, { indices: [0, 1] });
  assert.equal(both.status, 400);
  // One step alone is no choice between alternatives: no flag.
  const single = await doneTask([{ label: 'Fix it', kind: 'here' }], { one_of: true });
  const d1 = store.getEvents(single.id).findLast((e) => e.kind === 'done');
  assert.equal(d1?.kind === 'done' && d1.oneOf, undefined);
});

test('a next step without a description still makes the done card; its line comes from the reply or prompt', async () => {
  const { stepDescription } = await import('./tools.ts');
  assert.equal(stepDescription({ label: 'Send the code', description: '  Sends it.  ' }), 'Sends it.');
  assert.equal(stepDescription({ label: 'Send the code', reply: 'NEXT-STEP-5521' }), 'NEXT-STEP-5521');
  assert.equal(stepDescription({ label: 'Fix it', kind: 'new', prompt: 'Fix the cache. Then run the tests.' }), 'Fix the cache.');
  assert.equal(stepDescription({ label: 'Go on', reply: 'go on' }), undefined);
  assert.equal(stepDescription({ label: 'Go on' }), undefined);
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { lastMode: 'wait', status: 'input', pending: 'done' });
  const outcome = { ask: null, done: null as null | { nextSteps?: { description?: string }[] } };
  const report = dreamshiftTools(t.id, () => outcome as never).find((x) => x.name === 'report_done')!;
  const { z } = await import('zod');
  const args = { summary: 'next step test', next_steps: [{ label: 'Send the code', kind: 'here', reply: 'NEXT-STEP-5521' }] };
  assert.ok(z.object(report.shape).safeParse(args).success, 'the schema takes a step without a description');
  const r = await report.handler(args);
  assert.notEqual(r.isError, true, JSON.stringify(r));
  const done = store.getEvents(t.id).findLast((e) => e.kind === 'done') as { nextSteps?: { description?: string }[] } | undefined;
  assert.equal(done?.nextSteps?.[0]?.description, 'NEXT-STEP-5521');
});

test('the line under a button comes from what its click sends: the prompt for "new", the reply otherwise (#5903)', async () => {
  const { stepDescription } = await import('./tools.ts');
  assert.equal(stepDescription({ label: 'More', kind: 'new', reply: 'Ask about the schedule.', prompt: 'Prepare a report.' }), 'Prepare a report.');
  assert.equal(stepDescription({ label: 'Go on', kind: 'here', prompt: 'Prepare a report.' }), undefined);
});
