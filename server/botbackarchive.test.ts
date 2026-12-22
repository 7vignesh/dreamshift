// "Back to Bots" on a Bot: it goes idle and its open done card closes (else the card and its Back to Bots button stayed,
// and every further click wrote another "Back to Bots" row); a second click changes and writes nothing. Undo brings back
// the card and the side chats Back to Bots put away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-botback-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
fs.mkdirSync(process.env.TASKDESK_DATA, { recursive: true });
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const bots = await import('./bots.ts');
const { callApi } = await import('./tools.ts');
const ctx = { person: null, actor: { kind: 'person' as const, person: null } } as never;

test('Back to Bots twice: the done card closes, one activity row', async () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'Credits', job: 'j' }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  store.updateTask(t.id, { status: 'input', pending: 'done', bot: b, workflow: { jobs: [{ id: 'j1', cron: '0 9 * * *', prompt: 'x', nextRunAt: Date.now() + 3600_000, fresh: true }] } });
  store.addEvent(t.id, { kind: 'done', summary: 'Goal check', steps: [] } as never);
  const rows = () => store.getEvents(t.id).filter((e) => e.kind === 'activity' && (e as { text?: string }).text?.startsWith('Back to Bots')).length;
  const a = await callApi(ctx, 'POST', `/api/tasks/${t.id}/archive`, {});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(store.getTask(t.id)!.status, 'input', 'a Bot is sent back to Bots, idle, never archived');
  const done = () => store.getEvents(t.id).find((e) => e.kind === 'done') as { closed?: string };
  assert.equal(done().closed, 'Back to Bots', 'its open done card closes, so no Back to Bots button stays');
  const b2 = await callApi(ctx, 'POST', `/api/tasks/${t.id}/archive`, {});
  assert.equal(b2.status, 200, JSON.stringify(b2.body));
  assert.equal(store.getTask(t.id)!.status, 'input');
  assert.equal(rows(), 1, 'the second click writes no second row');
});

test('Undo after Back to Bots: the done card and the side chats are back (web restores, the phones unarchive)', async () => {
  for (const undo of [['restore', { status: 'input', pending: 'done' }], ['unarchive', {}]] as const) {
    const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
    const b = bots.botFrom({ name: 'Credits', job: 'j' }, null, t.id);
    if ('error' in b) throw new Error(b.error);
    store.updateTask(t.id, { status: 'input', pending: 'done', bot: b });
    store.addEvent(t.id, { kind: 'done', summary: 'Goal check', steps: [] } as never);
    const side = store.createTask({ prompt: 'side', cwd: dir, model: 'sonnet', sideOf: t.id });
    await callApi(ctx, 'POST', `/api/tasks/${t.id}/archive`, {});
    assert.equal(store.getTask(side.id)!.status, 'archived', 'Back to Bots puts the side chat away');
    const u = await callApi(ctx, 'POST', `/api/tasks/${t.id}/${undo[0]}`, undo[1]);
    assert.equal(u.status, 200, JSON.stringify(u.body));
    assert.equal((store.getEvents(t.id).find((e) => e.kind === 'done') as { closed?: string }).closed, undefined, undo[0]);
    assert.equal(store.getTask(t.id)!.pending, 'done', undo[0]);
    assert.notEqual(store.getTask(side.id)!.status, 'archived', `${undo[0]} brings the side chat back`);
  }
});

test('Back to Bots clears a reminder on an idle Bot in Later', async () => {
  const t = store.createTask({ prompt: 'p', cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name: 'Credits', job: 'j' }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  store.updateTask(t.id, { status: 'input', pending: null, bot: b, remindAt: Date.now() + 3600_000 });
  const first = await callApi(ctx, 'POST', `/api/tasks/${t.id}/archive`, {});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal((first.body as { already?: boolean }).already, undefined);
  assert.equal(store.getTask(t.id)!.remindAt, null);
  const second = await callApi(ctx, 'POST', `/api/tasks/${t.id}/archive`, {});
  assert.equal((second.body as { already?: boolean }).already, true);
});
