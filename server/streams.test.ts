// Work streams: the old Coordinator tasks are archived (never deleted); two tasks that collide get one "Merge?"
// card (no spam, "Keep separate" is remembered); Merge hands the state over and archives; a split goes only through
// the "Split?" card (agents start no tasks on their own); "Keep together" is remembered. No Claude Code runs: every turn
// ends at once with an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-streams-'));
const data = path.join(dir, 'data');
const homes = path.join(dir, 'home');
const annHome = path.join(homes, 'td-ann');
for (const d of [data, path.join(data, 'events'), annHome, path.join(homes, 'td-bob')]) fs.mkdirSync(d, { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_PEOPLE_HOME = homes;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_MOBILE = '0';
for (const k of Object.keys(process.env)) if (k.startsWith('TASKDESK_ACCOUNT_')) delete process.env[k];

const person = (id: string, name: string, admin: boolean) => ({
  id,
  name,
  logins: [`${id}@example.com`],
  linuxUser: `td-${id}`,
  admin,
  git: { name, email: `${id}@example.com` },
  gateway: { port: 7400 },
  accountOrder: [],
  allowAgentWake: 'no',
});
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann', true), person('bob', 'Bob', false)] }));

import type { ChatEvent } from './store.ts';
const store = await import('./store.ts');
const s = await import('./streams.ts');
const { dreamshiftTools, callApi, resolveSelfPath } = await import('./tools.ts');
const { register } = await import('./routes/tasks.ts');
const { Router } = await import('./routes/router.ts');
const { Readable } = await import('node:stream');
const { send, stateFileOf } = await import('./runner.ts');
const issues = await import('./issues.ts');

// Below the last top-level await: a test above one lets --test-force-exit end the file before the others are registered.
test('oneLine keeps a whole emoji at its length limit, the underscores of names and a * of the text', () => {
  assert.equal(s.oneLine(`${'a'.repeat(158)}📅tail`), `${'a'.repeat(158)}…`);
  assert.equal(s.oneLine('short'), 'short');
  assert.equal(s.oneLine('**Renamed** `parse_config` in [the PR](https://example.com/my_branch)'), 'Renamed parse_config in the PR');
  assert.equal(s.oneLine('- run `rm *.tmp` in *build*'), 'run rm *.tmp in build');
});

type AskEv = Extract<ChatEvent, { kind: 'ask' }>;
const settle = () => new Promise((r) => setTimeout(r, 80));
const ann = { person: 'ann', actor: { kind: 'person' as const, person: 'ann' } };
const cards = (id: string) => store.getEvents(id).filter((e): e is AskEv => e.kind === 'ask' && !!e.proposal);
const acts = (id: string) => store.getEvents(id).flatMap((e) => (e.kind === 'activity' ? [e] : []));
const statuses = (id: string) => store.getEvents(id).filter((e) => e.kind === 'status').map((e) => (e.kind === 'status' ? e.text : ''));

async function reply(taskId: string, text: string, askId?: string, ctx: unknown = ann) {
  const r = new Router();
  register(r);
  const raw = JSON.stringify({ text, mode: 'continue', ...(askId ? { askId } : {}) });
  const url = `/api/tasks/${taskId}/reply`;
  const req = Object.assign(Readable.from([Buffer.from(raw)]), { method: 'POST', url, headers: {} });
  let status = 0;
  let out = '';
  const res = { headersSent: false, writeHead: (x: number) => ((status = x), res), setHeader: () => res, end: (x?: unknown) => ((out += x ?? ''), res) };
  await r.handle(ctx as never, req as never, res as never, new URL(`http://localhost${url}`));
  return { status, body: out ? JSON.parse(out) : null };
}

// A repository in Ann's home with a second worktree on another branch.
const repo = path.join(annHome, 'repo');
const wt = path.join(annHome, 'repo-wt');
fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wt'), { recursive: true });
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'wt')}\n`);
fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/feature\n');
fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');

const edit = (taskId: string, file: string) => store.addEvent(taskId, { kind: 'tool', name: 'Edit', summary: '', input: '', file });
const work = (title: string, cwd = repo) => store.createTask({ prompt: `Do: ${title}`, cwd, model: 'opus', title, owner: 'ann' });

test('workInfo and findConflicts: one work stream only on the same feature branch, close in time; the same file on two branches or the trunk is none', () => {
  const day = 86_400_000;
  const ev = (file: string, branch: string | null, at = 1, name = 'Edit') => ({ id: file + name + at, at, kind: 'tool' as const, name, summary: '', input: '', file, branch });
  const a = s.workInfo({ id: 'a', title: 'A', cwd: repo }, [ev(path.join(repo, 'src/x.ts'), 'main'), ev(path.join(repo, 'src/r.ts'), 'main', 1, 'Read')]);
  const b = s.workInfo({ id: 'b', title: 'B', cwd: repo }, [ev(path.join(wt, 'src/x.ts'), 'feature', 5), ev(path.join(wt, 'src/x.ts'), 'feature', 9)]);
  const c = s.workInfo({ id: 'c', title: 'C', cwd: repo }, [ev('src/y.ts', 'main'), ev('src/x.ts', 'main')]);
  const d = s.workInfo({ id: 'd', title: 'D', cwd: wt }, [ev('src/z.ts', 'feature', 2 * day), ev('src/x.ts', 'feature', 2 * day)]);
  const e = s.workInfo({ id: 'e', title: 'E', cwd: wt }, [ev('src/q.ts', 'feature', 30 * day)]);
  const f = s.workInfo({ id: 'f', title: 'F', cwd: repo }, [ev(path.join(wt, 'src/x.ts'), null)]);
  assert.deepEqual(a.edits, [{ repo: path.join(repo, '.git'), branch: 'main', trunk: true, file: 'src/x.ts', at: 1 }]);
  assert.deepEqual(b.edits, [{ repo: path.join(repo, '.git'), branch: 'feature', file: 'src/x.ts', at: 9 }], 'one edit per file, its last time');
  assert.deepEqual(
    s.findConflicts([a, b, c, d, e, f]).map((x) => [x.a, x.b, x.reason]),
    [['b', 'd', 'both change files on the branch feature (src/x.ts)']],
    'a–b: same file, other branches; a–c: both on the trunk; d–e: the branch again 4 weeks later; f: detached',
  );
});

test('the trunk is the origin\'s default branch too, whatever its name', async () => {
  const { isTrunk } = await import('./gitplace.ts');
  const git = path.join(repo, '.git');
  assert.equal(isTrunk(git, 'release'), false);
  fs.mkdirSync(path.join(git, 'refs', 'remotes', 'origin'), { recursive: true });
  fs.writeFileSync(path.join(git, 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/release\n');
  try {
    assert.equal(isTrunk(git, 'release'), true);
    assert.equal(isTrunk(git, 'master'), true);
    assert.equal(isTrunk(git, 'feature'), false);
    assert.equal(isTrunk(git, null), false);
  } finally {
    fs.rmSync(path.join(git, 'refs'), { recursive: true });
  }
});

test('merge card: one card in the newer task, a note in the older; no repeat, one card per person at a time', () => {
  const older = work('Pricing page');
  const newer = work('Pricing copy', wt);
  store.updateTask(older.id, { createdAt: Date.now() - 60_000 });
  store.updateTask(newer.id, { status: 'working', busy: true });
  edit(older.id, path.join(wt, 'src/pricing.ts'));
  edit(newer.id, path.join(wt, 'src/pricing.ts'));
  const t0 = Date.now() + 3600_000;
  assert.equal(s.checkCollisions(t0), 1);
  const [card] = cards(newer.id);
  assert.equal(card.question, 'Merge with “Pricing page”?');
  assert.deepEqual(card.proposal, { kind: 'merge', other: older.id });
  assert.deepEqual(card.options.map((o: { reply?: string }) => o.reply), ['merge', 'keep']);
  assert.equal(cards(older.id).length, 0);
  assert.match(statuses(older.id).at(-1) ?? '', /Same work stream as “Pricing copy”\? Both change files on the branch feature \(src\/pricing.ts\)/);
  assert.equal(s.checkCollisions(t0 + 11 * 60_000), 0, 'the open card is enough');
  assert.equal(s.checkCollisions(t0 + 2 * 24 * 3600_000), 0, 'still open: no second card');
  store.updateTask(newer.id, { status: 'input', busy: false });
});

test('merge card: never in a Bot\'s chat, where Merge would archive and end it', () => {
  // A worktree of its own, so only these two tasks share its branch (any two tasks on one branch collide).
  const wt2 = path.join(annHome, 'repo-wt2');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wt2'), { recursive: true });
  fs.mkdirSync(path.join(wt2, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt2, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'wt2')}\n`);
  fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'wt2', 'HEAD'), 'ref: refs/heads/feature2\n');
  fs.writeFileSync(path.join(repo, '.git', 'worktrees', 'wt2', 'commondir'), '../..\n');
  const bot = { name: 'Watcher', face: '🤖', job: 'Watch the pricing page', budget: 0, level: 1 as const, dir: '~/watcher', since: Date.now() };
  const older = work('Pricing page 2', wt2);
  const botChat = work('Pricing bot', wt2);
  // Both made in the same millisecond: the Bot is the newer one for sure, as the merge card's rule reads it.
  store.updateTask(botChat.id, { bot, status: 'working', busy: true, createdAt: older.createdAt + 1000 });
  edit(older.id, path.join(wt2, 'src/merge-bot.ts'));
  edit(botChat.id, path.join(wt2, 'src/merge-bot.ts'));
  // Ten days on, so the one-card-per-person gap cannot be the reason no card comes.
  assert.equal(s.checkCollisions(Date.now() + 10 * 24 * 3600_000), 0);
  assert.equal(cards(botChat.id).length, 0, 'no Merge card in the Bot\'s chat');
  assert.equal(cards(older.id).length, 0);
});

