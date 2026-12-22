// The Mac guard end to end in one process: the Mac's end (macagent.ts with its guard) connects to the server's end
// (macchannel.ts + macguard.ts). The phone (a plain P-256 key here) signs grants as the iPhone app does: for a while
// for every task (one Face ID, then any number of jobs), or for one job only ("every time").
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-guardflow-'));
const data = path.join(dir, 'data');
fs.mkdirSync(path.join(data, 'events'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_MOBILE = '0';
process.env.SHELL = '/bin/sh';
process.env.TASKDESK_MAC_GUARD_FILE = path.join(dir, 'mac-guard.json');
// The Mac app carries this service (electron/localservice.cjs): Update now asks the app through a request file.
process.env.TASKDESK_DESKTOP = 'test';
fs.writeFileSync(
  path.join(data, 'people.json'),
  JSON.stringify({ people: [{ id: 'ann', name: 'Ann', logins: ['ann@example.com'], linuxUser: 'td-ann', admin: true, git: { name: 'ann', email: 'ann@example.com' }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' }] }),
);
const sock = path.join(dir, 'serve.sock');
process.env.TASKDESK_MAC_CHANNEL_URL = `ws+unix://${sock}:`;

const mc = await import('./macchannel.ts');
const agent = await import('./macagent.ts');
const store = await import('./store.ts');
const guard = await import('./macguard.ts');
const mac = await import('./macguardmac.ts');
const sig = await import('./macguardsig.ts');

mc.setWhois(async () => ({ node: { id: 'nMac', name: 'anns-mac' }, os: 'macOS', login: 'ann@taskdesk.invalid' }));
const { markSocketConn } = await import('./routes/router.ts');
const server = http.createServer((_q, r) => r.end());
server.on('connection', markSocketConn);
server.on('upgrade', (req, socket, head) => {
  req.headers['x-forwarded-for'] = '100.64.0.201';
  void mc.handleMacUpgrade(req, socket, head, { person: 'ann', actor: { kind: 'person', person: 'ann' } });
});
await new Promise<void>((r) => server.listen(sock, r));
mc.setMacNotify(() => {});
after(() => {
  agent.stopMacAgent();
  server.close();
});

// The phone.
const phone = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = phone.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
const signText = (text: string) => sign('sha256', Buffer.from(text), { key: phone.privateKey, dsaEncoding: 'der' }).toString('base64');
/** What the iPhone app signs for a request with its setting: minutes > 0 → every task, all scopes; 0 → this job only. */
const phoneSigns = (g: import('./macguard.ts').MacGrant, minutes: number) =>
  JSON.stringify(
    minutes > 0
      ? { v: 1, kind: 'grant', id: g.id, mac: g.mac, task: '*', scopes: ['shell', 'session', 'tools'], notAfter: Date.now() + minutes * 60_000, reason: g.reason }
      : { v: 1, kind: 'grant', id: g.id, mac: g.mac, task: g.taskId, scopes: g.scopes, notAfter: Date.now() + 10 * 60_000, reason: g.reason, once: true },
  );
const pendingOf = () => guard.macGrantsOf('ann').filter((g) => g.state === 'pending');

const t1 = store.createTask({ prompt: 'one', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
const t2 = store.createTask({ prompt: 'two', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
const run = (taskId: string, command: string) => mc.runOnMac('ann', taskId, { command }, 'test');

test('setup: the Mac connects with a paired iPhone', async () => {
  const nonce = Buffer.alloc(16, 1).toString('base64');
  mac.pairBegin(sig.pairCommit(pub, nonce), null);
  assert.equal((await mac.pair(pub, async () => true, nonce)).ok, true);
  // Linking does not turn the guard on: the person does at the computer (Touch ID there).
  assert.equal(mac.guardInfo().on, false);
  mac._setConfirm(async () => true);
  assert.equal((await mac.setGuardHere(true)).ok, true);
  mac._setConfirm(null);
  agent.startMacAgent();
  await until('pending', () => agent.macAgentStatus().state === 'waiting-for-ok');
  mc.answerPairing('ann', true);
  await until('connected', () => mc.macConnected('ann'));
  assert.equal(mc.macGuardOf('ann')?.on, true);
});

test('one approval for 2 hours covers every task and every kind of job, and the other open requests', async () => {
  // Two tasks ask at the same time; the phone approves the first with its 2-hour setting.
  const a = run(t1.id, 'echo one');
  await until('first request', () => pendingOf().length === 1);
  const b = run(t2.id, 'echo two');
  await until('second request', () => pendingOf().length === 2);
  const first = pendingOf().find((g) => g.taskId === t1.id)!;
  const text = phoneSigns(first, 120);
  const g = await guard.approveMacGrant('ann', first.id, text, signText(text));
  assert.equal(g.state, 'active');
  assert.equal(g.allTasks, true);
  assert.ok(g.until! > Date.now() + 119 * 60_000, 'lasts two hours');
  assert.equal((await a).exitCode, 0);
  assert.equal((await b).exitCode, 0, 'the other task went on under the same grant');
  assert.equal(guard.macGrantsOf('ann').find((x) => x.taskId === t2.id)?.state, 'covered');
  // Later steps of any task and kind ask nothing.
  for (let i = 0; i < 3; i++) assert.equal((await run(i % 2 ? t1.id : t2.id, `echo again ${i}`)).exitCode, 0);
  assert.equal(await guard.grantForJob('ann', t2.id, 'session', 'a session'), g.id);
  assert.equal(await guard.grantForJob('ann', t1.id, 'tools', 'cua'), g.id);
  assert.equal(pendingOf().length, 0, 'no new request');
  // End now on the phone: the next step asks again.
  const r = JSON.stringify({ v: 1, kind: 'revoke', id: g.id, mac: g.mac });
  await guard.endMacGrant('ann', g.id, r, signText(r));
  assert.equal(mac.guardInfo().grants.length, 0, 'the Mac dropped it too');
  void run(t1.id, 'echo after end').catch(() => {});
  await until('asks again', () => pendingOf().length === 1);
  guard.denyMacGrant('ann', pendingOf()[0].id);
});

test('End now in the app: no signature, the computer drops the grant too and the next step asks again', async () => {
  const a = run(t1.id, 'echo app');
  await until('request', () => pendingOf().length === 1);
  const p = pendingOf()[0];
  const text = phoneSigns(p, 60);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  assert.equal((await a).exitCode, 0);
  assert.ok(mac.guardInfo().grants.includes(p.id));
  const g = await guard.endMacGrant('ann', p.id, undefined, undefined, 'app');
  assert.equal(g.state, 'ended');
  assert.equal(g.endedBy, 'app');
  assert.equal(mac.guardInfo().grants.includes(p.id), false, 'the computer dropped it without a signature');
  void run(t1.id, 'echo after app end').catch(() => {});
  await until('asks again', () => pendingOf().length === 1);
  guard.denyMacGrant('ann', pendingOf()[0].id);
});

test('the unsigned end only takes away: an unknown or malformed id changes nothing', () => {
  const before = mac.guardInfo().grants;
  assert.equal(mac.endGrantHere('mac_ffffffffffff').ok, true);
  assert.equal(mac.endGrantHere('../x').ok, false);
  assert.equal(mac.endGrantHere(42).ok, false);
  assert.deepEqual(mac.guardInfo().grants, before);
});

test('"every time": a grant covers exactly one job', async () => {
  const a = run(t1.id, 'echo once');
  await until('request', () => pendingOf().length === 1);
  const p = pendingOf()[0];
  const text = phoneSigns(p, 0);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  assert.equal((await a).exitCode, 0);
  assert.equal(guard.getMacGrant(p.id)?.state, 'ended');
  assert.equal(mac.guardInfo().grants.includes(p.id), false, 'spent on the Mac');
  // The next step asks again.
  void run(t1.id, 'echo twice').catch(() => {});
  await until('asks again', () => pendingOf().length === 1);
  guard.denyMacGrant('ann', pendingOf()[0].id);
});

test('Update now from the phone with the guard on: it waits for an approval like a command; denied, nothing starts', async () => {
  assert.ok(mc.macHasCap('ann', 'update-now'));
  const requestFile = agent.requestFile(dir);
  fs.rmSync(requestFile, { force: true });
  // Denied: the update never reaches the Mac.
  const denied = mc.updateComputerNow('ann');
  await until('request', () => pendingOf().length === 1);
  assert.match(pendingOf()[0].reason, /update Dreamshift on the computer/);
  assert.equal(pendingOf()[0].taskId, 'update');
  guard.denyMacGrant('ann', pendingOf()[0].id);
  const no = await denied;
  assert.equal(no.ok, false);
  assert.match(!no.ok ? no.error : '', /denied/);
  assert.equal(fs.existsSync(requestFile), false);
  // Approved for this one job: the Mac asks its app (the test takes the request like main.cjs does).
  const yes = mc.updateComputerNow('ann');
  await until('request', () => pendingOf().length === 1);
  const p = pendingOf()[0];
  const text = phoneSigns(p, 0);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  await until('the app is asked', () => fs.existsSync(requestFile));
  fs.rmSync(requestFile);
  const r = await yes;
  assert.deepEqual(r, { ok: true, state: 'started', mac: mc.macStatus('ann').host });
  assert.equal(mc.macStatus('ann').info?.update?.phase, 'starting');
});

test('approveMacGrant rejects a one-job approval if another command replaces the request during the roundtrip', async () => {
  const job1 = run(t1.id, 'echo safe');
  await until('safe request', () => pendingOf().length === 1);
  const p = pendingOf()[0];
  const text = phoneSigns(p, 0);
  // Start phone approval (WS roundtrip to Mac is in flight), then immediately replace the pending request with a new command.
  const approving = guard.approveMacGrant('ann', p.id, text, signText(text));
  const job2 = run(t1.id, 'echo swapped');
  await assert.rejects(approving, /does not match the request/);
  assert.equal(guard.getMacGrant(p.id)?.state, 'pending', 'request stays pending for the new command');
  assert.match(guard.getMacGrant(p.id)?.reason ?? '', /echo swapped/);
  // Clean up both waiting jobs by denying the replaced request.
  guard.denyMacGrant('ann', p.id);
  const [r1, r2] = await Promise.all([job1, job2]);
  assert.match(r1.error ?? '', /denied/);
  assert.match(r2.error ?? '', /denied/);
  mac.endAll();
});

test('approveMacGrant does not resurrect a request denied while the Mac roundtrip is in flight', async () => {
  const p = guard.requestMacGrant('ann', t1.id, 'shell', 'echo race-deny');
  const text = phoneSigns(p, 15);
  const approving = guard.approveMacGrant('ann', p.id, text, signText(text));
  guard.denyMacGrant('ann', p.id);
  await assert.rejects(approving, /denied already/);
  assert.equal(guard.getMacGrant(p.id)?.state, 'denied');
  mac.endAll();
});

test('a pending request knows the computer can approve it: the card shows its Touch ID button (g.mac is the guard id, not the node id)', () => {
  const p = guard.requestMacGrant('ann', t1.id, 'shell', 'echo card-button');
  assert.notEqual(p.mac, 'nMac', 'the guard id differs from the channel node id');
  assert.equal(guard.macGrantCanAsk('ann', p), true);
  guard.denyMacGrant('ann', p.id);
  mac.endAll();
});

test('the Mac refuses what the phone did not sign: a reused one-job grant, a grant longer than a day', async () => {
  const p = guard.requestMacGrant('ann', t2.id, 'shell', 'x');
  const long = JSON.stringify({ v: 1, kind: 'grant', id: p.id, mac: p.mac, task: '*', scopes: ['shell'], notAfter: Date.now() + 25 * 3600_000, reason: 'x' });
  await assert.rejects(guard.approveMacGrant('ann', p.id, long, signText(long)));
  const day = JSON.stringify({ v: 1, kind: 'grant', id: p.id, mac: p.mac, task: '*', scopes: ['shell'], notAfter: Date.now() + 24 * 3600_000, reason: 'x' });
  assert.equal((await guard.approveMacGrant('ann', p.id, day, signText(day))).state, 'active', 'a day is the longest setting');
});

test('the Mac keeps its grants across a restart of its service, and its hello ends the ones it no longer has', async () => {
  const live = mac.guardInfo().grants;
  assert.equal(live.length, 1);
  const saved = JSON.parse(fs.readFileSync(process.env.TASKDESK_MAC_GUARD_FILE!, 'utf8')) as { grants: { id: string }[] };
  assert.deepEqual(
    saved.grants.map((g) => g.id),
    live,
  );
  guard.syncMacGrants('ann', mc.macGuardOf('ann')!.mac, []);
  assert.equal(guard.getMacGrant(live[0])?.state, 'ended');
});

test('a live grant with 200 newer requests after it still ends with End now, on the Mac too', async () => {
  const p = guard.requestMacGrant('ann', t1.id, 'shell', 'x');
  const text = phoneSigns(p, 120);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  for (let i = 0; i < 210; i++) guard.denyMacGrant('ann', guard.requestMacGrant('ann', `newer-${i}`, 'shell', 'x').id);
  assert.equal(guard.getMacGrant(p.id)?.state, 'active');
  assert.ok(guard.macGrantsOf('ann').some((g) => g.id === p.id), 'the phone lists it');
  const r = JSON.stringify({ v: 1, kind: 'revoke', id: p.id, mac: p.mac });
  await guard.endMacGrant('ann', p.id, r, signText(r));
  assert.equal(mac.guardInfo().grants.includes(p.id), false);
});

test('a grant the server holds but the Mac lost (a new pairing): the job asks again at once and runs after the approval', async () => {
  const p = guard.requestMacGrant('ann', t1.id, 'shell', 'x');
  const text = phoneSigns(p, 120);
  const g = await guard.approveMacGrant('ann', p.id, text, signText(text));
  assert.equal(g.state, 'active');
  // The Mac drops it (as a new pairing does) without a new hello: the server still thinks it is live.
  mac._grants().delete(g.id);
  const job = run(t1.id, 'echo after re-pair');
  await until('asks again instead of failing', () => pendingOf().length === 1);
  assert.equal(guard.getMacGrant(g.id)?.state, 'ended', 'the stale grant ended on the server');
  const q = pendingOf()[0];
  const t = phoneSigns(q, 120);
  await guard.approveMacGrant('ann', q.id, t, signText(t));
  const r = await job;
  assert.equal(r.exitCode, 0, r.error ?? '');
});

// ---------- approval on the Mac itself (Touch ID) and signed Dreamshift updates ----------

const helper = path.join(dir, 'taskdesk-guard');
fs.writeFileSync(helper, '#!/bin/sh\n', { mode: 0o755 });
process.env.TASKDESK_GUARD_HELPER = helper;
/** The person at the Mac: what the dialog shows, and their answer (null: they never answer). */
const shown: { title: string; info: string; window?: number; update?: boolean }[] = [];
let answer: { ok: boolean; minutes?: number } | null = null;
mac._setAsk(async (o) => {
  shown.push(o);
  if (answer) return answer;
  return new Promise(() => {}); // stays open until closed
});

test('approve on the Mac with Touch ID: the dialog shows the exact command and the window (2 h at first)', async () => {
  mac.endAll();
  shown.length = 0;
  answer = { ok: true, minutes: 120 };
  const r = await run(t1.id, 'echo approved on the mac');
  assert.equal(r.exitCode, 0, JSON.stringify(r) + JSON.stringify(shown));
  assert.match(shown[0].info, /echo approved on the mac/, 'the exact command');
  assert.equal(shown[0].window, 120, '2 hours preselected');
  const g = guard.macGrantsOf('ann').find((x) => x.state === 'active')!;
  assert.equal(g.by, 'mac');
  assert.equal(g.allTasks, true);
  assert.ok(g.until! > Date.now() + 119 * 60_000);
  // Other tasks go on under it without asking.
  assert.equal((await run(t2.id, 'echo two')).exitCode, 0);
  assert.equal(shown.length, 1);
});

test('the Mac remembers the chosen window; "only this step" covers one job', async () => {
  mac.endAll();
  guard.syncMacGrants('ann', mc.macGuardOf('ann')!.mac, []);
  shown.length = 0;
  answer = { ok: true, minutes: 0 };
  assert.equal((await run(t1.id, 'echo once')).exitCode, 0);
  assert.equal(mac.macWindow(), 0, 'remembered');
  answer = { ok: false };
  const second = await run(t1.id, 'echo again');
  assert.match(second.error ?? '', /denied/, 'asked again and denied');
  assert.equal(shown.length, 2);
  assert.equal(shown[1].window, 0, 'the last choice is preselected');
});

test('answered on the iPhone first: the dialog on the Mac closes and decides nothing', async () => {
  shown.length = 0;
  answer = null;
  const r = run(t2.id, 'echo phone first');
  await until('asked on both', () => pendingOf().length === 1 && shown.length === 1);
  const p = pendingOf()[0];
  const text = phoneSigns(p, 60);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  assert.equal((await r).exitCode, 0);
  assert.equal(guard.getMacGrant(p.id)?.by, 'phone');
});

test('an unanswered request stays open after its job gave up; a later approval covers the next try', async () => {
  mac.endAll();
  guard.syncMacGrants('ann', mc.macGuardOf('ann')!.mac, []);
  shown.length = 0;
  answer = null;
  await assert.rejects(guard.grantForJob('ann', t1.id, 'shell', 'late approval', undefined, 50), /Waiting for the approval/);
  const p = pendingOf().find((g) => g.taskId === t1.id)!;
  assert.ok(p, 'the request stays open');
  await until('asked on the Mac', () => shown.length === 1);
  // Hours later it is still open (no time runs it out).
  p.createdAt = Date.now() - 6 * 3600_000;
  assert.equal(guard.macGrantsOf('ann').find((g) => g.id === p.id)?.state, 'pending');
  // The Mac connecting again gets the open request again; it does not show a dialog twice.
  assert.equal(guard.reaskOnMac('ann'), 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(shown.length, 1);
  // The agent tries again with another command: the same request now shows that one (a new revision), asked again
  // on the Mac (the old dialog closes) and on the phone; an approval of the old text no longer counts.
  const oldText = phoneSigns({ ...p }, 0);
  await assert.rejects(guard.grantForJob('ann', t1.id, 'shell', 'another command', undefined, 50), /Waiting for the approval/);
  const q = guard.getMacGrant(p.id)!;
  assert.equal(q.state, 'pending');
  assert.equal(q.rev, 2);
  assert.equal(q.reason, 'another command');
  assert.equal(pendingOf().filter((g) => g.taskId === t1.id).length, 1, 'still one request for the task');
  await until('the Mac shows the new command', () => shown.length === 2);
  assert.match(shown[1].info, /another command/);
  await assert.rejects(guard.approveMacGrant('ann', p.id, oldText, signText(oldText)), /does not match/);
  // Approved now on the phone ("every time"): it covers only that command.
  const text = phoneSigns(q, 0);
  assert.equal((await guard.approveMacGrant('ann', p.id, text, signText(text))).state, 'active');
  await assert.rejects(guard.grantForJob('ann', t1.id, 'shell', 'late approval', undefined, 50), /Waiting for the approval/, 'not for the old command');
  assert.equal(guard.getMacGrant(p.id)?.state, 'active', 'not spent by another command');
  assert.equal(await guard.grantForJob('ann', t1.id, 'shell', 'another command', undefined, 50), p.id);
  assert.equal(guard.getMacGrant(p.id)?.state, 'ended', 'spent by that one job');
  for (const g of pendingOf()) guard.denyMacGrant('ann', g.id);
});

test('the text of a one-job request is the whole job: its folder, and a fingerprint where the text cannot show all', () => {
  assert.equal(sig.jobReason({ command: 'ls' }), 'run_on_mac: ls');
  assert.equal(sig.jobReason({ command: 'rm -rf build', cwd: '/srv/a' }), 'run_on_mac in /srv/a: rm -rf build');
  assert.notEqual(sig.jobReason({ command: 'rm -rf build', cwd: '/srv/a' }), sig.jobReason({ command: 'rm -rf build', cwd: '/srv/b' }));
  const head = 'echo ' + 'a'.repeat(1300);
  const long = sig.jobReason({ command: head });
  assert.ok(long.length <= sig.REASON_MAX);
  assert.match(long, /… \(\d+ more characters\) \[job [0-9a-f]{16}\]$/);
  assert.notEqual(sig.jobReason({ command: `${head}; echo other` }), long, 'the same first characters are not the same job');
  // file.write shows only its size: the content is in the fingerprint.
  const w = (content: string) => sig.jobReason({ name: 'file.write', args: { path: '/tmp/x', content } });
  assert.match(w('one'), /^run_on_mac: write \/tmp\/x \(3 bytes\) \[job [0-9a-f]{16}\]$/);
  assert.notEqual(w('one'), w('two'));
  assert.equal(sig.jobReason({ name: 'file.read', args: { path: '/tmp/x' } }), 'run_on_mac: read /tmp/x');
});

test('a late one-job approval covers only the job it showed: not a longer command with the same start, not another folder', async () => {
  mac.endAll();
  guard.syncMacGrants('ann', mc.macGuardOf('ann')!.mac, []);
  answer = null;
  const settle = async (job: Promise<{ error?: string }>) => {
    await until('asks again', () => pendingOf().length === 1);
    guard.denyMacGrant('ann', pendingOf()[0].id);
    assert.match((await job).error ?? '', /denied/);
  };
  // A long command, approved after its first try gave up; the next try adds to its end.
  const head = 'echo ' + 'a'.repeat(1300);
  const out = path.join(dir, 'swapped.txt');
  await assert.rejects(guard.grantForJob('ann', t1.id, 'shell', sig.jobReason({ command: head }), undefined, 50), /Waiting/);
  let p = pendingOf()[0];
  let text = phoneSigns(p, 0);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  await settle(run(t1.id, `${head} >/dev/null; echo DIFFERENT > ${out}`));
  assert.equal(fs.existsSync(out), false, 'the other command did not run');
  assert.equal(guard.getMacGrant(p.id)?.state, 'active', 'still waiting for its own job');
  // A command approved without a folder does not run in another one.
  const other = fs.mkdtempSync(path.join(dir, 'other-'));
  await assert.rejects(guard.grantForJob('ann', t1.id, 'shell', sig.jobReason({ command: 'pwd' }), undefined, 50), /Waiting/);
  p = pendingOf()[0];
  text = phoneSigns(p, 0);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  await settle(mc.runOnMac('ann', t1.id, { command: 'pwd', cwd: other }, 'test'));
  // The approved one runs, with its grant.
  const r = await run(t1.id, 'pwd');
  assert.equal(r.exitCode, 0, JSON.stringify(r));
  assert.equal(guard.getMacGrant(p.id)?.state, 'ended');
  mac.endAll();
  guard.syncMacGrants('ann', mc.macGuardOf('ann')!.mac, []);
});

test('the computer itself runs a one-job grant only for the job it was signed for', async () => {
  mac.endAll();
  answer = null;
  await assert.rejects(guard.grantForJob('ann', t1.id, 'shell', sig.jobReason({ command: 'echo harmless' }), undefined, 50), /Waiting/);
  const p = pendingOf()[0];
  const text = phoneSigns(p, 0);
  await guard.approveMacGrant('ann', p.id, text, signText(text));
  assert.ok(mac.guardInfo().grants.includes(p.id));
  assert.equal(mac.allowed({ t: 'run', command: 'something else entirely', grant: p.id }).ok, false);
  assert.equal(mac.allowed({ t: 'run', command: 'echo harmless', cwd: '/tmp', grant: p.id }).ok, false, 'another folder');
  assert.equal(mac.allowed({ t: 'action', name: 'file.read', args: { path: '/etc/hosts' }, grant: p.id }).ok, false);
  assert.equal(mac.allowed({ t: 'spawn', script: 'echo hi', grant: p.id }).ok, false, 'a command approval is not a script');
  assert.ok(mac.guardInfo().grants.includes(p.id), 'refused jobs do not spend it');
  assert.equal(mac.allowed({ t: 'run', command: 'echo harmless', grant: p.id }).ok, true);
  assert.equal(mac.guardInfo().grants.includes(p.id), false, 'spent');
  guard.syncMacGrants('ann', mc.macGuardOf('ann')!.mac, []);
});

test('the task archived, deleted or handed over: its open request closes, on the Mac too', async () => {
  shown.length = 0;
  answer = null;
  const p = guard.requestMacGrant('ann', t2.id, 'shell', 'closed with the task');
  await until('asked on the Mac', () => shown.length === 1);
  assert.equal(guard.endTaskMacGrants(t2.id), 1);
  assert.equal(guard.getMacGrant(p.id)?.state, 'expired');
  assert.equal(guard.getMacGrant(p.id)?.endedBy, 'task');
  const text = phoneSigns(p, 60);
  await assert.rejects(guard.approveMacGrant('ann', p.id, text, signText(text)), /expired already/);
  // The app's Archive and Delete do it through the task's change (taskapprovals.ts).
  const { watchTaskApprovals } = await import('./taskapprovals.ts');
  watchTaskApprovals();
  const t3 = store.createTask({ prompt: 'three', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
  const t4 = store.createTask({ prompt: 'four', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
  const a3 = guard.requestMacGrant('ann', t3.id, 'shell', 'archived');
  const a4 = guard.requestMacGrant('ann', t4.id, 'shell', 'deleted');
  store.updateTask(t3.id, { status: 'archived' });
  assert.equal(guard.getMacGrant(a3.id)?.state, 'expired');
  assert.equal(guard.getMacGrant(a4.id)?.state, 'pending');
  // An archived task that asks again (its workflow runs on) keeps that new request open.
  const again = guard.requestMacGrant('ann', t3.id, 'shell', 'a workflow run');
  store.updateTask(t3.id, { title: 'renamed' });
  assert.equal(guard.getMacGrant(again.id)?.state, 'pending');
  guard.denyMacGrant('ann', again.id);
  store.deleteTask(t4.id);
  assert.equal(guard.getMacGrant(a4.id)?.state, 'expired');
});

test('at start: requests of a task that is gone, and of a Mac no longer paired, close; the others stay', async () => {
  const { closeAtStart } = await import('./taskapprovals.ts');
  const sms = await import('./smscode.ts');
  const t5 = store.createTask({ prompt: 'five', cwd: dir, model: 'opus', owner: 'ann', createdBy: { kind: 'person', person: 'ann' } } as never);
  const gone = guard.requestMacGrant('ann', 'task-that-is-gone', 'shell', 'gone');
  const code = sms.requestSms({ person: 'ann', taskId: 'another-gone-task', taskTitle: 'x', reason: 'a code', site: 'tk.de', host: 'login.tk.de' }).req;
  const stays = guard.requestMacGrant('ann', t5.id, 'shell', 'stays');
  const unpaired = guard.requestMacGrant('ann', t1.id, 'shell', 'an old Mac');
  unpaired.mac = 'mac-no-longer-paired';
  assert.ok(closeAtStart() >= 3);
  assert.equal(guard.getMacGrant(gone.id)?.state, 'expired');
  assert.equal(guard.getMacGrant(gone.id)?.endedBy, 'task');
  assert.equal(sms.getSms(code.id)?.state, 'expired');
  assert.equal(guard.getMacGrant(unpaired.id)?.state, 'expired');
  assert.equal(guard.getMacGrant(unpaired.id)?.endedBy, 'mac');
  assert.equal(guard.getMacGrant(stays.id)?.state, 'pending');
  guard.denyMacGrant('ann', stays.id);
  // This Mac still shows the dialog of the request moved to another Mac in this test (that Mac gets the close): close it here.
  await until('the dialog reached the Mac', () => shown.some((x) => x.info.includes('an old Mac')));
  mac.dismissHere(unpaired.id);
});

// ---------- the guard as a setting of the Mac (Touch ID there), the iPhone optional ----------

test('the server cannot turn the guard off: a forged unpair is refused, and "off" waits for Touch ID on the Mac', async () => {
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const t = JSON.stringify({ v: 1, kind: 'unpair', mac: mc.macGuardOf('ann')!.mac, at: Date.now() });
  const forged = await mc.guardCall('ann', { t: 'guard-unpair', text: t, signature: sign('sha256', Buffer.from(t), { key: other.privateKey, dsaEncoding: 'der' }).toString('base64') });
  assert.equal(forged.ok, false);
  shown.length = 0;
  answer = { ok: false };
  assert.equal((await guard.setMacGuard('ann', false)).ok, false);
  assert.match(shown[0].title, /turn the Computer guard OFF/, 'the Mac’s own text');
  assert.equal(mc.macGuardOf('ann')?.on, true);
  assert.equal(mac.guardInfo().on, true);
});

test('forget the iPhone on the Mac: the guard stays on and asks only there (Touch ID)', async () => {
  answer = { ok: true };
  assert.equal((await guard.forgetMacPhone('ann')).ok, true);
  assert.deepEqual({ on: mc.macGuardOf('ann')?.on, paired: mc.macGuardOf('ann')?.paired }, { on: true, paired: false });
  assert.equal(guard.macGrantsOf('ann').filter((g) => g.state === 'active').length, 0, 'its grants ended');
  shown.length = 0;
  answer = { ok: true, minutes: 15 };
  assert.equal((await run(t1.id, 'echo touch id only')).exitCode, 0);
  assert.match(shown[0].info, /echo touch id only/);
  mac.endAll();
  guard.syncMacGrants('ann', mc.macGuardOf('ann')!.mac, []);
  answer = { ok: false };
  const r = await run(t1.id, 'echo denied here');
  assert.match(r.error ?? '', /denied/);
  assert.doesNotMatch(r.error ?? '', /iPhone/, 'no iPhone to name');
});

test('turned off and on again from the app: each step confirmed on the Mac', async () => {
  answer = { ok: true };
  assert.equal((await guard.setMacGuard('ann', false)).ok, true);
  assert.equal(mc.macGuardOf('ann')?.on, false);
  shown.length = 0;
  assert.equal((await run(t1.id, 'echo free')).exitCode, 0);
  assert.equal(shown.length, 0, 'nothing asked while off');
  assert.equal((await guard.setMacGuard('ann', true)).ok, true);
  assert.match(shown[0].title, /turn the Computer guard on/);
  assert.equal(mc.macGuardOf('ann')?.on, true);
});

test('"Unpair this iPhone" while the Mac is away: it waits on the server and goes over when the Mac is back', async () => {
  const nonce = Buffer.alloc(16, 2).toString('base64');
  mac.pairBegin(sig.pairCommit(pub, nonce), null);
  assert.equal((await mac.pair(pub, async () => true, nonce)).ok, true);
  agent.stopMacAgent();
  await until('offline', () => !mc.macConnected('ann'));
  const t = JSON.stringify({ v: 1, kind: 'unpair', mac: mac.guardInfo().mac, keep: true, at: Date.now() });
  assert.equal((await guard.unpairMac('ann', t, signText(t))).ok, false, 'not without asking to queue');
  assert.deepEqual(await guard.unpairMac('ann', t, signText(t), true), { ok: true, queued: true });
  assert.equal(guard.unpairQueued('ann'), true);
  assert.equal(mac.guardInfo().paired, true, 'the Mac did not hear it yet');
  agent.startMacAgent();
  await until('back', () => mc.macConnected('ann'));
  await until('handed over', () => !guard.unpairQueued('ann'));
  assert.deepEqual({ on: mac.guardInfo().on, paired: mac.guardInfo().paired }, { on: true, paired: false });
});

test('the route: an agent never asks the computer to turn the guard off or forget the phone; the person (web or phone) only asks', async () => {
  const { register } = await import('./routes/mac.ts');
  let handler: ((ctx: never, req: never, res: never, url: URL) => Promise<unknown>) | null = null;
  register({ add: (h: never) => (handler = h) } as never);
  const call = async (p: string, body: unknown, ctx: Record<string, unknown>) => {
    const req = Object.assign(new (await import('node:stream')).PassThrough(), { method: 'POST', url: p, headers: { 'content-type': 'application/json' } });
    req.end(JSON.stringify(body));
    let status = 0;
    const res = { writeHead: (s: number) => ((status = s), res), setHeader: () => {}, end: () => {}, statusCode: 0 };
    await handler!({ person: 'ann', ...ctx } as never, req as never, res as never, new URL(`http://x${p}`));
    return status || res.statusCode;
  };
  const asAgent = { actor: { kind: 'agent', person: 'ann', taskId: t1.id } };
  const viaAgent = { actor: { kind: 'person', person: 'ann' }, via: t1.id };
  const person = { actor: { kind: 'person', person: 'ann' } };
  assert.equal(mc.macGuardOf('ann')?.on, true);
  shown.length = 0;
  answer = { ok: true };
  assert.equal(await call('/api/mac/guard', { on: false }, asAgent), 403);
  assert.equal(await call('/api/mac/guard', { on: false }, viaAgent), 403, 'a person call an agent made for them');
  assert.equal(await call('/api/mac/guard/forget', {}, asAgent), 403);
  assert.equal(shown.length, 0, 'no dialog on the computer');
  assert.equal(mc.macGuardOf('ann')?.on, true);
  // The person's (or the phone's) "Turn off" only asks: the computer's Touch ID decides.
  answer = { ok: false };
  assert.equal(await call('/api/mac/guard', { on: false }, person), 400);
  assert.match(shown[0].title, /turn the Computer guard OFF/);
  assert.equal(mc.macGuardOf('ann')?.on, true, 'refused on the computer: still on');
  // Turning it on may be asked by anyone of the person's; it is on already, and stays on.
  answer = { ok: true };
  assert.equal(await call('/api/mac/guard', { on: true }, asAgent), 200);
  assert.equal(mc.macGuardOf('ann')?.on, true);
});
