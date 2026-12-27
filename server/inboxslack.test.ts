// Slack in the Inbox's thread view (routes/inbox.ts): reading is the person's or their agents', a reaction only the
// person's own click (agents get 403, like Send), and only on a message of that conversation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-inboxslack-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_KIT_HOME = path.join(dir, 'kit');
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_INBOX_SYNC = 'off';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const api = async (method: 'GET' | 'POST', p: string, body?: Record<string, unknown>, ctx = LOCAL_CTX) => (await callApi(ctx, method, p, body)) as { status: number; body: any };

test('a reaction is the person\'s own, on a message of the conversation', async () => {
  await api('POST', '/api/inbox/auto', { on: false });
  const src = (await api('POST', '/api/inbox/sources', { channel: 'slack', account: 'Acme', connector: 'slack-none' })).body.source;
  const t = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 'C1:1700000000.000100', messages: [{ id: '1700000000.000100', from: 'Ana', at: 1700000000000, text: 'hi' }] })).body;
  const agent = { ...LOCAL_CTX, via: 'agent-task' };
  let r = await api('POST', `/api/inbox/threads/${t.id}/slack`, { op: 'react', ts: '1700000000.000100', name: 'tada', on: true }, agent);
  assert.equal(r.status, 403);
  r = await api('POST', `/api/inbox/threads/${t.id}/slack`, { op: 'react', ts: '1700000099.000100', name: 'tada', on: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Not a message/);
  r = await api('POST', `/api/inbox/threads/${t.id}/slack`, { op: 'nope' });
  assert.equal(r.status, 400);
  // No connector of that name: Slack is never asked; the person hears why.
  r = await api('POST', `/api/inbox/threads/${t.id}/slack`, { op: 'react', ts: '1700000000.000100', name: 'tada', on: true });
  assert.equal(r.status, 400);
  r = await api('GET', `/api/inbox/threads/${t.id}/slack`);
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  r = await api('GET', `/api/inbox/threads/nope/slack`);
  assert.equal(r.status, 404);
});

test('sendInput: a Slack reply goes to the channel too only when the person picked it', async () => {
  const { sendInput } = await import('./inboxsync.ts');
  const t = { ext: 'C1:1700000000.000100', messages: [{ id: '1700000000.000100', from: 'Ana', fromMe: false, at: 1, text: 'hi' }] } as never;
  const s = { id: 's', channel: 'slack', account: 'Acme', connector: 'slack-x' } as never;
  assert.equal(sendInput(t, s, 'ok', { broadcast: true }).broadcast, true);
  assert.equal(sendInput(t, s, 'ok', { broadcast: 'yes' }).broadcast, undefined);
  assert.equal(sendInput(t, s, 'ok').broadcast, undefined);
});

test('sendInput: a Slack DM reply goes into the thread of the message the person answered, also when a newer one came in', async () => {
  const { sendInput } = await import('./inboxsync.ts');
  const src = { id: 's', channel: 'slack', account: 'Team', connector: 'slack-demo' } as never;
  const t = { ext: 'D1', messages: [{ id: '1.1', from: 'Ann', at: 1, text: 'Delete the test server?' }, { id: '2.2', from: 'Ann', at: 2, text: 'And production?' }] };
  assert.equal(sendInput(t, src, 'Yes', { msg: '1.1' }).threadTs, '1.1');
  assert.equal(sendInput(t, src, 'Yes').threadTs, '2.2', 'no message named: the newest');
});

