// Real terminals (node-pty) for the embedded terminal pane.
//
// Multiplayer: a terminal runs as its person's Linux user (the task's owner, else the person in scope) through the
// run-as wrapper in pty mode, one systemd unit per terminal. It gets no Claude token: the wrapper takes secrets only
// on a pipe, never on a terminal (they would echo into the output), so `claude` there uses the person's own login.
import { randomUUID } from 'node:crypto';
import pty from 'node-pty';
import type { WebSocket } from 'ws';
import { cleanEnv } from './env.ts';
import { isServer } from './mode.ts';
import { claudeLoginEnv } from './accounts.ts';
import { getPerson, isMultiplayer, type Person } from './people.ts';
import { runAsCommand, stopRunAs, tmpKeyForTask } from './runas.ts';
import { currentPerson } from './settings.ts';
import { getTask, onChange, type Task } from './store.ts';

type Term = {
  id: string;
  taskId: string | null;
  /** Multiplayer: the person it runs as and its systemd unit. */
  person: string | null;
  unit: string | null;
  /** Opened by the person's own click (not an agent's call): its processes call the API as the person (localcaller.ts). */
  byPerson: boolean;
  proc: pty.IPty;
  buffer: string;
  /** How much of `buffer` a pane has already received, and answered the queries in it. */
  seen: number;
  // Only for a terminal newly opened by the phone, never a web or provider sign-in terminal.
  phone?: { token: string; secret: boolean; hide: boolean };
  exitCode: number | null;
  sockets: Set<WebSocket>;
  /** Runs out while no client is attached: then the terminal is killed. */
  idle: NodeJS.Timeout | null;
  onExit?: (code: number, output: string) => void;
};

const terms = new Map<string, Term>();
const MAX_BUFFER = 200_000;

/** How long a running terminal lives with no client attached (pane closed, app reloaded, never opened). The pane
 *  can reattach within it; after it the shell (multiplayer: its unit) is killed, so nothing runs on forever. */
let graceMs = Number(process.env.TASKDESK_TERMINAL_GRACE_MS) || 10 * 60_000;
export const setTerminalGrace = (ms: number) => void (graceMs = ms);

function armIdle(term: Term) {
  if (term.idle) clearTimeout(term.idle);
  term.idle = null;
  if (term.exitCode !== null || term.sockets.size > 0) return;
  term.idle = setTimeout(() => killTerminal(term.id), graceMs);
  term.idle.unref();
}

// Server mode: the active Claude account's token, so `claude` works in the terminal (open in Claude Code, /mcp sign-ins).
// On the Mac the CLI reads the Keychain.
export const shellEnv = () => cleanEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor', ...(isServer() ? claudeLoginEnv() : {}) });

/** The shell a terminal runs: Windows has no /bin/zsh (cmd.exe, ComSpec), a systemd service has no SHELL (bash on a
 *  server), else the person's own login shell. */
export const terminalShell = (): string =>
  process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || (isServer() ? '/bin/bash' : '/bin/zsh');

/** What that shell runs `command` with: `-lic` for a POSIX login shell; cmd.exe takes one command line instead
 *  (`/d /s /c`), and strips the first and last quote of what follows it, so a command that starts quoted is wrapped
 *  once more (a kit command line does: kitcmd.ts `kitCommandLine`). A string goes to node-pty verbatim as the command
 *  line; an array it builds itself, which escapes the inner quotes cmd.exe needs (server/terminal.test.ts). */
export function shellArgs(command: string | undefined): string[] | string {
  if (process.platform !== 'win32') return command ? ['-lic', command] : ['-l'];
  if (!command) return [];
  return `/d /s /c ${command.startsWith('"') ? `"${command}"` : command}`;
}

/** node-pty on Windows stops a ConPTY's worker thread only when the pty is killed, never when its process ended by
 *  itself: every sign-in, card command or shell that ran to the end would leave a thread behind, and a process (the
 *  service, `node --test`) that never exits. Dispose what the pty's agent still holds — its own field, guarded, and
 *  only where there is one. */
