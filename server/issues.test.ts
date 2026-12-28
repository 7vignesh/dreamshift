// Issues (server/issues.ts, web/issues.ts, server/issueimport.ts): the old to-do files moved in, shared and private
// groups between two people, keys, the board's lanes, an issue per task that follows its task, and the Linear import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-issues-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: false, git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann'), person('bob', 'Bob')] }));
// Ann's to-do file from before issues: one group, an open to-do, a done one and one an agent does.
fs.mkdirSync(path.join(data, 'people', 'ann'), { recursive: true });
fs.writeFileSync(
  path.join(data, 'people', 'ann', 'todos.json'),
  JSON.stringify({
    groups: [{ id: 'g0000001', name: 'Acme', color: '#2563eb' }],
    todos: [
      { id: 'a0000001', text: 'Sign the contract', group: 'g0000001', due: '2099-01-10', at: 1, updatedAt: 1 },
      { id: 'a0000002', text: 'Old one', done: true, doneAt: 5, at: 2, updatedAt: 5 },
      { id: 'a0000003', text: 'Agent does it', agentTask: 'feedbeef', at: 3, updatedAt: 3 },
    ],
  }),
);

const rules = await import('../web/issues.ts');
const issues = await import('./issues.ts');
const todos = await import('./todos.ts');
const store = await import('./store.ts');
const { fromLinear, statusOf } = await import('./issueimport.ts');

const ann = { person: 'ann' };
const bob = { person: 'bob' };

test('the old to-do files move in once: groups stay private, done stays done, an agent keeps its to-do', () => {
  const l = issues.listIssues('ann');
  const g = l.groups.find((x) => x.name === 'Acme')!;
  assert.equal(g.id, 'g0000001', 'the group keeps its id (card to-dos name it)');
  assert.equal(g.shared, false);
  assert.equal(g.owner, 'ann');
  const sign = l.issues.find((i) => i.id === 'a0000001')!;
  assert.equal(sign.key, `${g.key}-1`);
  assert.equal(sign.status, 'todo');
  assert.equal(sign.assignee, 'ann');
  assert.equal(sign.due, '2099-01-10');
  assert.equal(l.issues.find((i) => i.id === 'a0000002')!.status, 'done');
  const ag = l.issues.find((i) => i.id === 'a0000003')!;
  assert.deepEqual([ag.status, ag.assignee, ag.agentTask], ['progress', 'ann', 'feedbeef'], 'a handed-over to-do stays in the person\'s list');
  assert.equal(issues.listIssues('bob').issues.length, 0, "Bob sees nothing of Ann's private to-dos");
  assert.ok(fs.existsSync(path.join(data, 'people', 'ann', 'todos.json')), 'the old file stays');
  // The to-do calls: Ann's to-dos are the issues she does herself.
  assert.deepEqual(todos.listTodos('ann').todos.map((t) => t.id).sort(), ['a0000001', 'a0000002', 'a0000003']);
});

test('groups: keys, shared with the team or private, a move changes the key and the old one still finds it', () => {
  const td = issues.addGroup('ann', { name: 'Taskdesk' });
  assert.equal(td.key, 'TAS');
  assert.equal(td.shared, true, 'a new group is shared with the team');
  assert.equal(issues.addGroup('bob', { name: 'taskdesk' }).id, td.id, 'Bob sees it: the same group');
  const side = issues.addGroup('ann', { name: 'Side project', shared: false });
  assert.equal(side.key, 'SP');
  assert.ok(!issues.listIssues('bob').groups.some((g) => g.id === side.id));
  assert.throws(() => issues.updateGroup({ person: 'bob' }, side.id, { name: 'x' }), /No such group/);

  const i = issues.addIssue(ann, { title: 'Ship the board', group: 'Taskdesk', labels: ['feature', ' Feature ', ''], priority: 2 });
  assert.equal(i.key, 'TAS-1');
  assert.deepEqual(i.labels, ['feature', 'Feature']);
  assert.equal(i.assignee, 'ann', 'a new one is the maker\'s by default');
  assert.equal(i.status, 'todo');
  assert.ok(issues.findIssue('bob', 'tas-1'), 'Bob finds it by key, any case');
  const moved = issues.updateIssue(bob, 'TAS-1', { group: null });
  assert.match(moved.key, /^I-\d+$/);
  assert.equal(issues.findIssue('ann', 'TAS-1')?.id, i.id, 'the old key finds it');
  assert.equal(issues.findIssue('bob', i.id), undefined, 'without a group only its maker and the person who does it see it');
  issues.updateIssue(ann, i.id, { group: td.id, assignee: 'bob' });
  assert.equal(issues.findIssue('bob', i.id)?.assignee, 'bob');
  assert.match(issues.findIssue('bob', i.id)!.activity!.map((a) => a.text).join('|'), /gave it to Bob/);

  // A new key renames the group's issues; their old keys still work.
  issues.updateGroup({ person: 'ann' }, td.id, { key: 'td' });
  assert.match(issues.findIssue('ann', i.id)!.key, /^TD-\d+$/);
  assert.throws(() => issues.updateGroup({ person: 'ann' }, side.id, { key: 'TD' }), /taken/);
  assert.throws(() => issues.updateGroup({ person: 'ann' }, side.id, { key: '1x' }), /capital letters/);
  assert.throws(() => issues.updateGroup({ person: 'bob' }, td.id, { shared: false }), /Only the person who made/);
});

test('groups: a group can reclaim its previous key and ignores surrounding whitespace on its own key', () => {
  const g = issues.addGroup('ann', { name: 'Reclaimable', key: 'OLD' });
  const item = issues.addIssue(ann, { title: 'Keep alias', group: g.id });
  assert.equal(item.key, 'OLD-1');
  issues.updateGroup({ person: 'ann' }, g.id, { key: 'NEW' });
  assert.equal(issues.findIssue('ann', item.id)!.key, 'NEW-1');
  assert.equal(issues.updateGroup({ person: 'ann' }, g.id, { key: ' new ' }).key, 'NEW');
  assert.equal(issues.updateGroup({ person: 'ann' }, g.id, { key: 'OLD' }).key, 'OLD');
  assert.equal(issues.findIssue('ann', item.id)!.key, 'OLD-1');
  assert.equal(issues.findIssue('ann', 'NEW-1')?.id, item.id);
});

