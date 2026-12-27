// Dev servers (docs/devservers.md): Dreamshift itself starts, stops and restarts the dev servers a project names in
// `.taskdesk/launch.json` (falling back to `.claude/launch.json` when present), so the preview pane's Start server
// and Restart work in one click, without an agent turn, and the server does not end with the agent's work.
// On a shared server each one runs as the task's owner in a unit of its own (the wrapper's mode dev, td-dev-*), which
// outlives a restart of the service; on a computer or a single-person server it is a detached process group with a log
// file. They stop when their task is archived or deleted. Tasks on another place (SSH, the person's computer through
// the channel) are not supported yet: the call says so and the agent starts the server itself as before.
// On a server with the Dreamshift network (docs/mesh.md) a dev server shows through a network-only share link
// (meshshare.ts, `taskdesk://netshare/<id>`), which every app opens.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DATA_DIR, getTask, listTasks, onChange, type Task } from './store.ts';
import { getPerson, isMultiplayer } from './people.ts';
import { isServer } from './mode.ts';
import { cleanEnv } from './env.ts';
import { devLogs, runAs, stopRunAs, tmpKeyForTask, unitActive, wrapperHasDev } from './runas.ts';
import { getPlace, isMacPlace, isRemote } from './places.ts';
import { previewCommand, previewStopCommand } from './prompts.ts';
import { meshConfig } from './mesh.ts';
import { createShare, deleteShare, devShareId, listShares, pauseShare, shareDeepLink } from './meshshare.ts';

