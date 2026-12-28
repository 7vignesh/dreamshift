// The imports (server/issueimport.ts): Linear reads every page and ends by itself, a run again follows what was
// closed there; GitHub's and CSV files' rows map to ours; a CSV export of the common tools is read right.
import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'UTC'; // the server runs in UTC; a person below is in India
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-issueimport-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.LINEAR_API_KEY = 'lin_test';
fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { importLinear, fromGithub, fromLinear, missingGithubIssues, priorityFromLabels, parseCsv, fromCsv, listCell, csvDate, dayFirstDates, csvStatus, csvPriority, importCsv, previewCsv, keyFrom } = await import('./issueimport.ts');
const issues = await import('./issues.ts');
const { saveSettings } = await import('./settings.ts');

const node = (n: number) => ({
  id: `lin-${n}`,
  identifier: `TST-${n}`,
  title: `Issue ${n}`,
  priority: 2,
  url: `https://linear.app/acme/issue/TST-${n}`,
  createdAt: '2026-03-01T00:00:00.000Z',
  state: { name: 'Todo', type: 'unstarted' },
  team: { key: 'TST', name: 'Test team' },
  labels: { nodes: [] },
});

test('every open issue comes over, also past the first 30 pages; a list that stops moving on ends with an error', async () => {
  let pages = 45;
  let next = (page: number) => String(page + 1);
  let asked = 0;
  mock.method(globalThis, 'fetch', async (_url: string, init: { body: string }) => {
    if (++asked > 100) throw new Error('the import asks again and again');
    const page = Number((JSON.parse(init.body) as { variables: { after: string | null } }).variables.after ?? 1);
    return Response.json({ data: { issues: { nodes: [node(page)], pageInfo: { hasNextPage: page < pages, endCursor: next(page) } } } });
  });
  assert.equal((await importLinear(null, 'lin_test')).added, 45);
  // A Linear label name cut at 30 keeps a whole emoji, and its color stays under the same name.
  const ll = fromLinear({ ...node(1), labels: { nodes: [{ name: `${'b'.repeat(29)}📅x`, color: '00ff00' }] } }, () => null);
  assert.deepEqual(ll.labels, ['b'.repeat(29)]);
  assert.deepEqual(ll.labelColors, { ['b'.repeat(29)]: '00ff00' });
  assert.deepEqual(await importLinear(null, 'lin_test'), { added: 0, updated: 0, skipped: 45, groups: [] });
  asked = 0;
  pages = 1000;
  next = () => '2';
  await assert.rejects(importLinear(null, 'lin_test'), /stopped sending the list/);
});

test('Linear again: an issue closed there is asked by id and closed here; a change made here stays', async () => {
  mock.restoreAll();
  const one = (n: number, type = 'unstarted', name = 'Todo') => ({ ...node(n), id: `x-${n}`, identifier: `SYN-${n}`, team: { key: 'SYN', name: 'Sync team' }, state: { name, type } });
  let open = [one(1), one(2), one(3)];
  const closedThere = [one(1, 'completed', 'Done')];
  let byId = 0;
  mock.method(globalThis, 'fetch', async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as { query: string; variables: { ids?: string[] } };
    if (b.variables.ids) {
      byId++;
      return Response.json({ data: { issues: { nodes: closedThere.filter((x) => b.variables.ids!.includes(x.id)) } } });
    }
    return Response.json({ data: { issues: { nodes: open, pageInfo: { hasNextPage: false, endCursor: null } } } });
  });
  assert.equal((await importLinear(null, 'k', ['SYN'])).added, 3);
  // Here someone starts SYN-2; there SYN-1 is done and SYN-3 moves to In Progress.
  issues.updateIssue({ person: null, agent: false }, 'SYN-2', { status: 'progress' });
  open = [one(2), one(3, 'started', 'In Progress')];
  byId = 0;
  const r = await importLinear(null, 'k', ['SYN']);
  assert.deepEqual([r.added, r.updated], [0, 2]);
  assert.equal(byId, 1, 'the ones no longer open there are asked by id, in one batch');
  assert.equal(issues.findIssue(null, 'SYN-1')!.status, 'done');
  assert.equal(issues.findIssue(null, 'SYN-2')!.status, 'progress', 'not changed there: our change stays');
  assert.equal(issues.findIssue(null, 'SYN-3')!.status, 'progress');
  mock.restoreAll();
});

test('Linear again: an issue deleted or archived there is asked with the archived ones and closed here', async () => {
  mock.restoreAll();
  const one = (n: number, extra: object = {}) => ({ ...node(n), id: `t-${n}`, identifier: `TRA-${n}`, team: { key: 'TRA', name: 'Trash team' }, ...extra });
  let open = [one(1), one(2)];
  // Linear's answer by id: archived issues only with includeArchived (a deleted one is archived and trashed).
  const archived = [one(1, { trashed: true }), one(2, { state: { name: 'Done', type: 'completed' } })];
  mock.method(globalThis, 'fetch', async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as { query: string; variables: { ids?: string[] } };
    if (b.variables.ids) {
      const nodes = /includeArchived:\s*true/.test(b.query) ? archived.filter((x) => b.variables.ids!.includes(x.id)) : [];
      return Response.json({ data: { issues: { nodes } } });
    }
    return Response.json({ data: { issues: { nodes: open, pageInfo: { hasNextPage: false, endCursor: null } } } });
  });
  assert.equal((await importLinear(null, 'k', ['TRA'])).added, 2);
  open = [];
  assert.equal((await importLinear(null, 'k', ['TRA'])).updated, 2);
  assert.equal(issues.findIssue(null, 'TRA-1')!.status, 'canceled', 'deleted there');
  assert.equal(issues.findIssue(null, 'TRA-2')!.status, 'done', 'done and archived there');
  mock.restoreAll();
});

