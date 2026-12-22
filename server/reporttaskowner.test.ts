// Taking a bug report to GitHub starts a new chat. On a shared server that chat belongs to the person who asked, also
// when the report names a teammate's chat they may read; it must not run in the other person's account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-report-owner-'));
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
delete process.env.TASKDESK_REPORT_URL;
const person = (id: string, name: string) => ({ id, name, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: id === 'ann', git: { name, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann', 'Ann'), person('bob', 'Bob')] }));
fs.mkdirSync(path.join(dir, 'home', 'td-ann'), { recursive: true });
fs.mkdirSync(path.join(dir, 'home', 'td-bob'), { recursive: true });

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const bob = { person: 'bob', actor: { kind: 'person' as const, person: 'bob' } };
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('a report about a teammate\'s chat starts a task of the person who asked', async () => {
  const annTask = store.createTask({ prompt: 'x', cwd: path.join(dir, 'home', 'td-ann'), model: 'opus', owner: 'ann' });
  const r = await callApi(bob, 'POST', '/api/bug-reports/github', { task: annTask.id, kind: 'bug', text: 'Something broke' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const task = store.getTask((r.body as { task: string }).task)!;
  assert.equal(task.owner, 'bob');
  assert.deepEqual(task.createdBy, { kind: 'person', person: 'bob' });
  assert.ok(task.cwd.startsWith(path.join(dir, 'home', 'td-bob')));
});