test('a typed message never answers a merge card, also with its id (the iPhone sends the open card\'s id)', async () => {
  const t = store.listTasks().find((x) => x.title === 'Pricing copy')!;
  await send(t.id, 'Looks good, go on.', 'continue', 'person', undefined, { person: 'ann' });
  await settle();
  assert.equal(cards(t.id)[0].answered, undefined);
  assert.equal((await reply(t.id, 'Keep going with the copy', cards(t.id)[0].id)).status, 200);
  await settle();
  assert.equal(cards(t.id)[0].answered, undefined);
  assert.equal(store.getTask(t.id)?.status !== 'archived', true);
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'user' && e.text === 'Keep going with the copy'));
});

test('Merge: the state goes to the other task, this one is archived with its chat and a link', async () => {
  const gone = store.listTasks().find((x) => x.title === 'Pricing copy')!;
  const into = store.listTasks().find((x) => x.title === 'Pricing page')!;
  store.addEvent(gone.id, { kind: 'done', summary: 'Copy for the three plans is written.', links: [{ label: 'PR #7', url: 'https://example.com/pr/7' }] });
  const card = cards(gone.id)[0];
  const bob = { person: 'bob', actor: { kind: 'person' as const, person: 'bob' } };
  assert.equal((await reply(gone.id, 'merge', card.id, bob)).status, 403, "a teammate cannot merge Ann's tasks");
  const r = await reply(gone.id, 'merge', card.id);
  assert.equal(r.status, 200);
  assert.equal(r.body.mergedInto, into.id);
  await settle();
  assert.equal(store.getTask(gone.id)?.status, 'archived');
  assert.ok(store.getEvents(gone.id).length > 3, 'nothing is lost');
  assert.deepEqual(acts(gone.id).map((e) => [e.act, e.text, e.ref?.id]), [['merge', 'Merged into', into.id]], 'a merge row with a link to the other task');
  assert.deepEqual(acts(into.id).map((e) => [e.act, e.text, e.ref?.id]), [['merge', 'Merged in', gone.id]], 'and one in the task that took it over');
  assert.equal(cards(gone.id)[0].answered, true);
  const handover = store.getEvents(into.id).find((e) => e.kind === 'user' && e.by === 'system');
  assert.ok(handover?.kind === 'user');
  assert.equal(handover.handover, true, 'the note moves the work on like the person\'s message (the done card closes)');
  assert.equal(handover.mode, 'continue', 'the agent works on: never a question only');
  for (const part of ['merged the chat “Pricing copy”', 'Goal: Do: Pricing copy', 'Done: Copy for the three plans is written.', 'branch feature', 'Changed on feature: src/pricing.ts', 'PR #7 https://example.com/pr/7']) {
    assert.ok(handover.text.includes(part), `handover has "${part}"`);
  }
  assert.equal((await reply(gone.id, 'merge', card.id)).status, 409, 'answered once');
});

