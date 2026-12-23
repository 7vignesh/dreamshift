// Terminals do not outlive their pane or their task: no client attached for the grace period, or the task archived
// or deleted, kills the shell (single-user here; multiplayer adds stopping its unit, see runner.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import xterm from '@xterm/xterm';
import { isServer } from './mode.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-terminal-'));
process.env.TASKDESK_DATA = dir;
process.env.SHELL = '/bin/bash';
const { openTerminal, attachTerminal, plainTail, killTerminal, runningTerminals, setTerminalGrace, clampResize, terminalOutput, writeTerminal, terminalShell, shellArgs, MAX_COLS, MAX_ROWS } = await import('./terminal.ts');
const store = await import('./store.ts');

/** A command that keeps the terminal open for about 30 s in the shell here (cmd.exe has no `sleep`). */
const SLEEP = process.platform === 'win32' ? 'ping -n 31 127.0.0.1 >nul' : 'sleep 30';
/** One that reads a line from its terminal and writes it back: `read -r` on POSIX, `set /p` and a second expansion
 *  on cmd.exe (`%x%` would otherwise be expanded before the read runs). */
const READ_BACK = process.platform === 'win32' ? 'echo ready & set /p x=& call echo got:%x%' : 'echo ready; read -r x; echo "got:$x"';

/** A stand-in for the pane's WebSocket. */
class FakeSocket extends EventEmitter {
  send() {}
  close() {
    this.emit('close');
  }
}
const ws = () => new FakeSocket() as unknown as import('ws').WebSocket & FakeSocket;

/** Opens `sleep` in a terminal; resolves when it exits. */
function sleeper(taskId?: string) {
  let id = '';
  const exited = new Promise<number>((resolve) => {
    id = openTerminal({ cwd: dir, taskId, command: SLEEP, onExit: (code) => resolve(code) });
  });
  return { id, exited };
}
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms))]);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('plainTail: link and title codes go, the output between them stays', () => {
  const link = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
  assert.equal(plainTail(`see ${link('https://example.com/a', 'report.txt')} and ${link('https://example.com/b', 'log.txt')}\r\n`), 'see report.txt and log.txt\n');
  assert.equal(plainTail('\x1b]0;build\x1b\\\x1b[31merror: no space\x1b[0m\n\x1b]0;shell\x1b\\$ '), 'error: no space\n$ ');
  // The other end of such a code, BEL, also mixed with ESC \.
  assert.equal(plainTail('\x1b]0;a\x07one\x1b]0;b\x1b\\two\x1b]0;c\x07three'), 'onetwothree');
});

test('plainTail keeps the kept tail starting on a whole character', () => {
  assert.equal(plainTail(`a\u{1F680}${'b'.repeat(1999)}`, 2000), 'b'.repeat(1999));
});

test('plainTail: a line drawn again after a carriage return keeps its last state, two-character codes go', () => {
  // git clone's progress: each update ends with \r, the last one with a line end; the next line is still being drawn.
  assert.equal(
    plainTail("Cloning into 'app'...\r\nReceiving objects:  50% (1/2)\rReceiving objects: 100% (2/2), done.\r\nResolving deltas:  50% (1/2)\r"),
    "Cloning into 'app'...\nReceiving objects: 100% (2/2), done.\nResolving deltas:  50% (1/2)",
  );
  // tput sgr0 (ESC ( B), sc / rc (ESC 7, ESC 8), the keypad (ESC = / ESC >), a CSI with a `>` parameter.
  assert.equal(plainTail('\x1b[32mok\x1b(B\x1b[m \x1b7\x1b[24;1Hstep 2\x1b8\x1b[?1h\x1b=\x1b[>4;1m$ \x1b[?1l\x1b>'), 'ok step 2$ ');
});

test('a terminal no pane attaches to is killed after the grace period', async () => {
  setTerminalGrace(200);
  const t = sleeper();
  assert.ok(runningTerminals().includes(t.id));
  await within(t.exited, 10_000);
  assert.ok(!runningTerminals().includes(t.id));
});

