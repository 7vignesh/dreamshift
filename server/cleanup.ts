// Mac mode: what a task starts ends with the task.
//
// On a server every task runs in a systemd unit of its own (runas.ts): when its session ends, systemd ends every
// process of the unit. A Mac has no such scope: Claude Code makes itself a session leader (setsid), and a dev server,
// a database or `nohup` started by an agent leaves the process group too, so neither launchd nor a process-group kill
// reaches them. Agents also boot iOS simulators, which belong to CoreSimulator and not to any process of the task.
// All of these used to outlive their task by days.
//
// The rule here is the server's, kept by one sweep every 30 s:
//
// - Every process of a task carries TASKDESK_TASK=<id> in its environment: the session gets it (runner.ts, and
//   through the Mac channel macplace.ts / macagent.ts) and every child inherits it, also across setsid and daemons.
// - A task is live while its Claude Code session runs here: a session process (`claude … stream-json`,
//   TASKDESK_SESSION=1) with that tag whose parent is a running service (PPID ≠ 1). The other engines (Codex,
//   Antigravity, ACP agents, Dreamshift's own loop) have no such process, so a task is also live while a turn of it
//   runs in the service (Task.busy).
// - A session process whose service is gone (PPID 1: the service restarted or crashed) is ended at once: recover()
//   starts a new one for the task, and two must never work on one session file.
// - The other processes of a task end GRACE_MS after the task stopped being live (the next turn usually follows
//   within seconds: a dev server survives turn to turn, not a task that is done or waits for the person).
// - A simulator that boots while Claude Code sessions run belongs to their tasks; it is shut down once none of those
//   has been live for GRACE_MS, never while Simulator.app is in front. One that boots while no session runs, or was
//   booted before the first sweep ever, is the person's and is never touched.
//
// Only processes of this user, read with `ps -E`. A process can opt out with `env -u TASKDESK_TASK …`.
// State (when each task was last live, who owns which simulator boot) is kept in <data>/cleanup.json, so a restart
// of the service changes nothing. TASKDESK_CLEANUP=off turns it off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DATA_DIR, listTasks } from './store.ts';

export const GRACE_MS = 10 * 60_000;
const TICK_MS = 30_000;
const KILL_WAIT_MS = 5_000;
const FILE = path.join(DATA_DIR, 'cleanup.json');

export type Proc = { pid: number; ppid: number; uid: number; task: string | null; session: boolean };
/** One boot of one simulator: its UDID and the PID of its launchd_sim (a new boot has a new PID). */
export type Boot = { udid: string; pid: number };
export type CleanupState = {
  /** Task id → when it was last live (or first seen with leftovers). */
  live: Record<string, number>;
  /** Boot key → the tasks that were live when it booted; [] = the person's. */
  sims: Record<string, string[]>;
};

export const bootKey = (b: Boot) => `${b.udid}:${b.pid}`;

const SESSION_CMD = /(^|\/)claude\s(.*\s)?--output-format stream-json/;

/**
 * `ps -axwwE -o pid=,ppid=,uid=,command=`: the environment follows the command, space separated. Returns the
 * processes, and the booted simulators (each launchd_sim names its device folder).
 */
