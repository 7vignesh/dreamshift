// Archive on a Bot's chat is Back to Bots, from every place and every caller: it leaves Chats and Needs you and keeps
// waking up. Only End Bot (`endJobs: true`) ends a Bot (bots.ts backToBots, web/view.ts viewOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-archivebot-'));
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
const { botAway, viewOf } = await import('../web/view.ts');

const ctx = (p: string) => ({ person: p, actor: { kind: 'person' as const, person: p } });
const post = async (id: string, action: string, body: Record<string, unknown>, c: Parameters<typeof callApi>[0] = ctx('ann')) =>
  assert.equal((await callApi(c, 'POST', `/api/tasks/${id}/${action}`, body)).status, 200);
const task = (id: string) => store.getTask(id)!;
/** The list it shows in, "bots" for a Bot only in the Bots section; "ended" for one under Ended Bots (web isEndedBot). */
const where = (id: string) => {
  const t = task(id);
  if (t.status === 'archived' && !t.workflow?.jobs.length) return 'ended';
  const v = viewOf(t);
  return botAway(t, v, true) ? 'bots' : v;
};

/** A Bot without routines, woken by something else (Server Security's scan), with its report waiting in Needs you. */
const reportingBot = async () => {
  const { id } = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-ann'), model: 'opus', owner: 'ann' });
  await post(id, 'bot', { name: 'Server Security', face: 'x', job: 'Keep the server safe', team: ['bob'] });
  store.updateTask(id, { status: 'input', pending: 'done' });
  assert.equal(where(id), 'input');
  return id;
};

test('Archive on a Bot without routines sends it back to Bots and keeps it running', async () => {
  const id = await reportingBot();
  await post(id, 'archive', {});
  assert.equal(task(id).status, 'input');
  assert.equal(task(id).pending, null);
  assert.equal(where(id), 'bots');
  assert.equal(store.getEvents(id).filter((e) => e.kind === 'activity').at(-1)?.text, 'Back to Bots');
});

test('a teammate and an agent (report_done, task_action) archiving it do not end it either', async () => {
  const id = await reportingBot();
  await post(id, 'archive', {}, ctx('bob'));
  assert.equal(where(id), 'bots');
  store.updateTask(id, { pending: 'done' });
  await post(id, 'archive', {}, { person: 'ann', actor: { kind: 'agent' as const, taskId: id, person: 'ann' }, via: id } as Parameters<typeof callApi>[0]);
  assert.equal(where(id), 'bots');
});

test('a reply to read shows in Chats; Archive puts it back in Bots', async () => {
  const id = await reportingBot();
  store.updateTask(id, { pending: 'reply' });
  assert.equal(where(id), 'input');
  await post(id, 'archive', {});
  assert.equal(where(id), 'bots');
});

test('End Bot still ends it, and a stray Archive after that changes nothing', async () => {
  const id = await reportingBot();
  await post(id, 'archive', { endJobs: true });
  assert.equal(where(id), 'ended');
  await post(id, 'archive', {});
  assert.equal(where(id), 'ended');
});

test('a Bot with routines: Archive keeps them, and losing its last routine while archived does not end it', async () => {
  const id = await reportingBot();
  addJob(id, { cron: '0 9 * * *', prompt: 'Morning', title: 'Morning' });
  await post(id, 'archive', {});
  assert.equal(task(id).workflow?.jobs.length, 1);
  assert.equal(where(id), 'bots');
  // An older Back to Bots left a Bot with routines archived.
  store.updateTask(id, { status: 'archived', pending: null });
  await post(id, 'unschedule', {});
  assert.equal(where(id), 'bots');
});

test('a plain chat is still archived', async () => {
  const { id } = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-ann'), model: 'opus', owner: 'ann' });
  store.updateTask(id, { status: 'input', pending: 'done' });
  await post(id, 'archive', {});
  assert.equal(task(id).status, 'archived');
});

test('Archive on a Bot is its team\'s, its model and place stay the owner\'s; a teammate still asks for a brief', async () => {
  const id = await reportingBot();
  assert.equal((await callApi(ctx('bob'), 'POST', `/api/tasks/${id}/model`, { model: 'sonnet' })).status, 403);
  assert.equal((await callApi(ctx('bob'), 'POST', `/api/tasks/${id}/place`, { place: 'mac' })).status, 403);
  assert.equal(task(id).model, 'opus');
  const { id: plain } = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-ann'), model: 'opus', owner: 'ann' });
  await post(plain, 'brief', {}, ctx('bob'));
});

test('Archive (Back to Bots) on a Bot with an open proposal or question card closes the card and leaves Needs you', async () => {
  const id = await reportingBot();
  store.updateTask(id, { status: 'input', pending: null });
  const bug = store.addEvent(id, { kind: 'ask', question: 'Report this error to the Dreamshift team?', options: [{ label: 'Not now', reply: 'bug-no' }], links: [], commands: [], proposal: { kind: 'bug', report: 'br_1' } });
  assert.equal(task(id).asking, true);
  assert.equal(where(id), 'input');
  await post(id, 'archive', {});
  assert.equal(task(id).asking, false);
  assert.equal(store.hasOpenCard(id), false);
  assert.equal(where(id), 'bots');
  const after = store.getEvents(id).find((e) => e.id === bug.id);
  assert.equal(after?.kind === 'ask' && after.closed, 'Back to Bots');
});

test('only Back to Bots closes cards: a working Bot keeps its suggestion when its question is answered', async () => {
  const id = await reportingBot();
  store.updateTask(id, { status: 'working', pending: null });
  const bug = store.addEvent(id, { kind: 'ask', question: 'Report this error to the Dreamshift team?', options: [], links: [], commands: [], proposal: { kind: 'bug', report: 'br_2' } });
  const q = store.addEvent(id, { kind: 'ask', question: 'Which day?', options: [], links: [], commands: [] });
  assert.equal(task(id).asking, true);
  store.patchEvent(id, q.id, { answered: true });
  assert.equal(task(id).asking, false, 'a suggestion does not count while the agent works');
  const after = store.getEvents(id).find((e) => e.id === bug.id);
  assert.equal(after?.kind === 'ask' && !!after.answered, false);
  assert.equal(after?.kind === 'ask' && after.closed, undefined);
});
