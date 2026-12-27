// End Bot in the sidebar and its Undo (Z): one call ends the routines and archives; Undo brings them back as they were.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-endbot-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, 'home');
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: false, git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann'), person('bob', 'Bob')] }));
fs.mkdirSync(path.join(dir, 'home', 'td-ann'), { recursive: true });
fs.mkdirSync(path.join(dir, 'home', 'td-bob'), { recursive: true });
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { addJob } = await import('./addjob.ts');

const ctx = (p: string) => ({ person: p, actor: { kind: 'person' as const, person: p } });
const post = async (id: string, action: string, body: Record<string, unknown>, c = ctx('ann')) =>
  assert.equal((await callApi(c, 'POST', `/api/tasks/${id}/${action}`, body)).status, 200);
const jobs = (id: string) => store.getTask(id)!.workflow?.jobs ?? [];
const undo = (id: string, c = ctx('ann')) => post(id, 'restore', { status: 'input', pending: null, resume: false, jobs: true }, c);
const makeBot = async () => {
  const { id } = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-ann'), model: 'opus', owner: 'ann' });
  await post(id, 'bot', { name: 'OSS Bot', face: 'x', job: 'Own the repo' });
  addJob(id, { cron: '0 9 * * *', prompt: 'A long prompt for the morning run', title: 'Morning' });
  addJob(id, { cron: '*/15 * * * *', prompt: 'Watch the issues', gate: './gate.sh', title: 'Issue watch' });
  store.updateTask(id, { status: 'input', pending: null });
  await post(id, 'pause-job', { jobId: jobs(id)[0].id });
  return id;
};

test('End Bot ends its routines; Undo brings every one back as it was', async () => {
  const id = await makeBot();
  const before = structuredClone(jobs(id));
  await post(id, 'archive', { endJobs: true });
  assert.deepEqual([store.getTask(id)!.status, store.getTask(id)!.workflow], ['archived', null]);
  await undo(id);
  assert.equal(store.getTask(id)!.status, 'input');
  assert.deepEqual(jobs(id), before);
});

test('a run whose time passed before Undo is not made up', async () => {
  const id = await makeBot();
  store.updateTask(id, { workflow: { jobs: jobs(id).map((j) => ({ ...j, nextRunAt: Date.now() - 60_000 })) } });
  await post(id, 'archive', { endJobs: true });
  await undo(id);
  assert.equal(jobs(id).length, 2);
  assert.ok(jobs(id).every((j) => j.nextRunAt > Date.now()));
});

test('a routine set in between at the same time stays, and a goal check at that time still comes back', async () => {
  const id = await makeBot();
  const bot = store.getTask(id)!.bot!;
  const goal = { id: 'goal-1', metric: 'Stars', source: 'gh', unit: '', target: 100, direction: 'up' as const, readings: [], tracking: true, remaining: 0, paused: false };
  store.updateTask(id, { bot: { ...bot, goal }, workflow: { jobs: [...jobs(id), { id: 'goal-1', cron: '0 9 * * *', prompt: 'Check goal', nextRunAt: Date.now() + 60_000 }] } });
  await post(id, 'archive', { endJobs: true });
  addJob(id, { cron: '0 9 * * *', prompt: 'New morning check', title: 'New morning' });
  assert.equal(jobs(id).length, 1);
  await undo(id);
  assert.equal(jobs(id).length, 3);
  assert.equal(jobs(id).find((j) => j.id === 'goal-1')?.prompt, 'Check goal');
  assert.equal(jobs(id).find((j) => j.id !== 'goal-1' && j.cron === '0 9 * * *')?.prompt, 'New morning check');
  assert.equal(jobs(id).find((j) => j.cron === '*/15 * * * *')?.prompt, 'Watch the issues');
});

test('a handover drops the old owner\'s kept routines', async () => {
  const id = await makeBot();
  await post(id, 'bot', { team: ['bob'] });
  await post(id, 'archive', { endJobs: true });
  await post(id, 'bot', { owner: 'bob' });
  await post(id, 'take-bot', {}, ctx('bob'));
  assert.equal(store.getTask(id)!.undo?.jobs, undefined);
  await undo(id, ctx('bob'));
  assert.deepEqual(jobs(id), []);
});

test('Restore Bot brings an ended Bot\'s routines back, and its Undo ends it again', async () => {
  // Given: ann's Bot with two routines, the first paused, ended by ann
  const id = await makeBot();
  const before = structuredClone(jobs(id));
  await post(id, 'archive', { endJobs: true });
  // When: Restore Bot
  await post(id, 'unarchive', {});
  // Then
  assert.equal(store.getTask(id)!.status, 'input');
  assert.deepEqual(jobs(id), before);
  assert.equal(store.getTask(id)!.undo?.jobs, undefined);
  // When: its Undo
  await post(id, 'restore', { status: 'archived', pending: null });
  // Then
  assert.deepEqual(jobs(id), []);
  assert.equal(store.getTask(id)!.undo?.jobs?.length, 2);
});

test('a teammate\'s Restore Bot does not start the owner\'s routines', async () => {
  // Given: ann's Bot with bob on its team, ended by ann
  const id = await makeBot();
  await post(id, 'bot', { team: ['bob'] });
  await post(id, 'archive', { endJobs: true });
  // When
  await post(id, 'unarchive', {}, ctx('bob'));
  // Then
  assert.deepEqual(jobs(id), []);
  assert.equal(store.getTask(id)!.undo?.jobs?.length, 2);
});

test('End Bot again after a message to the ended Bot keeps the routines for Restore Bot', async () => {
  // Given: ann's Bot with two routines, ended, written to, and ended again
  const id = await makeBot();
  await post(id, 'archive', { endJobs: true });
  store.updateTask(id, { status: 'input', pending: 'reply' }); // a message takes it out of Ended Bots; its routines stay kept
  await post(id, 'archive', { endJobs: true });
  // When: Restore Bot
  await post(id, 'unarchive', {});
  // Then
  assert.deepEqual(jobs(id).map((j) => j.title).sort(), ['Issue watch', 'Morning']);
});
