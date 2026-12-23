// Sharing the person's own Chrome tabs with one task (opt-in, server/chromebridge.ts, routes/browser.ts): the API for
// agents, the owner check, the replay to a task's late browser_mac client, and unshare. A mock extension answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-chrometabs-test-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_VERSION_CHECK = 'off';
process.env.TASKDESK_REPORT_URL = 'off';

const cb = await import('./chromebridge.ts');
const store = await import('./store.ts');
const { callApi } = await import('./tools.ts');

test.after(() => {
  cb._resetChromeBridges();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Frame = Record<string, unknown>;

test('chrome tabs: agents list and share the owner\'s tabs, late clients get the share, unshare detaches', async () => {
  cb._resetChromeBridges();
  const token = cb.getOrCreateBridgeToken('alice');
  const mine = store.createTask({ prompt: 'x', cwd: dir, model: 'opus', title: 'Read the invoice', owner: 'alice' });
  const other = store.createTask({ prompt: 'y', cwd: dir, model: 'opus', title: 'Other job', owner: 'alice' });

  const clientWss = new WebSocketServer({ noServer: true });
  const srv = http.createServer((_req, res) => res.writeHead(404).end());
  srv.on('upgrade', (req, sock, head) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/chromebridge') cb.handleChromeBridgeUpgrade(req, sock, head, { person: 'alice', actor: { kind: 'person', person: 'alice' } });
    else if (u.pathname === '/cdp') clientWss.handleUpgrade(req, sock, head, (ws) => cb.attachBridgeClient('alice', ws, { taskId: u.searchParams.get('task') ?? undefined, label: u.searchParams.get('label') ?? '' }));
    else sock.destroy();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as import('node:net').AddressInfo).port;

  // The mock extension: tab 11 is free but asleep (Memory Saver), tab 12 is in another agent's hands (cid 99).
  const got: Frame[] = [];
  const ext = new WebSocket(`ws://127.0.0.1:${port}/chromebridge?token=${token}`, { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
  await new Promise<void>((r) => ext.once('open', () => r()));
  ext.send(JSON.stringify({ hello: { version: 'Chrome/145.0', userAgent: 'Chrome', extensionVersion: '1.1.0', tabCount: 2 } }));
  ext.on('message', (raw) => {
    const m = JSON.parse(raw.toString()) as Frame;
    got.push(m);
    if (m.listTabs) {
      ext.send(JSON.stringify({ ctlReply: m.ctl, result: [
        { id: 11, targetId: 'T11', title: 'Invoice', url: 'https://bank.example/invoice', active: true, asleep: true },
        { id: 12, targetId: 'T12', title: 'Mail', url: 'https://mail.example', active: false, claimedBy: { cid: 99, label: 'Busy agent' } },
      ] }));
    } else if (m.shareTab != null) {
      ext.send(JSON.stringify({ cid: m.cid, method: 'Target.attachedToTarget', params: { sessionId: `c${m.cid}t${m.shareTab}`, targetInfo: { targetId: 'T11', type: 'page' }, waitingForDebugger: false } }));
      ext.send(JSON.stringify({ ctlReply: m.ctl, result: { tabId: m.shareTab } }));
    } else if (m.wakeTab != null) {
      ext.send(JSON.stringify({ ctlReply: m.ctl, result: { woke: true } }));
    } else if (m.unshareTab != null) {
      ext.send(JSON.stringify({ cid: m.cid, method: 'Target.detachedFromTarget', params: { sessionId: `c${m.cid}t${m.unshareTab}`, reason: 'unshared' } }));
      ext.send(JSON.stringify({ ctlReply: m.ctl, result: { ok: true } }));
    } else if (m.method === 'Target.getTargets') {
      ext.send(JSON.stringify({ cid: m.cid, id: m.id, result: { targetInfos: [] } }));
    }
  });
  await until('the extension said hello', () => cb.chromeBridgeOnline('alice').version === 'Chrome/145.0');

  const asAgent = { person: 'alice', actor: { kind: 'agent' as const, taskId: mine.id, person: 'alice' } };
  const call = (ctx: unknown, method: string, p: string) => callApi(ctx as never, method as never, p) as Promise<{ status: number; body: Record<string, unknown> }>;

  // The agent lists the tabs (its own task by default), with who uses which.
  const list = await call(asAgent, 'GET', '/api/chromebridge/tabs');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const tabs = list.body.tabs as { id: number; shared: boolean; claimedBy?: string }[];
  assert.deepEqual(tabs.map((t) => [t.id, t.shared, t.claimedBy ?? null]), [[11, false, null], [12, false, 'Busy agent']]);

  // Another person (a teammate who may reply on the task) cannot reach alice's Chrome through it.
  const bob = await call({ person: 'bob', actor: { kind: 'person', person: 'bob' } }, 'GET', `/api/chromebridge/tabs?task=${mine.id}`);
  assert.equal(bob.status, 403);
  const bobAgent = await call({ person: 'bob', actor: { kind: 'agent', taskId: mine.id, person: 'bob' } }, 'POST', '/api/chromebridge/tabs/11/share');
  assert.equal(bobAgent.status, 403);
  assert.equal(got.filter((m) => m.shareTab != null).length, 0);

  // A tab another agent uses is refused.
  const busy = await call(asAgent, 'POST', '/api/chromebridge/tabs/12/share');
  assert.equal(busy.status, 409);
  assert.match(String(busy.body.error), /Busy agent/);

  // Share before the task's browser_mac runs: remembered, nothing to send yet.
  const shared = await call(asAgent, 'POST', '/api/chromebridge/tabs/11/share');
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.equal(got.filter((m) => m.shareTab != null).length, 0);
  // The sleeping tab is woken (reloaded by the extension) before the share, so page scripts answer.
  assert.deepEqual(got.filter((m) => m.wakeTab != null).map((m) => m.wakeTab), [11]);

  // A tab is one task's: another task of the same person can neither share it nor take it back (item: shares belong to a task).
  const asOther = { person: 'alice', actor: { kind: 'agent' as const, taskId: other.id, person: 'alice' } };
  const steal = await call(asOther, 'POST', '/api/chromebridge/tabs/11/share');
  assert.equal(steal.status, 409);
  assert.match(String(steal.body.error), /another chat/);
  assert.equal((await call(asOther, 'DELETE', '/api/chromebridge/tabs/11/share')).status, 403);
  const seenByOther = (await call(asOther, 'GET', '/api/chromebridge/tabs')).body.tabs as { id: number; shared: boolean; sharedWithOtherTask?: boolean }[];
  assert.deepEqual(seenByOther.find((t) => t.id === 11), { ...seenByOther.find((t) => t.id === 11), shared: false, sharedWithOtherTask: true });

  // The task's client connects later: the share is replayed to it, not to another task's client.
  const connect = async (task: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/cdp?task=${task}&label=${task}`);
    const frames: Frame[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as Frame));
    await new Promise<void>((r) => ws.once('open', () => r()));
    return { ws, frames };
  };
  const a = await connect(mine.id);
  const b = await connect(other.id);
  /** A client's own call, there and back: whatever was sent to the extension or to this client before it has arrived. */
  const roundTrip = async (c: typeof a, id: number, more: Frame = {}) => {
    c.ws.send(JSON.stringify({ id, method: 'Target.getTargets', ...more }));
    await until(`the answer to call ${id}`, () => c.frames.some((f) => f.id === id));
    return got.find((m) => m.method === 'Target.getTargets' && m.id === id) as Frame;
  };
  await until('the shared tab reaches the task\'s client', () => a.frames.some((f) => f.method === 'Target.attachedToTarget'));
  // A client cannot share or unshare tabs itself: the control keys never reach the extension.
  const fwd = await roundTrip(b, 1, { shareTab: 11, unshareTab: 11, ctl: 5, listTabs: true });
  for (const k of ['shareTab', 'unshareTab', 'ctl', 'listTabs']) assert.equal(k in fwd, false, k);
  const shares = got.filter((m) => m.shareTab != null);
  assert.equal(shares.length, 1);
  const cidA = (got.find((m) => (m.helloClient as { label?: string } | undefined)?.label === mine.id) as Frame).cid;
  assert.equal(shares[0].cid, cidA);
  assert.equal(shares[0].shareTab, 11);
  assert.ok(!b.frames.some((f) => f.method === 'Target.attachedToTarget'), 'another task\'s client never sees it');

  const listed = await call(asAgent, 'GET', '/api/chromebridge/tabs');
  assert.equal((listed.body.tabs as { id: number; shared: boolean }[]).find((t) => t.id === 11)?.shared, true);

  // Unshare: the extension detaches the task's session and the client hears it.
  const un = await call(asAgent, 'DELETE', '/api/chromebridge/tabs/11/share');
  assert.equal(un.status, 200);
  assert.equal(un.body.wasShared, true);
  await until('the client hears the unshare', () => a.frames.some((f) => f.method === 'Target.detachedFromTarget'));
  assert.equal(got.filter((m) => m.unshareTab === 11 && m.cid === cidA).length, 1);

  // A new client of the task after the unshare gets nothing.
  const before = got.filter((m) => m.shareTab != null).length;
  const a2 = await connect(mine.id);
  await roundTrip(a2, 2);
  assert.equal(got.filter((m) => m.shareTab != null).length, before);

  // Without the extension: a clear error, no hang.
  ext.close();
  await until('the extension is gone', () => !cb.chromeBridgeOnline('alice').online);
  const off = await call(asAgent, 'GET', '/api/chromebridge/tabs');
  assert.equal(off.status, 409);
  assert.match(String(off.body.error), /not connected/);

  for (const c of [a, b, a2]) c.ws.close();
  await new Promise<void>((r) => srv.close(() => r()));
});