export type DevConfig = {
  name: string;
  runtimeExecutable: string;
  runtimeArgs: string[];
  port?: number;
  cwd?: string;
  env: Record<string, string>;
  autoPort: boolean;
  url?: string;
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_CONFIGS = 20;
const MAX_TASK_SERVERS = 10;
const MAX_LAUNCH_BYTES = 1 << 20;
const LOG_TAIL_BYTES = 256 * 1024;
const isPort = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1024 && n <= 65535;
const validHttpUrl = (u: string): boolean => {
  if (/[\s\0]/.test(u)) return false;
  try {
    const parsed = new URL(u);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

/** `.claude/launch.json` → its dev servers; a bad entry is skipped with a line in `errors`. */
export function parseLaunch(text: string): { configs: DevConfig[]; errors: string[] } {
  let raw: unknown;
  try {
    // A byte order mark (Windows editors save one) is not part of the JSON: JSON.parse refuses it.
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    return { configs: [], errors: [`launch.json is not valid JSON: ${(e as Error).message}`] };
  }
  const list = (raw as { configurations?: unknown })?.configurations;
  if (!Array.isArray(list)) return { configs: [], errors: ['launch.json has no "configurations" list'] };
  const configs: DevConfig[] = [];
  const errors: string[] = [];
  const names = new Set<string>();
  if (list.length > MAX_CONFIGS) errors.push(`launch.json has more than ${MAX_CONFIGS} entries; only the first ${MAX_CONFIGS} are used`);
  list.slice(0, MAX_CONFIGS).forEach((c: Record<string, unknown>, i) => {
    const where = typeof c?.name === 'string' && c.name ? `"${c.name}"` : `#${i + 1}`;
    if (!c || typeof c !== 'object') return errors.push(`${where}: not an object`);
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (!name || name.length > 60) return errors.push(`${where}: needs a "name" (1-60 characters)`);
    if (names.has(name)) return errors.push(`${where}: the name is used twice`);
    if (typeof c.runtimeExecutable !== 'string' || !c.runtimeExecutable.trim() || c.runtimeExecutable.includes('\0')) return errors.push(`${where}: needs a "runtimeExecutable"`);
    if (c.runtimeArgs !== undefined && !(Array.isArray(c.runtimeArgs) && c.runtimeArgs.every((a) => typeof a === 'string' && !a.includes('\0')))) return errors.push(`${where}: "runtimeArgs" must be a list of strings`);
    if (c.port !== undefined && !isPort(c.port)) return errors.push(`${where}: "port" must be a number from 1024 to 65535`);
    if (c.cwd !== undefined && (typeof c.cwd !== 'string' || !safeRel(c.cwd))) return errors.push(`${where}: "cwd" must be a folder inside the project`);
    const env: Record<string, string> = {};
    if (c.env !== undefined) {
      if (!c.env || typeof c.env !== 'object' || Array.isArray(c.env)) return errors.push(`${where}: "env" must be an object`);
      for (const [k, v] of Object.entries(c.env)) {
        if (!ENV_KEY.test(k) || typeof v !== 'string' || /[\n\r\0]/.test(v)) return errors.push(`${where}: bad env entry ${k}`);
        env[k] = v;
      }
    }
    if (c.url !== undefined && (typeof c.url !== 'string' || !validHttpUrl(c.url))) return errors.push(`${where}: "url" must be a valid http:// or https:// URL`);
    names.add(name);
    configs.push({
      name,
      runtimeExecutable: c.runtimeExecutable.trim(),
      runtimeArgs: (c.runtimeArgs as string[] | undefined) ?? [],
      ...(isPort(c.port) ? { port: c.port } : {}),
      ...(typeof c.cwd === 'string' && c.cwd.trim() && c.cwd.trim() !== '.' ? { cwd: c.cwd.trim().replace(/\/+$/, '') } : {}),
      env,
      autoPort: c.autoPort === true,
      ...(typeof c.url === 'string' ? { url: c.url } : {}),
    });
  });
  return { configs, errors };
}

/** A relative folder that stays inside the project: no absolute path, no `..`, no `~`. */
export function safeRel(p: string): boolean {
  const t = p.trim();
  if (!t || t === '.') return true;
  if (t.startsWith('/') || t.startsWith('~') || /[\0\n\r]/.test(t)) return false;
  return t.split('/').every((s) => s !== '..');
}

/** One shell word. */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The bash script of a dev server: into the project (`root`), the server's own expose step (TASKDESK_PREVIEW_COMMAND,
 *  best effort, before custom env), into its
 *  folder, its env and PORT, then the server. The script runs in a login shell (`bash -l`), whose profile may change
 *  folder (a GitHub Codespace's /etc/profile.d goes to the workspace): the `cd` to the root comes first, so the server
 *  always starts in its own project. */
export function devScript(c: DevConfig, port: number | undefined, opts: { expose?: string; root?: string } = {}): string {
  const lines: string[] = [];
  if (opts.root) lines.push(`cd -- ${shq(opts.root)} || exit 1`);
  if (port && opts.expose) lines.push(`( ${opts.expose.replaceAll('<port>', String(port))} ) >/dev/null 2>&1 </dev/null || true`);
  if (c.cwd) lines.push(`cd -- ${shq(c.cwd)} || exit 1`);
  for (const [k, v] of Object.entries(c.env)) if (ENV_KEY.test(k)) lines.push(`export ${k}=${shq(v)}`);
  if (port) lines.push(`export PORT=${port}`);
  lines.push(`exec ${[c.runtimeExecutable, ...c.runtimeArgs.map((a) => (port && c.port && c.autoPort ? a.replace(new RegExp(`\\b${c.port}\\b`, 'g'), String(port)) : a))].map(shq).join(' ')}`);
  return lines.join('\n');
}

/** The unit (and log name) of one dev server of a task. */
export const devUnit = (taskId: string, name: string) => `td-dev-${createHash('sha256').update(`${taskId}\0${name}`).digest('hex').slice(0, 16)}`;

/** The address a dev server shows at without a share link: its own `url` (with the port it got), else localhost. */
export function devUrl(c: DevConfig, port: number | undefined): string | null {
  if (c.url) return port && c.port && port !== c.port ? c.url.replace(`:${c.port}`, `:${port}`) : c.url;
  if (!port) return null;
  return `http://localhost:${port}`;
}

/** Dreamshift network: the share link of a task's dev server on `port` (deterministic ID per owner + task + name,
 *  kept across restarts, port changes, and archive/reopen so the preview keeps its page); null without the network. */
export function devShare(task: Pick<Task, 'id' | 'owner'>, name: string, port: number | undefined, opts: { create?: boolean; env?: NodeJS.ProcessEnv } = {}): string | null {
  if (!port || !meshConfig(opts.env ?? process.env)) return null;
  const owner = task.owner ?? '';
  const multi = isMultiplayer();
  const id = devShareId(owner, task.id, name);
  if (!opts.create) {
    const shares = listShares(owner, multi);
    const s = shares.find((x) => x.id === id && x.owner === owner) ?? shares.find((x) => x.owner === owner && x.port === port && x.task === task.id);
    return s ? shareDeepLink(s.id) : null;
  }
  const blocked = [Number(process.env.TASKDESK_PORT || 5270), Number(process.env.TASKDESK_MOBILE_PORT || 5272)].filter((p) => Number.isInteger(p) && p > 0);
  const share = createShare({ id, port, label: name, owner, task: task.id, devServer: name, blockedPorts: blocked, multi });
  return shareDeepLink(share.id);
}

// ---- the registry ----------------------------------------------------------------------------------------------------

export type DevEntry = { taskId: string; name: string; unit: string; pid?: number; port?: number; url: string | null; root: string; startedAt: number };
const FILE = () => path.join(DATA_DIR, 'devservers.json');
const LOGS = () => path.join(DATA_DIR, 'devservers');

function load(): DevEntry[] {
  try {
    const v = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    return Array.isArray(v) ? v.filter((e) => e && typeof e.unit === 'string' && typeof e.taskId === 'string') : [];
  } catch {
    return [];
  }
}
function save(list: DevEntry[]) {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE() + '.tmp', JSON.stringify(list, null, 2));
  fs.renameSync(FILE() + '.tmp', FILE());
}
const put = (e: DevEntry) => save([...load().filter((x) => x.unit !== e.unit), e]);
const drop = (unit: string) => save(load().filter((x) => x.unit !== unit));

// ---- where a task's dev servers run ---------------------------------------------------------------------------------

export class DevError extends Error {
  code: number;
  constructor(code: number, msg: string) {
    super(msg);
    this.code = code;
  }
}

/** Shared server: the task's owner (each dev server runs as them); null on a computer or a single-person server. */
function ownerOf(task: Task) {
  if (!isMultiplayer()) return null;
  const p = task.owner ? getPerson(task.owner) : undefined;
  if (!p) throw new DevError(403, 'This chat has no owner on this server.');
  if (!wrapperHasDev()) throw new DevError(409, 'unsupported: this server is not updated for dev servers yet (taskdesk-as has no mode dev). Start the server yourself.');
  return p;
}

/** Throws when Dreamshift cannot run this task's dev servers (another place, incognito). */
function checkPlace(task: Task) {
  if (task.incognito) throw new DevError(409, 'unsupported: an incognito chat has no folder on this server.');
  const place = getPlace(task.place, task.owner ?? null);
  if (isRemote(place) || isMacPlace(place)) throw new DevError(409, 'unsupported: this chat runs on another computer; dev servers run only where Dreamshift runs. Start the server yourself.');
}

const READ_MARK = '@@taskdesk-launch-root ';
const READ_SCRIPT = `for d in "$PWD" "$(git rev-parse --show-toplevel 2>/dev/null)"; do for f in .taskdesk/launch.json .claude/launch.json; do if [ -n "$d" ] && [ -f "$d/$f" ]; then printf '\\n${READ_MARK}%s\\n' "$d"; cat -- "$d/$f"; exit 0; fi; done; done; exit 3`;

/** The task's `.taskdesk/launch.json` (or `.claude/launch.json`, in its folder else git top level); null when there is none. */
export async function readLaunch(task: Task): Promise<{ root: string; configs: DevConfig[]; errors: string[] } | null> {
  checkPlace(task);
  const owner = ownerOf(task);
  let out: string;
  if (owner) {
    out = await new Promise<string>((resolve, reject) => {
      let buf = '';
      let capped = false;
      const child = runAs(owner, 'pty', ['-c', READ_SCRIPT], { cwd: task.cwd, unit: `td-devread-${createHash('sha256').update(task.id + Date.now() + Math.random()).digest('hex').slice(0, 12)}`, tmp: null });
      child.stdout?.on('data', (d: Buffer) => {
        if (capped) return;
        if (buf.length + d.length > MAX_LAUNCH_BYTES) {
          capped = true;
          child.kill();
          return;
        }
        buf += d.toString();
      });
      child.stderr?.resume();
      const timer = setTimeout(() => child.kill(), 15_000);
      child.once('error', (e) => (clearTimeout(timer), reject(e)));
      child.once('exit', () => (clearTimeout(timer), capped ? reject(new DevError(413, 'launch.json is too large.')) : resolve(buf)));
    });
  } else {
    out = await new Promise<string>((resolve) => {
      execFile('/bin/bash', ['-c', READ_SCRIPT], { cwd: task.cwd, env: cleanEnv(), timeout: 15_000, maxBuffer: MAX_LAUNCH_BYTES }, (_err, stdout) => resolve(String(stdout ?? '')));
    });
  }
  const at = out.lastIndexOf(READ_MARK);
  if (at < 0) return null;
  const rest = out.slice(at + READ_MARK.length);
  const nl = rest.indexOf('\n');
  if (nl < 0) return null;
  const root = rest.slice(0, nl).trim();
  return { root, ...parseLaunch(rest.slice(nl + 1)) };
}

/** Whether something accepts connections on port, on 127.0.0.1 or ::1 (Vite may listen on ::1 only). */
export async function portAnswers(port: number, timeout = 1000): Promise<boolean> {
  const at = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ host, port });
      const end = (v: boolean) => (s.destroy(), resolve(v));
      s.setTimeout(timeout, () => end(false));
      s.once('connect', () => end(true));
      s.once('error', () => end(false));
    });
  return (await at('127.0.0.1')) || (await at('::1'));
}

