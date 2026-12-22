// A chat of the Inbox or of a messenger (a task with `channel`) is its owner's alone. Forking it would copy the
// conversation into a normal chat every person of a shared server reads, so the fork is refused, as side chats are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-fork-channel-'));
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
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: id === 'ann', git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann'), person('bob', 'Bob')] }));
const home = path.join(dir, 'home', 'td-ann');
fs.mkdirSync(home, { recursive: true });

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const ann = { person: 'ann', actor: { kind: 'person' as const, person: 'ann' } };
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('an Inbox or messenger chat cannot be forked, not even by its owner', async () => {
  for (const channel of ['inbox', 'whatsapp'] as const) {
    const task = store.createTask({ prompt: 'x', cwd: home, model: 'opus', owner: 'ann', channel });
    store.addEvent(task.id, { kind: 'user', text: 'first private message', by: 'person', mode: 'continue', person: 'ann' });
    const second = store.addEvent(task.id, { kind: 'user', text: 'second private message', by: 'person', mode: 'continue', person: 'ann' });
    const before = store.listTasks().length;
    const r = await callApi(ann, 'POST', `/api/tasks/${task.id}/fork`, { eventId: second.id });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(store.listTasks().length, before, 'no new chat');
  }
});
