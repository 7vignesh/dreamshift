// Which chats need a person (push.ts needingFor, the badge rule) and GET /api/me/needs-you, which the desktop app's
// watcher of another saved server reads (electron/watch.cjs). A shared server with three people; no Claude Code runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-needsyou-'));
const data = path.join(dir, 'data');
const homes = path.join(dir, 'home');
for (const d of [data, path.join(data, 'events'), path.join(homes, 'td-ann'), path.join(homes, 'td-bob')]) fs.mkdirSync(d, { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_PEOPLE_HOME = homes;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_MOBILE = '0';
for (const k of Object.keys(process.env)) if (k.startsWith('TASKDESK_ACCOUNT_')) delete process.env[k];

const person = (id: string, name: string, admin: boolean) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin, git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann', true), person('bob', 'Bob', false), person('cid', 'Cid', false)] }));

const store = await import('./store.ts');
const { needingFor, badgeFor } = await import('./push.ts');
const { callApi } = await import('./tools.ts');
type Ctx = Parameters<typeof callApi>[0];
type Task = ReturnType<typeof store.createTask>;
const as = (p: string): Ctx => ({ person: p, actor: { kind: 'person', person: p } });

const chat = (title: string, owner: string, patch: Partial<Task>) => {
  const t = store.createTask({ prompt: title, cwd: path.join(homes, `td-${owner}`), model: 'opus', title, owner });
  store.updateTask(t.id, { status: 'input', busy: false, pending: 'done', ...patch });
  return t.id;
};
const offer = (to: string, more: Record<string, unknown> = {}) => ({ ownerOffer: { to, from: 'bob', at: 1, ...more } }) as Partial<Task>;

const question = chat('Question for Ann', 'ann', { pending: 'ask', asking: true });
const bobsDone = chat('Bob is done', 'bob', {});
const quietCare = chat('Nightly care', 'ann', { quiet: true });
const working = chat('Still working', 'ann', { status: 'working', busy: true, pending: null });
const managed = chat('Bot error for its manager', 'bob', { pending: 'error', bot: { manager: 'ann' } } as Partial<Task>);
// Bob hands Ann a chat that works on, or one he has nothing to do in: it waits for her Take it over.
const offeredBusy = chat('Offered while working', 'bob', { status: 'working', busy: true, pending: null, ...offer('ann') });
const offeredIdle = chat('Offered, waiting for a reply', 'bob', { pending: 'reply', ...offer('ann') });
// Taken already, offered to someone else: nothing new for Ann.
const taken = chat('Offer taken', 'bob', { status: 'working', busy: true, pending: null, ...offer('ann', { taken: true }) });
const toCid = chat('Offered to Cid', 'bob', { status: 'working', busy: true, pending: null, ...offer('cid') });

const ids = (p: string | null) => needingFor(p).map((t) => t.id).sort();

test('needingFor: the badge rule per person (owner, Bot manager, quiet care chat, offers)', () => {
  assert.deepEqual(ids('ann'), [question, managed, offeredBusy, offeredIdle].sort());
  // Bob's own chat waiting for a reply sits in his Needs input like any other (web/view.ts viewOf).
  assert.deepEqual(ids('bob'), [bobsDone, offeredIdle].sort());
  assert.deepEqual(ids('cid'), [toCid]);
  assert.equal(badgeFor('ann'), 4);
  for (const id of [quietCare, working, taken]) assert.ok(!ids(null).includes(id), id);
});

test('GET /api/me/needs-you: the person’s own chats that need them, with what the notification says; never an agent', async () => {
  const r = await callApi(as('bob'), 'GET', '/api/me/needs-you');
  assert.equal(r.status, 200);
  const byId = (l: unknown) => [...(l as { id: string }[])].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(byId(r.body), byId([
    { id: bobsDone, title: 'Bob is done', pending: 'done', asking: false },
    { id: offeredIdle, title: 'Offered, waiting for a reply', pending: 'reply', asking: false },
  ]));
  const ann = (await callApi(as('ann'), 'GET', '/api/me/needs-you')).body as { id: string; asking: boolean }[];
  assert.deepEqual(ann.map((t) => t.id).sort(), ids('ann'));
  assert.equal(ann.find((t) => t.id === question)?.asking, true);
  const agent = await callApi({ person: 'ann', actor: { kind: 'agent', taskId: question, person: 'ann' } }, 'GET', '/api/me/needs-you');
  assert.equal(agent.status, 403);
});
