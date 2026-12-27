// A to-do its person let an agent start once what it waits for is done (`agentWhenReady`) starts a chat in that
// person's name: a teammate who changes what it says (title, notes, what it waits for) or whose it is, on the to-do or
// on the done card it came from, takes that off again, and its activity tells the person (server/issues.ts `updateIssue`,
// `cardTodoEdited`; routes/tasks.ts `todo`).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { removeServiceDirs, req, startService } from './testservice.ts';

const svc = await startService('armed', true, {}, (td) => {
  fs.mkdirSync(path.join(td, 'events'), { recursive: true });
  const done = { id: 'd1', at: 1, kind: 'done', summary: 'Done', links: [], todos: [{ text: 'Send the offer' }] };
  fs.writeFileSync(path.join(td, 'events', 'annt.jsonl'), `${JSON.stringify(done)}\n`);
});
after(async () => {
  svc.child.kill('SIGKILL');
  removeServiceDirs();
});
const as = async (who: string, method: string, p: string, body?: unknown) => {
  const r = await req({ socketPath: svc.sock }, method, p, { 'x-forwarded-host': 'localhost', 'x-taskdesk': '1', 'Tailscale-User-Login': `${who}@taskdesk.invalid` }, body);
  assert.equal(r.status, 200, `${method} ${p}: ${r.body}`);
  return r.json();
};
const issue = async (key: string) => (await as('ann', 'GET', '/api/issues')).issues.find((i: { key: string }) => i.key === key);

test("a teammate's edit of an armed to-do takes off the agent start, also through the done card", async () => {
  const team = await as('ann', 'POST', '/api/issues/groups', { name: 'Team', shared: true });
  const blocker = await as('ann', 'POST', '/api/issues', { text: 'Get the numbers', group: team.id });
  const arm = (key: string) => as('ann', 'POST', `/api/issues/${key}`, { blockedBy: [blocker.key], agentWhenReady: true });

  // Ann's own edit keeps it armed.
  const w = await as('ann', 'POST', '/api/issues', { text: 'Write the report', group: team.id, assignee: 'ann' });
  await arm(w.key);
  await as('ann', 'POST', `/api/issues/${w.key}`, { notes: 'Two pages' });
  assert.equal((await issue(w.key)).agentWhenReady, true);

  // Bob changes the title, the notes or what it waits for: off, and Ann sees why.
  for (const edit of [{ text: 'Write something else' }, { notes: 'Other steps' }, { blockedBy: [] }]) {
    await arm(w.key);
    await as('bob', 'POST', `/api/issues/${w.key}`, edit);
    const now = await issue(w.key);
    assert.equal(now.agentWhenReady, undefined, JSON.stringify(edit));
    assert.match(now.activity.at(-1).text, /no longer starts on its own/);
    assert.equal(now.activity.at(-1).by, 'bob');
  }

  // Given to Bob, changed by him and given back: off as well.
  await arm(w.key);
  await as('bob', 'POST', `/api/issues/${w.key}`, { assignee: 'bob' });
  await as('bob', 'POST', `/api/issues/${w.key}`, { text: 'Bob\'s words' });
  await as('bob', 'POST', `/api/issues/${w.key}`, { assignee: 'ann' });
  assert.equal((await issue(w.key)).agentWhenReady, undefined);

  // The done card's to-do of Ann's chat: Ann's new text there keeps it armed, Bob's takes it off.
  await as('ann', 'POST', '/api/tasks/annt/todo', { index: 0, due: '2099-01-01' });
  const card = (await as('ann', 'GET', '/api/issues')).issues.find((i: { text: string }) => i.text === 'Send the offer');
  assert.ok(card, 'the card to-do is an issue of Ann');
  await arm(card.key);
  await as('ann', 'POST', '/api/tasks/annt/todo', { index: 0, text: 'Send the offer today' });
  assert.equal((await issue(card.key)).agentWhenReady, true);
  await as('bob', 'POST', '/api/tasks/annt/todo', { index: 0, text: 'Send it to someone else' });
  const now = await issue(card.key);
  assert.equal(now.text, 'Send it to someone else');
  assert.equal(now.agentWhenReady, undefined);
  assert.match(now.activity.at(-1).text, /no longer starts on its own/);
});

test("a teammate's unknown group on a card to-do is refused without the owner's group names", async () => {
  await as('ann', 'POST', '/api/issues/groups', { name: 'Secret plans', shared: false });
  const post = (who: string) => req({ socketPath: svc.sock }, 'POST', '/api/tasks/annt/todo', { 'x-forwarded-host': 'localhost', 'x-taskdesk': '1', 'Tailscale-User-Login': `${who}@taskdesk.invalid` }, { index: 0, group: 'Nope' });
  const bob = await post('bob');
  assert.equal(bob.status, 400);
  assert.match(bob.body, /No group \\"Nope\\"/);
  assert.doesNotMatch(bob.body, /Secret plans/);
  // Ann's own edit still names her groups.
  const ann = await post('ann');
  assert.equal(ann.status, 400);
  assert.match(ann.body, /Secret plans/);
});

test("handing a teammate's card to-do to an agent starts in the person's own home", async () => {
  await as('ann', 'POST', '/api/tasks/annt/todo', { index: 0, due: '2099-01-01' });
  const card = (await as('ann', 'GET', '/api/issues')).issues.find((i: { taskId?: string }) => i.taskId === 'annt');
  assert.ok(card, 'the card to-do is an issue');
  await as('ann', 'POST', `/api/issues/${card.key}`, { assignee: 'bob' });

  const started = await as('bob', 'POST', '/api/tasks', { todo: { id: card.id } });
  const bobHome = path.join(svc.peopleHome, 'td-bob');
  assert.equal(started.cwd, bobHome);
});