// Which ports belong to a dev server already: one still being started (claimed here until put(entry) or its failure;
// a shared server waits for taskdesk-as in between) and running ones saved with their port (while one boots, nothing
// answers there yet).
const claimedPorts = new Set<number>();

/** Claims `port` for `unit` unless it belongs to another dev server already (saved ones count only with `saved`, i.e.
 *  autoPort: a fixed port is checked by what answers there). The in-memory check and the claim run without yielding in
 *  between, so two starts never both get the port. */
async function claimPort(port: number, unit: string, saved: boolean): Promise<boolean> {
  if (saved) for (const e of load()) if (e.port === port && e.unit !== unit && (await running(e))) return false;
  if (claimedPorts.has(port)) return false;
  claimedPorts.add(port);
  return true;
}

const releasePort = (port: number) => claimedPorts.delete(port);

/** Claims a port nothing answers on and no other dev server holds. */
async function reservePort(port: number, unit: string, autoPort: boolean, timeout?: number): Promise<boolean> {
  return !(await portAnswers(port, timeout)) && claimPort(port, unit, autoPort);
}

async function reserveNextPort(from: number, unit: string): Promise<number | null> {
  for (let p = from; p < Math.min(65535, from + 100); p++) if (await reservePort(p, unit, true, 300)) return p;
  return null;
}

