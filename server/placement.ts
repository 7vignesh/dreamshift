// Server first, then the person's computer (server mode). When a task starts or an idle task gets a message, and the
// server is busy (CPU over 80 % of its cores for 5 minutes, less than 20 % of its memory free (at least 1 GB), or high
// memory pressure), the turn goes to the owner's paired computer ("my-mac", macplace.ts) when it is online and has
// room: its CPU under 80 % over the last minute, under 80 % of its memory in use, and fewer Dreamshift tasks there than
// the person's limit (`macTasks`, 3 by default, 1 to 999, or null for no task-count limit), so the person can still use it. Each person picks how (`useMac`, ⇧D): Off, When the server is busy, or Prefer my
// computer. Tasks that need the server stay: Bots, workflows, the WhatsApp chat, incognito, browser work (the server
// browser and its logins), another engine than Claude Code, an agent not installed on the computer (agentready.ts), a folder without an origin, and a session whose folder has
// work that is not pushed (it would stay behind). A task never moves in the middle of a step: only before a turn that
// a person's message starts. When neither has room the task waits ("Waiting for room", `Task.placeWait`) and starts
// as soon as one has, at the latest after 30 min (TASKDESK_PLACE_WAIT_MIN) on the server; "Start now" starts it at once.
//
// The rules are pure (`busyReason`, `macRoom`, `serverNeed`, `decide`), tested in placement.test.ts; the runner
// applies them (`placeTurn` in runner.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Task } from './store.ts';
import { availableMb } from './places.ts';
import { getPerson, isMultiplayer } from './people.ts';
import { runAs } from './runas.ts';
import { prepareMacFolder } from './macplace.ts';
import { touchedOf } from './closing.ts';

import { type UseMac, useMacOf } from './settings.ts';
export { type UseMac, useMacOf };

export const LIMITS = {
  /** Busy: CPU percent of all cores over the last 5 minutes. */
  cpuPct: 80,
  /** Busy: less of the server's memory free than this (percent of its total)... */
  serverMemPct: 20,
  /** ...or less than this (MB), whichever is more: a small server keeps room for one more session. */
  serverMemMb: 1024,
  /** Busy: memory pressure, the share of time all tasks waited for memory over the last minute (PSI "full avg60"). */
  psiFull: 10,
  /** Room on the computer: its CPU (percent of all cores, last minute) under this. */
  macCpuPct: 80,
  /** Room on the computer: less of its memory in use than this (percent). */
  macMemPct: 80,
  /** Room on the computer when it does not say its total memory: at least this much free (MB). */
  macMemMb: 8 * 1024,
  /** Room on the computer: fewer Dreamshift tasks working there than this, unless the person set their own (`macTasks`). */
  macTasks: 3,
};

/** How long a task waits for room before it starts on the server anyway (ms). */
export const placeWaitMs = (env: NodeJS.ProcessEnv = process.env) => (Number(env.TASKDESK_PLACE_WAIT_MIN) || 30) * 60_000;

export type ServerLoad = { cpus: number; cpuPct5: number | null; memAvailableMb: number; memTotalMb: number; psiFull60: number | null };

/** The free memory (MB) under which the server counts as busy: a share of its total, never under the floor. */
export const serverMemLimit = (memTotalMb: number, lim = LIMITS) => Math.max(lim.serverMemMb, (memTotalMb * lim.serverMemPct) / 100);

const gb = (mb: number) => (mb / 1024).toFixed(1);

export const MEMORY_WAIT = 'the server is under high memory pressure';

/** Linux PSI full measures time when every active task is stalled on memory. */
export function highMemoryPressure(load: ServerLoad): boolean {
  return load.psiFull60 !== null && load.psiFull60 >= LIMITS.psiFull;
}

/** Why the server counts as busy now, in words; null when it has room. */
export function busyReason(l: ServerLoad, lim = LIMITS): string | null {
  if (l.memAvailableMb < serverMemLimit(l.memTotalMb, lim)) return `the server has only ${gb(l.memAvailableMb)} GB of memory free`;
  if (l.psiFull60 !== null && l.psiFull60 >= lim.psiFull) return 'the server is short of memory (high memory pressure)';
  if (l.cpuPct5 !== null && l.cpuPct5 >= lim.cpuPct) return `the server's CPU was ${Math.round(l.cpuPct5)} % busy over the last 5 minutes`;
  return null;
}

export type MacState = { paired: boolean; online: boolean; canSpawn: boolean; memAvailableMb?: number; memTotalMb?: number; cpuPct?: number; load?: number; cpus?: number; tasks: number; maxTasks?: number | null };

