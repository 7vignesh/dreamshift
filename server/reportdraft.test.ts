// An agent's issue text for GitHub (issue #963): the agent puts it on a card, only the person's Send approves it, and
// the task that posts it gets exactly that text. Bugs and ideas alike.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-reportdraft-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
delete process.env.TASKDESK_REPORT_URL;

const br = await import('./bugreport.ts');
const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { githubReportPrompt } = await import('./prompts.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

type Ask = Extract<ReturnType<typeof store.getEvents>[number], { kind: 'ask' }>;
// Single-user mode: an agent's call is the system actor with `via` naming its task (tools.ts callApi).
const agentOf = (taskId: string) => ({ person: null, actor: { kind: 'system' as const }, via: taskId });
const draftCard = (taskId: string) => store.getEvents(taskId).find((e): e is Ask => e.kind === 'ask' && !!e.report && !e.answered);

test('offer with text: a card with the exact, masked text and Send; it replaces the agent\'s open card', async () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.addEvent(t.id, { kind: 'ask', question: 'Older question?', options: [{ label: 'A' }], links: [], commands: [] });
  const r = await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', kind: 'idea', title: 'Sort To-dos by due date', text: 'Problem: long lists.\nMail me at alice@example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const card = draftCard(t.id)!;
  assert.ok(card, 'the card is up');
  assert.equal(card.proposal, undefined, 'a plain question card: every client shows its whole text');
  assert.match(card.question, /idea/);
  assert.match(card.context ?? '', /\*\*Sort To-dos by due date\*\*/);
  assert.match(card.context ?? '', /Problem: long lists\./);
  assert.doesNotMatch(card.context ?? '', /alice@example\.com/, 'masked as it will be posted');
  assert.deepEqual(card.options.map((o) => o.reply), ['report-send', 'report-email', 'report-no']);
  assert.deepEqual(card.options.map((o) => o.label), ['Report it (via GitHub)', 'Report it (via Email)', 'Not now']);
  assert.match(card.context ?? '', /support@dreamshift\.dev/);
  const older = store.getEvents(t.id).find((e): e is Ask => e.kind === 'ask' && e.question === 'Older question?')!;
  assert.ok(older.closed, 'one open card at a time');
  assert.equal(store.getTask(t.id)?.pending, 'ask');
  const s = br.getStored(card.report!)!;
  assert.equal(s.status, 'offered');
  assert.equal(s.report.kind, 'idea');
  assert.equal(s.draft?.title, 'Sort To-dos by due date');

  const empty = await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', kind: 'bug', title: '', text: 'x' });
  assert.equal(empty.status, 400, 'a title is needed');
});

test('only the person approves: an agent can neither post nor press Send', async () => {
  const t = store.createTask({ prompt: 'y', cwd: dir, model: 'opus' });
  await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', kind: 'bug', title: 'Archive loses the draft', text: 'Steps: …' });
  const card = draftCard(t.id)!;
  const gh = await callApi(agentOf(t.id), 'POST', '/api/bug-reports/github', { kind: 'bug', text: 'x' });
  assert.equal(gh.status, 403);
  assert.match(String((gh.body as { error: string }).error), /bug-reports\/offer/, 'the refusal points to the card');
  const self = await callApi(agentOf(t.id), 'POST', `/api/tasks/${t.id}/reply`, { text: 'report-send', askId: card.id });
  assert.equal(self.status, 403);
  assert.equal(br.getStored(card.report!)?.status, 'offered');
  assert.ok(!draftCard(t.id)?.answered);
});

