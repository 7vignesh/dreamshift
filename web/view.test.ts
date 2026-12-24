import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { botAway, fixedBotListed, needsYou, needsYouShown, quietAway, scheduledTasks, viewFor, viewOf, type View, type ViewTask } from './view.ts';

type Case = { name: string; task: Omit<ViewTask, 'remindAt' | 'workflow'> & { remindIn?: number; workflow?: boolean; bot?: boolean }; view: string };
const { cases } = JSON.parse(fs.readFileSync(new URL('./view.cases.json', import.meta.url), 'utf8')) as { cases: Case[] };

const NOW = 1_800_000_000_000;
const taskOf = ({ remindIn, workflow, bot, ...t }: Case['task']): ViewTask & { bot?: object } => ({
  ...t,
  ...(bot ? { bot: {} } : {}),
  remindAt: remindIn === undefined ? null : NOW + remindIn * 1000,
  workflow: workflow ? { jobs: [{ id: 'j', cron: '0 9 5 12 *', prompt: '', nextRunAt: NOW + 86_400_000 }] } : null,
});

/** The list it shows in, "bots" for a Bot that lives only in the Bots section (Bots on, no search). */
const listOf = (t: ViewTask & { bot?: object }): View | 'bots' => {
  const v = viewOf(t, NOW);
  return botAway(t, v, true) ? 'bots' : v;
};
for (const c of cases) test(`view: ${c.name}`, () => assert.equal(listOf(taskOf(c.task)), c.view));

test('view: a Bot shows in Workflows when Bots are off for the person', () => {
  const t = taskOf({ status: 'input', busy: false, pending: null, workflow: true, bot: true });
  assert.equal(botAway(t, viewOf(t, NOW), false), false);
});

test('view: a schedule never hides an agent at work (the bug of 28.11.)', () => {
  const run = taskOf({ status: 'working', busy: true, pending: null, workflow: true });
  assert.equal(viewOf(run, NOW), 'working');
  assert.equal(viewOf({ ...run, busy: false }, NOW), 'working', 'between its own turns');
  assert.equal(viewOf({ ...run, busy: false, status: 'input' }, NOW), 'workflows', 'idle between runs');
});

test('needsYou: not while the agent works, unless a card is open', () => {
  assert.equal(needsYou({ status: 'working', busy: false, pending: 'done' }), false);
  assert.equal(needsYou({ status: 'input', busy: true, pending: 'done' }), false);
  assert.equal(needsYou({ status: 'working', busy: true, pending: null, asking: true }), true);
  assert.equal(needsYou({ status: 'input', busy: false, pending: 'reply' }), false);
  assert.equal(needsYou({ status: 'archived', busy: false, pending: 'ask' }), true);
});

test('needsPerson: a Bot asks its manager (default the owner), or everyone on its team', async () => {
  const { needsPerson, inBotTeam } = await import('./view.ts');
  const plain = { owner: 'tim' };
  assert.equal(needsPerson(plain, 'tim'), true);
  assert.equal(needsPerson(plain, 'janik'), false);
  const bot = { owner: 'tim', bot: { team: ['janik'] } };
  assert.equal(needsPerson(bot, 'tim'), true, 'default manager: the owner');
  assert.equal(needsPerson(bot, 'janik'), false);
  assert.equal(inBotTeam(bot, 'janik'), true);
  assert.equal(inBotTeam(bot, 'nina'), false);
  const managed = { owner: 'tim', bot: { team: ['janik'], manager: 'janik' } };
  assert.equal(needsPerson(managed, 'janik'), true);
  assert.equal(needsPerson(managed, 'tim'), false, 'the owner is not asked when someone else manages it');
  const all = { owner: 'tim', bot: { team: ['janik'], notify: 'team' as const } };
  assert.equal(needsPerson(all, 'tim'), true);
  assert.equal(needsPerson(all, 'janik'), true);
  assert.equal(needsPerson(all, 'nina'), false);
  assert.equal(needsPerson({ owner: undefined }, 'anyone'), true, 'a task without an owner is shared');
  const started = { owner: 'tim', followers: ['janik'] };
  assert.equal(needsPerson(started, 'janik'), true, 'a task a Bot started asks its followers too');
  assert.equal(needsPerson(started, 'tim'), true);
  assert.equal(needsPerson(started, 'nina'), false);
});