/** The computer's CPU in percent: its own 1-minute average (a Mac), else the load average per core (Linux; Windows
 *  has no load average, so it says 0 and counts as unknown). */
export function macCpu(m: Pick<MacState, 'cpuPct' | 'load' | 'cpus'>): number | null {
  if (m.cpuPct !== undefined) return m.cpuPct;
  if (m.load && m.cpus) return Math.min(100, (100 * m.load) / m.cpus);
  return null;
}

/** Why the person's computer has no room now, in words; null when it has. */
export function macRoom(m: MacState, lim = LIMITS): string | null {
  if (!m.paired) return 'no computer that runs chats is paired';
  if (!m.online) return 'your computer is offline';
  if (!m.canSpawn) return 'your computer cannot run chats';
  if (m.memAvailableMb !== undefined && m.memTotalMb) {
    const used = 100 * (1 - m.memAvailableMb / m.memTotalMb);
    if (used >= lim.macMemPct) return `your computer uses ${Math.round(used)} % of its memory`;
  } else if (m.memAvailableMb !== undefined && m.memAvailableMb < lim.macMemMb) return `your computer has only ${gb(m.memAvailableMb)} GB of memory free`;
  const cpu = macCpu(m);
  if (cpu !== null && cpu >= lim.macCpuPct) return `your computer's CPU is ${Math.round(cpu)} % busy`;
  const max = m.maxTasks === undefined ? lim.macTasks : m.maxTasks;
  if (max !== null && m.tasks >= max) return `${m.tasks} of ${max} ${max === 1 ? 'chat' : 'chats'} already ${m.tasks === 1 ? 'works' : 'work'} on your computer`;
  return null;
}

export type Folder = { git: boolean; origin: boolean; changed: number; ahead: number; upstream: boolean };

/** A folder the task worked in (closing.ts `touchedOf`): how many files it edited there and its git state (null: the
 *  folder is gone, e.g. a removed worktree). */
export type Checkout = { dir: string; files: number; folder: Folder | null };
/** What the task did so far, beyond its own folder: the checkouts it touched (a session's only), whether it used the
 *  server browser, and whether its folder, when it is no repository itself, holds repositories (like ~/Source). */
export type Work = { checkouts: Checkout[]; browser: boolean; holdsRepos: boolean };
export const NO_WORK: Work = { checkouts: [], browser: false, holdsRepos: false };

// Browser work: the server browser has the person's sign-ins, logins from the password manager, the live view. The
// first prompt and the new message count, in English and German. `\b` does not know umlauts, so the word edges are
// letters and digits of any script (`u` flag). A session that already used the server browser stays (`Work.browser`).
const BROWSER = /(?<![\p{L}\p{N}_])(server browser|live ?view|browser|log ?into|logging in(?:to)?|logged in(?:to)?|log ?in|sign ?into|signing in(?:to)?|signed in(?:to)?|sign ?in|website|web ?site|webseite|dashboard|passkey|2fa|captcha|login_fill|login_otp|sms code|checkout|order|book a|anmelden|anmeldung|einloggen|bestellen|bestellung|buchen|buchung|kaufen|passwort)(?![\p{L}\p{N}_])/iu;
const pending = (f: Folder) => f.changed > 0 || f.ahead > 0 || !f.upstream;

/** Why this task must run on the server, in words; null when it may go to the computer. `notReady`: why its agent
 *  cannot run on the computer (not installed or signed in there, agentready.ts), null when it can or nobody knows. */
export function serverNeed(t: Pick<Task, 'workflow' | 'bot' | 'channel' | 'incognito' | 'systemFix' | 'sessionId' | 'prompt' | 'freshRun'>, folder: Folder, engineOk: boolean, text = '', work: Work = NO_WORK, notReady: string | null = null): string | null {
  if (t.incognito) return 'an incognito chat stays on the server';
  if (t.bot) return 'a Bot stays on the server';
  if (t.channel) return 'the chat stays on the server';
  if (t.workflow?.jobs?.length || t.freshRun) return 'a scheduled chat stays on the server';
  if (t.systemFix) return 'it works on the server itself';
  if (!engineOk) return 'its model runs only on the server';
  if (notReady) return notReady.replace(/\.$/, '');
  if (BROWSER.test(`${t.prompt}\n${text}`)) return 'it may need the server browser';
  if (t.sessionId && work.browser) return 'it works in the server browser';
  // A folder that is no repository but holds some (like ~/Source): the computer has the same folder (or gets an empty
  // one) and the agent clones or adds worktrees there. Else the computer could not get its files.
  if (folder.git ? !folder.origin : !work.holdsRepos) return 'its folder is not a git repository with an origin';
  if (t.sessionId) {
    if (folder.git && pending(folder)) return 'its folder has work that is not pushed';
    // Every checkout the session worked in must be pushed: a worktree it added, a repository below its folder.
    for (const c of work.checkouts) {
      if (!c.folder) continue;
      if (!c.folder.git) {
        if (c.files > 0) return `it changed files outside git (${c.dir})`;
      } else if (pending(c.folder)) return `its work in ${c.dir} is not pushed`;
    }
  }
  return null;
}