test('Merge puts the open side chats away with their task, like Archive', async () => {
  const into = work('Invoice page');
  const gone = work('Invoice copy');
  const side = store.createTask({ prompt: 'Check the tone', cwd: repo, model: 'opus', title: 'Tone', owner: 'ann', sideOf: gone.id });
  s.proposeMerge(gone, into, 'same branch');
  assert.equal((await reply(gone.id, 'merge', cards(gone.id)[0].id)).status, 200);
  assert.equal(store.getTask(side.id)?.status, 'archived');
});

test('Merge hands over the messages the agent had not read yet, once', async () => {
  const into = work('Login page');
  const gone = work('Login colours');
  const say = (text: string) => store.addEvent(gone.id, { kind: 'user', text, by: 'person', mode: 'continue', queued: true })!;
  const kept = say('Use the dark blue, not the light one.');
  const second = say('And keep the old logo.');
  const cancelled = say('Make it pink.');
  store.patchEvent(gone.id, cancelled.id, { hidden: 'cancelled', queued: false });
  store.updateTask(gone.id, { unread: [kept, second, cancelled].map((e) => ({ text: (e as { text: string }).text, evIds: [e.id] })) });
  s.proposeMerge(gone, into, 'same branch');
  assert.equal((await reply(gone.id, 'merge', cards(gone.id)[0].id)).status, 200);

  const got = store.getEvents(into.id).flatMap((e) => (e.kind === 'user' && e.text.includes(gone.id) ? [e.text] : []));
  assert.equal(got.length, 1);
  assert.match(got[0], /Use the dark blue, not the light one\.\n\nAnd keep the old logo\./);
  assert.ok(!got[0].includes('pink'), 'a cancelled message stays cancelled');
  // Brought back from the archive, this task does not read them a second time.
  assert.deepEqual(store.getTask(gone.id)?.unread ?? [], []);
  assert.ok(store.getEvents(gone.id).every((e) => e.kind !== 'user' || !e.queued), 'no bubble says Queued for ever');
});

test('Merge keeps both schedules, paused jobs and the original state file', async () => {
  const into = work('Weekly report');
  const gone = work('Daily checks');
  const nextRunAt = Date.now() + 3_600_000;
  const weekly = { id: '11111111', cron: '0 17 * * 1', prompt: 'Weekly report', nextRunAt };
  const daily = { id: '22222222', cron: '0 9 * * *', prompt: 'Daily check', nextRunAt, fresh: true, tz: 'Europe/Berlin' };
  const paused = { id: '33333333', cron: '0 11 * * *', prompt: 'Paused check', nextRunAt, paused: Date.now(), failures: 3, stateTaskId: 'aaaaaaaa' };
  const file = stateFileOf(gone, daily.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'last report 42');
  // The paused job went through an earlier merge, and its file is still in the old ~/.claude folder.
  const legacy = path.join(path.dirname(file), '../../.claude/workflow-state', `${paused.stateTaskId}-${paused.id}.md`);
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, 'paused at 7');
  store.updateTask(into.id, { workflow: { jobs: [weekly] } });
  store.updateTask(gone.id, { workflow: { jobs: [daily, paused] } });
  s.proposeMerge(gone, into, 'same branch');
  const card = cards(gone.id)[0];
  assert.equal((await reply(gone.id, 'merge', card.id)).status, 200);
  assert.equal(store.getTask(gone.id)?.workflow, null);
  assert.equal((await reply(gone.id, 'merge', card.id)).status, 409);
  const jobs = store.getTask(into.id)!.workflow!.jobs;
  assert.deepEqual(jobs, [weekly, { ...daily, stateTaskId: gone.id }, paused]);
  const moved = jobs[1];
  assert.equal(fs.readFileSync(stateFileOf(into, moved.id, moved.stateTaskId), 'utf8'), 'last report 42');
  assert.equal(stateFileOf(into, jobs[2].id, jobs[2].stateTaskId), legacy);
});

