// Agents may do in Bot settings what a person does (also a Bot on itself); a higher budget or level is only a
// proposal the person approves on a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-botagent-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const { callApi, resolveSelfPath, dreamshiftTools } = await import('./tools.ts');
const { agentAppend } = await import('./prompts.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

test('a Bot can propose and start tracking, while only its owner can approve work or start an extra check', async () => {
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const base = `/api/tasks/${task.id}`;
  const agent = { ...LOCAL_CTX, via: task.id };
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${base}/bot`, { name: 'CI Bot', job: 'Track CI' })).status, 200);
  const proposal = { action: 'propose', metric: 'CI time', source: 'Daily CI median', unit: 'min', target: 5, direction: 'down', value: 13 };
  assert.equal((await callApi(agent, 'POST', `${base}/bot`, { goal: proposal })).status, 200);
  const id = store.getTask(task.id)!.bot!.goal!.id;
  assert.equal((await callApi(agent, 'POST', `${base}/bot`, { goal: { action: 'track', id } })).status, 200);
  assert.equal(store.getTask(task.id)?.bot?.goal?.tracking, true);
  // A second goal can also be proposed with tracking enabled directly in one call.
  const proposal2 = { action: 'propose', metric: 'Queue depth', source: 'Daily queue median', unit: 'PRs', target: 2, direction: 'down', value: 7, tracking: true };
  assert.equal((await callApi(agent, 'POST', `${base}/bot`, { goal: proposal2 })).status, 200);
  assert.equal(store.getTask(task.id)?.bot?.moreGoals?.[0]?.tracking, true);
  assert.equal((await callApi(agent, 'POST', `${base}/bot`, { goal: { action: 'approve', id } })).status, 400);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${base}/bot`, { goal: { action: 'approve', id } })).status, 200);
  assert.equal((await callApi(agent, 'POST', `${base}/run-job`, { jobId: id })).status, 403);
  assert.equal(store.getTask(task.id)?.bot?.goal?.remaining, 3);
  // The owner pauses the goal check: the agent cannot resume it, by the route or by scheduling the same time again.
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${base}/pause-job`, { jobId: id })).status, 200);
  assert.equal((await callApi(agent, 'POST', `${base}/resume-job`, { jobId: id })).status, 403);
  const goalJob = () => store.getTask(task.id)!.workflow!.jobs.find((j) => j.id === id)!;
  const { addJob } = await import('./addjob.ts');
  addJob(task.id, { cron: goalJob().cron, prompt: 'other' });
  assert.ok(goalJob().paused, 'a schedule at the same time does not take over or resume the goal check');
  assert.equal(store.getTask(task.id)!.workflow!.jobs.length, 3);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${base}/resume-job`, { jobId: id })).status, 200);
  assert.equal(goalJob().paused, null);
  // Only the person can set or change a Bot's AI usage limit.
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${base}/bot`, { aiLimit: { mode: 'subscription', pct: 25 } })).status, 200);
  assert.deepEqual(store.getTask(task.id)?.bot?.aiLimit, { mode: 'subscription', pct: 25 });
  assert.equal((await callApi(agent, 'POST', `${base}/bot`, { aiLimit: { mode: 'spend', usd: 50 } })).status, 403);
  assert.equal((await callApi(agent, 'POST', `${base}/bot`, { aiLimit: null })).status, 403);
  assert.deepEqual(store.getTask(task.id)?.bot?.aiLimit, { mode: 'subscription', pct: 25 });
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${base}/bot`, { aiLimit: { mode: 'spend', usd: 25 } })).status, 200);
  assert.deepEqual(store.getTask(task.id)?.bot?.aiLimit, { mode: 'spend', usd: 25 });
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${base}/bot`, { aiLimit: null })).status, 200);
  assert.equal(store.getTask(task.id)?.bot?.aiLimit, undefined);
});

test('an agent renames its own Bot and changes its job; a higher budget waits for the person’s card', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const person = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/bot`, { name: 'OSS Bot', face: '🤖', job: 'Keep the OSS repo healthy.', level: 1, budget: 10 });
  assert.equal(person.status, 200);
  assert.equal(store.getTask(t.id)!.title, '🤖 OSS Bot');
  const agent = { ...LOCAL_CTX, via: t.id };
  const rename = await callApi(agent, 'POST', `/api/tasks/${t.id}/bot`, { name: 'Linedesk OSS Manager', job: 'Own the public repo.' });
  assert.equal(rename.status, 200, JSON.stringify(rename.body));
  assert.equal(store.getTask(t.id)!.bot!.name, 'Linedesk OSS Manager');
  assert.equal(store.getTask(t.id)!.title, '🤖 Linedesk OSS Manager');
  assert.equal((await callApi(agent, 'POST', `/api/tasks/${t.id}/bot`, { level: 0, budget: 5 })).status, 200);
  assert.equal(store.getTask(t.id)!.bot!.level, 0);
  const up = await callApi(agent, 'POST', `/api/tasks/${t.id}/bot`, { budget: 50, why: 'Two mailboxes' });
  assert.equal(up.status, 200);
  assert.equal((up.body as { budgetAsked?: boolean }).budgetAsked, true);
  assert.equal(store.getTask(t.id)!.bot!.budget, 5, 'not raised yet');
  const card = store.getEvents(t.id).find((e) => e.kind === 'ask' && e.proposal?.kind === 'budget') as Extract<ReturnType<typeof store.getEvents>[number], { kind: 'ask' }>;
  assert.match(card.question, /\$50\/month/);
  // A second ask while the card is open adds no card.
  await callApi(agent, 'POST', `/api/tasks/${t.id}/bot`, { budget: 60 });
  assert.equal(store.getEvents(t.id).filter((e) => e.kind === 'ask' && e.proposal?.kind === 'budget').length, 1);
  // The agent cannot approve its own card.
  const self = await callApi(agent, 'POST', `/api/tasks/${t.id}/reply`, { text: 'budget-yes', askId: card.id });
  assert.equal(self.status, 403);
  assert.equal(store.getTask(t.id)!.bot!.budget, 5);
  // The person's click does.
  const ok = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/reply`, { text: 'budget-yes', askId: card.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(store.getTask(t.id)!.bot!.budget, 50);
  // Ending the Bot is the person's own click: the agent's end would drop its level.
  assert.equal((await callApi(agent, 'POST', `/api/tasks/${t.id}/bot`, { off: true })).status, 403);
  assert.equal(store.getTask(t.id)!.bot!.name, 'Linedesk OSS Manager');
  assert.equal((await callApi({ ...LOCAL_CTX, via: 'other-task' }, 'POST', `/api/tasks/${t.id}/bot`, { off: true })).status, 403);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/bot`, { off: true })).status, 200);
  assert.equal(store.getTask(t.id)!.bot, null);
});