test('a to-do given away from a private group shows for the person who does it, the rest of the group stays private', () => {
  const g = issues.addGroup('ann', { name: 'Office', shared: false });
  const given = issues.addIssue(ann, { title: 'Order the printer', group: g.id, assignee: 'bob' });
  const own = issues.addIssue(ann, { title: 'Plan the move', group: g.id });
  assert.equal(issues.findIssue('bob', given.id)?.text, 'Order the printer');
  assert.equal(issues.findIssue('bob', own.id), undefined);
  // The editors send the group back unchanged.
  assert.equal(issues.updateIssue(bob, given.id, { title: 'Order two printers', group: g.id }).group, g.id);
});

test('fields: status keeps done in step, bad values are refused, a backlog issue has nobody', () => {
  const b = issues.addIssue(ann, { title: 'Someday', assignee: null });
  assert.deepEqual([b.status, b.assignee], ['backlog', null]);
  assert.throws(() => issues.addIssue(ann, { title: '   ' }), /needs a title/);
  assert.throws(() => issues.updateIssue(ann, b.id, { status: 'doing' }), /status is one of/);
  assert.throws(() => issues.updateIssue(ann, b.id, { priority: 7 }), /priority is/);
  assert.throws(() => issues.updateIssue(ann, b.id, { assignee: 'carol' }), /No person/);
  assert.throws(() => issues.updateIssue(ann, b.id, { group: 'Nope' }), /No group/);
  const d = issues.updateIssue(ann, b.id, { status: 'done' });
  assert.equal(d.done, true);
  assert.ok(d.doneAt);
  const back = issues.updateIssue(ann, b.id, { done: false });
  assert.equal(back.status, 'todo');
  assert.equal(back.done, undefined);
  const t = issues.updateIssue(ann, b.id, { title: 'Two\nlines' });
  assert.equal(t.text, 'Two lines');
  // Remove and put back (Undo).
  issues.removeIssue('ann', b.id);
  assert.equal(issues.findIssue('ann', b.id), undefined);
  assert.equal(issues.restoreIssue('ann', t).id, b.id);
  assert.throws(() => issues.restoreIssue('ann', t), /no longer/, 'once');
  // Undo puts back only the server's own copy, only for who removed it: a made-up issue is refused.
  issues.removeIssue('ann', b.id);
  assert.throws(() => issues.restoreIssue('bob', b.id), /no longer/);
  assert.throws(() => issues.restoreIssue('ann', 'made-up'), /no longer/);
  const again = issues.restoreIssue('ann', { id: b.id, creator: 'bob', auto: true, agentTask: 'x' } as never);
  assert.deepEqual([again.creator, again.auto, again.agentTask], ['ann', undefined, undefined]);
});

test('labels: made when used, renamed and removed everywhere', () => {
  const i = issues.addIssue(ann, { title: 'Label me', labels: ['bug'] });
  assert.ok(issues.listIssues('ann').labels.some((l) => l.name === 'bug'));
  issues.setLabel({ person: 'ann' }, { was: 'bug', name: 'Bug' });
  assert.deepEqual(issues.findIssue('ann', i.id)!.labels, ['Bug']);
  issues.removeLabel({ person: 'ann' }, 'bug');
  assert.deepEqual(issues.findIssue('ann', i.id)!.labels, []);
});

test('Manage tags: an unused tag survives reload for its creator alone', () => {
  const name = 'Launch';
  const tag = issues.setLabel({ person: 'ann' }, { name, color: '#123456' });
  assert.deepEqual(tag, { name, color: '#123456' });
  const seesTag = (person: string, value: string) => issues.listIssues(person).labels.find((l) => l.name === value);
  issues.resetIssuesCache();
  assert.deepEqual(seesTag('ann', name), tag);
  assert.equal(seesTag('bob', name), undefined);
  assert.ok(!issues.listIssues('ann', { task: 'none' }).labels.length);
  issues.setLabel({ person: 'bob' }, { name });
  issues.setLabel({ person: 'ann' }, { was: name, name: 'Release', color: '#abcdef' });
  assert.deepEqual(seesTag('ann', 'Release'), { name: 'Release', color: '#abcdef' });
  assert.equal(seesTag('ann', name), undefined);
  assert.deepEqual(seesTag('bob', name), tag);
  assert.equal(seesTag('bob', 'Release'), undefined);
  issues.removeLabel({ person: 'bob' }, 'Release');
  assert.ok(seesTag('ann', 'Release'));
  issues.removeLabel({ person: 'ann' }, 'Release');
  assert.equal(seesTag('ann', 'Release'), undefined);
  issues.removeLabel({ person: 'bob' }, name);
});

test('labels: Bob cannot rename, recolour or remove a label on Ann\'s private issue', () => {
  const a = issues.addIssue(ann, { title: 'Ann alone', labels: ['secret'] });
  const b = issues.addIssue(bob, { title: 'Bob alone', labels: ['secret'] });
  const colour = issues.listIssues('ann').labels.find((l) => l.name === 'secret')!.color;
  issues.setLabel({ person: 'bob' }, { was: 'secret', name: 'open' });
  assert.deepEqual(issues.findIssue('ann', a.id)!.labels, ['secret'], 'rename stays on his issues');
  assert.deepEqual(issues.findIssue('bob', b.id)!.labels, ['open']);
  assert.throws(() => issues.setLabel({ person: 'bob' }, { name: 'secret', color: '#123456' }), /colour stays/);
  assert.equal(issues.listIssues('ann').labels.find((l) => l.name === 'secret')!.color, colour);
  issues.removeLabel({ person: 'bob' }, 'secret');
  assert.deepEqual(issues.findIssue('ann', a.id)!.labels, ['secret'], 'removal too');
  issues.removeLabel({ person: 'ann' }, 'secret');
  assert.deepEqual(issues.findIssue('ann', a.id)!.labels, []);
  assert.ok(!issues.listIssues('ann').labels.some((l) => l.name === 'secret'), 'gone once nobody uses it');
});