test('Not now: nothing is posted, the agent is told', async () => {
  const t = store.createTask({ prompt: 'z', cwd: dir, model: 'opus' });
  await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', kind: 'bug', title: 'T', text: 'B' });
  const card = draftCard(t.id)!;
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/reply`, { text: 'report-no', askId: card.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(br.getStored(card.report!)?.status, 'declined');
  const answered = store.getEvents(t.id).find((e): e is Ask => e.kind === 'ask' && e.id === card.id)!;
  assert.ok(answered.answered, 'the card is answered like any card');
});

test('Report it (via Email): exactly the approved text goes to the team\'s receiver, nothing to GitHub', async () => {
  const http = await import('node:http');
  const got: { text?: string; kind?: string }[] = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { got.push(JSON.parse(b)); res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  process.env.TASKDESK_REPORT_URL = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/taskdesk-reports`;
  try {
    const t = store.createTask({ prompt: 'mail', cwd: dir, model: 'opus' });
    await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', kind: 'idea', title: 'Dark mode on the phone', text: 'Problem: bright at night.' });
    const card = draftCard(t.id)!;
    const self = await callApi(agentOf(t.id), 'POST', `/api/tasks/${t.id}/reply`, { text: 'report-email', askId: card.id });
    assert.equal(self.status, 403, 'an agent cannot send it either');
    const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/reply`, { text: 'report-email', askId: card.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(got.length, 1, 'one report to the receiver');
    assert.equal(got[0].kind, 'idea');
    assert.match(got[0].text ?? '', /^Dark mode on the phone\n\nProblem: bright at night\./);
    assert.equal(br.getStored(card.report!)?.status, 'sent');
    assert.equal(store.listTasks().filter((x) => x.parentTaskId === t.id).length, 0, 'no GitHub task');
    const again = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/reply`, { text: 'report-email', askId: card.id });
    assert.equal(again.status, 409, 'a second click sends nothing');
  } finally {
    delete process.env.TASKDESK_REPORT_URL;
    srv.close();
  }
});

test('sending off (TASKDESK_REPORT_URL=off): the cards offer GitHub only', async () => {
  process.env.TASKDESK_REPORT_URL = 'off';
  try {
    const t = store.createTask({ prompt: 'off', cwd: dir, model: 'opus' });
    await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', kind: 'bug', title: 'T', text: 'B' });
    const card = draftCard(t.id)!;
    assert.deepEqual(card.options.map((o) => o.reply), ['report-send', 'report-no']);
    assert.doesNotMatch(card.context ?? '', /support@/);
  } finally {
    delete process.env.TASKDESK_REPORT_URL;
  }
});

test('the posting task gets exactly the approved text, and no second card', () => {
  const p = githubReportPrompt({ n: 'Alice', repo: 'dreamshiftdev/dreamshift', kind: 'idea', note: 'Also on the phone', report: '{}', approved: { title: 'Sort by due date', body: 'Problem: long lists.' } });
  assert.match(p, /exactly this title and text/);
  assert.match(p, /Title: Sort by due date/);
  assert.match(p, /Problem: long lists\./);
  assert.match(p, /> Also on the phone/);
  assert.match(p, /do not show it on another card/);
  assert.doesNotMatch(p, /before you post/);
  assert.match(p, /Do not fork, edit code, or open a pull request/);
  assert.match(githubReportPrompt({ n: 'A', repo: 'r/r', kind: 'bug', note: '', report: '{}' }), /before you post/, 'the old flow is unchanged');
});

