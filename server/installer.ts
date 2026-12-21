// What Dreamshift installs on a computer, each only where it is needed (web/TourInstall.tsx draws the list inline): a
// fresh computer has nothing (no Claude Code, no GitHub CLI, no Homebrew, no Cua Driver), and Dreamshift must work there
// out of the box. The welcome tour installs Claude Code on the AI account step when the person picks Claude, the GitHub
// CLI (and on a Mac, optionally, Apple's Command Line Tools) on the GitHub step, Cua Driver after the yes to computer
// use. No admin rights, no Homebrew:
//   - Claude Code: Anthropic's own installer (into ~/.local/bin, which the service has on its PATH).
//   - GitHub CLI `gh`: one pinned official release binary (GH below), checked against its SHA-256, into
//     ~/.taskdesk/bin (TOOLS_DIR in env.ts, on the PATH of every session, terminal and `gh` call through cleanEnv).
//   - Cua Driver (macOS only, computer use): its official installer, as scripts/install.sh and scripts/cua-maintain.sh
//     run it (CuaDriver.app + ~/.local/bin/cua-driver), then its connector (`taskdesk add cua-driver`).
//   - Apple's Command Line Tools (macOS only, optional, only on the person's own click): git for the agents. Apple's
//     own installer (`xcode-select --install` opens its dialog), then we wait until `xcode-select -p` works. Until
//     then git answers "not available yet" instead of opening that dialog by itself (kit/lib/cltshim.mjs). Claude Code
//     and tasks work without it, so it never blocks the tour and the main Install button leaves it out.
// Each item runs as a plain child process; its output goes into a log the tour shows only behind "Details". An item
// already there is ticked at once. Not on a server (its admin installs what it needs). The pure parts are tested in
// installer.test.ts; GET/POST /api/install in routes/setup.ts.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOLS_DIR, cleanEnv } from './env.ts';
import { resolveClaude } from './claudebin.ts';
import { desktopService } from './mode.ts';
import { cltPresent } from '../kit/lib/cltshim.mjs';
import { homeData } from './datahome.ts';

export type InstallId = 'claude' | 'gh' | 'cua' | 'clt';
export const INSTALL_IDS: InstallId[] = ['claude', 'gh', 'cua', 'clt'];
/** present: there before this run; waiting: in this run, not started yet; done: this run installed it. */
export type InstallState = 'present' | 'missing' | 'waiting' | 'running' | 'done' | 'failed';
/** `optional`: only on its own click (POST with `only`), never part of `ready`. */
export type InstallItem = { id: InstallId; title: string; about: string; state: InstallState; error?: string; optional?: boolean };

/** The GitHub CLI release Dreamshift installs: pinned (out for 3 days or more, the repo's supply-chain rule), with the
 *  SHA-256 of each archive from the release's own gh_<version>_checksums.txt. A new version: change both together. */
export const GH = {
  version: '2.106.1',
  assets: {
    'darwin-arm64': { file: 'gh_2.106.1_macOS_arm64.zip', sha256: '629e8b6ea3d0e915091e65ef6477515c839885eba7c188383dc8773702c746d1' },
    'darwin-x64': { file: 'gh_2.106.1_macOS_amd64.zip', sha256: '58e9120d5a62718d5e9f467478e58177fe27a5764c421181742bcd10d961a5ba' },
    'linux-x64': { file: 'gh_2.106.1_linux_amd64.tar.gz', sha256: '1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d' },
    'linux-arm64': { file: 'gh_2.106.1_linux_arm64.tar.gz', sha256: 'b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024' },
  } as Record<string, { file: string; sha256: string }>,
};
export const ghUrl = (file: string, version = GH.version) => `https://github.com/cli/cli/releases/download/v${version}/${file}`;

/** The gh archive for this platform and CPU, or null (no pinned build: the item says so). Pure. */
export function ghAsset(platform: string, arch: string): { file: string; sha256: string; url: string } | null {
  const a = GH.assets[`${platform}-${arch}`];
  return a ? { ...a, url: ghUrl(a.file) } : null;
}

/** The vendors' official install scripts. Each is downloaded whole first and only then run (as scripts/install.sh does
 *  for Cua), so a dropped connection never runs half a script. */
export const CLAUDE_INSTALL = { url: 'https://claude.ai/install.sh', args: [] as string[] };
/** Cua Driver's, as install.sh runs it: no connector test, no PATH edits (we add the connector). */
export const CUA_INSTALL = { url: 'https://cua.ai/driver/install.sh', args: ['--no-connect', '--no-test', '--no-modify-path'] };
/** How a script run shows in the log. */
export const scriptLine = (s: { url: string; args: string[] }) => `$ bash <(curl -fsSL ${s.url})${s.args.length ? ` ${s.args.join(' ')}` : ''}`;