const pidAlive = (pid?: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function running(e: DevEntry): Promise<boolean> {
  return e.pid ? pidAlive(e.pid) : unitActive(e.unit);
}

/** Signals a dev server's whole process group (0 only asks); false when nothing of it is left. */
const signalGroup = (pid: number, sig: NodeJS.Signals | 0) => {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
};

async function stopEntry(e: DevEntry) {
  if (e.pid) {
    // The group, not its first process: a wrapper (npm, a script) can be gone while the server it started still
    // holds the port. After SIGKILL a moment too, so a restart finds the port free.
    for (const [sig, tries] of [['SIGTERM', 50], ['SIGKILL', 10]] as const) {
      if (!signalGroup(e.pid, sig)) break;
      for (let i = 0; i < tries && signalGroup(e.pid, 0); i++) await new Promise((r) => setTimeout(r, 100));
    }
  } else {
    await stopRunAs(e.unit).catch((err) => console.log(`[devservers] stop ${e.unit}: ${(err as Error).message}`));
  }
  drop(e.unit);
  const unexpose = isServer() && e.port ? previewStopCommand() : null;
  if (unexpose && e.port && !load().some((x) => x.port === e.port)) {
    const cmd = `( ${unexpose.replaceAll('<port>', String(e.port))} ) >/dev/null 2>&1 </dev/null || true`;
    const task = getTask(e.taskId);
    const owner = isMultiplayer() && task?.owner ? getPerson(task.owner) : null;
    if (owner) {
      const child = runAs(owner, 'pty', ['-c', cmd], { cwd: e.root, unit: `td-devoff-${createHash('sha256').update(e.unit + Date.now()).digest('hex').slice(0, 12)}`, tmp: null });
      child.stdout?.resume();
      child.stderr?.resume();
    } else if (!isMultiplayer()) {
      execFile('/bin/bash', ['-c', cmd], { timeout: 10_000 }, () => {});
    }
  }
}

async function logsOf(e: DevEntry, lines = 200): Promise<string> {
  const n = Math.max(1, Math.min(500, Math.trunc(lines) || 200));
  if (!e.pid) return devLogs(e.unit, n);
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(LOGS(), `${e.unit}.log`), 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, size - len));
    return buf.toString('utf8').split('\n').slice(-n - 1).join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