test('a level-0 Bot\'s agent cannot end the Bot and come back at level 1', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/bot`, { name: 'Ops', face: '🤖', job: 'j', level: 0 })).status, 200);
  const agent = { ...LOCAL_CTX, via: t.id };
  const end = await callApi(agent, 'POST', `/api/tasks/${t.id}/bot`, { off: true });
  assert.equal(end.status, 403, JSON.stringify(end.body));
  assert.equal(store.getTask(t.id)!.bot!.level, 0);
  assert.equal((await callApi(agent, 'POST', `/api/tasks/${t.id}/bot`, { name: 'Ops', face: '🤖', job: 'j', level: 1 })).status, 200);
  assert.equal(store.getTask(t.id)!.bot!.level, 0, 'a higher level stays a proposal');
});

test('an agent asks for level 2: the rest is saved, and only the person approves the level', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const agent = { ...LOCAL_CTX, via: t.id };
  const url = `/api/tasks/${t.id}`;
  const bot = () => store.getTask(t.id)!.bot!;
  const cards = () => store.getEvents(t.id).filter((e) => e.kind === 'ask' && e.proposal?.kind === 'level');
  // The hire: one call that makes the Bot.
  const made = await callApi(agent, 'POST', `${url}/bot`, { name: 'Release Manager', job: 'Keep the trunk green.', level: 2 });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual([bot().name, bot().job, bot().level], ['Release Manager', 'Keep the trunk green.', 1]);
  assert.equal(cards().length, 1);
  // A second ask saves its other changes and adds no card.
  assert.equal((await callApi(agent, 'POST', `${url}/bot`, { job: 'New job.', level: 3 })).status, 200);
  assert.deepEqual([bot().job, bot().level, cards().length], ['New job.', 1, 1]);
  // The agent's answer is refused; the person's click raises the level.
  const answer = { text: 'level-yes', askId: cards()[0].id };
  assert.equal((await callApi(agent, 'POST', `${url}/reply`, answer)).status, 403);
  assert.equal(bot().level, 1);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `${url}/reply`, answer)).status, 200);
  assert.equal(bot().level, 2);
});

test('a session can turn itself into a Bot through the api tool using /api/tasks/self/bot', async () => {
  assert.equal(resolveSelfPath('/api/tasks/self/bot', 'abc123'), '/api/tasks/abc123/bot');
  assert.equal(resolveSelfPath('/api/tasks/this/bot', 'abc123'), '/api/tasks/abc123/bot');
  assert.equal(resolveSelfPath('/api/issues/self', 'abc123'), '/api/issues/task:abc123');
  assert.equal(resolveSelfPath('/api/issues?task=self', 'abc123'), '/api/issues?task=abc123');
  assert.equal(resolveSelfPath('/api/tasks/self', 'abc123'), '/api/tasks/abc123');
  assert.equal(resolveSelfPath('/api/tasks/self?x=1', 'abc123'), '/api/tasks/abc123?x=1');
  assert.equal(resolveSelfPath('/api/tasks/selfie/bot', 'abc123'), '/api/tasks/selfie/bot');
  assert.equal(resolveSelfPath('/api/bots', 'abc123'), '/api/bots');

  assert.match(agentAppend('Ann'), /\/api\/tasks\/self\/bot/);

  const t = store.createTask({ prompt: 'make yourself a bot', cwd: dir, model: 'opus' });
  const tools = dreamshiftTools(t.id, () => ({ ask: null, done: null }));
  const apiTool = tools.find((x) => x.name === 'api')!;
  const res = await apiTool.handler({
    method: 'POST',
    path: '/api/tasks/self/bot',
    body: { name: 'Growth Bot', face: '🚀', job: 'Own organic growth.', level: 1, company: 'Acme' },
  });
  assert.equal(res.isError, undefined, res.content[0]?.text);
  const updated = store.getTask(t.id)!;
  assert.equal(updated.bot?.name, 'Growth Bot');
  assert.equal(updated.bot?.face, 'g:smile');
  assert.equal(updated.bot?.level, 1);
  assert.equal(updated.bot?.company, 'Acme');
  assert.equal(updated.title, 'Growth Bot');
});

test('a new Bot gets its folder on disk, and its agent reads it with GET /api/tasks/self/bot', async () => {
  const t = store.createTask({ prompt: 'hire', cwd: dir, model: 'opus' });
  const apiTool = dreamshiftTools(t.id, () => ({ ask: null, done: null })).find((x) => x.name === 'api')!;
  const none = await apiTool.handler({ method: 'GET', path: '/api/tasks/self/bot' });
  assert.equal(none.isError, undefined, none.content[0]?.text);
  assert.equal(JSON.parse(none.content[0].text.replace(/^200: /, '')).bot, null, 'not a Bot yet');

  const made = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/bot`, { name: 'Docs Bot', job: 'Keep the docs current.' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const want = `~/.taskdesk/bots/docs-bot-${t.id.slice(0, 6)}`;
  assert.equal(store.getTask(t.id)!.bot!.dir, want);
  assert.ok(fs.statSync(path.join(dir, want.slice(2))).isDirectory(), 'the folder exists before the agent writes bot.md');

  const got = await apiTool.handler({ method: 'GET', path: '/api/tasks/self/bot' });
  assert.equal(got.isError, undefined, got.content[0]?.text);
  const body = JSON.parse(got.content[0].text.replace(/^200: /, '')) as { bot: { dir: string; name: string } };
  assert.equal(body.bot.dir, want);
  assert.equal(body.bot.name, 'Docs Bot');
});

