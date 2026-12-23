import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GRACE_MS, parsePs, plan, type CleanupState } from './cleanup.ts';

const SIM = '4DC84948-9A3F-4474-96F8-A9CA8B33EC95';
const SVC = 500;
const ME = 501;
const ps = (rows: string[]) => rows.join('\n');
const session = (pid: number, ppid: number, task: string) => `${pid} ${ppid} ${ME} /Users/j/.local/bin/claude --output-format stream-json --verbose --resume=x HOME=/Users/j TASKDESK_SESSION=1 TASKDESK_TASK=${task}`;
const child = (pid: number, ppid: number, task: string, cmd = 'node vite dev') => `${pid} ${ppid} ${ME} ${cmd} PATH=/usr/bin TASKDESK_TASK=${task}`;
const sim = (pid: number) => `${pid} 1 ${ME} /Library/Developer/PrivateFrameworks/CoreSimulator.framework/Resources/bin/launchd_sim /Users/j/Library/Developer/CoreSimulator/Devices/${SIM}/data/var/run/launchd_bootstrap.plist`;
const empty: CleanupState = { live: {}, sims: {} };
const at = (now: number, extra: Partial<{ simulatorFront: boolean; first: boolean; working: string[] }> = {}) => ({ now, uid: ME, simulatorFront: false, first: false, ...extra });

test('parsePs reads tags, sessions and booted simulators', () => {
  const { procs, boots } = parsePs(ps([session(10, SVC, 'a'), child(11, 1, 'a'), sim(700), `900 1 ${ME} /Applications/Claude.app/x/claude --output-format stream-json HOME=/Users/j`]));
  assert.deepEqual(procs, [
    { pid: 10, ppid: SVC, uid: ME, task: 'a', session: true },
    { pid: 11, ppid: 1, uid: ME, task: 'a', session: false },
  ]);
  assert.deepEqual(boots, [{ udid: SIM, pid: 700 }]);
});

test('a session left from an earlier run of the service ends at once', () => {
  const { procs } = parsePs(ps([session(10, 1, 'a'), `12 1 ${ME} /x/claude --output-format stream-json TASKDESK_SESSION=1`]));
  assert.deepEqual(plan(empty, procs, [], at(0)).kill.map((k) => k.pid), [10, 12]);
});

test("a task's processes live with its session and end GRACE_MS after it", () => {
  const working = parsePs(ps([session(10, SVC, 'a'), child(11, 1, 'a')]));
  let p = plan(empty, working.procs, [], at(0));
  assert.deepEqual(p.kill, []);
  // The turn ended: the dev server stays for the grace period, then ends.
  const after = parsePs(ps([child(11, 1, 'a')]));
  p = plan(p.state, after.procs, [], at(GRACE_MS - 1));
  assert.deepEqual(p.kill, []);
  p = plan(p.state, after.procs, [], at(GRACE_MS));
  assert.deepEqual(p.kill.map((k) => k.pid), [11]);
});

test('the next turn in time keeps them; other users and untagged processes are never touched', () => {
  let p = plan(empty, parsePs(ps([child(11, 1, 'a')])).procs, [], at(0));
  p = plan(p.state, parsePs(ps([session(20, SVC, 'a'), child(11, 1, 'a')])).procs, [], at(GRACE_MS - 1));
  p = plan(p.state, parsePs(ps([child(11, 1, 'a')])).procs, [], at(GRACE_MS + 5));
  assert.deepEqual(p.kill, []);
  const other = parsePs(`30 1 999 node server.js TASKDESK_TASK=a\n31 1 ${ME} redis-server *:6379`);
  assert.deepEqual(plan(empty, other.procs, [], at(GRACE_MS * 10)).kill, []);
});

test('a simulator booted while a task works is shut down GRACE_MS after the task, not while in front', () => {
  const boot = { udid: SIM, pid: 700 };
  let p = plan(empty, parsePs(session(10, SVC, 'a')).procs, [boot], at(0));
  assert.deepEqual(p.state.sims[`${SIM}:700`], ['a']);
  p = plan(p.state, [], [boot], at(GRACE_MS - 1));
  assert.deepEqual(p.shutdown, []);
  assert.deepEqual(plan(p.state, [], [boot], at(GRACE_MS, { simulatorFront: true })).shutdown, []);
  assert.deepEqual(plan(p.state, [], [boot], at(GRACE_MS)).shutdown.map((s) => s.boot), [boot]);
});

test('a task whose turn runs in the service is live without a Claude Code session (Codex, Antigravity, ACP, the own loop)', () => {
  const left = parsePs(ps([child(11, 1, 'a'), child(12, 1, 'b')])).procs;
  let p = plan(empty, left, [], at(0, { working: ['a'] }));
  // A turn longer than the grace period: its dev server stays, the finished task's goes.
  p = plan(p.state, left, [], at(GRACE_MS * 3, { working: ['a'] }));
  assert.deepEqual(p.kill.map((k) => k.pid), [12]);
  // The grace period counts from the last sweep that saw the turn.
  const mine = parsePs(child(11, 1, 'a')).procs;
  p = plan(p.state, mine, [], at(GRACE_MS * 4 - 1));
  assert.deepEqual(p.kill, []);
  assert.deepEqual(plan(p.state, mine, [], at(GRACE_MS * 4)).kill.map((k) => k.pid), [11]);
});

test("the person's simulators are never touched", () => {
  const boot = { udid: SIM, pid: 700 };
  let p = plan(empty, [], [boot], at(0));
  assert.deepEqual(p.state.sims[`${SIM}:700`], []);
  assert.deepEqual(plan(p.state, [], [boot], at(GRACE_MS * 100)).shutdown, []);
  // Booted before the very first sweep: the person's, even while a task works.
  p = plan(empty, parsePs(session(10, SVC, 'a')).procs, [boot], at(0, { first: true }));
  assert.deepEqual(p.state.sims[`${SIM}:700`], []);
});