test('Merge refuses a schedule conflict before answering the card or archiving the task', async () => {
  const into = work('Morning report');
  const gone = work('Morning checks');
  const report = { id: '11111111', cron: '0 9 * * *', prompt: 'Report', nextRunAt: Date.now() + 3_600_000 };
  const check = { ...report, id: '22222222', prompt: 'Check' };
  store.updateTask(into.id, { workflow: { jobs: [report] } });
  store.updateTask(gone.id, { workflow: { jobs: [check] } });
  s.proposeMerge(gone, into, 'same branch');
  const card = cards(gone.id)[0];
  assert.equal((await reply(gone.id, 'merge', card.id)).status, 409);
  assert.ok(!cards(gone.id)[0].answered);
  assert.notEqual(store.getTask(gone.id)?.status, 'archived');
  assert.deepEqual(store.getTask(gone.id)?.workflow?.jobs, [check]);
  assert.deepEqual(store.getTask(into.id)?.workflow?.jobs, [report]);

  // Older chats can have the same five fields with different spacing.
  const spaced = { ...check, cron: ' 0  9 *\t* * ' };
  store.updateTask(gone.id, { workflow: { jobs: [spaced] } });
  assert.equal((await reply(gone.id, 'merge', card.id)).status, 409);
  assert.ok(!cards(gone.id)[0].answered);
  assert.notEqual(store.getTask(gone.id)?.status, 'archived');
  assert.deepEqual(store.getTask(gone.id)?.workflow?.jobs, [spaced]);
  assert.deepEqual(store.getTask(into.id)?.workflow?.jobs, [report]);

  const sameId = { ...check, id: report.id, cron: '0 11 * * *' };
  store.updateTask(gone.id, { workflow: { jobs: [sameId] } });
  assert.equal((await reply(gone.id, 'merge', card.id)).status, 409);
  assert.ok(!cards(gone.id)[0].answered);
  assert.deepEqual(store.getTask(gone.id)?.workflow?.jobs, [sameId]);
});

test('Merge: a to-do the merged chat was doing goes on in the other chat; it is not Done, and what waits for it does not start', async () => {
  issues.watchTasks();
  const into = work('Checkout flow');
  const gone = work('Checkout payment step');
  const me = { person: 'ann' };
  const step = issues.addIssue(me, { text: 'Add the payment step' });
  issues.startedByAgent('ann', step.id, gone.id);
  const release = issues.addIssue(me, { text: 'Release the checkout', blockedBy: [step.key], agentWhenReady: true });
  s.proposeMerge(gone, into, 'same branch');
  assert.equal((await reply(gone.id, 'merge', cards(gone.id)[0].id)).status, 200);
  assert.equal(store.getTask(gone.id)?.status, 'archived');
  await settle();
  const now = (key: string) => issues.findIssue('ann', key)!;
  assert.equal(now(step.key).status, 'progress', 'its work goes on in the other chat');
  assert.equal(now(step.key).agentTask, into.id);
  assert.equal(now(release.key).agentTask, undefined, 'no agent started what waits for it');
  assert.equal(now(release.key).agentWhenReady, true);
  // Once the other chat is done, so is the to-do, and what waits for it starts.
  issues.issuesDone(into.id);
  assert.equal(now(step.key).status, 'done');
  await until('the waiting to-do starts', () => now(release.key).agentTask);
});

test('Keep separate: that pair never gets a card again', async () => {
  for (const t of store.listTasks()) if (t.status !== 'archived') store.updateTask(t.id, { status: 'archived', busy: false });
  const a = work('Login fix');
  const b = work('Login copy');
  store.updateTask(a.id, { createdAt: Date.now() - 60_000, status: 'working', busy: true });
  edit(a.id, path.join(wt, 'src/login.ts'));
  edit(b.id, path.join(wt, 'src/login.ts'));
  const t0 = Date.now() + 5 * 3600_000;
  assert.equal(s.checkCollisions(t0), 1);
  const card = cards(b.id)[0];
  assert.deepEqual(card.proposal, { kind: 'merge', other: a.id });
  assert.equal((await reply(b.id, 'keep', card.id)).status, 200);
  assert.equal(cards(b.id)[0].answered, true);
  assert.equal(s.checkCollisions(t0 + 3 * 24 * 3600_000), 0);
  s.resetStreams(); // the decision is on disk, not only in memory
  assert.equal(s.checkCollisions(t0 + 4 * 24 * 3600_000), 0);
  store.updateTask(a.id, { status: 'archived', busy: false });
  store.updateTask(b.id, { status: 'archived' });
});

test('agents start no tasks on their own: no new_task tool, a split goes through the card', () => {
  const t = work('Website and billing');
  const tools = dreamshiftTools(t.id, () => ({ ask: null, done: null }));
  const names = tools.map((x) => x.name);
  assert.ok(!names.includes('new_task'));
  assert.ok(names.includes('propose_split'));
});