test('quietAway: the nightly care task is out of Needs you and Working unless it has a card or a failure', () => {
  const run = taskOf({ status: 'working', busy: true, pending: null, workflow: true });
  const idle = taskOf({ status: 'input', busy: false, pending: null, workflow: true });
  const report = taskOf({ status: 'input', busy: false, pending: 'done', workflow: true });
  const quiet = (t: ViewTask, extra: Partial<ViewTask> = {}) => ({ ...t, ...extra, quiet: true });
  assert.equal(quietAway(quiet(run), viewOf(run, NOW)), true, 'a run at work');
  assert.equal(quietAway(quiet(report), viewOf(report, NOW)), true, 'a report to read');
  assert.equal(quietAway(quiet(idle), viewOf(idle, NOW)), false, 'idle: in Scheduled');
  const card = quiet(report, { pending: 'ask', asking: true });
  assert.equal(quietAway(card, viewOf(card, NOW)), false, 'the morning card shows in Needs you');
  const err = quiet(report, { pending: 'error' });
  assert.equal(quietAway(err, viewOf(err, NOW)), false, 'a failure shows');
  assert.equal(quietAway(report, viewOf(report, NOW)), false, 'a normal task is never hidden');
});

test('needsYouShown: Scheduled does not count the nightly care task as needing the person until it has something', () => {
  // The task as it is made on a fresh install: its intro as a report, the first run tonight (server retro.ts).
  const report = taskOf({ status: 'input', busy: false, pending: 'done', workflow: true });
  const quiet = (t: ViewTask, extra: Partial<ViewTask> = {}) => ({ ...t, ...extra, quiet: true });
  assert.equal(needsYouShown(quiet(report), NOW), false, 'the quiet report');
  assert.equal(needsYouShown(quiet(report, { pending: 'ask', asking: true }), NOW), true, 'the morning card');
  assert.equal(needsYouShown(quiet(report, { pending: 'error' }), NOW), true, 'a failure');
  assert.equal(needsYouShown(report, NOW), true, 'any other workflow with a report');
});

test('scheduledTasks: a chat with a schedule is on the Scheduled page from every list, also from Later', () => {
  const idle = taskOf({ status: 'input', busy: false, pending: null, workflow: true });
  const later = taskOf({ status: 'input', busy: false, pending: null, workflow: true, remindIn: 3600 });
  const plain = taskOf({ status: 'input', busy: false, pending: null, remindIn: 3600 });
  const bot = taskOf({ status: 'input', busy: false, pending: 'done', workflow: true, bot: true });
  assert.equal(viewOf(later, NOW), 'reminders');
  // `idle` comes in twice (its list and the quiet ones): one row.
  assert.deepEqual(scheduledTasks({ input: [bot], working: [], workflows: [idle], reminders: [later, plain] }, [idle]), [idle, later]);
});

test('a fixed Bot (assistant, Inbox manager) has a row only while it works or needs the person', () => {
  const NOW = 1_800_000_000_000;
  const jobs = { jobs: [{ nextRunAt: NOW + 60_000 }] } as ViewTask['workflow'];
  const idle: ViewTask = { status: 'input', busy: false, pending: null, workflow: jobs };
  assert.equal(fixedBotListed(idle, NOW), false, 'idle between its routines');
  assert.equal(fixedBotListed({ ...idle, pending: 'reply' }, NOW), false, 'a reply: read in the messenger or the Inbox');
  assert.equal(fixedBotListed({ ...idle, status: 'working', busy: true }, NOW), true, 'at work');
  assert.equal(fixedBotListed({ ...idle, pending: 'ask', asking: true }, NOW), true, 'an open card');
  assert.equal(fixedBotListed({ ...idle, pending: 'error' }, NOW), true, 'an error');
  assert.equal(fixedBotListed({ ...idle, workflow: undefined, pending: 'reply' }, NOW), false, 'the Inbox manager after a round');
});

test('viewFor: a teammate’s task offered to me is in my Needs you, wherever it is for its owner', () => {
  const base = { owner: 'ana', status: 'archived', busy: false, pending: null } as const;
  const offered = { ...base, ownerOffer: { to: 'ben' } };
  assert.equal(viewFor(offered as never, 'ben'), 'input');
  assert.equal(viewFor(offered as never, 'ana'), 'archived', 'the owner sees it where it is');
  assert.equal(viewFor({ ...offered, status: 'working', busy: true } as never, 'ben'), 'input');
  assert.equal(viewFor({ ...offered, status: 'input', remindAt: Date.now() + 60_000 } as never, 'ben'), 'input');
  assert.equal(viewFor({ ...base, ownerOffer: { to: 'ben', taken: true } } as never, 'ben'), 'archived', 'taken: it moves soon');
  assert.equal(viewFor(offered as never, null), 'archived', 'single-user');
});