test('closing the pane kills the terminal after the grace period; reattaching in time keeps it', async () => {
  setTerminalGrace(400);
  const t = sleeper();
  const a = ws();
  attachTerminal(t.id, a);
  await wait(600); // attached: the grace period does not run
  assert.ok(runningTerminals().includes(t.id));
  a.close();
  await wait(150);
  const b = ws();
  attachTerminal(t.id, b); // reattached within the grace period (app reload)
  await wait(600);
  assert.ok(runningTerminals().includes(t.id), 'a reattached terminal keeps running');
  b.close();
  await within(t.exited, 10_000);
});

test('archiving or deleting a task kills its terminals, not those of other tasks', async () => {
  setTerminalGrace(60_000);
  const mk = () => store.createTask({ prompt: 'p', cwd: dir, model: 'm', createdBy: { kind: 'person', person: 'x' } } as Parameters<typeof store.createTask>[0]);
  const archived = mk();
  const deleted = mk();
  const other = mk();
  const a = sleeper(archived.id);
  const d = sleeper(deleted.id);
  const o = sleeper(other.id);
  store.updateTask(archived.id, { status: 'input' }); // any other change leaves it running
  await wait(200);
  assert.ok(runningTerminals(archived.id).includes(a.id));
  store.updateTask(archived.id, { status: 'archived', pending: null });
  store.deleteTask(deleted.id);
  await within(Promise.all([a.exited, d.exited]), 10_000);
  assert.deepEqual(runningTerminals(other.id), [o.id]);
  killTerminal(o.id);
  await within(o.exited, 10_000);
});

test('the requester can attach to an account sign-in terminal', async () => {
  const { openAccountTerminal } = await import('./routes/accounts.ts');
  const { canAttachTerminal } = await import('./authz.ts');
  const requester = { person: 'alice', actor: { kind: 'person' as const, person: 'alice' } };
  const id = openAccountTerminal(requester, { cwd: dir, command: 'exit 0' });
  assert.equal(canAttachTerminal(requester, id), true);
  assert.equal(canAttachTerminal({ person: 'bob', actor: { kind: 'person', person: 'bob' } }, id), false);
});

test('writeTerminal types into a running terminal (a sign-in code from the phone), not into one that ended', async () => {
  const { until } = await import('./testuntil.ts');
  setTerminalGrace(60_000);
  let id = '';
  const exited = new Promise<number>((resolve) => {
    // The second read keeps the shell open until the test has seen the answer: output a shell prints right
    // before it exits can miss the buffer on a busy machine (node-pty gives up on it 200 ms after the exit).
    const command = `${READ_BACK}${process.platform === 'win32' ? ' & set /p _=' : '; read -r _'}`;
    id = openTerminal({ cwd: dir, command, onExit: (code) => resolve(code) });
  });
  const output = () => terminalOutput(id)?.output ?? '';
  // "ready" on a line of its own: the buffer starts with the command, which has the word in it too.
  await until('terminal ready', () => /\nready\r?\n/.test(output()), 5_000, { detail: output });
  assert.equal(writeTerminal(id, '4/0AbCd\r'), true);
  await until('the code read back', () => /got:4\/0AbCd/.test(output()), 10_000, { detail: output });
  assert.equal(writeTerminal(id, '\r'), true);
  await within(exited, 10_000);
  assert.equal(writeTerminal(id, 'more\r'), false);
  assert.equal(writeTerminal('nope', 'x'), false);
});

test('clampResize: validates finite positive integers and clamps to safe PTY bounds', () => {
  assert.deepEqual(clampResize(120, 40), { cols: 120, rows: 40 });
  assert.deepEqual(clampResize(80.9, 24.7), { cols: 80, rows: 24 });
  assert.deepEqual(clampResize(10_000, 9_999), { cols: MAX_COLS, rows: MAX_ROWS });
  assert.equal(clampResize(0, 24), null);
  assert.equal(clampResize(-5, 24), null);
  assert.equal(clampResize(0.5, 24), null);
  assert.equal(clampResize(Number.NaN, 24), null);
  assert.equal(clampResize(Number.POSITIVE_INFINITY, 24), null);
  assert.equal(clampResize('80', 24), null);
  assert.equal(clampResize(80, null), null);
});