test('Split: one card per part, no repeat of an open one; Split starts the task with the brief and tells the agent', async () => {
  const t = store.listTasks().find((x) => x.title === 'Website and billing')!;
  const split = dreamshiftTools(t.id, () => ({ ask: null, done: null })).find((x) => x.name === 'propose_split')!;
  const before = store.listTasks().length;
  const r1 = await split.handler({ title: 'Billing export', brief: 'Build the CSV export of invoices in src/billing.', reason: 'Billing is another area than the website.' });
  assert.equal(r1.isError, undefined);
  assert.equal(store.listTasks().length, before, 'no task yet: only the card');
  const card = cards(t.id)[0];
  assert.equal(card.question, 'Split “Billing export” into its own chat?');
  assert.match(card.context ?? '', /The new chat's brief: Build the CSV export of invoices in src\/billing\./);
  assert.deepEqual(card.options.map((o: { reply?: string }) => o.reply), ['split', 'together']);
  const again = await split.handler({ title: 'Billing export', brief: 'x', reason: 'y' });
  assert.equal(again.isError, true, 'the same part is not asked twice while its card is open');
  const r2 = await split.handler({ title: 'Docs', brief: 'Write the docs.', reason: 'Docs are another area.' });
  assert.equal(r2.isError, undefined, 'another part gets its own card at once');
  const r = await reply(t.id, 'split', card.id);
  assert.equal(r.status, 200);
  const next = store.getTask(r.body.newTaskId)!;
  assert.equal(next.title, 'Billing export');
  assert.equal(next.owner, 'ann');
  assert.equal(next.cwd, t.cwd);
  assert.equal(next.parentTaskId, t.id);
  assert.match(next.prompt, /^Build the CSV export of invoices in src\/billing\.\n\n\(Split off from the Dreamshift chat “Website and billing”/);
  assert.deepEqual(acts(t.id).map((e) => [e.act, e.text, e.ref?.id]), [['split', 'Split off', next.id]], 'a split row in this task');
  assert.deepEqual(acts(next.id).map((e) => [e.act, e.text, e.ref?.id]), [['split', 'Split off from', t.id]], 'and in the new one');
  await settle();
  // The agent was idle: it hears it with its next turn.
  assert.match((store.getTask(t.id)?.notes ?? []).join(''), /split “Billing export” off/);
  const r3 = await split.handler({ title: 'Tests', brief: 'Add tests.', reason: 'Tests are their own stream.' });
  assert.equal(r3.isError, undefined, 'no waiting time between proposals');
});

test('An agent never clicks Merge or Split on its own card through api (#6242)', async () => {
  const into = work('Agent merge target');
  const t = work('Agent merge source');
  s.proposeMerge(t, into, 'same branch');
  await dreamshiftTools(t.id, () => ({ ask: null, done: null })).find((x) => x.name === 'propose_split')!.handler({ title: 'Agent split', brief: 'Do it.', reason: 'Other area.' });
  const [merge, split] = [cards(t.id).find((c) => c.proposal?.kind === 'merge')!, cards(t.id).find((c) => c.proposal?.kind === 'split')!];
  const before = store.listTasks().length;
  // The task's own agent (multiplayer actor) and the single-user form (via the task): both are the agent.
  for (const ctx of [{ person: 'ann', actor: { kind: 'agent' as const, taskId: t.id, person: 'ann' }, via: t.id }, { person: 'ann', actor: { kind: 'person' as const, person: 'ann' }, via: t.id }]) {
    for (const [picked, card] of [['merge', merge], ['split', split]] as const) {
      assert.equal((await callApi(ctx as never, 'POST', resolveSelfPath('/api/tasks/self/reply', t.id), { text: picked, askId: card.id, mode: 'continue' })).status, 403, `${picked} by the agent`);
    }
  }
  assert.equal(store.getTask(t.id)?.status !== 'archived', true, 'not merged');
  assert.equal(store.listTasks().length, before, 'no chat started');
  assert.ok(cards(t.id).every((c) => !c.answered), 'both cards stay open');
});

test('Keep together: remembered for that part of that task', async () => {
  const t = work('App and docs');
  const split = dreamshiftTools(t.id, () => ({ ask: null, done: null })).find((x) => x.name === 'propose_split')!;
  await split.handler({ title: 'Docs site', brief: 'Write the docs site.', reason: 'Docs are another area.' });
  const card = cards(t.id)[0];
  assert.equal((await reply(t.id, 'together', card.id)).status, 200);
  assert.equal(cards(t.id)[0].answered, true);
  // The pick stays on the card: its folded line shows "Keep together" on the right (#5734).
  assert.equal((cards(t.id)[0] as { chosen?: number }).chosen, 1);
  assert.deepEqual(acts(t.id).map((e) => [e.act, e.text]), [['kept', 'Kept “Docs site” in this chat (no split)']]);
  s.resetStreams(); // also after a restart (the decision is on disk)
  const again = await split.handler({ title: 'docs site', brief: 'Write the docs site.', reason: 'Docs are another area.' });
  assert.equal(again.isError, true);
  assert.match(again.content[0].text, /keeps “docs site” in this chat/);
});

test('Follow-ups in the same task (a setting of the person): no split card, and a "new" next step goes on here', async () => {
  const { saveSettings } = await import('./settings.ts');
  saveSettings({ sameTask: true }, 'ann');
  try {
    const t = work('Shop texts');
    const tools = dreamshiftTools(t.id, () => ({ ask: null, done: null }));
    const r = await tools.find((x) => x.name === 'propose_split')!.handler({ title: 'Test box', brief: 'Build it.', reason: 'Product work.' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /keeps follow-ups in the same chat/);
    assert.equal(cards(t.id).length, 0, 'no card');
    await tools.find((x) => x.name === 'report_done')!.handler({
      summary: 'Done.',
      next_steps: [
        { label: 'Build the test box', description: 'A product change.', kind: 'new', prompt: 'Build the test box in src/box.' },
        { label: 'Check again', description: 'Look once more.', kind: 'here', reply: 'Check again.' },
      ],
    });
    const done = store.getEvents(t.id).filter((e) => e.kind === 'done').at(-1) as { nextSteps?: { kind: string; reply?: string; prompt?: string }[] };
    assert.deepEqual(
      done.nextSteps?.map((x) => [x.kind, x.reply, x.prompt]),
      [
        ['here', 'Build the test box in src/box.', undefined],
        ['here', 'Check again.', undefined],
      ],
    );
  } finally {
    saveSettings({ sameTask: false }, 'ann');
  }
});

async function post(taskId: string, action: string, body: Record<string, unknown>, ctx: unknown) {
  const r = new Router();
  register(r);
  const url = `/api/tasks/${taskId}/${action}`;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url, headers: {} });
  let status = 0;
  let out = '';
  const res = { headersSent: false, writeHead: (x: number) => ((status = x), res), setHeader: () => res, end: (x?: unknown) => ((out += x ?? ''), res) };
  await r.handle(ctx as never, req as never, res as never, new URL(`http://localhost${url}`));
  return { status, body: out ? JSON.parse(out) : null };
}

test('Mac card: only the owner answers; Don’t run tells the agent; Always switches the setting on and queues it', async () => {
  const mc = await import('./macchannel.ts');
  const t = work('Mac step');
  const c1 = mc.askMacCard(t.id, 'Check macOS', { label: 'Command', command: 'sw_vers', where: 'mac' }, true);
  const bob = { person: 'bob', actor: { kind: 'person' as const, person: 'bob' } };
  assert.equal((await reply(t.id, 'mac-run', c1.id, bob)).status, 403, 'another person never approves');
  assert.equal((await reply(t.id, 'mac-no', c1.id)).status, 200);
  await settle();
  assert.equal((store.getEvents(t.id).find((e) => e.id === c1.id) as AskEv).answered, true);
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'user' && /did not let this run on their Mac/.test(e.text)));
  const c2 = mc.askMacCard(t.id, 'Check macOS', { label: 'Command', command: 'sw_vers', where: 'mac' }, true);
  assert.equal(mc.macAuto('ann').on, false);
  const r = await reply(t.id, 'mac-always', c2.id);
  assert.deepEqual(r.body, { mac: 'queued' }, 'the Mac is offline: it waits');
  assert.equal(mc.macAuto('ann').on, true);
  assert.equal(mc.macAuto('bob').on, false);
  mc.setMacAuto('ann', false);
});