test('labels: renaming a label into an existing one merges into it once, in its own case', () => {
  const urgent = issues.setLabel({ person: 'ann' }, { name: 'MergeUrgent', color: '#abcdef' });
  const both = issues.addIssue(ann, { title: 'Both labels', labels: ['MergeUrgent', 'merge-rush'] });
  assert.deepEqual(issues.setLabel({ person: 'ann' }, { was: 'merge-rush', name: 'mergeurgent' }), urgent);
  assert.deepEqual(issues.findIssue('ann', both.id)!.labels, ['MergeUrgent']);
});

test('labels: renaming or removing a label updates issues carrying it in another case', () => {
  const lower = issues.addIssue(ann, { title: 'Lower case', labels: ['casebug'] });
  const upper = issues.addIssue(ann, { title: 'Upper case', labels: ['CaseBug'] });
  issues.setLabel({ person: 'ann' }, { was: 'casebug', name: 'casedefect' });
  assert.deepEqual(issues.findIssue('ann', lower.id)!.labels, ['casedefect']);
  assert.deepEqual(issues.findIssue('ann', upper.id)!.labels, ['casedefect']);
  const a = issues.addIssue(ann, { title: 'Lower remove', labels: ['caseui'] });
  const b = issues.addIssue(ann, { title: 'Upper remove', labels: ['CASEUI'] });
  issues.removeLabel({ person: 'ann' }, 'caseui');
  assert.deepEqual(issues.findIssue('ann', a.id)!.labels, []);
  assert.deepEqual(issues.findIssue('ann', b.id)!.labels, []);
});

test('the board: lanes and what a drop changes', () => {
  assert.equal(rules.laneOf({ status: 'backlog', assignee: null }), 'backlog');
  assert.equal(rules.laneOf({ status: 'backlog', assignee: 'ann' }), 'people');
  assert.equal(rules.laneOf({ status: 'todo', assignee: null }), 'backlog');
  assert.equal(rules.laneOf({ status: 'review', assignee: 'agent' }), 'agents');
  assert.equal(rules.laneOf({ status: 'canceled', assignee: 'agent' }), 'done');
  assert.deepEqual(rules.dropInto('people', { status: 'backlog', assignee: null }, 'ann'), { status: 'todo', assignee: 'ann' });
  assert.deepEqual(rules.dropInto('people', { status: 'progress', assignee: 'bob' }, 'ann'), { status: 'progress', assignee: 'bob' }, 'someone on it keeps it');
  assert.deepEqual(rules.dropInto('people', { status: 'progress', assignee: 'agent' }, 'ann'), { status: 'progress', assignee: 'ann' });
  assert.deepEqual(rules.dropInto('backlog', { status: 'todo', assignee: 'ann' }, 'ann'), { status: 'backlog', assignee: null });
  assert.deepEqual(rules.dropInto('done', { status: 'todo', assignee: 'ann' }, 'ann'), { status: 'done' });
  const list = [
    { priority: 0, order: 0, at: 1, n: 'none' },
    { priority: 4, order: 0, at: 1, n: 'low' },
    { priority: 1, order: 5, at: 1, n: 'urgent-late' },
    { priority: 1, order: -5, at: 1, n: 'urgent-early' },
  ];
  assert.deepEqual([...list].sort(rules.byPriority).map((x) => x.n), ['urgent-early', 'urgent-late', 'low', 'none']);
  // Ordering (Linear's Display › Ordering): priority by default, every other one sorts the same lane differently.
  assert.equal(rules.cleanOrderBy(null), 'priority');
  assert.equal(rules.cleanOrderBy('nonsense'), 'priority');
  assert.equal(rules.cleanOrderBy('due'), 'due');
  assert.equal(rules.nextOrderBy('title'), 'priority');
  const lane = [
    { n: 'a', priority: 3, order: 2, at: 10, updatedAt: 50, due: '2026-12-20', text: 'banana' },
    { n: 'b', priority: 1, order: 3, at: 30, updatedAt: 20, text: 'Apple' },
    { n: 'c', priority: 0, order: 1, at: 20, updatedAt: 40, due: '2026-12-12', text: 'cherry' },
  ];
  const by = (o: Parameters<typeof rules.sorter>[0]) => [...lane].sort(rules.sorter(o)).map((x) => x.n).join('');
  assert.equal(by('priority'), 'bac');
  assert.equal(by('manual'), 'cab');
  assert.equal(by('due'), 'cab', 'no date last');
  assert.equal(by('created'), 'bca');
  assert.equal(by('updated'), 'acb');
  assert.equal(by('title'), 'bac', 'A to Z, case does not matter');
  assert.equal(rules.groupKeyFor('Taskdesk', ['TAS']), 'TAS2');
  assert.equal(rules.groupKeyFor('Ünïcode Things', []), 'UT');
  assert.equal(rules.groupKeyFor('42', []), 'G42');
  assert.equal(rules.groupKeyFor('Łódź', []), 'LOD');
  assert.equal(rules.groupKeyFor('Ørsted', []), 'ORS');
  assert.equal(rules.groupKeyFor('Straße', []), 'STR');
  assert.ok(rules.matches({ key: 'TD-3', text: 'Ship the board', labels: ['ui'] }, 'td-3 board'));
  assert.ok(!rules.matches({ key: 'TD-3', text: 'Ship the board', labels: ['ui'] }, 'board api'));
});