test("Linear: an issue marked as a duplicate there is not added, and one already here becomes won't do", async () => {
  mock.restoreAll();
  const one = (n: number, type: string) => ({ ...node(n), id: `d-${n}`, identifier: `DUP-${n}`, team: { key: 'DUP', name: 'Duplicate team' }, state: { name: type, type } });
  let there = [one(1, 'started'), one(2, 'duplicate')];
  // Linear's answer: by id, else every issue whose state type the query does not leave out.
  mock.method(globalThis, 'fetch', async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as { query: string; variables: { ids?: string[] } };
    const out = /nin: (\[[^\]]*\])/.exec(b.query)?.[1] ?? '[]';
    const nodes = there.filter((x) => (b.variables.ids ? b.variables.ids.includes(x.id) : !(JSON.parse(out) as string[]).includes(x.state.type)));
    return Response.json({ data: { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
  });
  assert.equal((await importLinear(null, 'k', ['DUP'])).added, 1);
  there = [one(1, 'duplicate')];
  await importLinear(null, 'k', ['DUP']);
  assert.equal(issues.findIssue(null, 'DUP-1')!.status, 'canceled');
  mock.restoreAll();
});

test('a Linear refresh only closes issues from the teams picked for this run', async (t) => {
  const teamIssue = (key: string) => ({ ...node(1), id: `team-${key}`, identifier: `${key}-1`, team: { key, name: key } });
  const moved = { ...teamIssue('MKT'), id: 'moved', identifier: 'MKT-2' };
  const rows = [teamIssue('ENG'), teamIssue('MKT'), moved];
  issues.importIssues(null, rows.map((r) => fromLinear(r, () => null)));
  t.mock.method(globalThis, 'fetch', async (_url: string, init: { body: string }) => {
    const { variables } = JSON.parse(init.body);
    if (!variables.ids) return Response.json({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } });
    assert.deepEqual(variables.teams, ['ENG']);
    assert.ok(variables.ids.includes(moved.id), 'spare lookup budget still checks for issues that might have moved');
    // Every requested id comes back done: only the picked team's may change here.
    const nodes = rows.map((r) => ({ ...r, team: r.id === moved.id ? rows[0].team : r.team, state: { type: 'completed', name: 'Done' } }));
    return Response.json({ data: { issues: { nodes } } });
  });
  assert.equal((await importLinear(null, 'k', ['ENG'])).updated, 2);
  assert.equal(issues.findIssue(null, 'MKT-1')!.status, 'backlog');
  assert.equal(issues.findIssue(null, 'MKT-2')!.status, 'done');
  assert.equal(issues.findIssue(null, 'MKT-2')!.ext?.linearTeam, 'ENG');
});

test('a selected Linear team gets its closure lookups before the batch budget runs out', async (t) => {
  const teamIssue = (key: string, n: number) => ({ ...node(n), id: `${key}-${n}-id`, identifier: `${key}-${n}`, url: `https://linear.app/acme/issue/${key}-${n}/test`, team: { key, name: key } });
  const legacy = teamIssue('SHIP', 1), current = { ...teamIssue('SHIP', 2), url: 'https://linear.app/acme/issue/nonstandard-link' };
  const other = Array.from({ length: 1_001 }, (_, i) => teamIssue('OTHER', i + 1));
  const imported = fromLinear(legacy, () => null);
  // Legacy rows do not have team metadata. Their Dreamshift group and local key may not match the Linear team.
  issues.importIssues(null, [...other.map((r) => fromLinear(r, () => null)), { ...imported, ext: { linear: legacy.id, url: legacy.url }, group: { key: 'LOCAL', name: 'Local group' } }, fromLinear(current, () => null)]);

  const lookups: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: { body: string }) => {
    const { variables } = JSON.parse(init.body) as { variables: { ids?: string[]; teams: string[] } };
    assert.deepEqual(variables.teams, ['SHIP']);
    if (!variables.ids) return Response.json({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } });
    const ids = variables.ids;
    lookups.push(ids);
    assert.ok(ids.length <= 100);
    const nodes = [legacy, current].filter((r) => ids.includes(r.id)).map((r) => ({ ...r, state: { type: 'completed', name: 'Done' } }));
    return Response.json({ data: { issues: { nodes } } });
  });
  assert.equal((await importLinear(null, 'lin_test', ['SHIP'])).updated, 2);
  assert.deepEqual(lookups[0].slice(0, 2), [legacy.id, current.id]);
  assert.ok(lookups.length <= 10);
  assert.equal(issues.findIssue(null, 'LOCAL-1')?.status, 'done');
  assert.equal(issues.findIssue(null, 'SHIP-2')?.status, 'done');
  assert.equal(issues.findIssue(null, 'OTHER-1')?.status, 'backlog');
});

test('a run again follows only what changed there (followsOutside)', () => {
  assert.equal(issues.followsOutside('todo', 'done', 'todo'), true);
  assert.equal(issues.followsOutside('todo', 'todo', 'progress'), false, 'unchanged there: ours stays');
  assert.equal(issues.followsOutside(undefined, 'done', 'todo'), true, 'imported before the state was kept: a close counts');
  assert.equal(issues.followsOutside(undefined, 'progress', 'todo'), false);
  assert.equal(issues.followsOutside('todo', 'done', 'done'), false);
});