type WorkEvent = Parameters<typeof touchedOf>[1][number];
/** Tools that drive the server browser or its sign-ins. */
const browserTool = (name: string) => /^mcp__browser__/.test(name) || /(^|__)(login_fill|login_otp|sms_code)$/.test(name);

/** Whether the session drove the server browser since its last move (the same window as `touchedOf`). */
export function usedBrowser(events: WorkEvent[]): boolean {
  let from = 0;
  events.forEach((e, i) => {
    if (e.kind === 'activity' && e.act === 'place' && typeof e.text === 'string' && /^Moved to /.test(e.text)) from = i + 1;
  });
  return events.slice(from).some((e) => e.kind === 'tool' && !!e.name && browserTool(e.name));
}

/** The work of a task for `serverNeed`, read as its owner: only what the decision needs (a new task in a git folder
 *  reads nothing). */
export async function workOf(person: string | null, task: Pick<Task, 'cwd' | 'sessionId'>, folder: Folder, events: WorkEvent[]): Promise<Work> {
  // On a shared server the service may not read a person's home (only git runs as them): there a folder counts as
  // holding no repositories and every touched folder as present, so such tasks stay as before.
  const shared = !!person && isMultiplayer();
  const holdsRepos = !folder.git && !shared && holdsRepositories(task.cwd);
  if (!task.sessionId) return { checkouts: [], browser: false, holdsRepos };
  const checkouts: Checkout[] = [];
  for (const [dir, files] of touchedOf(task.cwd, events).dirs) {
    if (dir === task.cwd && folder.git) continue; // the folder itself: `folder` above
    const there = shared || fs.existsSync(dir);
    checkouts.push({ dir, files: files.length, folder: there ? await folderState(person, dir) : null });
  }
  return { checkouts, browser: usedBrowser(events), holdsRepos };
}

/** A folder with a git repository one level below (like ~/Source). */
export function holdsRepositories(dir: string): boolean {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some((d) => d.isDirectory() && !d.name.startsWith('.') && fs.existsSync(path.join(dir, d.name, '.git')));
  } catch {
    return false;
  }
}

export type Decision = { where: 'server' | 'mac' | 'wait'; reason: string };

/** Where this turn runs. `busy`, `noRoom`, `need`: the reasons above (null = fine). `waited`: ms in the queue so far. */
export function decide(mode: UseMac, busy: string | null, noRoom: string | null, need: string | null, waited = 0, cap = placeWaitMs()): Decision {
  if (mode === 'off') return { where: 'server', reason: 'off' };
  if (need) return { where: 'server', reason: need };
  if (mode === 'prefer' && !noRoom) return { where: 'mac', reason: 'you prefer your computer and it has room' };
  if (!busy) return { where: 'server', reason: 'the server has room' };
  if (!noRoom) return { where: 'mac', reason: busy };
  if (waited >= cap) return { where: 'server', reason: `waited ${Math.round(waited / 60_000)} min for room` };
  return { where: 'wait', reason: `${busy}, and ${noRoom}` };
}

// ---- The server's load, sampled every 15 s: CPU over 5 minutes ----

type Stat = { at: number; idle: number; total: number };
const samples: Stat[] = [];

/** "cpu ..." of /proc/stat: idle (idle + iowait) and total jiffies. */
export function readStat(text: string): { idle: number; total: number } | null {
  const line = text.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  return { idle: (n[3] ?? 0) + (n[4] ?? 0), total: n.reduce((a, b) => a + b, 0) };
}

