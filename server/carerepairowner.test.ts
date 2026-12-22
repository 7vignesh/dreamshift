// A chat taken over after a failed run (handover.ts): Care's repair from the old owner's failure log never starts a
// turn as the new owner; a repair of the owner's own chat still starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-carerepairowner-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_PEOPLE_HOME = path.join(dir, 'home');
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: false, git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann'), person('bob', 'Bob')] }));
for (const u of ['td-ann', 'td-bob']) fs.mkdirSync(path.join(dir, 'home', u), { recursive: true });
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const store = await import('./store.ts');
const { startRepairs } = await import('./runner.ts');

const queued = (who: string, task: string, id: string) => {
  const folder = path.join(data, 'care');
  fs.mkdirSync(folder, { recursive: true });
  const failure = { id, task, kind: 'run-failed', text: 'Failed: the report script is gone.', at: Date.now(), repair: { state: 'queued', at: Date.now() } };
  fs.writeFileSync(path.join(folder, `${who}.json`), JSON.stringify({ failures: [failure], repairs: {} }));
};
const repairOf = (who: string, id: string) => (JSON.parse(fs.readFileSync(path.join(data, 'care', `${who}.json`), 'utf8')) as { failures: { id: string; repair?: { state: string; why?: string } }[] }).failures.find((f) => f.id === id)?.repair;
const careRows = (task: string) => store.getEvents(task).filter((e) => e.kind === 'activity' && /^Care: repairing/.test(e.text));

test('the old owner\'s queued repair is dropped once the chat is someone else\'s', () => {
  const { id } = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-bob'), model: 'opus', owner: 'bob' });
  store.updateTask(id, { status: 'input', pending: 'error' });
  queued('ann', id, 'f-ann');
  startRepairs();
  assert.equal(repairOf('ann', 'f-ann')?.state, 'dropped');
  assert.equal(careRows(id).length, 0, 'no repair turn starts as the new owner');
});

test('the owner\'s own queued repair still starts', () => {
  const { id } = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-bob'), model: 'opus', owner: 'bob' });
  store.updateTask(id, { status: 'input', pending: 'error' });
  queued('bob', id, 'f-bob');
  startRepairs();
  assert.equal(repairOf('bob', 'f-bob')?.state, 'started');
  assert.equal(careRows(id).length, 1);
});