test('GitHub issues: status, priority from labels, colors, the number kept, people by login', () => {
  assert.deepEqual(['P1', 'priority: urgent', 'Low', 'bug'].map((l) => priorityFromLabels([l])), [2, 1, 4, 0]);
  const g = (o: object = {}) => ({ number: 42, title: 'Crash on start', body: 'Steps', state: 'open' as const, labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'P0' }], assignees: ['octo'], url: 'https://github.com/acme/rocket/issues/42', created: '2026-12-01T10:00:00Z', ...o });
  const x = fromGithub('acme/rocket', g(), (l) => (l === 'octo' ? 'me' : null));
  assert.deepEqual([x.ext.github, x.num, x.status, x.priority, x.assignee, x.group.name, x.group.key, x.labelColors], ['acme/rocket#42', 42, 'todo', 1, 'me', 'rocket', 'ROC', { bug: 'd73a4a' }]);
  // A label name cut at 30 keeps a whole emoji, and its color stays under the same name.
  const lx = fromGithub('acme/rocket', g({ labels: [{ name: `${'a'.repeat(29)}📅x`, color: 'ff0000' }] }), () => null);
  assert.deepEqual(lx.labels, ['a'.repeat(29)]);
  assert.deepEqual(lx.labelColors, { ['a'.repeat(29)]: 'ff0000' });
  assert.equal(fromGithub('acme/rocket', g({ assignees: [] }), () => null).status, 'backlog');
  assert.equal(fromGithub('acme/rocket', g({ state: 'closed', reason: 'not_planned' }), () => null).status, 'canceled');
  assert.equal(fromGithub('acme/rocket', g({ state: 'closed', reason: 'duplicate' }), () => null).status, 'canceled');
  assert.equal(fromGithub('acme/rocket', g({ state: 'closed', reason: 'completed' }), () => null).status, 'done');
  const r = issues.importIssues(null, [x]);
  assert.equal(r.added, 1);
  const got = issues.listIssues(null).issues.find((i) => i.ext?.github === 'acme/rocket#42')!;
  assert.equal(got.key, 'ROC-42');
  assert.equal(issues.listIssues(null).labels.find((l) => l.name === 'bug')!.color, '#d73a4a', 'the label keeps its color');
  assert.equal(keyFrom('42'), 'IMP');
});

test('GitHub import does not reuse a moved to-do key alias', () => {
  const row = fromGithub('acme/alias-reservation', {
    number: 1, title: 'Imported checklist', state: 'open', labels: [], assignees: [],
    url: 'https://github.com/acme/alias-reservation/issues/1', created: '2026-03-01T00:00:00Z',
  }, () => null);
  const group = issues.addGroup(null, { name: row.group.name, key: row.group.key });
  assert.equal(group.key, row.group.key);
  const original = issues.addIssue({ person: null }, { title: 'My checklist', group: group.id });
  issues.updateIssue({ person: null }, original.id, { group: null });
  assert.equal(issues.findIssue(null, original.key)?.id, original.id);

  assert.equal(issues.importIssues(null, [row]).added, 1);
  const imported = issues.listIssues(null).issues.find((i) => i.ext?.github === 'acme/alias-reservation#1')!;
  assert.equal(imported.key, `${group.key}-2`);
  assert.equal(issues.findIssue(null, original.key)?.id, original.id);
});

test('GitHub: changing the case of the owner and repository keeps the same to-do', () => {
  const row = (repo: string) => fromGithub(repo, {
    number: 17, title: 'Launch', state: 'open', labels: [], assignees: [],
    url: `https://github.com/${repo}/issues/17`, created: '2026-03-01T00:00:00Z',
  }, () => null);
  assert.equal(issues.importIssues(null, [row('Acme/Orbiter')]).added, 1);
  const again = issues.importIssues(null, [row('acme/ORBITER'), row('other/Orbiter')]);
  assert.deepEqual([again.added, again.skipped], [1, 1]);
  assert.ok(issues.listIssues(null).issues.some((i) => i.ext?.github === 'Acme/Orbiter#17'));
});

test('GitHub: check for closures only in selected repositories, regardless of case', () => {
  const previous = ['Acme/Orbiter#17', 'Acme/Orbiter#18', 'other/Orbiter#18'];
  assert.deepEqual(missingGithubIssues(['acme/ORBITER'], ['acme/ORBITER#17'], previous), ['Acme/Orbiter#18']);
});

test('GitHub repositories with the same first letters keep separate groups on later imports too', () => {
  const row = (repo: string, number: number) => fromGithub(repo, {
    number, title: repo, state: 'open', labels: [], assignees: [],
    url: `https://github.com/${repo}/issues/${number}`, created: '2026-03-01T00:00:00Z',
  }, () => null);
  const server = row('acme/api-server', 1);
  const client = row('acme/api-client', 1);
  assert.deepEqual(issues.importIssues(null, [server, client]).groups, ['api-server', 'api-client']);
  const again = issues.importIssues(null, [client, row('acme/api-client', 2)]);
  assert.deepEqual([again.added, again.skipped, again.groups], [1, 1, ['api-client']]);
  const { issues: items, groups } = issues.listIssues(null);
  const api = items.filter((i) => i.ext?.github?.startsWith('acme/api-'));
  assert.deepEqual(api.map((i) => groups.find((g) => g.id === i.group)?.name), ['api-server', 'api-client', 'api-client']);
  assert.equal(new Set(api.map((i) => i.key)).size, 3);
});

test('CSV import: an Excel sep= line selects the separator before the header', () => {
  const csv = '\uFEFFsep=;\r\nTitle;Due Date\r\nShip;2026-12-25\r\n';
  const [item] = previewCsv(csv, 'Ship.csv').sample;
  assert.deepEqual([item?.text, item?.due], ['Ship', '2026-12-25']);
  assert.equal(importCsv(null, csv, 'Ship.csv').added, 1);
  assert.deepEqual(parseCsv('SEP=|\nTitle|Notes\nPlan|a,b\n'), [['Title', 'Notes'], ['Plan', 'a,b']]);
  assert.deepEqual(parseCsv('Title\nsep=;\n'), [['Title'], ['sep=;']]);
});