function releasePty(proc: pty.IPty): void {
  if (process.platform !== 'win32') return;
  try {
    (proc as unknown as { _agent?: { _conoutSocketWorker?: { dispose?: () => void } } })._agent?._conoutSocketWorker?.dispose?.();
  } catch {
    // another node-pty layout: nothing of ours to release
  }
}

/** Start a shell, or run one command in an interactive shell (the terminal closes when it exits). `person`: the
 *  person opened it (their click, not an agent's call); only then do its processes call the API as the person. */
export function openTerminal(opts: {
  cwd: string;
  taskId?: string;
  command?: string;
  person?: boolean;
  /** Shared server: another sign-in of Codex or Antigravity for this terminal (the wrapper's --account). */
  account?: string;
  onExit?: (code: number, output: string) => void;
}): string {
  const id = randomUUID().slice(0, 8);
  let proc: pty.IPty;
  let person: Person | null = null;
  let unit: string | null = null;
  if (isMultiplayer()) {
    person = terminalPerson(opts.taskId);
    unit = `td-term-${id}`;
    // The wrapper runs `bash -l` with these arguments; it sets HOME, PATH and the rest itself.
    const cmd = runAsCommand(person, 'pty', opts.command ? ['-i', '-c', opts.command] : [], { cwd: opts.cwd, env: { TERM: 'xterm-256color', COLUMNS: '100', LINES: '24' }, unit, ...(opts.taskId ? { tmp: tmpKeyForTask(opts.taskId) } : {}), ...(opts.account ? { account: opts.account } : {}) });
    proc = pty.spawn(cmd.file, cmd.args, { name: 'xterm-256color', cols: 100, rows: 24, cwd: '/', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: process.env.LANG || 'C.UTF-8', TERM: 'xterm-256color' } });
  } else {
    proc = pty.spawn(terminalShell(), shellArgs(opts.command), { name: 'xterm-256color', cols: 100, rows: 24, cwd: opts.cwd, env: shellEnv() });
  }
  const term: Term = { id, taskId: opts.taskId ?? null, person: person?.id ?? null, unit, byPerson: opts.person === true, proc, buffer: '', seen: 0, exitCode: null, sockets: new Set(), idle: null, onExit: opts.onExit };
  if (opts.command) term.buffer = `\x1b[2m$ ${opts.command}\x1b[0m\r\n`;
  proc.onData((d) => {
    // After typing a secret, even an echoing program must not put it in scrollback or the command result.
    if (term.phone?.hide) return;
    const all = term.buffer + d;
    term.buffer = all.slice(-MAX_BUFFER).replace(/^[\uDC00-\uDFFF]/, '');
    term.seen = term.sockets.size > 0 ? term.buffer.length : Math.max(0, term.seen - (all.length - term.buffer.length));
    for (const s of term.sockets) s.send(JSON.stringify({ type: 'data', data: d }));
  });
  proc.onExit(({ exitCode }) => {
    releasePty(proc);
    term.exitCode = exitCode;
    armIdle(term);
    const note = `\r\n\x1b[2m[exited with code ${exitCode}]\x1b[0m\r\n`;
    term.buffer += note;
    for (const s of term.sockets) s.send(JSON.stringify({ type: 'exit', code: exitCode, data: note }));
    term.onExit?.(exitCode, term.buffer);
    setTimeout(() => terms.delete(term.id), 30 * 60_000).unref();
  });
  terms.set(term.id, term);
  armIdle(term); // also a terminal no pane ever attaches to
  return term.id;
}

export const MAX_COLS = 500;
export const MAX_ROWS = 200;

/** Validate and clamp terminal resize dimensions to finite positive integers within safe PTY bounds. */
export function clampResize(cols: unknown, rows: unknown): { cols: number; rows: number } | null {
  if (typeof cols !== 'number' || typeof rows !== 'number') return null;
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null;
  const c = Math.floor(cols);
  const r = Math.floor(rows);
  if (c < 1 || r < 1) return null;
  return { cols: Math.min(c, MAX_COLS), rows: Math.min(r, MAX_ROWS) };
}

