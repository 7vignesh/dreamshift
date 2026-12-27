import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { capOutput, endProcess, runCapped, signalGroup } from './capout.ts';
import { until } from './testuntil.ts';

/** A child whose stdout keeps streaming until it is killed (a login profile that prints without end). */
function endless() {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: [] as unknown[] });
  const kill = (sig?: unknown) => {
    child.killed.push(sig);
    return true;
  };
  return Object.assign(child, { kill });
}

test('keeps the output under the cap and stops nothing below it', () => {
  const c = endless();
  const out = capOutput(c, [c.stdout, c.stderr], 10);
  c.stdout.write('hello');
  c.stderr.write('abc');
  assert.equal(out.text, 'helloabc');
  assert.equal(out.over, false);
  assert.deepEqual(c.killed, []);
});

test('a child that streams past the cap is SIGKILLed and nothing more is kept', () => {
  const c = endless();
  const out = capOutput(c, [c.stdout], 64 * 1024);
  const chunk = Buffer.alloc(4096, 'x');
  for (let i = 0; i < 1000; i++) c.stdout.write(chunk); // 4 MB, far past the cap
  assert.equal(out.over, true);
  assert.equal(out.text.length, 64 * 1024);
  assert.deepEqual(c.killed, ['SIGKILL']);
});

test('exactly the cap is not over it', () => {
  const c = endless();
  const out = capOutput(c, [c.stdout], 8);
  c.stdout.write('12345678');
  assert.equal(out.over, false);
  c.stdout.write('9');
  assert.equal(out.over, true);
  assert.equal(out.text, '12345678');
});

test('a letter split between two chunks comes out whole', () => {
  const c = endless();
  const out = capOutput(c, [c.stdout, c.stderr], 1024);
  const text = Buffer.from('Summary — Jürgen 👍');
  c.stdout.write(text.subarray(0, 9)); // ends inside the dash
  c.stderr.write('!'); // the other stream does not get the half letter
  c.stdout.write(text.subarray(9, 21)); // ends inside the emoji
  c.stdout.write(text.subarray(21));
  assert.equal(out.text, 'Summary !— Jürgen 👍');
});

test('a real process that prints without end is ended', async () => {
  const child = spawn('yes', [], { stdio: ['ignore', 'pipe', 'ignore'] });
  const out = capOutput(child, [child.stdout], 1024 * 1024);
  const [code, signal] = (await new Promise((r) => child.once('exit', (...a) => r(a)))) as [number | null, string | null];
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  assert.equal(out.over, true);
  assert.ok(out.text.length <= 1024 * 1024);
});

test('runCapped gives the output and the exit code', async () => {
  const r = await runCapped('sh', ['-c', 'echo hi; echo err >&2; exit 3'], { timeoutMs: 10_000, cap: 1024 });
  assert.deepEqual(r, { code: 3, out: 'hi\n', over: false, timedOut: false });
});

test('runCapped: a command that cannot start gives code null', async () => {
  const r = await runCapped('no-such-command-td', [], { timeoutMs: 10_000, cap: 1024 });
  assert.equal(r.code, null);
});

test('runCapped: at the timeout the whole group gets SIGTERM first, also a child that holds the pipe open', async () => {
  const started = Date.now();
  // The background sleep keeps stdout open: only ending the whole process group ends the run. The trap shows the
  // shell got SIGTERM (git cleans up its index.lock on it), not a SIGKILL.
  // 3 s for the shell to start and set its trap: a SIGTERM before that ends it without "term" (sh alone takes about
  // 0.8 s to start on a busy Mac, so 300 ms ended it before it had printed anything).
  const r = await runCapped('sh', ['-c', 'trap "echo term; exit 0" TERM; sleep 30 & echo started; wait'], { timeoutMs: 3_000, cap: 1024 });
  assert.equal(r.timedOut, true);
  assert.equal(r.out, 'started\nterm\n');
  assert.ok(Date.now() - started < 10_000, 'the run ended at the timeout');
});

const started = (child: ReturnType<typeof spawn>) => new Promise((r) => child.stdout!.once('data', r));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('endProcess: SIGTERM first; one that ignores it is killed hard after the grace time', async () => {
  const polite = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  await started(polite);
  await endProcess(polite, { graceMs: 5000 });
  assert.equal(polite.signalCode, 'SIGTERM');

  const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  await started(stubborn);
  const at = Date.now();
  await endProcess(stubborn, { graceMs: 200 });
  assert.equal(stubborn.signalCode, 'SIGKILL');
  assert.ok(Date.now() - at < 1000, 'killed hard right after the grace time');
  // Already ended: nothing more to wait for.
  const t = Date.now();
  await endProcess(stubborn, { graceMs: 5000 });
  assert.ok(Date.now() - t < 100);
});

test('endProcess with group: the whole process group goes, also a child of it; graceMs 0 kills at once', { skip: process.platform === 'win32' }, async () => {
  const parent = spawn('bash', ['-c', 'sleep 30 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const grandchild = Number(String(await started(parent)).trim());
  assert.ok(alive(grandchild));
  await endProcess(parent, { graceMs: 0, group: true });
  assert.equal(parent.signalCode, 'SIGKILL');
  await until('its child went with the group', () => !alive(grandchild), 1000);
});

test('signalGroup: a process without a group of its own gets the signal itself', async () => {
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  await started(child);
  const gone = new Promise((r) => child.once('exit', r));
  signalGroup(child, 'SIGTERM');
  await gone;
  assert.equal(child.signalCode, 'SIGTERM');
});