export function parsePs(ps: string): { procs: Proc[]; boots: Boot[] } {
  const procs: Proc[] = [];
  const boots: Boot[] = [];
  for (const line of ps.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const [pid, ppid, uid, cmd] = [Number(m[1]), Number(m[2]), Number(m[3]), m[4]];
    if (/\blaunchd_sim\b/.test(cmd)) {
      const d = cmd.match(/CoreSimulator\/Devices\/([0-9A-F-]{36})\//i);
      if (d) boots.push({ udid: d[1].toUpperCase(), pid });
    }
    const task = cmd.match(/(?:^|\s)TASKDESK_TASK=(\S+)/)?.[1] ?? null;
    const session = SESSION_CMD.test(cmd) && /(?:^|\s)TASKDESK_SESSION=1(?:\s|$)/.test(cmd);
    if (task || session) procs.push({ pid, ppid, uid, task, session });
  }
  return { procs, boots };
}

export type Plan = { state: CleanupState; kill: { pid: number; why: string }[]; shutdown: { boot: Boot; tasks: string[] }[] };

/**
 * One sweep, pure. `first`: no saved state yet (simulators booted now are the person's). `uid`: this user.
 * `working`: the tasks whose turn runs in the service now, whatever their engine.
 */
export function plan(prev: CleanupState, procs: Proc[], boots: Boot[], o: { now: number; uid: number; simulatorFront: boolean; first: boolean; working?: string[] }): Plan {
  const mine = procs.filter((p) => p.uid === o.uid);
  const sessions = mine.filter((p) => p.session && p.task && p.ppid !== 1).map((p) => p.task!);
  const liveNow = new Set([...sessions, ...(o.working ?? [])]);
  const live: Record<string, number> = {};
  const lastLive = (t: string) => (liveNow.has(t) ? o.now : (prev.live[t] ?? o.now));
  const kill: Plan['kill'] = [];
  for (const p of mine) {
    if (p.session && p.ppid === 1) {
      kill.push({ pid: p.pid, why: `a session of ${p.task ?? 'a task'} left from an earlier run of the service` });
      continue;
    }
    if (!p.task) continue;
    live[p.task] = lastLive(p.task);
    if (!liveNow.has(p.task) && o.now - live[p.task] >= GRACE_MS) kill.push({ pid: p.pid, why: `left by ${p.task}` });
  }
  const sims: Record<string, string[]> = {};
  const shutdown: Plan['shutdown'] = [];
  for (const b of boots) {
    const k = bootKey(b);
    const owners = prev.sims[k] ?? (o.first ? [] : [...new Set(sessions)]);
    sims[k] = owners;
    for (const t of owners) live[t] = lastLive(t);
    if (owners.length && !o.simulatorFront && owners.every((t) => !liveNow.has(t) && o.now - live[t] >= GRACE_MS)) shutdown.push({ boot: b, tasks: owners });
  }
  for (const t of liveNow) live[t] = o.now;
  return { state: { live, sims }, kill, shutdown };
}

const run = (cmd: string, args: string[]) =>
  new Promise<string | null>((resolve) =>
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 256 * 2 ** 20 }, (err, out) => resolve(err ? null : String(out))),
  );

async function simulatorFront(): Promise<boolean> {
  const front = (await run('/usr/bin/lsappinfo', ['front']))?.trim();
  if (!front) return false;
  return /com\.apple\.iphonesimulator/.test((await run('/usr/bin/lsappinfo', ['info', '-only', 'bundleid', front])) ?? '');
}

function load(): CleanupState | null {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { live: s.live ?? {}, sims: s.sims ?? {} };
  } catch {
    return null;
  }
}

function save(s: CleanupState) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(s));
  } catch (e) {
    console.warn('cleanup:', (e as Error).message);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {
    // gone, or not ours
  }
};

let state: CleanupState | null = null;
let busy = false;

/** One sweep. `wait`: also wait for the ended processes (startup, before recover() resumes the tasks). */
export async function sweep(wait = false): Promise<number> {
  if (busy) return 0;
  busy = true;
  try {
    const ps = await run('/bin/ps', ['-axwwE', '-o', 'pid=,ppid=,uid=,command=']);
    if (ps === null) return 0;
    const { procs, boots } = parsePs(ps);
    const first = state === null && (state = load()) === null;
    const p = plan(state ?? { live: {}, sims: {} }, procs, boots, {
      now: Date.now(),
      uid: os.userInfo().uid,
      simulatorFront: boots.length ? await simulatorFront() : false,
      first,
      working: listTasks().filter((t) => t.busy).map((t) => t.id),
    });
    for (const k of p.kill) {
      console.log(`cleanup: ending ${k.pid}, ${k.why}`);
      signal(k.pid, 'SIGTERM');
    }
    if (p.kill.length) {
      const pids = p.kill.map((k) => k.pid);
      const later = () => pids.forEach((pid) => alive(pid) && signal(pid, 'SIGKILL'));
      if (wait) {
        for (let i = 0; i < KILL_WAIT_MS / 100 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
        later();
      } else setTimeout(later, KILL_WAIT_MS).unref();
    }
    for (const s of p.shutdown) {
      console.log(`cleanup: shutting down simulator ${s.boot.udid}, booted by ${s.tasks.join(', ')}`);
      if ((await run('/usr/bin/xcrun', ['simctl', 'shutdown', s.boot.udid])) !== null) delete p.state.sims[bootKey(s.boot)];
    }
    state = p.state;
    save(state);
    return p.kill.length + p.shutdown.length;
  } finally {
    busy = false;
  }
}

export const cleanupOn = () => process.platform === 'darwin' && process.env.TASKDESK_CLEANUP !== 'off';

/** Startup: sessions left from the last run end before recover() resumes their tasks; then a sweep every 30 s. */
export async function startCleanup(): Promise<void> {
  if (!cleanupOn()) return;
  await sweep(true).catch((e) => console.warn('cleanup:', (e as Error).message));
  setInterval(() => void sweep().catch((e) => console.warn('cleanup:', (e as Error).message)), TICK_MS).unref();
}