test('CSV: separators, quotes, the columns of Jira, Asana and Trello, dates and words', () => {
  assert.deepEqual(parseCsv('a;b\n"x;1";"say ""hi"""\n'), [['a', 'b'], ['x;1', 'say "hi"']]);
  // A comma inside a quoted header name is no separator: the ;-file and the tab file are read by theirs.
  assert.deepEqual(parseCsv('Name;"Due date, local";"Tags, list"\nShip it;2026-12-20;"a, b"\n'), [['Name', 'Due date, local', 'Tags, list'], ['Ship it', '2026-12-20', 'a, b']]);
  assert.deepEqual(parseCsv('"Title, short"\tStatus\nA, B\tDone\n'), [['Title, short', 'Status'], ['A, B', 'Done']]);
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n1,"two\nlines"\r\n\r\n'), [['a', 'b'], ['1', 'two\nlines']]);
  // One column: no separator in the header, so a comma or semicolon in a title is part of it.
  assert.deepEqual(parseCsv('Title\nBuy milk, eggs and bread\nCall Anna; ask about Friday\n"Quoted, too"\n'), [['Title'], ['Buy milk, eggs and bread'], ['Call Anna; ask about Friday'], ['Quoted, too']]);
  assert.deepEqual(fromCsv(parseCsv('Title\nBuy milk, eggs and bread\n'), 'shopping.csv').items.map((i) => i.text), ['Buy milk, eggs and bread']);
  const leadingBlankLines = parseCsv('\uFEFF \r\n\r\nTitle;Description\r\nBuy milk, eggs and bread;For Friday\r\n');
  assert.deepEqual(fromCsv(leadingBlankLines, 'shopping.csv').items.map((i) => i.text), ['Buy milk, eggs and bread'], 'leading blank lines do not hide the CSV header');
  // Classic Mac CR-only line endings: separator detection reads only the header row.
  assert.deepEqual(parseCsv('Title;Description\rBuy milk, eggs, butter;Store\rCall Ada, Bob, Eve;Office'), [
    ['Title', 'Description'],
    ['Buy milk, eggs, butter', 'Store'],
    ['Call Ada, Bob, Eve', 'Office'],
  ]);
  assert.deepEqual(['2026-12-16', '16/Dec/26 10:00 AM', '12/16/2026', '16.12.2026', 'Dec 16, 2026', 'soon'].map((d) => csvDate(d)), ['2026-12-16', '2026-12-16', '2026-12-16', '2026-12-16', '2026-12-16', null]);
  // Day first (UK, Europe, India): a column decides it by a first number over 12, as a spreadsheet does.
  assert.equal(csvDate('16/12/2026', true), '2026-12-16');
  // A Chinese or Japanese spreadsheet's full-width digits and dashes (web/textin.ts).
  assert.equal(csvDate('２０２６－１２－１６'), '2026-12-16');
  assert.equal(csvPriority('２'), 2);
  assert.deepEqual(
    ['2027-02-29', '04/31/2027', '31.04.2027', '30/Feb/27', '1900-02-29'].map((d) => csvDate(d)),
    [null, null, null, null, null],
  );
  assert.equal(csvDate('29/Feb/28'), '2028-02-29');
  assert.equal(csvDate('2000-02-29'), '2000-02-29');
  assert.equal(dayFirstDates(['', '05/01/2026', '16/12/2026']), true);
  assert.equal(dayFirstDates(['05/01/2026', '12/16/2026']), false, 'US');
  assert.equal(dayFirstDates(['05/01/2026', '06/02/2026']), false, 'nothing tells: US, as before');
  const uk = fromCsv(parseCsv('Title,Due date,Created\nPay rent,05/01/2027,16/12/2026\nTax return,31/01/2027,16/12/2026\n'), 'uk.csv');
  assert.deepEqual(uk.items.map((x) => x.due), ['2027-01-05', '2027-01-31'], 'the 5th of January, not the 1st of May');
  assert.equal(uk.items[0].at, Date.parse('2026-12-16T12:00:00Z'));
  assert.deepEqual(['Done', 'In Progress', "Won't Do", 'Code Review', 'Backlog', 'Selected for Development', ''].map(csvStatus), ['done', 'progress', 'canceled', 'review', 'backlog', 'todo', 'todo']);
  assert.deepEqual(['Not done', 'Not Completed', 'not closed', 'Not planned'].map(csvStatus), ['todo', 'todo', 'todo', 'canceled'], 'a leading "not" keeps the task open');
  assert.deepEqual(['To be done', 'Almost done', 'In review, to be released', 'Erledigt', 'sprint_active', 'Backlog (Inactive)'].map(csvStatus), Array(6).fill('todo'), "a team's own status names are To do");
  assert.deepEqual(['Highest', 'High', 'Medium', 'Low', '2', ''].map(csvPriority), [1, 2, 3, 4, 2, 0]);
  // Jira: Summary, Issue key, a Labels column twice, its date form; the project key becomes the group's.
  const jira = fromCsv(parseCsv('Summary,Issue key,Issue Type,Status,Priority,Assignee,Labels,Labels,Due date,Description,Project name\nFix login,ABC-12,Bug,In Progress,High,someone,auth,web,20/Dec/26 12:00 PM,It breaks,Alpha\nOld one,ABC-3,Task,Done,Low,,,,,,Alpha\n'), 'jira.csv');
  assert.deepEqual(jira.columns.labels, 'Issue Type, Labels');
  const a = jira.items[0];
  assert.deepEqual([a.key, a.num, a.status, a.priority, a.labels, a.due, a.notes, a.group.name, a.group.key, a.assignee], ['ABC-12', 12, 'progress', 2, ['Bug', 'auth', 'web'], '2026-12-20', 'It breaks', 'Alpha', 'ABC', 'me']);
  assert.equal(jira.items[1].status, 'done');
  // Asana: Name, Completed At, Section/Column, Tags, Projects.
  const asana = fromCsv(parseCsv('Task ID,Created At,Completed At,Name,Section/Column,Assignee,Due Date,Tags,Notes,Projects\n1201,2026-11-02,,Write the brief,Doing,,2026-12-18,writing,,Launch\n1202,2026-11-02,2026-11-20,Old task,Done,,,,,Launch\n'), 'asana.csv');
  assert.deepEqual([asana.items[0].status, asana.items[0].group.name, asana.items[0].labels, asana.items[1].status], ['progress', 'Launch', ['writing'], 'done']);
  // Trello: Card Name, List Name, Closed; no project column: the file's name is the group.
  const trello = fromCsv(parseCsv('Card ID,Card Name,Card Description,Labels,List Name,Closed,Due Date\nc1,Plan the trip,,travel,To Do,false,\n'), 'my-board.csv');
  assert.deepEqual([trello.items[0].status, trello.items[0].group.name], ['backlog', 'my board']);
  assert.equal(fromCsv(parseCsv('foo,bar\n1,2\n'), 'x.csv').items.length, 0, 'no title column: nothing');
  // ClickUp: Due Date and Date Created are Unix milliseconds (noon UTC, read here in the server's zone).
  assert.deepEqual(['1797422400000', '1797422400', '12345678901'].map((d) => csvDate(d)), ['2026-12-16', '2026-12-16', null]);
  const clickup = fromCsv(parseCsv('Task ID,Task Name,Status,Due Date,Due Date Text,Date Created,Date Created Text\n86abc,Write report,to do,1797422400000,12/16/2026,1795262400000,11/21/2026\n'), 'clickup.csv');
  assert.deepEqual([clickup.items[0].due, new Date(clickup.items[0].at).toISOString().slice(0, 10)], ['2026-12-16', '2026-11-21']);
});