/** CPU busy percent between the oldest sample within `span` and the newest. Null with less than 4 minutes of samples. */
export function cpuOver(list: Stat[], span = 5 * 60_000, min = 4 * 60_000): number | null {
  const last = list.at(-1);
  if (!last) return null;
  const first = list.find((s) => last.at - s.at <= span);
  if (!first || last.at - first.at < min) return null;
  const total = last.total - first.total;
  return total > 0 ? Math.max(0, Math.min(100, 100 * (1 - (last.idle - first.idle) / total))) : null;
}

/** PSI "full avg60" of /proc/pressure/memory. */
export function readPsi(text: string): number | null {
  const v = /^full .*?avg60=([\d.]+)/m.exec(text)?.[1];
  return v === undefined ? null : Number(v);
}

function sample() {
  try {
    const s = readStat(fs.readFileSync('/proc/stat', 'utf8'));
    if (!s) return;
    samples.push({ at: Date.now(), ...s });
    while (samples.length > 40) samples.shift();
  } catch {
    // not Linux
  }
}

let sampler: NodeJS.Timeout | null = null;
export function startLoadSampler() {
  if (sampler || process.platform !== 'linux') return;
  sample();
  sampler = setInterval(sample, 15_000);
  sampler.unref();
}

export function serverLoad(): ServerLoad {
  let psi: number | null = null;
  try {
    psi = readPsi(fs.readFileSync('/proc/pressure/memory', 'utf8'));
  } catch {
    // no PSI
  }
  return { cpus: os.availableParallelism(), cpuPct5: cpuOver(samples), memAvailableMb: availableMb(), memTotalMb: Math.round(os.totalmem() / 2 ** 20), psiFull60: psi };
}

// ---- The folder on the server ----

/** `git` in the folder, as its owner on a shared server (the service may not read their repository). */
function gitAs(person: string | null, cwd: string, args: string[]): Promise<string | null> {
  const p = person ? getPerson(person) : undefined;
  return new Promise((resolve) => {
    if (!p || !isMultiplayer()) return execFile('git', ['-C', cwd, ...args], { timeout: 5000 }, (e, out) => resolve(e ? null : String(out)));
    let child: ReturnType<typeof runAs>;
    try {
      child = runAs(p, 'git', args, { cwd });
    } catch {
      return resolve(null);
    }
    let text = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (text += d));
    child.stderr?.resume();
    const timer = setTimeout(() => child.kill(), 5000);
    child.once('error', () => (clearTimeout(timer), resolve(null)));
    child.once('close', (code) => (clearTimeout(timer), resolve(code === 0 ? text : null)));
  });
}

/** `git status --porcelain=v2 --branch` + the origin, in the Folder shape. */
export function parseFolder(status: string | null, origin: string | null): Folder {
  if (status === null) return { git: false, origin: false, changed: 0, ahead: 0, upstream: false };
  let changed = 0;
  let ahead = 0;
  let upstream = false;
  for (const line of status.split('\n')) {
    if (line.startsWith('# branch.upstream ')) upstream = true;
    else if (line.startsWith('# branch.ab ')) ahead = Number(/\+(\d+)/.exec(line)?.[1] ?? 0) || 0;
    else if (line && !line.startsWith('#')) changed++;
  }
  return { git: true, origin: !!origin?.trim(), changed, ahead, upstream };
}

export async function folderState(person: string | null, cwd: string): Promise<Folder> {
  const [status, origin] = await Promise.all([gitAs(person, cwd, ['status', '--porcelain=v2', '--branch']), gitAs(person, cwd, ['remote', 'get-url', 'origin'])]);
  return parseFolder(status, origin);
}

/** What the runner reads (tests put their own in). */
export const placementDeps = {
  load: () => serverLoad(),
  folder: (person: string | null, cwd: string) => folderState(person, cwd),
  /** What the task did beyond its folder (workOf). */
  work: (person: string | null, task: Pick<Task, 'cwd' | 'sessionId'>, folder: Folder, events: WorkEvent[]) => workOf(person, task, folder, events),
  /** The task's folder on the computer (cloned there when missing): a turn goes there only once this worked. */
  macFolder: (person: string | null, taskId: string, cwd: string, log: (text: string) => void) => prepareMacFolder(person, taskId, cwd, log),
};

/** The line in the chat while a task waits. */
export const waitText = (reason: string, cap = placeWaitMs()) =>
  reason === MEMORY_WAIT
    ? `Waiting for room: ${reason}. This chat starts automatically when memory pressure drops. You can also choose Start now in the chat.`
    : `Waiting for room: ${reason}. This chat starts by itself as soon as the server or your computer has room (on the server after ${Math.round(cap / 60_000)} min at the latest), or start it now on the server (Start now in the chat).`;
