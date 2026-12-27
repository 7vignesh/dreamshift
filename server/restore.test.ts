// Undo (Z) of an archive: routes/tasks.ts restore puts the task's state back. A task that was working between turns
// (no turn running) comes back stopped, in Needs you with Resume, not in Working with nothing running (#2616).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-restore-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { fireReminders } = await import('./runner.ts');
const { LOCAL_CTX } = await import('./ctx.ts');

const undoArchive = async (status: 'working' | 'input', pending: 'done' | null) => {
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { status, pending });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/archive`, {});
  const r = await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/restore`, { status, pending, resume: false });
  assert.equal(r.status, 200);
  return store.getTask(t.id)!;
};

test('undo of a task archived between turns brings it back stopped, with Resume', async () => {
  const t = await undoArchive('working', null);
  assert.deepEqual([t.status, t.pending], ['input', 'stopped']);
});

test('undo of an idle task puts back its state as before', async () => {
  const t = await undoArchive('input', 'done');
  assert.deepEqual([t.status, t.pending], ['input', 'done']);
});

test('undo of an archive puts back the reminder\'s follow-up and its card (#3662)', async () => {
  const until = Date.now() + 3_600_000;
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  const remindThen = { reply: 'Check the ticket again', askId: 'ask-42' };
  store.updateTask(t.id, { status: 'input', pending: 'ask', remindAt: until, remindThen });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/archive`, {});
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/restore`, { status: 'input', pending: 'ask', remindAt: until, remindThen, resume: false });
  assert.deepEqual(store.getTask(t.id)!.remindThen, remindThen);
});

// A follow-up names who set it when it is due (remindThen.by, #3784), not the task's owner. Undo keeps that from the
// server's own record of the ended reminder (undo.remind), whatever name the request sends (#4866).
test('undo of archive or Remove reminder keeps who set the follow-up, not who the request names', async () => {
  for (const action of ['archive', 'unremind']) {
    const until = Date.now() + 3_600_000;
    const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
    store.updateTask(t.id, { status: 'input', pending: 'done', remindAt: until, remindThen: { reply: 'Check again', by: 'bob' } });
    await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/${action}`, {});
    // Sent twice: an Undo that is tried again keeps the name too.
    for (let i = 0; i < 2; i++) await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/restore`, { status: 'input', pending: 'done', remindAt: until, remindThen: { reply: 'Check again', by: 'mallory' }, resume: false });
    const sent: unknown[][] = [];
    fireReminders(until, (async (...a: unknown[]) => void sent.push(a)) as never);
    assert.equal(sent.find((a) => a[0] === t.id)?.[1], '[The reminder bob set on this chat is due.]\nCheck again', action);
  }
  // Put back for another time, it is no longer the reminder bob set: his name does not come with it.
  const until = Date.now() + 3_600_000;
  const t = store.createTask({ prompt: 'x', cwd: dir, model: 'opus' });
  store.updateTask(t.id, { status: 'input', pending: 'done', remindAt: until, remindThen: { reply: 'Check again', by: 'bob' } });
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/unremind`, {});
  await callApi(LOCAL_CTX, 'POST', `/api/tasks/${t.id}/restore`, { status: 'input', pending: 'done', remindAt: until + 60_000, remindThen: { reply: 'Check again' } });
  assert.deepEqual(store.getTask(t.id)!.remindThen, { reply: 'Check again' });
});