test('parallel metrics keep distinct schedules, permissions, history and approvals', async () => {
  const task = store.createTask({ prompt: 'metrics', cwd: dir, model: 'opus' });
  const base = '/api/tasks/' + task.id;
  const agent = { ...LOCAL_CTX, via: task.id };
  const post = async (goal: object, actor: typeof LOCAL_CTX = LOCAL_CTX) => (await callApi(actor, 'POST', base + '/bot', { goal })).status;
  const bot = () => store.getTask(task.id)!.bot!;
  await callApi(LOCAL_CTX, 'POST', base + '/bot', { name: 'CI', job: 'Track CI' });
  for (const metric of ['Time', 'Queue']) {
    const proposal = { action: 'propose', metric, source: 'CI', unit: 'min', value: 10, target: 3, direction: 'down', chart: 'bars' };
    assert.equal(await post(proposal, agent), 200);
    assert.equal(await post(proposal, agent), 400);
    const id = (bot().moreGoals?.[0] ?? bot().goal!).id;
    assert.equal(await post({ action: 'track', id }), 200);
    assert.equal(await post({ action: 'approve', id }), 200);
  }
  const id = bot().moreGoals![0].id;
  assert.equal(new Set(store.getTask(task.id)!.workflow!.jobs.map(j => j.cron)).size, 2);
  assert.equal((await callApi(agent, 'POST', base + '/run-job', { jobId: id })).status, 403);
  assert.equal(await post({ action: 'read', id, value: 8 }, agent), 200);
  assert.equal(bot().goal!.readings.length, 1);
  assert.equal(await post({ action: 'present', id, chart: 'lollipop', color: 'purple', markers: false }, agent), 200);
  assert.equal(bot().moreGoals![0].chart, 'lollipop');
  assert.equal(bot().moreGoals![0].remaining, 3);
  assert.equal(bot().goal!.chart, 'bars');
  assert.equal(await post({ action: 'present', id, chart: 'area', target: 7 }, agent), 400);
  const config = { action: 'configure', id, target: 3, direction: 'down', chart: 'steps' };
  assert.equal(await post(config, agent), 400);
  assert.equal(await post({ ...config, chart: 'unknown' }), 400);
  assert.equal(await post(config), 200);
  assert.equal(bot().moreGoals![0].remaining, 3);
  assert.equal(await post({ ...config, target: 2 }), 200);
  assert.equal(bot().moreGoals![0].remaining, 0);
  assert.equal(bot().goal!.remaining, 3);
  assert.equal(await post({ action: 'stop', id: bot().goal!.id }), 200);
  assert.equal(bot().goal!.id, id);
  assert.equal(bot().goal!.readings.length, 2);
  assert.equal(bot().moreGoals, undefined);
  assert.deepEqual(store.getTask(task.id)!.workflow!.jobs.map(j => j.id), [id]);
});