test('a task a person starts gets its issue; it follows the task: title, folder group, report_done, Archive, delete', () => {
  issues.watchTasks();
  const tdGroup = issues.listIssues('ann').groups.find((g) => g.name === 'Taskdesk')!;
  const task = store.createTask({ prompt: 'Fix the login page please', cwd: path.join(dir, 'Source', 'taskdesk'), model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const i = issues.issueForTask('ann', task)!;
  assert.deepEqual([i.status, i.assignee, i.agentTask, i.auto, i.group], ['progress', 'agent', task.id, true, tdGroup.id]);
  assert.equal(issues.issueForTask('ann', task), null, 'one issue per task');
  assert.equal(issues.findIssue('ann', `task:${task.id}`)?.id, i.id, '/api/issues/self (tools.ts) finds the task\'s own issue');
  assert.equal(issues.findIssue('ann', 'task:nope'), undefined);
  store.updateTask(task.id, { title: 'Login page fix' });
  assert.equal(issues.findIssue('ann', i.id)!.text, 'Login page fix', 'the title follows the task');
  issues.updateIssue(ann, i.id, { title: 'My own title' });
  store.updateTask(task.id, { title: 'Something else' });
  assert.equal(issues.findIssue('ann', i.id)!.text, 'My own title', 'renamed by a person: it keeps its own title');
  issues.issuesDone(task.id);
  assert.equal(issues.findIssue('ann', i.id)!.status, 'done');

  const t2 = store.createTask({ prompt: 'Book a table', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const i2 = issues.issueForTask('ann', t2)!;
  assert.equal(i2.group, undefined);
  store.updateTask(t2.id, { status: 'archived' });
  assert.equal(issues.findIssue('ann', i2.id)!.status, 'done', 'Archive is done');

  const t3 = store.createTask({ prompt: 'Quick question', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const i3 = issues.issueForTask('ann', t3)!;
  issues.updateIssue({ person: 'ann', agent: true }, i3.id, { title: 'Answer a quick question' });
  store.deleteTask(t3.id);
  assert.equal(issues.findIssue('ann', i3.id), undefined, 'an issue Taskdesk made goes with its task');

  // One handed over from the list goes back, undone, when its task is deleted.
  const h = issues.addIssue(ann, { title: 'Handed over', assignee: null });
  const t4 = store.createTask({ prompt: 'x', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  issues.startedByAgent('ann', h.id, t4.id);
  // It stays on the person's list (assigned to them) while the agent does it.
  assert.deepEqual([issues.findIssue('ann', h.id)!.status, issues.findIssue('ann', h.id)!.assignee], ['progress', 'ann']);
  assert.ok(issues.listIssues('ann', { open: 'mine' }).issues.some((i) => i.id === h.id), 'open=mine lists it');
  store.deleteTask(t4.id);
  const back = issues.findIssue('ann', h.id)!;
  assert.deepEqual([back.status, back.assignee, back.agentTask], ['todo', 'ann', undefined]);

  // The WhatsApp chat, Bots and incognito tasks get none; a task that becomes a Bot loses its issue.
  const wa = store.createTask({ prompt: 'hi', cwd: dir, model: 'm', owner: 'ann', channel: 'whatsapp' } as Parameters<typeof store.createTask>[0]);
  assert.equal(issues.issueForTask('ann', wa), null);
  const t5 = store.createTask({ prompt: 'Be a bot', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const i5 = issues.issueForTask('ann', t5)!;
  store.updateTask(t5.id, { bot: { name: 'Scout', company: 'Examplecorp' } as never });
  assert.equal(issues.findIssue('ann', i5.id), undefined);
  assert.ok(issues.listIssues('bob').groups.some((g) => g.name === 'Examplecorp'), "a Bot's company is a shared group");
});

test('a to-do opened again after its chat was archived stays open when the chat changes later', () => {
  issues.watchTasks();
  const i = issues.addIssue(ann, { title: 'Fix the invoice template' });
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  issues.startedByAgent('ann', i.id, t.id);
  store.updateTask(t.id, { status: 'archived' });
  assert.equal(issues.findIssue('ann', i.id)!.status, 'done', 'Archive is done');
  store.getTask(t.id)!.archivedAt = Date.now() - 1000;
  issues.updateIssue(ann, i.id, { status: 'todo' });
  // Any later change of the archived chat (here a new title; after a restart also just opening it).
  store.updateTask(t.id, { title: 'Invoice template' });
  assert.equal(issues.findIssue('ann', i.id)!.status, 'todo');
});

test('done-card to-dos are issues of the task\'s person: once each, ticked both ways, a newer card keeps them, old phones see no doubles', async () => {
  issues.watchTasks();
  const task = store.createTask({ prompt: 'Plan the trip', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const acme = issues.listIssues('ann').groups.find((g) => g.name === 'Acme')!;
  const card = store.addEvent(task.id, { kind: 'done', summary: 'Booked', links: [], todos: [{ text: 'Pay the deposit', due: '2099-03-01', group: acme.id }, { text: 'Pack' }] } as never);
  const ofTask = () => issues.listIssues('ann').issues.filter((i) => i.card?.task === task.id);
  let mine = ofTask();
  assert.equal(mine.length, 2, 'one issue per card to-do');
  const pay = mine.find((i) => i.text === 'Pay the deposit')!;
  assert.deepEqual([pay.status, pay.assignee, pay.taskId, pay.due, pay.group, pay.card], ['todo', 'ann', task.id, '2099-03-01', acme.id, { task: task.id, event: card.id, i: 0 }]);
  assert.equal(issues.listIssues('bob').issues.some((i) => i.id === pay.id), false, 'only the task\'s person sees them');
  // Idempotent: another sync (a restart, a patch) makes no second issue.
  issues.syncCardTodos(task.id);
  issues.syncCardTodos(task.id);
  assert.equal(ofTask().length, 2);

  // Ticked on the issue: the card follows.
  issues.updateIssue(ann, pay.id, { status: 'done' });
  const ev = () => store.getEvents(task.id).find((e) => e.id === card.id) as { todos: { text: string; done?: boolean; due?: string }[] };
  assert.equal(ev().todos[0].done, true);
  assert.equal(store.getTask(task.id)!.openTodos?.length, 1, 'the task\'s open to-dos (old phone apps) follow');
  // Unticked on the card (the `todo` action): the issue opens again.
  store.patchEvent(task.id, card.id, { todos: ev().todos.map((t, k) => (k === 0 ? { ...t, done: false } : t)) });
  assert.equal(issues.findIssue('ann', pay.id)!.status, 'todo');
  // Edits go both ways too.
  issues.updateIssue(ann, pay.id, { due: '2099-04-01' });
  assert.equal(ev().todos[0].due, '2099-04-01');

  // /api/todos leaves them out for the older phone apps (they read openTodos); ?cards=1 has them.
  assert.equal(todos.listTodos('ann').todos.some((t) => t.card), false);
  assert.equal(todos.listTodos('ann', { cards: true }).todos.filter((t) => t.card?.task === task.id).length, 2);

  // A newer card: the same open to-do keeps its issue; one it no longer lists is "won't do"; a new one is new.
  const pack = mine.find((i) => i.text === 'Pack')!;
  const card2 = store.addEvent(task.id, { kind: 'done', summary: 'Again', links: [], todos: [{ text: 'Pay the deposit' }, { text: 'Print the tickets' }] } as never);
  mine = issues.listIssues('ann').issues.filter((i) => i.card?.task === task.id || i.id === pack.id);
  assert.deepEqual(issues.findIssue('ann', pay.id)!.card, { task: task.id, event: card2.id, i: 0 });
  assert.equal(issues.findIssue('ann', pay.id)!.due, '2099-04-01', 'it keeps its due date');
  assert.equal(issueOnCard(task.id, 0) && (issueOnCard(task.id, 0) as { due?: string }).due, '2099-04-01', 'and gives it to the newer card');
  assert.equal(issues.findIssue('ann', pack.id)!.status, 'canceled');
  assert.equal(issues.findIssue('ann', pack.id)!.card, undefined);
  assert.ok(mine.some((i) => i.text === 'Print the tickets' && i.status === 'todo'));

  // Deleted as an issue: ticked on the card, so it does not come back.
  const print = ofTask().find((i) => i.text === 'Print the tickets')!;
  issues.removeIssue('ann', print.id);
  issues.syncCardTodos(task.id);
  assert.equal(ofTask().some((i) => i.text === 'Print the tickets'), false);
  assert.equal(issueOnCard(task.id, 1)?.done, true);

  // "Let an agent do it" from the card: the issue goes to the agent.
  assert.equal(issues.issueOfCard(task.id, 0)?.id, pay.id);

  // The agent's task reports done: the issue is done and its card to-do is ticked, so no later sync opens it again.
  issues.startedByAgent('ann', pay.id, 'agenttask1');
  issues.issuesDone('agenttask1');
  assert.equal(issueOnCard(task.id, 0)?.done, true);
  issues.syncCardTodos(task.id);
  assert.equal(issues.findIssue('ann', pay.id)!.status, 'done', 'a finished hand-over stays done');

  // The owner reopens it: the card follows.
  issues.updateIssue(ann, pay.id, { status: 'todo' });
  assert.equal(issueOnCard(task.id, 0)?.done, undefined);

  // A newer card that drops an issue someone worked on keeps it as a plain issue (not "won't do").
  store.addEvent(task.id, { kind: 'done', summary: 'Third', links: [], todos: [{ text: 'Something else' }] } as never);
  const kept = issues.findIssue('ann', pay.id)!;
  assert.notEqual(kept.status, 'canceled');
  assert.equal(kept.card, undefined);
});

test("a done card's to-do with a due date, reminder or notes stays when a newer card leaves it out", () => {
  issues.watchTasks();
  const task = store.createTask({ prompt: 'Trip', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  store.addEvent(task.id, { kind: 'done', summary: 'Booked', links: [], todos: [{ text: 'Book the hotel' }, { text: 'Call the host' }, { text: 'Pack' }] } as never);
  const [hotel, host, pack] = [0, 1, 2].map((i) => issues.issueOfCard(task.id, i)!);
  issues.updateIssue(ann, hotel.id, { due: '2099-01-15T09:00', remind: [60] });
  issues.updateIssue(ann, host.id, { notes: 'Ask about late check-in' });
  store.addEvent(task.id, { kind: 'done', summary: 'Again', links: [], todos: [{ text: 'Print the tickets' }] } as never);
  const kept = issues.findIssue('ann', hotel.id)!;
  assert.deepEqual([kept.status, kept.card, kept.due, kept.remind], ['todo', undefined, '2099-01-15T09:00', [60]]);
  assert.deepEqual([issues.findIssue('ann', host.id)!.status, issues.findIssue('ann', host.id)!.card], ['todo', undefined]);
  assert.equal(issues.findIssue('ann', pack.id)!.status, 'canceled', "one nobody touched is still won't do");
});

test('a newer done card fills in a due date and group missing on the existing to-do without overwriting set ones', () => {
  issues.watchTasks();
  const task = store.createTask({ prompt: 'Contract', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const acme = issues.listIssues('ann').groups.find((g) => g.name === 'Acme')!;
  store.addEvent(task.id, { kind: 'done', summary: 'Round 1', links: [], todos: [{ text: 'Send contract' }, { text: 'Archive copy', due: '2099-01-01' }] } as never);
  const second = store.addEvent(task.id, { kind: 'done', summary: 'Round 2', links: [], todos: [{ text: 'Send contract', due: '2099-03-06', group: acme.id }, { text: 'Archive copy', due: '2099-05-05' }] } as never);
  const send = issues.issueOfCard(task.id, 0)!;
  const archive = issues.issueOfCard(task.id, 1)!;
  assert.deepEqual([send.due, send.group], ['2099-03-06', acme.id]);
  assert.equal(archive.due, '2099-01-01', 'existing due date stays');
  const card = store.getEvents(task.id).find((e) => e.id === second.id);
  const todos = card?.kind === 'done' ? card.todos : undefined;
  assert.deepEqual([todos?.[0].due, todos?.[0].group, todos?.[1].due], ['2099-03-06', acme.id, '2099-01-01']);
});

test("a teammate's tick, edit and delete of a done card's to-do stay, and the owner's card follows", () => {
  // Given: Bob does one, nobody does one in a shared group, and Ann still has one there.
  const task = store.createTask({ prompt: 'Trip', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const card = store.addEvent(task.id, { kind: 'done', summary: 'Trip booked', links: [], todos: [{ text: 'Pack' }, { text: 'Pay' }, { text: 'Print' }] });
  issues.syncCardTodos(task.id);
  const [pack, pay, print] = [0, 1, 2].map((i) => issues.issueOfCard(task.id, i)!);
  const team = issues.addGroup('ann', { name: 'Trip team' });
  issues.updateIssue(ann, pack.id, { assignee: 'bob' });
  issues.updateIssue(ann, pay.id, { group: team.id, assignee: null });
  issues.updateIssue(ann, print.id, { group: team.id });

  // When: Bob changes all three, then the card syncs again (a restart, a change of the card).
  issues.updateIssue(bob, pack.id, { text: 'Packed', due: '2099-05-01', status: 'done' });
  issues.updateIssue(bob, pay.id, { status: 'done' });
  issues.removeIssue('bob', print.id);
  issues.syncCardTodos(task.id);

  // Then
  const packed = issues.findIssue('ann', pack.id)!;
  assert.deepEqual([packed.text, packed.due, packed.status], ['Packed', '2099-05-01', 'done']);
  assert.equal(issues.findIssue('ann', pay.id)!.status, 'done');
  assert.equal(issues.issueOfCard(task.id, 2), undefined, 'a deleted one stays gone');
  const { todos } = store.getEvents(task.id).find((e) => e.id === card.id) as { todos: { text: string; due?: string; done?: boolean }[] };
  assert.deepEqual(todos.map((t) => [t.text, t.due, t.done]), [['Packed', '2099-05-01', true], ['Pay', undefined, true], ['Print', undefined, true]]);
});

test("a teammate's Undo leaves a to-do the owner opened again on the card alone", () => {
  const task = store.createTask({ prompt: 'Trip', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const card = store.addEvent(task.id, { kind: 'done', summary: 'Trip booked', links: [], todos: [{ text: 'Pack' }] });
  issues.syncCardTodos(task.id);
  const pack = issues.issueOfCard(task.id, 0)!;
  issues.updateIssue(ann, pack.id, { assignee: 'bob' });
  issues.removeIssue('bob', pack.id);
  store.patchEvent(task.id, card.id, { todos: [{ text: 'Pack for two' }] });
  issues.syncCardTodos(task.id);

  assert.equal(issues.restoreIssue('bob', pack.id).text, 'Pack');
  issues.syncCardTodos(task.id);
  assert.equal(issues.issueOfCard(task.id, 0)!.text, 'Pack for two');
});

test('an unreadable card history keeps the existing board items', () => {
  issues.watchTasks();
  const task = store.createTask({ prompt: 'Trip', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const card = store.addEvent(task.id, { kind: 'done', summary: 'Trip booked', links: [], todos: [{ text: 'Pack' }, { text: 'Pay deposit' }] });
  const pack = issues.issueOfCard(task.id, 0)!;
  const pay = issues.issueOfCard(task.id, 1)!;
  issues.updateIssue(ann, pay.id, { priority: 1, notes: 'Pay on Friday' });
  const linked = () => issues.listIssues('ann').issues
    .filter((i) => i.card?.task === task.id)
    .map(({ id, status, priority, notes, card }) => ({ id, status, priority, notes, card }));
  const before = structuredClone(linked());
  assert.equal(before.length, 2);

  store.sweepEvents(0);
  assert.equal(store.eventsLoaded(task.id), false);
  const file = path.join(data, 'events', task.id + '.jsonl');
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file); // EISDIR, as in storeevents.test.ts
  try {
    issues.syncCardTodos(task.id);
    assert.deepEqual(linked(), before, 'a failed read keeps both card links and the manual edit');
  } finally {
    fs.rmdirSync(file);
    fs.renameSync(file + '.saved', file);
  }
  issues.syncCardTodos(task.id);
  assert.deepEqual(linked(), before, 'a healthy read keeps the original issue IDs');

  store.patchEvent(task.id, card.id, { hidden: true });
  assert.equal(issues.findIssue('ann', pack.id)!.status, 'canceled');
  assert.equal(issues.findIssue('ann', pay.id)!.status, 'todo');
  assert.equal(linked().length, 0, 'rewinding the only card detaches both issues');
});

const issueOnCard = (taskId: string, i: number) => (store.getEvents(taskId).findLast((e) => e.kind === 'done') as { todos?: { done?: boolean }[] } | undefined)?.todos?.[i];

test('the Linear import: statuses, keys, labels, people by email; again only the new ones', () => {
  assert.equal(statusOf({ name: 'In Review', type: 'started' }), 'review');
  assert.equal(statusOf({ name: 'In Progress', type: 'started' }), 'progress');
  assert.equal(statusOf({ name: 'Triage', type: 'triage' }), 'backlog');
  const node = (n: number, o: Partial<Parameters<typeof fromLinear>[0]> = {}) => ({
    id: `lin-${n}`,
    identifier: `LIN-${n}`,
    title: `Issue ${n}`,
    description: 'Some text',
    priority: 2,
    dueDate: null,
    url: `https://linear.app/x/issue/LIN-${n}`,
    createdAt: '2026-11-01T10:00:00Z',
    state: { name: 'Todo', type: 'unstarted' },
    team: { key: 'LIN', name: 'Linedesk' },
    labels: { nodes: [{ name: 'M', parent: { name: 'Size' } }, { name: 'bug' }] },
    assignee: { email: 'bob@example.com', name: 'Bob' },
    ...o,
  });
  const personOf = (e: string) => (e === 'bob@example.com' ? 'bob' : null);
  const a = fromLinear(node(388), personOf);
  assert.deepEqual([a.status, a.assignee, a.labels, a.priority], ['todo', 'bob', ['Size: M', 'bug'], 2]);
  assert.equal(fromLinear(node(1, { assignee: null }), personOf).status, 'backlog', 'not started, nobody: the backlog');
  const r = issues.importIssues('ann', [a, fromLinear(node(5, { assignee: { email: 'x@else.example' } }), personOf)]);
  assert.deepEqual([r.added, r.skipped, r.groups], [2, 0, ['Linedesk']]);
  const imp = issues.findIssue('bob', 'LIN-388')!;
  assert.equal(imp.notes, 'Some text');
  assert.equal(imp.ext?.url, 'https://linear.app/x/issue/LIN-388');
  assert.equal(issues.findIssue('bob', 'LIN-5')!.assignee, null);
  assert.equal(issues.importIssues('ann', [a]).skipped, 1, 'again: skipped');
  const next = issues.addIssue(bob, { title: 'After the import', group: 'Linedesk' });
  assert.equal(next.key, 'LIN-389', 'new ones go on after the highest imported number');
});

test('an import never shares a private group it matches by key or name', () => {
  const own = issues.addGroup('ann', { name: 'Phoenix', shared: false, key: 'PHX' });
  const secret = issues.addIssue(ann, { title: 'Private plan', group: own.id });
  const imp = (id: string, team: { key: string; name: string }) => ({ ext: { linear: id }, key: `${team.key}-1`, text: 'Imported', status: 'todo' as const, priority: 0, labels: [], group: team, assignee: null, at: 1 });
  issues.importIssues('ann', [imp('lin-phx-1', { key: 'PHX', name: 'Platform' }), imp('lin-phx-2', { key: 'OTH', name: 'phoenix' })]);
  assert.equal(issues.listIssues('ann').groups.find((g) => g.id === own.id)?.shared, false);
  assert.equal(issues.findIssue('bob', secret.id), undefined, 'Bob still does not see it');
});

test('agentTodos: an agent cannot restore a removed personal to-do by sending assignee: agent', async () => {
  const { callApi } = await import('./tools.ts');
  const { saveSettings } = await import('./settings.ts');
  saveSettings({ agentTodos: 'off' }, 'ann');
  const task = store.createTask({ prompt: 'restore todos', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const ctx = { person: 'ann', actor: { kind: 'agent' as const, taskId: task.id, person: 'ann' }, via: task.id };
  const mine = issues.addIssue(ann, { title: 'Call the bank' });
  issues.removeIssue('ann', mine.id);
  try {
    assert.equal((await callApi(ctx, 'POST', '/api/issues/restore', { issue: { id: mine.id, assignee: 'agent' } })).status, 403);
  } finally {
    saveSettings({ agentTodos: 'ask' }, 'ann');
  }
});

test('the API: an agent\'s call is the agent in the activity; ?task= lists a task\'s issues', async () => {
  const { callApi } = await import('./tools.ts');
  const task = store.createTask({ prompt: 'api task', cwd: dir, model: 'm', owner: 'ann' } as Parameters<typeof store.createTask>[0]);
  const i = issues.issueForTask('ann', task)!;
  const ctx = { person: 'ann', actor: { kind: 'agent' as const, taskId: task.id, person: 'ann' }, via: task.id };
  const r = await callApi(ctx, 'POST', `/api/issues/${i.key}`, { labels: ['ops'], status: 'review' });
  assert.equal(r.status, 200);
  const got = issues.findIssue('ann', i.id)!;
  assert.equal(got.status, 'review');
  assert.equal(got.activity!.at(-1)!.by, 'agent');
  const l = await callApi(ctx, 'GET', `/api/issues?task=${task.id}`);
  assert.deepEqual((l.body as { issues: { id: string }[] }).issues.map((x) => x.id), [i.id]);
  const imp = await callApi(ctx, 'POST', '/api/issues/import/linear', {});
  assert.equal(imp.status, 403, 'only the person starts the import');
});

test('the background tidy reads only what exists: a known group, at most two new labels', async () => {
  const { readTidy } = await import('./issuetidy.ts');
  const groups = [{ id: 'g1', name: 'Linedesk' }];
  assert.deepEqual(readTidy('Sure: {"title": "Buy a gift for Mom", "group": "linedesk", "labels": ["Errand", "a", "b", "c"]}', groups, ['errand']), { title: 'Buy a gift for Mom', group: 'g1', labels: ['errand', 'a', 'b'] });
  assert.deepEqual(readTidy('{"labels": ["foo", "FOO", "bar", "baz"]}', groups, []), { labels: ['foo', 'bar'] });
  assert.deepEqual(readTidy('{"title": "x", "group": "Nope", "labels": []}', groups, []), { title: 'x' });
  assert.deepEqual(readTidy(`{"title": "${'a'.repeat(119)}🚀tail"}`, groups, []), { title: 'a'.repeat(119) });
  assert.deepEqual(readTidy('no json', groups, []), {});
});

test('addFieldsFor: direct + in each board lane and list section lands in the right place', () => {
  assert.deepEqual(rules.addFieldsFor({ kind: 'lane', lane: 'backlog' }, 'ann'), { status: 'backlog', assignee: null });
  assert.deepEqual(rules.addFieldsFor({ kind: 'lane', lane: 'people' }, 'ann'), { status: 'todo', assignee: 'ann' });
  assert.deepEqual(rules.addFieldsFor({ kind: 'lane', lane: 'agents' }, 'ann'), { status: 'backlog', assignee: null, startAgent: true });
  assert.deepEqual(rules.addFieldsFor({ kind: 'lane', lane: 'done' }, 'ann'), { status: 'done', assignee: 'ann' });
  assert.equal(rules.laneOf(rules.addFieldsFor({ kind: 'lane', lane: 'backlog' }, 'ann')), 'backlog');
  assert.equal(rules.laneOf(rules.addFieldsFor({ kind: 'lane', lane: 'people' }, 'ann')), 'people');
  assert.equal(rules.laneOf(rules.addFieldsFor({ kind: 'lane', lane: 'done' }, 'ann')), 'done');

  assert.deepEqual(rules.addFieldsFor({ kind: 'status', status: 'backlog' }, 'ann'), { status: 'backlog', assignee: null });
  assert.deepEqual(rules.addFieldsFor({ kind: 'status', status: 'progress' }, 'ann'), { status: 'progress', assignee: 'ann' });
  assert.deepEqual(rules.addFieldsFor({ kind: 'status', status: 'review' }, 'ann'), { status: 'review', assignee: 'ann' });
  assert.deepEqual(rules.addFieldsFor({ kind: 'status', status: 'done' }, 'ann'), { status: 'done', assignee: 'ann' });

  assert.deepEqual(rules.addFieldsFor({ kind: 'who', who: 'agent' }, 'ann'), { status: 'backlog', assignee: null, startAgent: true });
  assert.deepEqual(rules.addFieldsFor({ kind: 'who', who: 'none' }, 'ann'), { status: 'backlog', assignee: null });
  assert.deepEqual(rules.addFieldsFor({ kind: 'who', who: 'bob' }, 'ann'), { status: 'todo', assignee: 'bob' });
});

test('changing only the assignee re-arms a reminder still ahead in their zone', async (t) => {
  const { saveSettings } = await import('./settings.ts');
  const { dueFires } = await import('../web/todos.ts');
  t.mock.method(Date, 'now', () => Date.parse('2026-12-12T09:00Z'));
  saveSettings({ timeZone: 'Asia/Tokyo' }, 'ann');
  saveSettings({ timeZone: 'America/Los_Angeles' }, 'bob');
  const due = '2026-12-12T10:00';
  const issue = issues.addIssue(ann, { title: 'Call', due });
  assert.deepEqual(issue.fired, ['0@' + due]);
  const moved = issues.updateIssue(ann, issue.id, { assignee: 'bob' });
  const { send } = dueFires(due, [], moved.fired ?? [], Date.parse('2026-12-12T18:00Z'), issues.issueZone(moved));
  assert.deepEqual(send.map((f) => f.before), [0]);
});

test('agentTodos: server guard and prompt rules for auto, ask (default) and off', async () => {
  const { agentAppend, todoRule } = await import('./prompts.ts');
  const offFor = (p: string) => p === 'ann';
  // New issue without assignee defaults to the person -> refused when off.
  assert.ok(issues.agentTodoRefusal('ann', undefined, { title: 'Pay bill' }, offFor));
  assert.ok(issues.agentTodoRefusal('ann', undefined, { title: 'Pay bill', assignee: 'me' }, offFor));
  // Backlog (assignee: null) or agent's own issue: allowed even when off.
  assert.equal(issues.agentTodoRefusal('ann', undefined, { title: 'Refactor', assignee: null }, offFor), null);
  assert.equal(issues.agentTodoRefusal('ann', undefined, { title: 'Chat work', assignee: 'agent' }, offFor), null);
  // Editing or deleting Ann's own to-do: refused; editing an agent issue: allowed.
  assert.ok(issues.agentTodoRefusal('ann', { assignee: 'ann' }, { status: 'done' }, offFor));
  assert.ok(issues.agentTodoRefusal('ann', { assignee: 'ann' }, undefined, offFor));
  assert.equal(issues.agentTodoRefusal('ann', { assignee: 'agent' }, { status: 'review' }, offFor), null);
  // Reassigning a backlog issue to Ann: refused; to Bob (not off): allowed.
  assert.ok(issues.agentTodoRefusal('bob', { assignee: null }, { assignee: 'ann' }, offFor));
  assert.equal(issues.agentTodoRefusal('bob', { assignee: null }, { assignee: 'bob' }, offFor), null);

  // Prompt rules for all three modes.
  assert.equal(todoRule('Ann', 'auto'), '');
  assert.match(todoRule('Ann', 'ask'), /only when Ann tells you to/);
  assert.match(todoRule('Ann', 'off'), /turned off agent edits of their to-dos/);
  const offPrompt = agentAppend('Ann', { agentTodos: 'off' });
  assert.doesNotMatch(offPrompt, /tick it yourself/);
  assert.match(offPrompt, /only for the backlog/);
  const askPrompt = agentAppend('Ann', { agentTodos: 'ask' });
  assert.match(askPrompt, /tick it yourself/);
  assert.match(askPrompt, /only when Ann tells you to/);
});

test('agentTodos: an agent that assigns a to-do by display name meets that person\'s setting', async () => {
  const { callApi } = await import('./tools.ts');
  const { saveSettings } = await import('./settings.ts');
  saveSettings({ agentTodos: 'off' }, 'ann');
  const task = store.createTask({ prompt: 'agent todos', cwd: dir, model: 'm', owner: 'bob' } as Parameters<typeof store.createTask>[0]);
  const ctx = { person: 'bob', actor: { kind: 'agent' as const, taskId: task.id, person: 'bob' }, via: task.id };
  try {
    assert.equal((await callApi(ctx, 'POST', '/api/issues', { title: 'Call Ann', assignee: 'Ann' })).status, 403);
  } finally {
    saveSettings({ agentTodos: 'ask' }, 'ann');
  }
});

test('agentTodos: off also covers the groups and labels of the person\'s to-dos, for every agent and both APIs', async () => {
  const { callApi } = await import('./tools.ts');
  const { saveSettings } = await import('./settings.ts');
  saveSettings({ agentTodos: 'off' }, 'ann');
  const task = store.createTask({ prompt: 'tidy groups', cwd: dir, model: 'm', owner: 'bob' } as Parameters<typeof store.createTask>[0]);
  const ctx = { person: 'bob', actor: { kind: 'agent' as const, taskId: task.id, person: 'bob' }, via: task.id };
  const asks = async (method: 'POST' | 'DELETE', url: string, body?: Record<string, unknown>) => (await callApi(ctx, method, url, body)).status;
  const home = issues.addGroup('ann', { name: 'Home chores', shared: true });
  const mine = issues.addIssue(ann, { title: 'Call the plumber', group: home.id, labels: ['house'] });
  const backlog = issues.addGroup('ann', { name: 'Refactors', shared: true });
  issues.addIssue(ann, { title: 'Split the router', group: backlog.id, assignee: null });
  try {
    for (const api of ['issues', 'todos']) {
      assert.equal(await asks('POST', `/api/${api}/groups/${home.id}`, { name: 'Misc' }), 403, api);
      assert.equal(await asks('DELETE', `/api/${api}/groups/${home.id}`), 403, api);
      assert.equal(await asks('POST', `/api/${api}/groups/${home.id}`, { color: '#123456' }), 200, `${api}: only a colour`);
      assert.equal(await asks('POST', `/api/${api}/groups/${backlog.id}`, { name: `Cleanups ${api}` }), 200, `${api}: nobody's to-dos`);
    }
    assert.equal(await asks('POST', '/api/issues/labels', { name: 'misc', was: 'house' }), 403);
    assert.equal(await asks('DELETE', '/api/issues/labels/house'), 403);
    const now = issues.findIssue('ann', mine.id)!;
    assert.deepEqual([now.group, now.labels], [home.id, ['house']]);
  } finally {
    saveSettings({ agentTodos: 'ask' }, 'ann');
  }
});

test('personByRef: a person by id, else by name or git email, any case, spaces at the ends ignored', () => {
  const person = (id: string, name: string, email: string) => ({ id, name, git: { name, email } }) as Parameters<typeof issues.personByRef>[0][number];
  const people = [person('ann', 'Ann Lee', 'ann@example.com'), person('bob', ' Bob Marsh', 'bob@example.com')];
  assert.equal(issues.personByRef(people, 'bob')?.id, 'bob');
  assert.equal(issues.personByRef(people, 'BOB')?.id, 'bob');
  assert.equal(issues.personByRef(people, '  ann lee ')?.id, 'ann');
  assert.equal(issues.personByRef(people, 'bob marsh')?.id, 'bob');
  assert.equal(issues.personByRef(people, 'Ann@Example.com')?.id, 'ann');
  assert.equal(issues.personByRef(people, 'carl'), undefined);
  assert.equal(issues.personByRef(people, ''), undefined);
});