// ---- the API's operations -------------------------------------------------------------------------------------------

export type DevServerView = { name: string; port: number | null; url: string | null; running: boolean; startedAt: number | null; configured: boolean };

/** A task's dev servers: every configured one with its state, plus ones still running whose config is gone. */
export async function listDevServers(task: Task): Promise<{ root: string | null; servers: DevServerView[]; errors: string[] }> {
  const launch = await readLaunch(task);
  const all = load();
  const mine = all.filter((e) => e.taskId === task.id);
  const servers: DevServerView[] = [];
  for (const c of launch?.configs ?? []) {
    const e = mine.find((x) => x.name === c.name);
    const ownOn = e ? await running(e) : false;
    // Do not attribute another chat's running dev server (or a different port after an autoPort exit) to this chat.
    const probePort = !ownOn && !!c.port && !(e?.port && e.port !== c.port);
    const otherOnPort = probePort && (await Promise.all(all.filter((x) => x.taskId !== task.id && x.port === c.port).map(running))).some(Boolean);
    const on = ownOn || (probePort && !otherOnPort && (await portAnswers(c.port!, 200)));
    const port = (ownOn && e?.port) || c.port || null;
    const url = ownOn && e ? e.url : (c.url ? null : devShare(task, c.name, port ?? undefined)) ?? devUrl(c, port ?? undefined);
    servers.push({ name: c.name, port, url, running: on, startedAt: ownOn && e ? e.startedAt : null, configured: true });
  }
  for (const e of mine) if (!servers.some((s) => s.name === e.name)) servers.push({ name: e.name, port: e.port ?? null, url: e.url, running: await running(e), startedAt: e.startedAt, configured: false });
  return { root: launch?.root ?? null, servers, errors: launch?.errors ?? [] };
}

const unitLocks = new Map<string, Promise<unknown>>();
function withUnitLock<T>(unit: string, fn: () => Promise<T>): Promise<T> {
  const prev = unitLocks.get(unit) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  unitLocks.set(unit, next);
  void next.finally(() => {
    if (unitLocks.get(unit) === next) unitLocks.delete(unit);
  });
  return next;
}

/** Starts (or restarts) one dev server; waits until its port answers (up to `waitMs`). */
export async function startDevServer(task: Task, name: string, waitMs = 45_000): Promise<{ ok: boolean; name: string; url: string | null; port: number | null; error?: string; log?: string }> {
  const launch = await readLaunch(task);
  if (!launch) throw new DevError(404, 'This chat\'s folder has no .taskdesk/launch.json.');
  const c = launch.configs.find((x) => x.name === name);
  if (!c) throw new DevError(404, `No dev server "${name}" in ${launch.root}/.taskdesk/launch.json${launch.errors.length ? ` (${launch.errors.join('; ')})` : ''}.`);
  const owner = ownerOf(task);
  const unit = devUnit(task.id, name);
  return withUnitLock(unit, async () => {
    const all = load();
    const old = all.find((e) => e.unit === unit);
    if (old) await stopEntry(old);
    const others = all.filter((e) => e.taskId === task.id && e.unit !== unit);
    let activeCount = 0;
    for (const o of others) if (await running(o)) activeCount++;
    if (activeCount >= MAX_TASK_SERVERS) throw new DevError(429, `This chat already has ${MAX_TASK_SERVERS} running dev servers. Stop one first.`);
    let port = c.port;
    if (port && !(await reservePort(port, unit, c.autoPort))) {
      if (!c.autoPort) return { ok: false, name, url: null, port, error: `Port ${port} is already in use by another process. Stop it, or set "autoPort": true.` };
      const p = await reserveNextPort(port + 1, unit);
      if (!p) return { ok: false, name, url: null, port, error: `No free port after ${port}.` };
      port = p;
    }
    let entry: DevEntry;
    try {
      let shared: string | null = null;
      try {
        shared = c.url ? null : devShare(task, name, port, { create: true });
      } catch (e) {
        return { ok: false, name, url: null, port: port ?? null, error: (e as Error).message };
      }
      const url = shared ?? devUrl(c, port);
      // A server's own expose command (TASKDESK_PREVIEW_COMMAND), when it names one; none by default.
      const expose = (isServer() && port && previewCommand()) || undefined;
      const script = devScript(c, port, { expose, root: launch.root });
      entry = { taskId: task.id, name, unit, port, url, root: launch.root, startedAt: Date.now() };
      if (owner) {
        const code = await new Promise<number | null>((resolve) => {
          let err = '';
          const child = runAs(owner, 'dev', ['-c', script], { cwd: launch.root, unit, tmp: tmpKeyForTask(task.id) });
          child.stdout?.resume();
          child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
          child.once('error', () => resolve(-1));
          child.once('exit', (code) => {
            if (code) console.log(`[devservers] start ${unit}: ${err.trim()}`);
            resolve(code);
          });
        });
        if (code !== 0) return { ok: false, name, url, port: port ?? null, error: 'The server could not be started.', log: await devLogs(unit, 40) };
      } else {
        fs.mkdirSync(LOGS(), { recursive: true });
        const fd = fs.openSync(path.join(LOGS(), `${unit}.log`), 'w');
        const env = cleanEnv();
        delete env.TASKDESK_TASK_KEY;
        delete env.TASKDESK_TASK; // not ended with the task's session (cleanup.ts); Dreamshift stops it with the task
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn('/bin/bash', ['-lc', script], { cwd: launch.root, env, detached: true, stdio: ['ignore', fd, fd] });
        } finally {
          fs.closeSync(fd);
        }
        const spawnError = await new Promise<Error | null>((resolve) => {
          child.once('spawn', () => resolve(null));
          child.once('error', resolve);
        });
        if (spawnError) return { ok: false, name, url, port: port ?? null, error: 'The server could not be started.', log: spawnError.message };
        child.unref();
        entry.pid = child.pid;
      }
      put(entry);
    } finally {
      if (port) releasePort(port);
    }
    const { url } = entry;
    if (!port) return { ok: true, name, url, port: null };
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      if (await portAnswers(port)) return { ok: true, name, url, port };
      if (!(await running(entry))) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const alive = await running(entry);
    return { ok: false, name, url, port, error: alive ? `The server started but nothing answers on port ${port} yet.` : 'The server stopped right after it started.', log: await logsOf(entry, 40) };
  });
}