test('An agent never answers its own Mac or move card: not through api, not with Always', async () => {
  const mc = await import('./macchannel.ts');
  fs.writeFileSync(path.join(data, 'mac.json'), JSON.stringify({ macs: { ann: { id: 'nMac', name: 'anns-mac', pairedAt: 1 } }, pending: {} }));
  const t = work('Agent on the Mac');
  // The task's own agent (multiplayer actor) and the single-user form (actor system, via the task): both are the agent.
  const agents = [
    { person: 'ann', actor: { kind: 'agent' as const, taskId: t.id, person: 'ann' }, via: t.id },
    { person: 'ann', actor: { kind: 'person' as const, person: 'ann' }, via: t.id },
  ];
  const self = (picked: string, askId: string, ctx: (typeof agents)[number]) =>
    callApi(ctx as never, 'POST', resolveSelfPath('/api/tasks/self/reply', t.id), { text: picked, askId, mode: 'continue' });
  const macCard = mc.askMacCard(t.id, 'Check macOS', { label: 'Command', command: 'sw_vers', where: 'mac' }, true);
  assert.equal((await post(t.id, 'place', { place: 'my-mac' }, agents[0])).status, 202);
  const moveCard = cards(t.id).find((x) => x.proposal?.kind === 'move')!;
  for (const ctx of agents) {
    for (const [picked, card] of [['mac-run', macCard], ['mac-always', macCard], ['move', moveCard], ['move-always', moveCard]] as const) {
      assert.equal((await self(picked, card.id, ctx)).status, 403, `${picked} by the agent`);
    }
  }
  assert.equal(mc.macAuto('ann').on, false, 'Always stays off');
  assert.equal(store.getTask(t.id)?.place, undefined, 'not moved');
  assert.ok(!(store.getEvents(t.id).find((e) => e.id === macCard.id) as AskEv).answered, 'the Mac card stays open');
  assert.ok(!(store.getEvents(t.id).find((e) => e.id === moveCard.id) as AskEv).answered, 'the move card stays open');
  // The owner's own click still works.
  assert.equal((await reply(t.id, 'mac-run', macCard.id)).status, 200);
  assert.equal(mc.macAuto('ann').on, false);
  patchAnswered(t.id, moveCard.id);
});

test('Move to the Mac: a card while the setting is off, at once (and logged) while it is on', async () => {
  const mc = await import('./macchannel.ts');
  fs.writeFileSync(path.join(data, 'mac.json'), JSON.stringify({ macs: { ann: { id: 'nMac', name: 'anns-mac', pairedAt: 1 } }, pending: {} }));
  const t = work('Needs the Mac');
  const agentCtx = { person: 'ann', actor: { kind: 'agent' as const, taskId: t.id, person: 'ann' } };
  const a = await post(t.id, 'place', { place: 'my-mac' }, agentCtx);
  assert.equal(a.status, 202);
  assert.equal(store.getTask(t.id)?.place, undefined, 'not moved yet');
  const card = cards(t.id).find((x) => x.proposal?.kind === 'move')!;
  assert.ok(card.options.some((o) => o.reply === 'move-always'));
  patchAnswered(t.id, card.id);
  mc.setMacAuto('ann', true);
  const b = await post(t.id, 'place', { place: 'my-mac' }, agentCtx);
  assert.equal(b.status, 200);
  assert.equal(store.getTask(t.id)?.place, 'my-mac');
  assert.match(mc.macLog('ann')[0].command, /move the chat to/);
  // An agent of another person's task never moves Ann's task without the card.
  const t2 = work('Ann again');
  const bobAgent = { person: 'bob', actor: { kind: 'agent' as const, taskId: 'x', person: 'bob' } };
  assert.notEqual((await post(t2.id, 'place', { place: 'my-mac' }, bobAgent)).status, 200);
  assert.equal(store.getTask(t2.id)?.place, undefined);
  mc.setMacAuto('ann', false);
});

const patchAnswered = (taskId: string, id: string) => store.patchEvent(taskId, id, { answered: true });

test('an edit keeps the branch it was made on: a shared checkout switched later is no collision', () => {
  const a = work('Stamp A');
  edit(a.id, path.join(repo, 'src/one.ts'));
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/other\n');
  try {
    const b = work('Stamp B');
    edit(b.id, path.join(repo, 'src/two.ts'));
    const ia = s.workInfo(a);
    const ib = s.workInfo(b);
    assert.equal(ia.edits[0].branch, 'main');
    assert.equal(ib.edits[0].branch, 'other');
    assert.equal(s.findConflicts([ia, ib]).length, 0);
  } finally {
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  }
});

test('an edit from before the branch stamp has no branch: no collision through the checkout\'s branch now', () => {
  const old = { id: 'old', at: 1, kind: 'tool' as const, name: 'Edit', summary: '', input: '', file: path.join(repo, 'src/w.ts') };
  const now = { id: 'now', at: 2, kind: 'tool' as const, name: 'Edit', summary: '', input: '', file: path.join(repo, 'src/v.ts'), branch: 'main' };
  const a = s.workInfo({ id: 'a', title: 'A', cwd: repo }, [old]);
  const b = s.workInfo({ id: 'b', title: 'B', cwd: repo }, [now]);
  assert.equal(a.edits[0].branch, null);
  assert.equal(s.findConflicts([a, b]).length, 0);
  // The same file is no collision either: without a branch nothing says it is one work stream.
  const c = s.workInfo({ id: 'c', title: 'C', cwd: repo }, [{ ...now, file: path.join(repo, 'src/w.ts') }]);
  assert.equal(s.findConflicts([a, c]).length, 0);
});