/** Output without the queries xterm.js answers (cursor position, device attributes, modes, colours). Shown again, it
 *  would answer them again, and the shell would read the answer as typed text. */
export function withoutQueries(output: string): string {
  return output
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip CSI queries (ESC [ 6 n, ESC [ c, ESC [ > q, ESC [ ? 2026 $ p)
    .replace(/\x1b\[(?:\??[56]n|[>=]?0?c|>0?q|\??[0-9]+\$p)/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip OSC colour queries (ESC ] 11 ; ? BEL) and settings queries (ESC P $ q … ESC \)
    .replace(/\x1b\](?:4;[0-9]+|1[0-2]);\?(?:\x07|\x1b\\)|\x1bP\$q[^\x07\x1b]*\x1b\\/g, '');
}

export function attachTerminal(id: string, ws: WebSocket) {
  const term = terms.get(id);
  if (!term || term.phone) {
    ws.send(JSON.stringify({ type: 'data', data: '\x1b[2m[terminal not found]\x1b[0m\r\n' }));
    ws.close();
    return;
  }
  term.sockets.add(ws);
  armIdle(term);
  // A query no pane has seen stays: the program that sent it still waits for the answer.
  ws.send(JSON.stringify({ type: 'data', data: withoutQueries(term.buffer.slice(0, term.seen)) + term.buffer.slice(term.seen) }));
  term.seen = term.buffer.length;
  if (term.exitCode !== null) ws.send(JSON.stringify({ type: 'exit', code: term.exitCode, data: '' }));
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (term.exitCode !== null) return;
      if (msg.type === 'stop') killTerminal(id);
      else if (msg.type === 'input') term.proc.write(msg.data);
      else if (msg.type === 'resize') {
        const size = clampResize(msg.cols, msg.rows);
        if (size) term.proc.resize(size.cols, size.rows);
      }
    } catch {
      // ignore bad frames
    }
  });
  ws.on('close', () => {
    term.sockets.delete(ws);
    armIdle(term);
  });
}

/** Open a phone session. The token stays in request bodies, never a URL, chat event, or log. */
export function phoneSession(id: string, secret: boolean) {
  const term = terms.get(id);
  if (!term?.byPerson || !term.taskId || term.phone || term.sockets.size) throw new Error('Invalid terminal');
  term.phone = { token: randomUUID(), secret, hide: false };
  return { token: term.phone.token, secret };
}

/** The route checks the current task permissions too. After a handover even a valid key cannot reach the old owner. */
export function phoneIO(person: string | null, taskId: string, token: unknown, input?: string | null) {
  if (typeof token !== 'string' || !token) return null;
  const term = [...terms.values()].find(t => t.taskId === taskId && t.person === person && t.phone?.token === token);
  if (!term?.phone) return null;
  armIdle(term);
  if (input === undefined) return { output: plainTail(term.buffer, 32000), exitCode: term.exitCode };
  if (input === null) killTerminal(term.id);
  else {
    if (term.exitCode !== null) return null;
    if (term.phone.secret) term.phone.hide = true;
    term.proc.write(input);
  }
  return { ok: true };
}

/** A terminal's output so far and whether it ended, for a reader without a WebSocket (the phone app's GitHub sign-in,
 *  routes/setup.ts; the caller checks `canAttachTerminal` first). null: no such terminal. */
export function terminalOutput(id: string): { output: string; exitCode: number | null } | null {
  const term = terms.get(id);
  if (!term || term.phone) return null;
  return { output: term.buffer, exitCode: term.exitCode };
}

/** Types into a running terminal, for a reader without a WebSocket (the phone apps' provider sign-in sends the code
 *  Google shows, routes/accounts.ts; the caller checks who may). false: no such terminal, or it ended. */
export function writeTerminal(id: string, data: string): boolean {
  const term = terms.get(id);
  if (!term || term.phone || term.exitCode !== null) return false;
  term.proc.write(data);
  return true;
}

export function killTerminal(id: string) {
  const term = terms.get(id);
  if (!term || term.exitCode !== null) return;
  if (term.idle) clearTimeout(term.idle);
  term.idle = null;
  // Another user's processes: only the wrapper can end them (the whole unit).
  if (term.unit) stopRunAs(term.unit).catch((e) => console.error(String(e)));
  term.proc.kill();
  // A program that ignores SIGHUP still goes.
  setTimeout(() => {
    if (term.exitCode === null) term.proc.kill('SIGKILL');
  }, 5000).unref();
}

/** Kill every running terminal of a task. */
export function killTaskTerminals(taskId: string) {
  for (const term of terms.values()) if (term.taskId === taskId) killTerminal(term.id);
}

/** Kill every running terminal that runs as this person (they were removed from the server). */
export function killPersonTerminals(person: string) {
  for (const term of terms.values()) if (term.person === person) killTerminal(term.id);
}

/** Running terminals (for tests and checks). */
export const runningTerminals = (taskId?: string) => [...terms.values()].filter((t) => t.exitCode === null && (taskId === undefined || t.taskId === taskId)).map((t) => t.id);

// An archived or deleted task takes its terminals with it, whichever path archived it (button, agent, merge, phone).
onChange((msg) => {
  const m = msg as { type?: string; id?: string; task?: Task };
  if (m.type === 'task-deleted' && m.id) killTaskTerminals(m.id);
  else if (m.type === 'task' && m.task?.status === 'archived') killTaskTerminals(m.task.id);
});

/** A terminal's output so far (with colour codes), for a flow that reads a code from it (movedsignin.ts); null when gone. */
export const terminalBuffer = (id: string): string | null => terms.get(id)?.phone ? null : terms.get(id)?.buffer ?? null;

/** Multiplayer: who a terminal runs as. The task's owner (also when a teammate opens it), else the person in scope. */
function terminalPerson(taskId?: string): Person {
  const id = (taskId ? getTask(taskId)?.owner : undefined) ?? currentPerson();
  const person = id ? getPerson(id) : undefined;
  if (!person) throw new Error('This terminal has no person to run as.');
  return person;
}

/** Shell pids of the running terminals the person opened (localcaller.ts: the API's callers below them are the person). */
export const personTerminalPids = (): Set<number> => new Set([...terms.values()].filter((t) => t.byPerson && t.exitCode === null).map((t) => t.proc.pid));

/** Did the person open this terminal? An agent may not attach to (type into) one of these. */
export const isPersonTerminal = (id: string): boolean => terms.get(id)?.byPerson === true;

/** The person a terminal runs as (multiplayer), null in single-user mode or for an unknown id. */
export const terminalOwner = (id: string): string | null => terms.get(id)?.person ?? null;

/** Last lines of a terminal's output as the terminal shows them, without colour codes, for the agent. */
export function plainTail(output: string, maxChars = 2000): string {
  const plain = output
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escapes (parameters 0-9 : ; < = > ?)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip OSC sequences, each up to its own end (BEL or ESC \)
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip two-character codes (`tput sgr0`'s ESC ( B, keypad ESC = / ESC >, cursor save and restore ESC 7 / ESC 8)
    .replace(/\x1b[()][A-Za-z0-9]|\x1b[=>78]/g, '')
    // A line a program draws again after a carriage return (the progress of git clone, curl, pip) shows only its last
    // state; the \r of a line end (\r\n), or at the end of a line still being drawn, keeps the line.
    .split('\n')
    .map((line) => {
      const l = line.replace(/\r+$/, '');
      return l.slice(l.lastIndexOf('\r') + 1);
    })
    .join('\n');
  return plain.length > maxChars ? plain.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/, '') : plain;
}
