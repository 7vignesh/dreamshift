// The chats of a person who is no longer on the server stay (removeperson.ts). The service's clock goes over all chats
// and must pass over theirs: one that waited at a Claude limit ended the service at every start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-removedowner-'));
Object.assign(process.env, {
  HOME: dir,
  USERPROFILE: dir,
  TASKDESK_DATA: dir,
  TASKDESK_MODE: 'server',
  TASKDESK_MOBILE: '0',
  TASKDESK_CLAUDE: path.join(dir, 'no-claude'),
  TASKDESK_ACCOUNT_USAGE: 'off',
  // A Claude account of the server with room, so chats that wait at a Claude limit may go on.
  TASKDESK_ACCOUNT_TEST_TOKEN: 'not-a-real-token',
  TASKDESK_ACCOUNT_TEST_EMAIL: 'team@example.com',
  TASKDESK_ACCOUNT_TEST_SHARED: '*',
});
// Only Ana is on the server: Bob was removed.
const ana = { id: 'ana', name: 'ana', linuxUser: 'td-ana', admin: true, git: { name: 'ana', email: 'ana@example.com' }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' };
fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify({ people: [ana] }));

const store = await import('./store.ts');
const { resumeOnServerAccount, startTimers } = await import('./runner.ts');

test("a removed person's chat that waits at a Claude limit: the check at start does not throw", () => {
  const bobs = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'bob' }).id;
  store.updateTask(bobs, { status: 'input', pending: 'limit', limitResetsAt: Date.now() + 9e6 } as never);
  assert.doesNotThrow(() => resumeOnServerAccount());
  assert.equal(store.getTask(bobs)!.pending, 'limit');
});

test("a removed person's chat in Needs you: the smart order clock still goes on for the others", async (t) => {
  const bobs = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', owner: 'bob' }).id;
  store.updateTask(bobs, { status: 'input', pending: 'reply' } as never);
  // Ana's smart order is off: the clock clears her old rank, once it gets past Bob.
  const anas = store.createTask({ prompt: 'y', cwd: dir, model: 'opus', owner: 'ana' }).id;
  store.updateTask(anas, { status: 'input', pending: 'reply', rank: 3 } as never);
  const thrown: string[] = [];
  const onRej = (e: unknown) => thrown.push((e as Error).message);
  process.on('unhandledRejection', onRej);
  t.after(() => process.off('unhandledRejection', onRej));
  t.mock.timers.enable({ apis: ['setInterval'] });
  startTimers();
  t.mock.timers.tick(120_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(thrown, []);
  assert.equal(store.getTask(anas)!.rank ?? null, null);
});
