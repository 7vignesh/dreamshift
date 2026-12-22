// The server's security hardening on a single-user server (serversecurity.ts, /api/server-security): the agents run as
// the service's own Linux user there and could write the request file themselves, so root does not take closing public
// SSH, undo and confirm from it (scripts/server/secure.sh). The app never leaves those words; the card shows the command
// to run as root over SSH instead of a button.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-security-single-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_BROWSER = 'off';
process.env.TASKDESK_RETRO = 'off';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
const STATUS = path.join(dir, 'status.json');
process.env.TASKDESK_SECURITY_STATUS = STATUS;
fs.writeFileSync(STATUS, JSON.stringify({ state: 'done', action: 'check', network: 'mesh', firewall: true }));

const s = await import('./serversecurity.ts');
const { callApi } = await import('./tools.ts');
const store = await import('./store.ts');
const me = { person: null, actor: { kind: 'person' as const, person: null } } as never;
const REQ = path.join(data, 'security', 'request');

test('the card: a button only where root takes it from the app, else the command over SSH', () => {
  assert.equal(s.personActionsInApp(), false, 'no people.json: one person');
  assert.equal(s.personActionsInApp(true), true);
  const inApp = s.securityCard('undo', true)!;
  assert.deepEqual(inApp.options.map((o) => o.reply), ['security-yes', 'security-no']);
  for (const a of ['apply-close-ssh', 'undo', 'confirm'] as const) {
    const c = s.securityCard(a, false)!;
    assert.deepEqual(c.options.map((o) => o.reply), ['security-done', 'security-no'], a);
    // The command on a line of its own (a copy line on every app).
    assert.ok(c.context.endsWith(`\n\n\`sudo /opt/taskdesk-deploy/scripts/server/secure.sh ${a}\``), c.context);
    assert.doesNotMatch(c.context, /confirm here/);
  }
  assert.equal(s.securityCard('apply', false), null);
});

test('the route: check and apply go to root, the person-only words never do (409 with the command)', async () => {
  const r = await callApi(me, 'POST', '/api/server-security', { action: 'apply' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(fs.readFileSync(REQ, 'utf8'), 'apply\n');
  fs.rmSync(REQ);
  for (const body of [{ action: 'apply', closeSsh: true }, { action: 'undo' }, { action: 'confirm' }]) {
    const res = await callApi(me, 'POST', '/api/server-security', body);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.match((res.body as { error: string }).error, /sudo \/opt\/taskdesk-deploy\/scripts\/server\/secure\.sh (apply-close-ssh|undo|confirm)/);
    assert.ok(!fs.existsSync(REQ), 'nothing asked of root');
  }
});

test("an agent's ask: a card with the command and Done; Done and an old card's yes never ask root", async () => {
  const t = store.createTask({ prompt: 'Harden', cwd: dir, model: 'opus' } as never);
  const agent = { person: null, actor: { kind: 'agent' as const, taskId: t.id, person: null } } as never;
  const ask = await callApi(agent, 'POST', '/api/server-security', { action: 'undo' });
  assert.equal(ask.status, 202, JSON.stringify(ask.body));
  assert.match((ask.body as { note: string }).note, /secure\.sh undo/);
  const card = store.getEvents(t.id).find((e) => e.kind === 'ask' && (e as { proposal?: { kind: string } }).proposal?.kind === 'security') as { id: string; options: { reply: string }[]; context: string };
  assert.deepEqual(card.options.map((o) => o.reply), ['security-done', 'security-no']);
  // The button's answer is not on this card: a plain message, nothing asked of root.
  await callApi(me, 'POST', `/api/tasks/${t.id}/reply`, { text: 'security-yes', askId: card.id });
  assert.ok(!fs.existsSync(REQ));
  const done = await callApi(me, 'POST', `/api/tasks/${t.id}/reply`, { text: 'security-done', askId: card.id });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(!fs.existsSync(REQ), 'Done only tells the agent');
  assert.ok((store.getEvents(t.id).find((e) => e.id === card.id) as { answered?: boolean }).answered);
});

test('a card from before this rule, with the button: its yes is refused (409), the card stays open', async () => {
  const t = store.createTask({ prompt: 'Harden', cwd: dir, model: 'opus' } as never);
  const old = s.securityCard('confirm', true)!;
  store.addEvent(t.id, { kind: 'ask', ...old, links: [], commands: [], proposal: { kind: 'security', action: 'confirm' } } as never);
  const card = store.getEvents(t.id).find((e) => e.kind === 'ask') as { id: string };
  const yes = await callApi(me, 'POST', `/api/tasks/${t.id}/reply`, { text: 'security-yes', askId: card.id });
  assert.equal(yes.status, 409, JSON.stringify(yes.body));
  assert.match((yes.body as { error: string }).error, /secure\.sh confirm/);
  assert.ok(!fs.existsSync(REQ));
  assert.ok(!(store.getEvents(t.id).find((e) => e.id === card.id) as { answered?: boolean }).answered);
});