export async function stopDevServer(task: Task, name: string): Promise<{ ok: boolean }> {
  const unit = devUnit(task.id, name);
  return withUnitLock(unit, async () => {
    const e = load().find((x) => x.taskId === task.id && x.name === name);
    if (e) await stopEntry(e);
    pauseShare(devShareId(task.owner ?? '', task.id, name));
    return { ok: true };
  });
}

export async function devServerLogs(task: Task, name: string, lines = 200): Promise<string> {
  const e = load().find((x) => x.taskId === task.id && x.name === name);
  return e ? logsOf(e, lines) : '';
}

/** Stops every dev server of a task (archived or deleted); how many.
 *  When `keepShares` is true (archive), shares are paused rather than deleted so reopening the chat keeps the same URL
 *  and shows Start server instead of "Share link not found." without ever proxying to another process on the port. */
export async function stopTaskDevServers(taskId: string, opts: { keepShares?: boolean } = {}): Promise<number> {
  const list = load().filter((e) => e.taskId === taskId);
  for (const e of list) await stopEntry(e);
  const matched = listShares(null, false).filter((x) => x.task === taskId && (x.devServer !== undefined || list.some((e) => e.port === x.port)));
  for (const sh of matched) {
    if (opts.keepShares) pauseShare(sh.id);
    else deleteShare(sh.id, null, false, true);
  }
  return list.length;
}

let watching = false;
/** A task's dev servers stop when it moves into the archive or is deleted; at start, those of tasks that are gone. */
export function watchDevServers() {
  if (watching) return;
  watching = true;
  const status = new Map(listTasks().map((t) => [t.id, t.status]));
  for (const e of load()) {
    const t = getTask(e.taskId);
    if (!t || t.status === 'archived') stopEntry(e).catch(() => {});
  }
  onChange((msg) => {
    const m = msg as { type?: string; task?: Task; id?: string };
    if (m.type === 'task' && m.task) {
      const was = status.get(m.task.id);
      status.set(m.task.id, m.task.status);
      if (m.task.status === 'archived' && was !== undefined && was !== 'archived') stopTaskDevServers(m.task.id, { keepShares: true }).catch(() => {});
    } else if (m.type === 'task-deleted' && m.id) {
      status.delete(m.id);
      stopTaskDevServers(m.id).catch(() => {});
    }
  });
}