test('the WhatsApp chat never gets a merge card', () => {
  const chat = work('Chat');
  store.updateTask(chat.id, { channel: 'whatsapp', status: 'working' });
  const other = work('Other');
  store.updateTask(other.id, { status: 'working' });
  edit(chat.id, path.join(wt, 'src/chat.ts'));
  edit(other.id, path.join(wt, 'src/chat.ts'));
  s.checkCollisions(Date.now() + 10 * 86_400_000);
  for (const t of [chat, other]) assert.equal(store.getEvents(t.id).some((e) => e.kind === 'ask' && e.proposal?.kind === 'merge' && (e.proposal.other === chat.id || e.proposal.other === other.id)), false);
});

test('two tasks on their own branches that change the same hub file get no card; an open card of an older rule closes', () => {
  for (const t of store.listTasks()) if (t.status !== 'archived') store.updateTask(t.id, { status: 'archived', busy: false });
  const git = path.join(repo, '.git');
  fs.mkdirSync(path.join(git, 'worktrees', 'inbox'), { recursive: true });
  const wt2 = path.join(annHome, 'repo-inbox');
  fs.mkdirSync(path.join(wt2, 'web'), { recursive: true });
  fs.writeFileSync(path.join(wt2, '.git'), `gitdir: ${path.join(git, 'worktrees', 'inbox')}\n`);
  fs.writeFileSync(path.join(git, 'worktrees', 'inbox', 'HEAD'), 'ref: refs/heads/inbox\n');
  fs.writeFileSync(path.join(git, 'worktrees', 'inbox', 'commondir'), '../..\n');
  fs.mkdirSync(path.join(wt, 'web'), { recursive: true });
  const chrome = work('Chrome bridge', wt);
  const inbox = work('Inbox mockups', wt2);
  store.updateTask(chrome.id, { status: 'working', busy: true });
  store.updateTask(inbox.id, { createdAt: Date.now() - 60_000, status: 'working', busy: true });
  edit(chrome.id, path.join(wt, 'web/App.tsx'));
  edit(inbox.id, path.join(wt2, 'web/App.tsx'));
  // A card an older rule put up (same file only).
  store.addEvent(chrome.id, { kind: 'ask', question: 'Merge with “Inbox mockups”?', options: [], links: [], commands: [], proposal: { kind: 'merge', other: inbox.id } });
  assert.equal(s.checkCollisions(Date.now() + 30 * 86_400_000), 0);
  const [card] = cards(chrome.id);
  assert.equal(card.answered, true);
  assert.equal(card.closed, s.STALE_MERGE);
  assert.equal(cards(inbox.id).length, 0);
  store.updateTask(chrome.id, { status: 'archived', busy: false });
  store.updateTask(inbox.id, { status: 'archived', busy: false });
});

test('candidates: only tasks that could make or close a card are read; the same conflicts as reading all', () => {
  type Task = import('./store.ts').Task;
  const day = 86_400_000;
  const now = 100 * day;
  const t = (id: string, extra: Partial<Task> = {}) => ({ id, title: id, cwd: '/w', status: 'input', busy: false, ...extra }) as Task;
  const edit = (branch: string, at: number) => ({ repo: '/r/.git', branch, file: 'x.ts', at });
  const infos: Record<string, import('./streams.ts').WorkInfo> = {
    a: { id: 'a', title: 'a', edits: [edit('feat', now)] },
    b: { id: 'b', title: 'b', edits: [edit('feat', now - day)] },
    old: { id: 'old', title: 'old', edits: [edit('feat', now - 40 * day)] },
    p: { id: 'p', title: 'p', edits: [edit('other', now - 50 * day)] },
    q: { id: 'q', title: 'q', edits: [edit('other', now - 50 * day)] },
  };
  const last: Record<string, number> = { a: now, b: now - day, old: now - 40 * day, p: now - 50 * day, q: now - 50 * day };
  const mine = [t('a', { status: 'working', busy: true }), t('b'), t('old'), t('p'), t('q')];
  const read: string[] = [];
  const info = (x: Task) => (read.push(x.id), infos[x.id]);
  const merge = (other: string) => [{ id: 'm', at: 1, kind: 'ask' as const, question: '', options: [], links: [], commands: [], proposal: { kind: 'merge' as const, other } }];
  const out = s.candidates(mine, info, (id) => last[id], (id) => (id === 'p' ? merge('q') : []));
  assert.deepEqual(out.map((w) => w.id), ['a', 'b', 'p', 'q'], '"old" has nothing near a working task’s edits and no card: not read');
  assert.deepEqual(read.sort(), ['a', 'b', 'p', 'q']);
  assert.deepEqual(s.findConflicts(out), s.findConflicts(Object.values(infos)), 'the same pairs as when every task is read');
  // Nothing works and no card is open: nothing is read.
  read.length = 0;
  assert.deepEqual(s.candidates(mine.map((x) => ({ ...x, busy: false, status: 'input' as const })), info, (id) => last[id], () => []), []);
  assert.deepEqual(read, []);
});

