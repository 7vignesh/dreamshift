// Removing a person from a shared server (Settings › Team) ends every connection they opened before, not only their
// app windows: an open terminal stops taking input, and its shell (which runs as them) is ended.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { removeServiceDirs, req, startService } from './testservice.ts';
import { until } from './testuntil.ts';

const svc = await startService('rmconn', true);
after(async () => {
  svc.child.kill('SIGKILL');
  removeServiceDirs();
});
const as = (login: string, method: string, p: string, body?: unknown) => req({ socketPath: svc.sock }, method, p, { 'x-forwarded-host': 'localhost', 'x-taskdesk': '1', 'Tailscale-User-Login': login }, body);
const open = (p: string, login: string) =>
  new Promise<{ ws: WebSocket; closed: () => boolean }>((resolve, reject) => {
    let closed = false;
    const ws = new WebSocket(`ws+unix://${svc.sock}:${p}`, { headers: { 'x-forwarded-host': 'localhost', 'Tailscale-User-Login': login } });
    ws.on('close', () => (closed = true));
    ws.on('open', () => resolve({ ws, closed: () => closed }));
    ws.on('error', reject);
  });

test('a removed person\'s open terminal and app window are closed', async () => {
  const t = await as('bob@taskdesk.invalid', 'POST', '/api/tasks/bobt/terminal', {});
  assert.equal(t.status, 200, t.body);
  const id = t.json().terminalId as string;
  assert.ok(id, t.body);
  const term = await open(`/pty/${id}`, 'bob@taskdesk.invalid');
  const win = await open('/ws', 'bob@taskdesk.invalid');
  const annWin = await open('/ws', 'ann@taskdesk.invalid');
  try {
    assert.equal(term.closed(), false, 'the terminal is attached');
    const r = await as('ann@taskdesk.invalid', 'DELETE', '/api/people-admin/bob');
    assert.equal(r.status, 200, r.body);
    await until('Bob\'s app window closes', () => win.closed());
    await until('Bob\'s terminal connection closes', () => term.closed(), 5000);
    assert.equal(annWin.closed(), false, 'Ann stays connected');
    // A new connection is refused.
    await assert.rejects(open(`/pty/${id}`, 'bob@taskdesk.invalid'));
  } finally {
    for (const c of [term, win, annWin]) c.ws.close();
  }
});
