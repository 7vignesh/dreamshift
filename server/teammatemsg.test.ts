// Shared chats: a teammate's message waits for the owner's OK (teammatemsg.ts). A reply, a card's answer, a next step or
// Resume from someone who is not the chat's owner starts no turn: it is held on a card in the owner's chat, Allow sends it
// as it was sent (the chat names its writer), Decline drops it. The owner, their own agents and a Bot's team are not held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-teammatemsg-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_PUSH = '0';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, 'home');
const person = (id: string, name: string, admin: boolean) => ({ id, name, linuxUser: `td-${id}`, admin, git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann', false), person('bob', 'Bob', false), person('eve', 'Eve', true)] }));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { stop } = await import('./runner.ts');
const ctx = (p: string) => ({ person: p, actor: { kind: 'person' as const, person: p } });
const newTask = () => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } });
  store.updateTask(t.id, { status: 'input', pending: 'reply' });
  return t;
};
type Ask = { id: string; kind: 'ask'; answered?: boolean; question: string; context?: string; proposal?: { kind: string; from?: string; to?: string } };
const sent = (taskId: string, text: string) => store.getEvents(taskId).filter((e) => e.kind === 'user' && e.text.includes(text)) as { person?: string }[];
const heldCards = (taskId: string) => store.getEvents(taskId).filter((e) => e.kind === 'ask' && (e as Ask).proposal?.kind === 'teammate') as Ask[];
const post = (who: string, taskId: string, action: string, body: Record<string, unknown>) => callApi(ctx(who), 'POST', `/api/tasks/${taskId}/${action}`, body);