test('once the home moved to the name Dreamshift, a new Bot gets its folder under ~/.dreamshift; older Bots keep theirs', async () => {
  const { movePerson } = await import('../kit/lib/dreamshift-paths.cjs');
  const before = store.createTask({ prompt: 'old', cwd: dir, model: 'opus' });
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${before.id}/bot`, { name: 'Old Bot', job: 'x' })).status, 200);
  const oldDir = store.getTask(before.id)!.bot!.dir;
  assert.equal(oldDir, `~/.taskdesk/bots/old-bot-${before.id.slice(0, 6)}`, 'not moved yet: the old name');
  movePerson(dir, { env: {} });
  assert.ok(fs.lstatSync(path.join(dir, '.taskdesk')).isSymbolicLink(), 'moved: the old name is the link');
  const t = store.createTask({ prompt: 'new', cwd: dir, model: 'opus' });
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/bot`, { name: 'New Bot', job: 'x' })).status, 200);
  const want = `~/.dreamshift/bots/new-bot-${t.id.slice(0, 6)}`;
  assert.equal(store.getTask(t.id)!.bot!.dir, want);
  assert.ok(fs.statSync(path.join(dir, want.slice(2))).isDirectory(), 'made in the moved folder');
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${before.id}/bot`, { name: 'Old Bot renamed' })).status, 200);
  assert.equal(store.getTask(before.id)!.bot!.dir, oldDir, 'an existing Bot keeps its folder');
  assert.ok(fs.statSync(path.join(dir, oldDir.slice(2))).isDirectory(), 'and it is still there through the link');
});