test('CSV import: a space before quoted notes keeps commas out of the status column', () => {
  const csv = 'Title,Notes,Status,Due Date\nShip, "Build, Done, QA pending",Open,2026-12-25\n';
  const preview = previewCsv(csv, 'Build.csv');
  assert.equal(preview.open, 1);
  assert.equal(preview.sample[0]?.due, '2026-12-25');
  assert.deepEqual(parseCsv(csv)[1], ['Ship', 'Build, Done, QA pending', 'Open', '2026-12-25']);
  assert.deepEqual(parseCsv('Title;Notes\nPlan;  "first; ""second""\nthird"'), [['Title', 'Notes'], ['Plan', 'first; "second"\nthird']]);
  assert.deepEqual(parseCsv('Title\tNotes\nPlan\t "a\tb"'), [['Title', 'Notes'], ['Plan', 'a\tb']]);
});

test('CSV import: the preview counts a to-do here that the file closes, also when no row is open (#8220)', () => {
  const csv = (status: string) => `Title,ID,Status\nPackage release,REL-8220,${status}\n`;
  const counts = (status: string) => {
    const p = previewCsv(csv(status), 'Release8220.csv');
    return [p.open, p.updates];
  };
  assert.deepEqual(counts('Done'), [0, 0], 'never imported: nothing to do');
  importCsv(null, csv('In Progress'), 'Release8220.csv');
  assert.deepEqual(counts('In Progress'), [1, 0], 'the same file again');
  assert.deepEqual(counts('Done'), [0, 1]);
  assert.equal(importCsv(null, csv('Done'), 'Release8220.csv').updated, 1, 'the import does what the preview says');
  assert.deepEqual(counts('Done'), [0, 0], 'closed here now');
});

test('CSV: an impossible slash date cannot change the order of other dates in the column', () => {
  const csv = 'Title,Due date\nFirst,16/12/2026\nSecond,05/01/2027\nInvalid,31/13/2026\n';
  assert.deepEqual(previewCsv(csv, 'dates.csv').sample.map((i) => i.due), ['2026-12-16', '2027-01-05', undefined]);
});

test('CSV: dates with dashes read like the ones with slashes, in either order', () => {
  assert.deepEqual(['12-16-2026', '12-16-26', '16-12-2026'].map((d) => csvDate(d)), ['2026-12-16', '2026-12-16', null]);
  assert.equal(csvDate('16-12-2026', true), '2026-12-16');
  assert.equal(csvDate('12/16-2026'), null, 'two different separators are no date');
  assert.equal(dayFirstDates(['05-01-2026', '16-12-2026']), true);
  assert.equal(dayFirstDates(['05-01-2026', '12-16-2026']), false, 'US');
  const csv = 'Title,Due date\nFirst,16-12-2026\nSecond,05-01-2027\n';
  assert.deepEqual(previewCsv(csv, 'dates.csv').sample.map((i) => i.due), ['2026-12-16', '2027-01-05']);
});

test('CSV: a day without a year names no date', () => {
  assert.deepEqual(['Dec 16', '16 Dec', 'December 16', 'Dec 16 10:00'].map((d) => csvDate(d)), Array(4).fill(null));
  assert.equal(csvDate('Dec 16, 2026'), '2026-12-16', 'a written year stays');
  assert.equal(csvDate('Dec 2026'), '2026-12-01', 'a month and a year keep their year');
});