test('phone terminal input requires the task, person and session key; a secret echo never enters scrollback', async () => {
  const { phoneSession, phoneIO } = await import('./terminal.ts');
  setTerminalGrace(5000);
  let id = '';
  const ended = new Promise<string>(resolve => {
    id = openTerminal({ cwd: dir, taskId: 'phone', person: true, command: 'read -r value; echo "$value"', onExit: (_, output) => resolve(output) });
  });
  const { token } = phoneSession(id, true);
  assert.equal(phoneIO('other', 'phone', token), null);
  assert.equal(phoneIO(null, 'other', token), null);
  assert.equal(phoneIO(null, 'phone', id), null);
  assert.throws(() => phoneSession(id, false));
  assert.equal(terminalOutput(id), null);
  assert.equal(writeTerminal(id, 'other'), false);
  const other = ws();
  let closed = false;
  other.on('close', () => { closed = true });
  attachTerminal(id, other);
  assert.ok(closed);
  assert.deepEqual(phoneIO(null, 'phone', token, 'private-test-input\r'), {ok: true});
  assert.doesNotMatch(await within(ended, 6000), /private-test-input/);
  assert.equal(phoneIO(null, 'phone', token)?.exitCode, 0);
  assert.equal(phoneIO(null, 'phone', token, 'extra\r'), null);
});

test('the shell a terminal runs and what it runs a command with', () => {
  if (process.platform === 'win32') {
    // No /bin/zsh on Windows: cmd.exe (ComSpec), one command line rather than shell arguments — node-pty passes a
    // string through verbatim, an array it escapes itself, which would break cmd.exe's inner quotes.
    assert.equal(terminalShell(), process.env.ComSpec || 'cmd.exe');
    assert.deepEqual(shellArgs(undefined), []);
    assert.equal(shellArgs('claude'), '/d /s /c claude');
    // cmd.exe strips the first and last quote of what follows /c, so a command that starts quoted is wrapped once more.
    assert.equal(shellArgs('"C:\\node.exe" "C:\\kit\\bin\\taskdesk" github login'), '/d /s /c ""C:\\node.exe" "C:\\kit\\bin\\taskdesk" github login"');
  } else {
    // A login shell, interactive so a command can ask for input (a sign-in code) and the person's own profile runs.
    assert.equal(terminalShell(), process.env.SHELL || (isServer() ? '/bin/bash' : '/bin/zsh'));
    assert.deepEqual(shellArgs(undefined), ['-l']);
    assert.deepEqual(shellArgs('sleep 30'), ['-lic', 'sleep 30']);
  }
});

/** A pane as web/Terminal.tsx makes it: xterm.js shows the output, and what it answers goes back as input. */
function pane(id: string) {
  const term = new xterm.Terminal({ cols: 100, rows: 24 });
  const socket = ws();
  const answers: string[] = [];
  // xterm.js answers while it reads the output, so once the first message is written its answers are in.
  let written = () => {};
  const shown = new Promise<void>((resolve) => (written = resolve));
  socket.send = ((raw: string) => term.write(JSON.parse(raw).data, written)) as typeof socket.send;
  term.onData((data) => {
    answers.push(data);
    socket.emit('message', JSON.stringify({ type: 'input', data }));
  });
  attachTerminal(id, socket);
  return { answers, shown, close: () => (socket.close(), term.dispose()) };
}

test('a query sent while no pane was open is answered when one opens', { skip: process.platform === 'win32' }, async () => {
  const { until } = await import('./testuntil.ts');
  const id = openTerminal({ cwd: dir, command: `printf '\\033[6n'; read -rsd R a; echo "got:\${#a}"; ${SLEEP}` });
  await until('the query', () => (terminalOutput(id)?.output ?? '').includes('\x1b[6n'), 5_000);
  const first = pane(id);
  await until('the answer', () => /got:\d/.test(terminalOutput(id)?.output ?? ''), 5_000);
  first.close();
  const second = pane(id);
  await second.shown;
  assert.equal(first.answers.length, 1);
  assert.deepEqual(second.answers, []);
  second.close();
  killTerminal(id);
});