const TEXT: Record<InstallId, { title: string; about: string }> = {
  claude: { title: 'Claude Code', about: 'The agent that does the work in each chat. Anthropic’s own installer.' },
  gh: { title: 'GitHub CLI', about: 'Lets agents clone, push and open pull requests once you sign in to GitHub.' },
  cua: { title: 'Cua Driver', about: 'Lets agents use apps on this Mac in the background, without your mouse.' },
  clt: {
    title: 'Apple’s Command Line Tools',
    about: 'Optional. Agents need git to work with code; other chats run without it. Apple’s own installer opens in its own window (about 1 GB, 5 to 15 minutes).',
  },
};

/** Items only the person's own click installs: Apple's Command Line Tools (its own Install), and Cua Driver only after
 *  the yes to computer use (the tour's computer screen and the permissions screen name it). Installing Cua Driver
 *  before that yes made macOS ask about an app the person had not agreed to. */
export const OPTIONAL: ReadonlySet<InstallId> = new Set(['cua', 'clt']);

/** The items of this computer, in install order. Cua Driver and Apple's Command Line Tools only on macOS (Cua is a
 *  Mac app here, Windows has its own; the tools' /usr/bin stubs exist only on macOS). */
export const itemsFor = (platform: string): InstallId[] => (platform === 'darwin' ? ['claude', 'gh', 'cua', 'clt'] : ['claude', 'gh']);

/** The items that count for progress, the "now" line and `ready`: the needed ones, and an optional one only while it
 *  is part of a run (waiting, running, done or failed). Pure. */
export const counted = <T extends Pick<InstallItem, 'state' | 'optional'>>(items: T[]): T[] => items.filter((i) => !i.optional || (i.state !== 'present' && i.state !== 'missing'));

/** How far the install is, 0..1: present and done items count; a running one counts half. Pure. */
export function progressOf(items0: Pick<InstallItem, 'state' | 'optional'>[]): number {
  const items = counted(items0);
  if (!items.length) return 1;
  const n = items.reduce((s, i) => s + (i.state === 'present' || i.state === 'done' ? 1 : i.state === 'running' ? 0.5 : 0), 0);
  return Math.round((n / items.length) * 100) / 100;
}

/** One line for the person: what happens now. Pure. */
export function nowLine(items0: InstallItem[]): string {
  const items = counted(items0);
  const run = items.find((i) => i.state === 'running');
  if (run) return run.id === 'clt' ? `Waiting for Apple’s installer: finish it in its own window.` : `Installing ${run.title}…`;
  const failed = items.filter((i) => i.state === 'failed');
  if (failed.length) return `${failed.map((i) => i.title).join(' and ')} did not install.`;
  if (items.some((i) => i.state === 'missing')) return `${items.filter((i) => i.state === 'missing').length} of ${items.length} still to install.`;
  if (items.some((i) => i.state === 'waiting')) return 'Starting…';
  return 'Everything is installed.';
}

/** The SHA-256 of a file, hex. */
export const sha256Of = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---- detection -----------------------------------------------------------------------------------------------------