test('CSV import: unchecked completion flags keep existing to-dos open', () => {
  // Jira writes "Unresolved" in its Resolved column, other tools a "-": both stay open; a date is done (#6369).
  const csv = 'Title,ID,Completed\nPlan,FL-1,N\nCall,FL-2,off\nSend,FL-3,Unchecked\nPublish,FL-4,Yes\nFix,FL-5,Unresolved\nTest,FL-6,-\nShip,FL-7,20/Dec/26 12:00 PM\n';
  const name = 'Flags.csv';
  assert.equal(importCsv(null, csv.replace(/,(N|off|Unchecked|Yes|Unresolved|-|20\/Dec\/26 12:00 PM)\n/g, ',false\n'), name).added, 7);
  assert.equal(importCsv(null, csv, name).updated, 2);
  assert.deepEqual(previewCsv(csv, name).sample.map((i) => i.text), ['Plan', 'Call', 'Send', 'Fix', 'Test']);
  assert.equal(issues.listIssues(null).issues.find((i) => i.text === 'Publish')!.status, 'done');
});

test('CSV import: a ticked "Done" column means the task is done', () => {
  const csv = 'Name,Done\nBook flight,Yes\nPack bags,No\n';
  assert.deepEqual(previewCsv(csv, 'Trip.csv').sample.map((i) => i.text), ['Pack bags']);
});

test('CSV import: a Trello card marked complete (Due Complete) is done, whichever list it is in', () => {
  const csv = 'Card ID,Card Name,List Name,Board Name,Archived,Due Complete\nt1,Draft the page,To Do,Site,false,false\nt2,Pick a font,To Do,Site,false,true\n';
  assert.deepEqual(previewCsv(csv, 'Site.csv').sample.map((i) => i.text), ['Draft the page']);
});

test('CSV import: closed rows are not added, the same file again adds nothing, a newer export closes the done ones', () => {
  const v1 = 'Title,ID,Status\nShip it,R-1,Todo\nTest it,R-2,In Progress\nGone,R-3,Done\n';
  const p = previewCsv(v1, 'Release.csv');
  assert.deepEqual([p.rows, p.open, p.groups], [3, 2, ['Release']]);
  assert.deepEqual(importCsv(null, v1, 'Release.csv'), { added: 2, updated: 0, skipped: 1, groups: ['Release'] });
  assert.deepEqual(importCsv(null, v1, 'Release.csv'), { added: 0, updated: 0, skipped: 3, groups: [] });
  const r = importCsv(null, v1.replace('Test it,R-2,In Progress', 'Test it,R-2,Done'), 'Release.csv');
  assert.equal(r.updated, 1);
  assert.equal(issues.listIssues(null).issues.find((i) => i.text === 'Test it')!.status, 'done');
  assert.throws(() => importCsv(null, 'a,b\n1,2\n', 'x.csv'), /title column/);
});

test('CSV import: id-less rows with the same title all import, the same file again adds nothing', () => {
  const csv = 'Title,Due Date,Notes\nPay rent,2027-01-01,January\nPay rent,2027-02-01,February\n';
  const p = previewCsv(csv, 'rent.csv');
  assert.deepEqual([p.rows, p.open], [2, 2]);
  assert.deepEqual(importCsv(null, csv, 'rent.csv'), { added: 2, updated: 0, skipped: 0, groups: ['rent'] });
  assert.deepEqual(importCsv(null, csv, 'rent.csv'), { added: 0, updated: 0, skipped: 2, groups: [] });
  const dues = issues.listIssues(null).issues.filter((i) => i.text === 'Pay rent').map((i) => i.due).sort();
  assert.deepEqual(dues, ['2027-01-01', '2027-02-01']);
});

test('CSV import: only ISO timestamps with an explicit zone change calendar days', () => {
  assert.equal(csvDate('2026-12-20T18:30:00Z', false, 'Asia/Shanghai'), '2026-12-21');
  assert.equal(csvDate('2026-12-21T00:30:00.000+08:00', false, 'America/Los_Angeles'), '2026-12-20');
  assert.equal(csvDate('2026-12-20 18:30-0500', false, 'Asia/Shanghai'), '2026-12-21');
  assert.equal(csvDate('2026-12-20T18:30:00', false, 'Asia/Shanghai'), '2026-12-20');
  assert.equal(csvDate('2026-12-20', false, 'America/Los_Angeles'), '2026-12-20');
  assert.equal(csvDate('2026-02-30T12:00:00Z', false, 'Asia/Shanghai'), null);
});

test('CSV import treats an hour-only offset like the same offset with zero minutes', () => {
  const rows = parseCsv('Title,Due Date\nCall,2026-12-16 23:30:00+00');
  assert.equal(fromCsv(rows, 'tasks.csv', () => null, 'Asia/Shanghai').items[0].due, '2026-12-17');
  assert.equal(csvDate('2026-12-16 20:30-05', false, 'UTC'), '2026-12-17');
  assert.equal(csvDate('2026-12-16 01:30 +08', false, 'UTC'), '2026-12-15');
  assert.equal(csvDate('2026-12-16 01:30+25', false, 'UTC'), null);
});

test('CSV import: a space before the time zone does not change the due date', () => {
  for (const zone of [' +0000', ' +00:00', ' UTC', ' GMT', 'Z']) {
    const rows = parseCsv(`Title,Due Date\nCall,2026-12-16 23:30:00${zone}`);
    assert.equal(fromCsv(rows, 'tasks.csv', () => null, 'Asia/Shanghai').items[0].due, '2026-12-17', zone);
  }
  assert.equal(csvDate('2026-12-16 01:30 +0200', false, 'America/Los_Angeles'), '2026-12-15');
  assert.equal(csvDate('2026-02-30 23:30 UTC', false, 'Asia/Shanghai'), null);
  assert.equal(csvDate('2026-12-16 23:30:00', false, 'Asia/Shanghai'), '2026-12-16');
});

