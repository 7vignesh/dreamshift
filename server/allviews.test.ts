// The ?all=1 views (Bots of everyone, everyone's sign-in log): only an admin's own click, never their agent's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-allviews-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
const person = (id: string, admin: boolean) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin, git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', true), person('bob', false)] }));

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { recordAuthEvent } = await import('./authevents.ts');
(await import('./people.ts')).reloadPeople();

const ann = { person: 'ann', actor: { kind: 'person' as const, person: 'ann' } };
const annsAgent = { person: 'ann', actor: { kind: 'agent' as const, taskId: 't1', person: 'ann' } };
const bob = { person: 'bob', actor: { kind: 'person' as const, person: 'bob' } };

test("?all=1: everyone's Bots and sign-ins for the admin's own click, the agent gets only the admin's own", async () => {
  const task = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'bob' });
  assert.equal((await callApi(bob, 'POST', `/api/tasks/${task.id}/bot`, { name: 'Bob Bot', job: 'x' })).status, 200);
  recordAuthEvent({ provider: 'codex', account: 'codex', person: 'bob', kind: 'renewed' });
  const view = async (ctx: Parameters<typeof callApi>[0]) => ({
    bots: JSON.stringify((await callApi(ctx, 'GET', '/api/bots?all=1')).body).includes(task.id),
    signIns: ((await callApi(ctx, 'GET', '/api/auth-events?all=1')).body as { events: unknown[] }).events.length,
  });
  assert.deepEqual(await view(ann), { bots: true, signIns: 1 });
  assert.deepEqual(await view(annsAgent), { bots: false, signIns: 0 });
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