const home = () => os.homedir();
const exe = (p: string) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
export const claudePath = (): string | null => {
  const p = resolveClaude();
  return p && exe(p) ? p : null;
};
/** gh: ours first, then the usual places (a Homebrew or system gh counts too). */
export const ghPath = (): string | null => [path.join(TOOLS_DIR(), 'gh'), path.join(home(), '.local/bin/gh'), '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].find(exe) ?? null;
export const cuaPath = (): string | null => {
  if (process.platform !== 'darwin') return null;
  const bin = [path.join(home(), '.local/bin/cua-driver'), '/usr/local/bin/cua-driver', '/opt/homebrew/bin/cua-driver'].find(exe);
  return bin && fs.existsSync('/Applications/CuaDriver.app') ? bin : null;
};
/** Apple's Command Line Tools: `xcode-select -p` works (never one of the /usr/bin stubs, which would open the dialog). */
export const cltPath = (): string | null => (process.platform === 'darwin' && cltPresent() ? '/usr/bin/xcode-select' : null);
const present: Record<InstallId, () => string | null> = { claude: claudePath, gh: ghPath, cua: cuaPath, clt: cltPath };

// ---- running -------------------------------------------------------------------------------------------------------

type Run = { states: Partial<Record<InstallId, InstallState>>; errors: Partial<Record<InstallId, string>>; log: string; running: boolean; startedAt: number };
let run: Run | null = null;
const MAX_LOG = 40_000;
const log = (s: string) => {
  if (run) run.log = (run.log + s).slice(-MAX_LOG);
};

/** What GET /api/install answers. */
export function installStatus(platform: string = process.platform) {
  const items: InstallItem[] = itemsFor(platform).map((id) => {
    const st = run?.states[id];
    const there = !!present[id]();
    const state: InstallState = st === 'running' || st === 'waiting' || st === 'failed' || st === 'done' ? (st === 'failed' && there ? 'done' : st) : there ? 'present' : 'missing';
    return { id, ...TEXT[id], state, ...(OPTIONAL.has(id) ? { optional: true } : {}), ...(state === 'failed' && run?.errors[id] ? { error: run.errors[id] } : {}) };
  });
  return { items, running: !!run?.running, progress: progressOf(items), now: nowLine(items), log: run?.log ?? '', ready: isReady(items) };
}
/** Every needed item is there (optional ones never hold the tour up). Pure. */
export const isReady = (items: Pick<InstallItem, 'state' | 'optional'>[]) => items.every((i) => i.optional || i.state === 'present' || i.state === 'done');
export type InstallStatus = ReturnType<typeof installStatus>;

/** A program's run (argv, no shell): its output into the log, resolves with the exit code (null: it could not start). */
export function execArgv(argv: string[], opts: { env?: Record<string, string>; timeoutMs?: number; shown?: string; log?: (s: string) => void } = {}): Promise<number | null> {
  const env = opts.env ?? cleanEnv();
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const write = opts.log ?? log;
  return new Promise((resolve) => {
    write(`${opts.shown ?? `$ ${argv.join(' ')}`}\n`);
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd: home(), env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      write(`${(e as Error).message}\n`);
      return resolve(null);
    }
    const t = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d: string) => write(d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => write(d));
    child.on('error', (e) => write(`${e.message}\n`));
    child.on('close', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Downloads a vendor's install script whole into a private temp folder, then runs it with bash. Exit code or null. */
export async function runScript(script: { url: string; args: string[] }, opts: { fetchImpl?: Fetch; timeoutMs?: number } = {}): Promise<number | null> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-install-'));
  try {
    const res = await (opts.fetchImpl ?? fetch)(script.url, { redirect: 'follow', signal: AbortSignal.timeout(2 * 60_000) });
    if (!res.ok) {
      log(`The download of ${script.url} failed (HTTP ${res.status}).\n`);
      return null;
    }
    const body = await res.text();
    if (!body.trim()) {
      log(`The download of ${script.url} was empty.\n`);
      return null;
    }
    const file = path.join(tmp, 'install.sh');
    fs.writeFileSync(file, body, { mode: 0o700 });
    return await execArgv(['/bin/bash', file, ...script.args], { timeoutMs: opts.timeoutMs, shown: scriptLine(script) });
  } catch (e) {
    log(`${(e as Error).message}\n`);
    return null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Downloads the pinned gh, checks its SHA-256, unpacks it and puts `gh` into `dir`. Throws with a plain reason. */
export async function installGh(opts: { platform?: string; arch?: string; dir?: string; fetchImpl?: Fetch; asset?: { file: string; sha256: string; url: string } | null } = {}): Promise<string> {
  const asset = opts.asset !== undefined ? opts.asset : ghAsset(opts.platform ?? process.platform, opts.arch ?? process.arch);
  if (!asset) throw new Error(`No GitHub CLI build for this computer (${opts.platform ?? process.platform} ${opts.arch ?? process.arch}).`);
  const dir = opts.dir ?? TOOLS_DIR();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gh-'));
  try {
    log(`Downloading ${asset.url}\n`);
    const res = await (opts.fetchImpl ?? fetch)(asset.url, { redirect: 'follow', signal: AbortSignal.timeout(5 * 60_000) });
    if (!res.ok) throw new Error(`The download failed (HTTP ${res.status}).`);
    const file = path.join(tmp, asset.file);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const sum = sha256Of(file);
    if (sum !== asset.sha256) throw new Error('The download does not match its checksum, so it was not installed.');
    log(`Checksum OK (${sum.slice(0, 16)}…)\n`);
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    const code = asset.file.endsWith('.zip') ? await execArgv(['/usr/bin/unzip', '-q', file, '-d', out]) : await execArgv(['tar', '-xzf', file, '-C', out]);
    if (code !== 0) throw new Error('The download could not be unpacked.');
    const bin = fs.readdirSync(out).map((d) => path.join(out, d, 'bin', 'gh')).find((p) => fs.existsSync(p));
    if (!bin) throw new Error('The download has no gh in it.');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, 'gh');
    fs.copyFileSync(bin, `${dest}.tmp`);
    fs.chmodSync(`${dest}.tmp`, 0o755);
    fs.renameSync(`${dest}.tmp`, dest);
    log(`Installed ${dest}\n`);
    return dest;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Apple's installer app that `xcode-select --install` opens (its process, while its window is open). */
export const CLT_INSTALLER = 'Install Command Line Developer Tools';
const cltInstallerOpen = () => {
  try {
    return spawnSync('/usr/bin/pgrep', ['-f', CLT_INSTALLER], { stdio: 'ignore', timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
};

/** The files the desktop app's Cua Driver keeper reads and writes (electron/cuadriver.cjs REQUEST_FILE, RESULT_FILE). */
export const CUA_REQUEST = 'cua-install-request.json';
export const CUA_RESULT = 'cua-install-result.json';

/**
 * On the Mac app's own service: the app installs Cua Driver (electron/cuadriver.cjs: the pinned, checked release), so
 * the tour asks it through a request file in ~/.taskdesk and waits for its result, instead of running trycua's script.
 * One installer for /Applications/CuaDriver.app, never two at once. Fails when the app does not pick the request up
 * (it is closed) within `ackMs`. Testable: the folder, clock and sleep are passed in.
 */
export async function installCuaViaApp(opts: { dir: string; now?: () => number; sleep?: (ms: number) => Promise<void>; ackMs?: number; timeoutMs?: number; everyMs?: number }): Promise<void> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const at = now();
  fs.mkdirSync(opts.dir, { recursive: true });
  fs.writeFileSync(path.join(opts.dir, CUA_REQUEST), JSON.stringify({ at }));
  const ackBy = at + (opts.ackMs ?? 30_000);
  const end = at + (opts.timeoutMs ?? 15 * 60_000);
  for (;;) {
    let r: { request?: number; state?: string; error?: string } | null = null;
    try {
      r = JSON.parse(fs.readFileSync(path.join(opts.dir, CUA_RESULT), 'utf8'));
    } catch {
      r = null;
    }
    const mine = r && r.request === at ? r : null;
    if (mine?.state === 'done') return;
    if (mine?.state === 'failed') throw new Error(`Cua Driver did not install: ${mine.error || 'see the desktop app\'s log'}`);
    if (!mine && now() >= ackBy) throw new Error('The desktop app did not pick up the install. Open the Dreamshift app on this Mac (it installs Cua Driver), then try again.');
    if (now() >= end) throw new Error('The Cua Driver install has not finished yet. Try again in a few minutes.');
    await sleep(opts.everyMs ?? 1000);
  }
}

/**
 * Waits until Apple's Command Line Tools are there. Fails when Apple's installer window was open and closed again
 * without them (Cancel, or an error in it), or after `timeoutMs`. Each check `everyMs` apart. Testable: all I/O is
 * passed in.
 */
export async function waitForClt(opts: { present: () => boolean; installerOpen: () => boolean; sleep?: (ms: number) => Promise<void>; everyMs?: number; timeoutMs?: number; now?: () => number }): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const every = opts.everyMs ?? 3000;
  const now = opts.now ?? Date.now;
  const end = now() + (opts.timeoutMs ?? 60 * 60_000);
  let seen = false;
  let goneFor = 0;
  for (;;) {
    if (opts.present()) return;
    if (opts.installerOpen()) {
      seen = true;
      goneFor = 0;
    } else if (seen && ++goneFor >= 3) {
      // Closed: one more look, the tools may have landed just as the window went away.
      if (opts.present()) return;
      throw new Error('Apple’s installer was closed before the tools were installed. Start it again when you want git for agents.');
    }
    if (now() >= end) throw new Error('Apple’s installer has not finished yet. Check its window, then try again.');
    await sleep(every);
  }
}

/** The steps per item; each throws with a reason for the person. `kit`: the taskdesk command (for Cua's connector). */
const steps: Record<InstallId, (kit: string) => Promise<void>> = {
  claude: async () => {
    const code = await runScript(CLAUDE_INSTALL);
    if (code !== 0 || !claudePath()) throw new Error(code === null ? 'The installer could not be downloaded or started. Check the internet connection and try again.' : 'Anthropic’s installer did not finish. Check the internet connection and try again.');
  },
  gh: async () => {
    await installGh();
  },
  cua: async (kit) => {
    if (desktopService() && process.platform === 'darwin') {
      // The Mac app installs it (its pinned, checked release); never a second installer next to it.
      await installCuaViaApp({ dir: homeData(home()) });
      if (!cuaPath()) throw new Error('Cua Driver is not where it should be after the install. Try again; computer use stays off until then.');
    } else {
      const code = await runScript(CUA_INSTALL, { timeoutMs: 10 * 60_000 });
      if (code !== 0 || !cuaPath()) throw new Error('The Cua Driver installer did not finish. Try again; computer use stays off until then.');
    }
    // The connector: a failure here is not the driver's (the setup checklist offers it again).
    await execArgv([kit, 'add', 'cua-driver']);
  },
  clt: async () => {
    // Opens Apple's own dialog (the person asked for it with this item); it returns at once and the install runs in
    // Apple's window, so we wait for the tools to be there.
    const code = await execArgv(['/usr/bin/xcode-select', '--install']);
    if (code === null) throw new Error('Apple’s installer could not be started.');
    if (cltPresent()) return;
    log('Apple’s installer is open in its own window: Install, then Agree. This waits until it is done.\n');
    await waitForClt({ present: () => cltPresent(), installerOpen: cltInstallerOpen });
    log('Apple’s Command Line Tools are installed.\n');
  },
};

/** What a start installs: the missing items of this computer, optional ones only when `only` names them. Pure. */
export const todoOf = (platform: string, only: InstallId[] | undefined, isThere: (id: InstallId) => boolean): InstallId[] =>
  itemsFor(platform).filter((id) => (only ? only.includes(id) : !OPTIONAL.has(id)) && !isThere(id));

/**
 * Starts installing what is missing (also items that failed before), one after the other. A run in progress is kept
 * (a second start only returns its status). `onChange` is called after every item (the routes broadcast it).
 */
export function startInstall(opts: { kit: string; onChange?: () => void; platform?: string; only?: InstallId[] } = { kit: 'taskdesk' }) {
  if (run?.running) return installStatus(opts.platform);
  const platform = opts.platform ?? process.platform;
  const todo = todoOf(platform, opts.only, (id) => !!present[id]());
  run = { states: Object.fromEntries(todo.map((id) => [id, 'waiting'])), errors: {}, log: '', running: todo.length > 0, startedAt: Date.now() };
  if (!todo.length) return installStatus(platform);
  void (async () => {
    for (const id of todo) {
      run!.states[id] = 'running';
      opts.onChange?.();
      log(`\n— ${TEXT[id].title} —\n`);
      try {
        await steps[id](opts.kit);
        run!.states[id] = 'done';
      } catch (e) {
        run!.states[id] = 'failed';
        run!.errors[id] = (e as Error).message;
        log(`${(e as Error).message}\n`);
      }
      opts.onChange?.();
    }
    run!.running = false;
    opts.onChange?.();
  })();
  return installStatus(platform);
}

/** For tests: forget the last run. */
export const resetInstall = () => void (run = null);

/** Demo mode (TASKDESK_DEMO, screenshots): a made-up run on a Mac, each item about 4 s; before a start
 *  (`startedAt` null) all three are missing. Pure. */
export function demoStatus(startedAt: number | null, now = Date.now()) {
  const ids: InstallId[] = ['claude', 'gh', 'cua'];
  const step = 4000;
  const items: InstallItem[] = ids.map((id, i) => {
    let state: InstallState = 'missing';
    if (startedAt !== null) {
      const t = now - startedAt - i * step;
      state = t >= step ? 'done' : t >= 0 ? 'running' : 'waiting';
    }
    return { id, ...TEXT[id], state };
  });
  const lines = [scriptLine(CLAUDE_INSTALL), 'Setting up Claude Code...', '✔ Claude Code successfully installed!', `Downloading ${ghUrl(GH.assets['darwin-arm64'].file)}`, 'Checksum OK', 'Installed ~/.taskdesk/bin/gh', scriptLine(CUA_INSTALL), 'Installing CuaDriver.app…'];
  const shown = startedAt === null ? 0 : Math.min(lines.length, Math.floor((now - startedAt) / 1500) + 1);
  return { items, running: items.some((i) => i.state === 'running' || i.state === 'waiting'), progress: progressOf(items), now: nowLine(items), log: lines.slice(0, shown).join('\n'), ready: items.every((i) => i.state === 'done') };
}
