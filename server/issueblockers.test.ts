// Waits for (docs/todos.md "Waits for"; server/issues.ts `blockedBy`, `checkWaiting`): loops are refused, a to-do its person
// let an agent do when ready starts once everything it waits for is done (once), not when one is Won't do, only its person
// may ask for that, and the chat's first message names the finished ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-blockers-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: false, git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann'), person('bob', 'Bob')] }));

const issues = await import('./issues.ts');
const me = { person: 'ann' };

const started: string[] = [];
let chat = 0;
// As the real route (POST /api/tasks with `todo`): the to-do gets its chat (startedByAgent) before the call returns.
issues.setWaitHooks({
  start: async (i) => {
    started.push(i.key);
    issues.startedByAgent('ann', i.id, `abcd${String(++chat).padStart(4, '0')}`);
  },
});
const settle = () => new Promise((r) => setImmediate(r));

test('loops and unknown to-dos are refused', () => {
  const a = issues.addIssue(me, { text: 'Ship the build' });
  const b = issues.addIssue(me, { text: 'Write the release notes', blockedBy: [a.key] });
  const c = issues.addIssue(me, { text: 'Tell the team', blockedBy: [b.key] });
  assert.throws(() => issues.updateIssue(me, a.key, { blockedBy: [c.key] }), /loop/);
  assert.throws(() => issues.updateIssue(me, a.key, { blockedBy: ['NOPE-1'] }), /No to-do "NOPE-1"/);
});

test('it starts once everything it waits for is done, once; not when one is Won\'t do', async () => {
  const a = issues.addIssue(me, { text: 'Build A' });
  const b = issues.addIssue(me, { text: 'Build B' });
  const w = issues.addIssue(me, { text: 'Deploy', blockedBy: [a.key, b.key], agentWhenReady: true });
  const x = issues.addIssue(me, { text: 'Order the laptops', blockedBy: [a.key, b.key], agentWhenReady: true });
  issues.updateIssue(me, a.key, { status: 'done' });
  await settle();
  assert.deepEqual(started, []);
  issues.updateIssue(me, x.key, { blockedBy: [a.key, issues.addIssue(me, { text: 'Budget', status: 'canceled' }).key] });
  issues.updateIssue(me, b.key, { status: 'done' });
  await settle();
  assert.deepEqual(started, [w.key]);
  issues.updateIssue(me, a.key, { notes: 'touched' });
  await settle();
  assert.deepEqual(started, [w.key], 'no second start');
});

test('only the person whose to-do it is can let an agent start it when ready', () => {
  const team = issues.addGroup('ann', { name: 'Team' });
  const bobs = issues.addIssue({ person: 'bob' }, { text: 'Bob\'s', assignee: 'bob', group: team.id });
  assert.throws(() => issues.updateIssue(me, bobs.key, { agentWhenReady: true }), /Only the person/);
});

test('the chat\'s first message names the finished to-dos with what their chat did', async () => {
  const { todoTaskPrompt } = await import('./prompts.ts');
  const a = issues.addIssue(me, { text: 'Ship the build', status: 'done' });
  const w = issues.addIssue(me, { text: 'Write the release notes', blockedBy: [a.key] });
  const after = issues.doneBlockers(w);
  assert.deepEqual(after, [{ key: a.key, text: 'Ship the build' }]);
  const p = todoTaskPrompt('Alice', { text: w.text, key: w.key, after: [{ ...after[0], task: 'feed0001', summary: 'Built 1.4 and\nuploaded it.' }] }, { path: '', body: '' });
  assert.match(p, /What it did: Built 1\.4 and uploaded it\./);
});

test('a blocker\'s chat id and summary go out only when the person may read that chat', () => {
  const a = issues.addIssue(me, { text: 'Done with a chat', status: 'done', taskId: 'feed0002' });
  const w = issues.addIssue(me, { text: 'Next', blockedBy: [a.key] });
  assert.deepEqual(issues.doneBlockers(w, () => false), [{ key: a.key, text: 'Done with a chat' }]);
  assert.equal(issues.doneBlockers(w, (id) => id === 'feed0002')[0]?.task, 'feed0002');
});

test('a to-do whose only blocker is deleted starts, as one whose other blocker is done', async () => {
  const a = issues.addIssue(me, { text: 'Book the venue' });
  const w = issues.addIssue(me, { text: 'Send the invites', blockedBy: [a.key], agentWhenReady: true });
  issues.removeIssue('ann', a.key);
  await settle();
  assert.ok(started.includes(w.key));
});