test('review follow-ups: another task\'s agent, a second Send, a closed card', async () => {
  const t = store.createTask({ prompt: 'w', cwd: dir, model: 'opus' });
  const other = store.createTask({ prompt: 'v', cwd: dir, model: 'opus' });
  const foreign = await callApi(agentOf(other.id), 'POST', '/api/bug-reports/offer', { task: t.id, kind: 'bug', title: 'T', text: 'B' });
  assert.equal(foreign.status, 403, 'another task\'s agent puts no card into this task');
  assert.equal(draftCard(t.id), undefined);
  const summary = await callApi(agentOf(other.id), 'POST', '/api/bug-reports/offer', { task: t.id, summary: 'The login page loops.' });
  assert.equal(summary.status, 403, 'nor an offer card with a summary');
  await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', kind: 'bug', title: 'T', text: 'B' });
  const card = draftCard(t.id)!;
  store.patchEvent(t.id, card.id, { answered: true, closed: 'Replaced by a newer card.' });
  const late = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/reply`, { text: 'report-send', askId: card.id });
  assert.equal(late.status, 409, 'a closed card posts nothing and sends nothing to the agent');
  assert.equal(br.getStored(card.report!)?.status, 'offered');
});

test('an orchestrator summary is cut at 500 characters without half an emoji', async () => {
  const t = store.createTask({ prompt: 'w', cwd: dir, model: 'opus' });
  await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', summary: `${'s'.repeat(499)}\u{1F600}tail` });
  const card = store.getEvents(t.id).find((e): e is Ask => e.kind === 'ask' && e.proposal?.kind === 'bug')!;
  assert.equal(br.getStored(card.proposal?.kind === 'bug' ? card.proposal.report : '')?.report.summary, 's'.repeat(499));
});

test('an offered report goes to GitHub once: the report dialog twice at once, a retry, then the card', async () => {
  const t = store.createTask({ prompt: 'w', cwd: dir, model: 'opus' });
  await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', summary: 'The login page loops after sign-in.' });
  const card = store.getEvents(t.id).find((e): e is Ask => e.kind === 'ask' && e.proposal?.kind === 'bug')!;
  const offer = card.proposal?.kind === 'bug' ? card.proposal.report : '';
  const posting = () => store.listTasks().filter((x) => x.parentTaskId === t.id && /^Bug on GitHub/.test(x.title)).length;
  // "See it first" open on two devices, Take it to GitHub on both at the same moment.
  const both = await Promise.all([1, 2].map(() => callApi(LOCAL_CTX, 'POST', '/api/bug-reports/github', { offer, task: t.id })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  // A retry after an error the client saw, and the card's own GitHub button.
  assert.equal((await callApi(LOCAL_CTX, 'POST', '/api/bug-reports/github', { offer, task: t.id })).status, 409);
  assert.equal((await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/reply`, { text: 'bug-github', askId: card.id })).status, 409);
  assert.equal(posting(), 1, 'one task posts it');
});

test('an offered report goes to GitHub as its sheet shows it: the state of the error, masked, without what is switched off', async () => {
  const t = store.createTask({ prompt: 'w', cwd: dir, model: 'opus' });
  const step = (name: string) => store.addEvent(t.id, { kind: 'tool', name, summary: 'x', input: '' });
  const offer = async (summary: string) => {
    await callApi(agentOf(t.id), 'POST', '/api/bug-reports/offer', { task: 'self', summary });
    const card = store.getEvents(t.id).find((e): e is Ask => e.kind === 'ask' && e.proposal?.kind === 'bug' && !e.answered)!;
    return { askId: card.id, offer: card.proposal?.kind === 'bug' ? card.proposal.report : '' };
  };
  const promptOf = (r: { body: unknown }) => store.getTask(((b) => b.task ?? b.newTaskId)(r.body as { task: string; newTaskId: string }))!.prompt;
  const sheet = { task: t.id, text: 'It failed again, mail alice@example.com', contact: 'bob@example.com' };
  step('WebFetch');
  const first = await offer('The page stays empty.');
  step('Later');
  const all = promptOf(await callApi(LOCAL_CTX, 'POST', '/api/bug-reports/github', { ...sheet, offer: first.offer }));
  assert.match(all, /tool WebFetch/);
  assert.doesNotMatch(all, /tool Later/, 'the steps up to the error');
  const less = promptOf(await callApi(LOCAL_CTX, 'POST', '/api/bug-reports/github', { ...sheet, offer: (await offer('The list stays empty.')).offer, include: { steps: false, system: false } }));
  assert.doesNotMatch(less, /tool WebFetch|claude_code/, 'switched off');
  const byCard = promptOf(await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/reply`, { text: 'bug-github', askId: (await offer('The menu stays empty.')).askId, note: sheet.text }));
  for (const p of [all, less, byCard]) assert.doesNotMatch(p, /@example\.com/);
});