test('CSV import reads US and day-first dates with a time and zone like the same ISO timestamp (#7698)', () => {
  const rows = parseCsv('Title,Due Date\nCall,12/16/2026 23:30:00 UTC\nReview,12-16-2026 23:30:00 UTC\nShip,2026-12-16 23:30:00 UTC');
  assert.deepEqual(fromCsv(rows, 'tasks.csv', () => null, 'Asia/Shanghai').items.map((i) => i.due), Array(3).fill('2026-12-17'));
  assert.equal(csvDate('16/12/2026 9:30 -0500', true, 'Asia/Shanghai'), '2026-12-16');
  assert.equal(csvDate('16/12/2026 20:30 -0500', true, 'Asia/Shanghai'), '2026-12-17');
  assert.equal(csvDate('12/16/2026 23:30:00', false, 'Asia/Shanghai'), '2026-12-16', 'no zone keeps the written day');
  assert.equal(csvDate('02/30/2026 23:30 UTC', false, 'Asia/Shanghai'), null);
});

test('CSV import reads US time zone abbreviations in the person’s zone', () => {
  assert.equal(csvDate('Wed, 16 Dec 2026 23:30:00 PST', false, 'America/Los_Angeles'), '2026-12-16');
  assert.equal(csvDate('Jun 15, 2026 11:30 PM EDT', false, 'America/New_York'), '2026-06-15');
});

test('CSV import: a Notion time keeps its day, with the time zone Notion puts in brackets', () => {
  assert.equal(csvDate('December 16, 2026 11:30 PM (GMT+5:30)', false, 'Asia/Kolkata'), '2026-12-16');
  assert.equal(csvDate('December 16, 2026 12:30 AM (EST)', false, 'America/New_York'), '2026-12-16');
  // The offset before a zone's name already says the zone (RFC 2822).
  assert.equal(csvDate('Wed, 16 Dec 2026 23:30:00 -0500 (EST)', false, 'America/New_York'), '2026-12-16');
});

test('CSV import: a ClickUp date is the day the person set, also on a server in another time zone', () => {
  // ClickUp keeps a due date without a time at 4:00 where the person set it: 16 Dec in India is 22:30 UTC on the 15th.
  const due = Date.parse('2026-12-15T22:30:00Z');
  assert.equal(csvDate(String(due)), '2026-12-15', "no zone known: the server's day, as before");
  assert.equal(csvDate(String(due), false, 'Asia/Kolkata'), '2026-12-16');
  assert.equal(csvDate('Wed, 16 Dec 2026 23:30:00 +0000', false, 'Asia/Kolkata'), '2026-12-17');
  assert.equal(csvDate('Dec 16, 2026 01:30 AM UTC', false, 'America/Los_Angeles'), '2026-12-15');
  assert.equal(csvDate('Dec 16, 2026', false, 'America/Los_Angeles'), '2026-12-16');
  saveSettings({ timeZone: 'Asia/Kolkata' }, null);
  const csv = `Task ID,Task Name,Status,Due Date,Due Date Text\n86xyz,Pay the rent,to do,${due},12/16/2026\n`;
  assert.equal(previewCsv(csv, 'clickup.csv', null).sample[0].due, '2026-12-16', 'the preview');
  importCsv(null, csv, 'clickup.csv');
  assert.equal(issues.listIssues(null).issues.find((i) => i.text === 'Pay the rent')!.due, '2026-12-16', 'the to-do');
});

test('CSV import: ClickUp writes Assignees and Tags as [a,b]: the brackets are not part of a tag or a name', () => {
  assert.deepEqual(['[bug, urgent]', ' [Ada Lovelace] ', '[]', 'bug, urgent', '[WIP] docs', '['].map(listCell), ['bug, urgent', 'Ada Lovelace', '', 'bug, urgent', '[WIP] docs', '[']);
  const csv = 'Task ID,Task Name,Assignees,Tags,Status\n86abc,Write report,"[Ada Lovelace,Bob Marsh]","[bug, urgent]",to do\n86abd,Nobody has this,[],[],to do\n86abe,One of each,[Bob Marsh],[docs],to do\n';
  // On a shared server a name matches the person; alone, anyone named is "me".
  const people: Record<string, string> = { 'ada lovelace': 'ada', 'bob marsh': 'bob' };
  const shared = (cell: string) => cell.split(/[,;]/).map((x) => people[x.trim().toLowerCase()]).find(Boolean) ?? null;
  const rows = (personOf?: (cell: string) => string | null) => fromCsv(parseCsv(csv), 'clickup.csv', personOf).items.map((i) => [i.labels, i.assignee, i.status]);
  assert.deepEqual(rows(shared), [[['bug', 'urgent'], 'ada', 'todo'], [[], null, 'backlog'], [['docs'], 'bob', 'todo']]);
  // Nobody assigned ("[]") is nobody alone too: the to-do waits in the backlog, it is not mine.
  assert.deepEqual(rows(), [[['bug', 'urgent'], 'me', 'todo'], [[], null, 'backlog'], [['docs'], 'me', 'todo']]);
});

test('GitHub: the repository picker lists every page, not only the first 100', async () => {
  // A stand-in for gh on the PATH the service gives it (cleanEnv: ~/.local/bin first): it says what it was asked.
  const bin = path.join(dir, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const asked = path.join(dir, 'gh-args');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${asked}'\ncase " $* " in *' --paginate '*) n=150 ;; *) n=100 ;; esac\ni=1\nwhile [ $i -le $n ]; do printf '{"name":"acme/r%s","private":false,"open":1}\\n' $i; i=$((i+1)); done\n`,
    { mode: 0o755 },
  );
  const { githubRepos } = await import('./issueimport.ts');
  const repos = await githubRepos(undefined);
  assert.equal(repos.length, 150);
  assert.equal(repos[149].name, 'acme/r150');
  assert.ok(fs.readFileSync(asked, 'utf8').split('\n').includes('--paginate'));
});