test('candidates: a task not read this time (null) waits for the next check; working tasks and open cards are always read', () => {
  type Task = import('./store.ts').Task;
  const t = (id: string, extra: Partial<Task> = {}) => ({ id, title: id, cwd: '/w', status: 'input', busy: false, ...extra }) as Task;
  const w = (id: string) => ({ id, title: id, edits: [{ repo: '/r/.git', branch: 'feat', file: 'x.ts', at: 10 }] });
  const musts: string[] = [];
  const out = s.candidates(
    [t('a', { busy: true, status: 'working' }), t('b'), t('p'), t('q')],
    (x, must) => (must ? (musts.push(x.id), w(x.id)) : null),
    () => 10,
    (id) => (id === 'p' ? [{ id: 'm', at: 1, kind: 'ask' as const, question: '', options: [], links: [], commands: [], proposal: { kind: 'merge' as const, other: 'q' } }] : []),
  );
  assert.deepEqual(out.map((x) => x.id), ['a', 'p', 'q']);
  assert.deepEqual(musts.sort(), ['a', 'p', 'q']);
});

test('cachedWorkInfo: a task’s chat is read again only after it changed (or after an hour)', () => {
  const t = store.createTask({ prompt: 'p', cwd: repo, model: 'm' });
  let made = 0;
  const make = () => (made++, { id: t.id, title: t.title, edits: [] });
  const now = Date.now();
  s.cachedWorkInfo(t, now, make);
  s.cachedWorkInfo(t, now + 1000, make);
  assert.equal(made, 1);
  const ev = store.addEvent(t.id, { kind: 'tool', name: 'Edit', summary: '', input: '{}' });
  s.cachedWorkInfo(t, now + 2000, make);
  assert.equal(made, 2, 'a new event');
  store.patchEvent(t.id, ev.id, { result: 'ok' });
  s.cachedWorkInfo(t, now + 3000, make);
  assert.equal(made, 3, 'a patch');
  s.cachedWorkInfo(t, now + 3000 + 3600_000, make);
  assert.equal(made, 4, 'after an hour');
});

test('side chats: never a merge pair with their own main task or a sibling; a collision with another task is the main task\'s', () => {
  const mainOf = s.mainsOf([{ id: 'm' }, { id: 's1', sideOf: 'm' }, { id: 's2', sideOf: 'm' }, { id: 'o' }, { id: 'lone', sideOf: 'gone' }]);
  const c = (a: string, b: string) => ({ a, b, reason: 'r', files: [] });
  const out = s.onMainTasks([c('m', 's1'), c('s1', 's2'), c('s1', 'o'), c('m', 'o'), c('lone', 'o')], mainOf);
  assert.deepEqual(out.map((x) => [x.a, x.b]), [['m', 'o'], ['lone', 'o']]);
});

test('a side chat at work counts for its main task: its collision gets a card while the main task waits', () => {
  for (const t of store.listTasks()) if (t.status !== 'archived') store.updateTask(t.id, { status: 'archived', busy: false });
  const main = work('Plans page', wt);
  const side = store.createTask({ prompt: 'Do: tests', cwd: wt, model: 'opus', title: 'Plans tests', owner: 'ann', sideOf: main.id });
  const other = work('Checkout flow', wt);
  store.updateTask(other.id, { createdAt: main.createdAt - 60_000, status: 'input', busy: false });
  store.updateTask(main.id, { status: 'input', busy: false });
  store.updateTask(side.id, { status: 'working', busy: true });
  edit(side.id, path.join(wt, 'src/plans.ts'));
  edit(other.id, path.join(wt, 'src/plans.ts'));
  assert.equal(s.checkCollisions(Date.now() + 40 * 86_400_000), 1);
  assert.deepEqual(cards(main.id).map((c) => c.proposal), [{ kind: 'merge', other: other.id }]);
  assert.deepEqual(cards(side.id), []);
  for (const t of [main, side, other]) store.updateTask(t.id, { status: 'archived', busy: false });
});

test('a side chat idle with edits counts while its main task works: its collision gets a card', () => {
  s.resetStreams();
  for (const t of store.listTasks()) if (t.status !== 'archived') store.updateTask(t.id, { status: 'archived', busy: false });
  const main = work('Working main', wt);
  const side = store.createTask({ prompt: 'Do: side edits', cwd: wt, model: 'opus', title: 'Side edits', owner: 'ann', sideOf: main.id });
  const other = work('Other branch work', wt);
  store.updateTask(other.id, { createdAt: main.createdAt - 60_000, status: 'input', busy: false });
  store.updateTask(main.id, { status: 'working', busy: true });
  store.updateTask(side.id, { status: 'input', busy: false });
  edit(side.id, path.join(wt, 'src/side-stream.ts'));
  edit(other.id, path.join(wt, 'src/side-stream.ts'));
  assert.equal(s.checkCollisions(Date.now() + 60 * 86_400_000), 1);
  assert.deepEqual(cards(main.id).map((c) => c.proposal), [{ kind: 'merge', other: other.id }]);
  for (const t of [main, side, other]) store.updateTask(t.id, { status: 'archived', busy: false });
});

test('Split that cannot start (no model for the provider): the card stays open, no chat starts', async () => {
  fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([{ id: 'ollama', kind: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:1', models: [] }]));
  const t = store.createTask({ prompt: 'Website and billing', cwd: repo, model: '', provider: 'ollama', title: 'Split without a model', owner: 'ann' });
  store.updateTask(t.id, { status: 'input' });
  store.addEvent(t.id, { kind: 'ask', question: 'Split “Billing export” into its own chat?', options: [{ label: 'Split', reply: 'split' }, { label: 'Keep together', reply: 'together' }], links: [], commands: [], proposal: { kind: 'split', title: 'Billing export', brief: 'Build the CSV export.' } });
  const card = () => cards(t.id)[0];
  const before = store.listTasks().length;
  const r1 = await reply(t.id, 'split', card().id);
  assert.equal(r1.status, 400, JSON.stringify(r1.body));
  assert.ok(!card().answered, 'the card stays open');
  assert.equal(store.listTasks().length, before, 'no chat started');
  fs.rmSync(path.join(data, 'providers.json'));
  store.updateTask(t.id, { status: 'archived' });
});
