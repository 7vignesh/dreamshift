// An offered bug report (the offer card) is its person's: on a shared server another person who names it when sending
// a report gets none of its contents (summary, source, chat) and does not answer its card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-report-offer-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.HOME = dir;
process.env.USERPROFILE = dir;
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, 'home');
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_KIT_SECRETS = 'file';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
// Nothing leaves this machine: reports are kept.
process.env.TASKDESK_REPORT_URL = 'off';
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: id === 'ann', git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann'), person('bob', 'Bob')] }));
fs.mkdirSync(path.join(dir, 'home', 'td-ann'), { recursive: true });
fs.mkdirSync(path.join(dir, 'home', 'td-bob'), { recursive: true });

const store = await import('./store.ts');
const br = await import('./bugreport.ts');
const { callApi } = await import('./tools.ts');
const as = (p: string) => ({ person: p, actor: { kind: 'person' as const, person: p } });
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const offerIn = (taskId: string) => {
  const card = store.getEvents(taskId).find((e) => e.kind === 'ask' && e.proposal?.kind === 'bug') as Extract<ReturnType<typeof store.getEvents>[number], { kind: 'ask' }>;
  return { card, id: (card.proposal as { report: string }).report };
};

test('sending names only the person\'s own offer: another person\'s offer and its card stay theirs', async () => {
  const annTask = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-ann'), model: 'opus', owner: 'ann' });
  assert.equal(br.offerReport(annTask.id, 'error', 'TypeError: a private detail of Ann').ok, true);
  const { card, id } = offerIn(annTask.id);

  // Bob names Ann's offer, also with Ann's chat (which he may read): his report holds his own text only.
  for (const body of [{ offer: id, text: 'Mine' }, { offer: id, task: annTask.id, text: 'Mine' }]) {
    const r = await callApi(as('bob'), 'POST', '/api/bug-reports', body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = br.getStored((r.body as { id: string }).id)!;
    assert.notEqual(s.id, id);
    assert.equal(s.person, 'bob');
    assert.ok(!JSON.stringify(s.report).includes('a private detail of Ann'), 'none of the offer\'s summary');
    assert.notEqual(s.report.source, 'error', 'not the offer\'s source');
  }
  // Only his text, no offer: the offer alone is not a report.
  assert.equal((await callApi(as('bob'), 'POST', '/api/bug-reports', { offer: id })).status, 200);
  assert.ok(!JSON.stringify(br.reportsOf('bob')).includes('a private detail of Ann'));
  const after = store.getEvents(annTask.id).find((e) => e.id === card.id) as typeof card;
  assert.ok(!after.answered, 'Ann\'s card stays open');
  assert.equal(br.getStored(id)?.status, 'offered', 'Ann\'s offer is untouched');

  // Ann sends her own offer: it carries its summary and answers her card.
  const mine = await callApi(as('ann'), 'POST', '/api/bug-reports', { offer: id });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal((mine.body as { id: string }).id, id);
  assert.match(JSON.stringify(br.getStored(id)!.report), /a private detail of Ann|\[name\]/);
  assert.ok((store.getEvents(annTask.id).find((e) => e.id === card.id) as typeof card).answered);
});