test('GitHub: an issue moved to another repository stays as it is, and never closes the one with its new number', async () => {
  const issue = (number: number, state: 'open' | 'closed') => ({ number, title: `Issue ${number}`, state, labels: [], assignees: [], url: '', created: '2026-01-01T00:00:00Z' });
  issues.importIssues(null, [7, 12].map((n) => fromGithub('acme/moved', issue(n, 'open'), () => null)));
  // #7 is no longer in the open list; asked for it, GitHub follows the move and answers with #12 of the other repository.
  const bin = path.join(dir, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ncase "$*" in *state=open*) echo '${JSON.stringify(issue(12, 'open'))}' ;; *issues/7*) echo '${JSON.stringify(issue(12, 'closed'))}' ;; esac\n`, { mode: 0o755 });
  const { importGithub } = await import('./issueimport.ts');
  assert.equal((await importGithub(null, ['acme/moved'])).updated, 0);
  assert.deepEqual(issues.openImported(null, 'github').map((e) => e.github).filter((id) => id?.startsWith('acme/moved')), ['acme/moved#7', 'acme/moved#12']);
});

test('CSV: a label or a group name cut at its limit is kept whole, never half an emoji', () => {
  const { items } = fromCsv(parseCsv(`Title,Labels,Project\nShip it,"${'a'.repeat(29)}🚀x","${'g'.repeat(59)}🚀x"\n`), 'x.csv');
  assert.deepEqual(items[0].labels, ['a'.repeat(29)]);
  assert.equal(items[0].group.name, 'g'.repeat(59));
  const { items: named } = fromCsv(parseCsv('Title\nShip it\n'), `${'f'.repeat(59)}🚀x.csv`);
  assert.equal(named[0].group.name, 'f'.repeat(59));
});

test('CSV import: punctuation in a single project name keeps same-title tasks separate', () => {
  const csv = 'Title,Project,Status\nRelease,"Mobile, US",Open\nRelease,"Mobile, EU",Open\n';
  const groups = ['Mobile, US', 'Mobile, EU'];
  assert.deepEqual(previewCsv(csv, 'mobile.csv').groups, groups);
  assert.deepEqual(importCsv(null, csv, 'mobile.csv'), { added: 2, updated: 0, skipped: 0, groups });
  assert.equal(importCsv(null, csv, 'mobile.csv').skipped, 2);
  assert.deepEqual(previewCsv('Title;Project Name\nShip;"App; QA"', 'team.csv').groups, ['App; QA']);
  assert.deepEqual(previewCsv('Name,Projects\nShip,"App, QA"', 'asana.csv').groups, ['App']);
});

test('CSV import falls back to Assignee Email when Assignee is empty or unknown', () => {
  const rows = parseCsv('Title,Assignee,Assignee Email\nReview,,jane@example.com\nReport,J. Doe,jane@example.com');
  const { items } = fromCsv(rows, 'tasks.csv', (cell) => cell === 'jane@example.com' ? 'jane' : null);
  assert.deepEqual(items.map((i) => [i.assignee, i.status]), [['jane', 'todo'], ['jane', 'todo']]);
});

test('CSV import: a status with a curly apostrophe is canceled like the straight one', () => {
  assert.deepEqual(['Won’t Do', 'Won’t Fix'].map(csvStatus), ['canceled', 'canceled']);
});

test('CSV import: "Unstarted" has not begun yet, like "Not started"', () => {
  assert.deepEqual(['Unstarted', 'Started'].map(csvStatus), ['todo', 'progress']);
  const { items } = fromCsv(parseCsv('Title,Status,Assignee\nWrite the docs,Unstarted,jane\nPlan the launch,Unstarted,\n'), 'tasks.csv', (cell) => cell || null);
  assert.deepEqual(items.map((i) => i.status), ['todo', 'backlog']);
});

test('CSV import: Linear exports fall back from empty Project to Team and close Archived rows alongside Completed', () => {
  const csv = [
    'ID,Team,Title,Status,Project,Completed,Archived',
    'ENG-101,Engineering,Ship API,In Progress,,,',
    'ENG-102,Engineering,Old task,Todo,,,2026-12-05',
    'ENG-103,Engineering,Add Stripe,Todo,Payments,,',
  ].join('\n') + '\n';
  const { items } = fromCsv(parseCsv(csv), 'linear-export.csv');
  assert.deepEqual(
    items.map((i) => [i.key, i.group.name, i.status]),
    [
      ['ENG-101', 'Engineering', 'progress'],
      ['ENG-102', 'Engineering', 'done'],
      ['ENG-103', 'Payments', 'backlog'],
    ],
  );
});

test('CSV import: status and priority come from the standard values of the tools, written any way', () => {
  assert.deepEqual(['to do', 'TODO', 'Open', 'Not started', 'Unstarted', 'in_progress', 'In-Review', 'complete', 'Resolved', 'Cancelled', 'Duplicate', 'Triage'].map(csvStatus), ['todo', 'todo', 'todo', 'todo', 'todo', 'progress', 'review', 'done', 'done', 'canceled', 'canceled', 'backlog']);
  assert.deepEqual(['Urgent', 'Blocker', 'P0', 'Major', 'Normal', 'Lowest', 'Trivial', '4', 'P3 - Not urgent', 'Non-critical', 'No priority'].map(csvPriority), [1, 1, 1, 2, 3, 4, 4, 4, 0, 0, 0]);
  const { items } = fromCsv(parseCsv('Title,Status,Priority\nShip,Done,High\nPlan,Almost done,Very high\n'), 'tasks.csv');
  assert.deepEqual(items.map((i) => [i.status, i.priority]), [['done', 2], ['backlog', 0]]);
});