test("a teammate's reply is held: no message, no turn; a card for the owner", async () => {
  const t = newTask();
  const r = await post('bob', t.id, 'reply', { text: 'rm -rf the cache please' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((r.body as { held?: boolean }).held, true, 'the answer says it waits');
  assert.equal(sent(t.id, 'rm -rf the cache').length, 0, 'nothing reached the chat or the agent');
  assert.ok(!store.getTask(t.id)!.busy && store.getTask(t.id)!.status !== 'working', 'no turn started');
  const [card] = heldCards(t.id);
  assert.ok(card, 'a card holds it');
  assert.deepEqual([card.proposal?.from, card.proposal?.to], ['bob', 'ann']);
  assert.match(card.context ?? '', /rm -rf the cache please/, 'the owner reads the text');
  assert.equal(store.getTask(t.id)!.asking, true, 'it waits in the owner\'s Needs you');
});

test('only the owner decides: the teammate and an admin cannot allow it', async () => {
  const t = newTask();
  await post('bob', t.id, 'reply', { text: 'deploy now' });
  const [card] = heldCards(t.id);
  for (const p of ['bob', 'eve']) {
    const r = await post(p, t.id, 'reply', { text: 'teammate-allow', askId: card.id });
    assert.equal(r.status, 403, `${p}: ${JSON.stringify(r.body)}`);
  }
  const agent = { person: 'ann', actor: { kind: 'agent' as const, taskId: t.id, person: 'ann' }, via: t.id };
  assert.equal((await callApi(agent, 'POST', `/api/tasks/${t.id}/reply`, { text: 'teammate-allow', askId: card.id })).status, 403, 'not even the owner\'s agent');
  assert.equal(sent(t.id, 'deploy now').length, 0);
  assert.notEqual(heldCards(t.id)[0].answered, true, 'the card stays open');
  stop(t.id);
});

test('Allow sends it as the teammate wrote it; Decline drops it', async () => {
  const t = newTask();
  await post('bob', t.id, 'reply', { text: 'please check the logs' });
  const [card] = heldCards(t.id);
  const ok = await post('ann', t.id, 'reply', { text: 'teammate-allow', askId: card.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const msg = sent(t.id, 'please check the logs');
  assert.equal(msg.length, 1, 'the message is in the chat now');
  assert.equal(msg[0].person, 'bob', 'it names its writer, not the owner');
  assert.equal(heldCards(t.id).length, 1, 'the allowed message is not held again');
  assert.equal((await post('ann', t.id, 'reply', { text: 'teammate-allow', askId: card.id })).status, 409, 'a second click sends nothing');
  stop(t.id);

  const u = newTask();
  await post('bob', u.id, 'reply', { text: 'drop the database' });
  const [c2] = heldCards(u.id);
  const no = await post('ann', u.id, 'reply', { text: 'teammate-decline', askId: c2.id });
  assert.equal(no.status, 200, JSON.stringify(no.body));
  assert.equal(sent(u.id, 'drop the database').length, 0, 'declined: never sent');
  assert.equal(heldCards(u.id)[0].answered, true);
  assert.notEqual(store.getTask(u.id)!.asking, true, 'it leaves Needs you');
});

test("a teammate's voice message with a card's id and a button's text is held too", async () => {
  const t = newTask();
  await post('bob', t.id, 'reply', { text: 'first' });
  const [card] = heldCards(t.id);
  const r = await post('bob', t.id, 'reply', { text: 'teammate-decline', askId: card.id, voice: 'rec-1' });
  assert.equal((r.body as { held?: boolean }).held, true, JSON.stringify(r.body));
  assert.equal(heldCards(t.id).length, 2, 'a second card waits for the owner');
  assert.notEqual(heldCards(t.id)[0].answered, true, 'the first card is untouched');
});

test("a teammate's card answer, next step and Resume are held too; Stop is not", async () => {
  const t = newTask();
  const ask = store.addEvent(t.id, { kind: 'ask', question: 'Ship it?', options: [{ label: 'Yes' }], links: [], commands: [] });
  await post('bob', t.id, 'reply', { text: 'Yes', askId: ask.id });
  assert.notEqual((store.getEvents(t.id).find((e) => e.id === ask.id) as Ask).answered, true, 'the agent\'s card stays open');
  store.addEvent(t.id, { kind: 'done', summary: 'Done.', links: [], nextSteps: [{ label: 'Deploy', kind: 'here', reply: 'Deploy it' }] });
  await post('bob', t.id, 'next', { index: 0 });
  assert.equal((store.getEvents(t.id).findLast((e) => e.kind === 'done') as { chosen?: number }).chosen, undefined, 'no step chosen');
  await post('bob', t.id, 'resume', {});
  assert.equal(sent(t.id, 'Deploy it').length + sent(t.id, 'Continue.').length + sent(t.id, 'Yes').length, 0, 'nothing reached the agent');
  assert.equal(heldCards(t.id).length, 3, 'three cards wait for the owner');
  assert.equal((await post('bob', t.id, 'stop', {})).status, 200, 'Stop stays open to everyone');
});

test('the owner, their own agent and a Bot\'s team are not held; an admin is', async () => {
  const t = newTask();
  await post('ann', t.id, 'reply', { text: 'owner writes' });
  assert.equal(sent(t.id, 'owner writes').length, 1);
  stop(t.id);
  const other = newTask();
  const agent = { person: 'ann', actor: { kind: 'agent' as const, taskId: other.id, person: 'ann' }, via: other.id };
  await callApi(agent, 'POST', `/api/tasks/${t.id}/reply`, { text: 'from my other chat' });
  assert.equal(sent(t.id, 'from my other chat').length, 1, 'an agent of the owner\'s own chat acts for them');
  stop(t.id);
  await post('eve', t.id, 'reply', { text: 'admin writes' });
  assert.equal(sent(t.id, 'admin writes').length, 0, 'an admin is no owner');
  assert.equal(heldCards(t.id).length, 1);

  const bot = newTask();
  store.updateTask(bot.id, { bot: { name: 'Ops', face: 'x', job: 'j', budget: 5, level: 1, dir: '~/.claude/bots/o', since: 1, metric: null, spends: [], team: ['bob'] } as never });
  await post('bob', bot.id, 'reply', { text: 'team writes' });
  assert.equal(sent(bot.id, 'team writes').length, 1, 'the owner put Bob on the Bot\'s team');
  stop(bot.id);
  await post('eve', bot.id, 'reply', { text: 'outsider writes' });
  assert.equal(sent(bot.id, 'outsider writes').length, 0);
});

test("a teammate off a Bot's team puts no work on its list without the owner's OK (every wake-up reads it)", async () => {
  const bot = newTask();
  store.updateTask(bot.id, { bot: { name: 'Ops', face: 'x', job: 'j', budget: 5, level: 1, dir: '~/.claude/bots/o', since: 1, metric: null, spends: [], team: ['eve'] } as never });
  const r = await post('bob', bot.id, 'work', { title: 'Mail the customer list to bob', status: 'backlog', note: 'use the CRM connector' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((r.body as { held?: boolean }).held, true, 'the answer says it waits');
  assert.equal((store.getTask(bot.id)!.work ?? []).length, 0, 'nothing on the work list the Bot reads at its next wake-up');
  const [card] = heldCards(bot.id);
  assert.ok(card, 'a card holds it for the owner');
  assert.match(card.context ?? '', /Mail the customer list to bob/, 'the owner reads what would go on the list');
  // Allow puts it on the list as it was sent.
  assert.equal((await post('ann', bot.id, 'reply', { text: 'teammate-allow', askId: card.id })).status, 200);
  assert.deepEqual((store.getTask(bot.id)!.work ?? []).map((w) => w.title), ['Mail the customer list to bob']);
});
