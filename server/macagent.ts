// Mac mode: the Mac's end of the Mac channel (server side: macchannel.ts). The service opens a WebSocket to the
// Dreamshift server it knows (the app's saved server, else the "Send login to server" address) and keeps it open while
// it runs: reconnects by itself, with a growing pause. Nothing listens on the Mac for it.
//
// The server sends one command or named action at a time: an agent's run_on_mac (no click needed) or a card command
// the person clicked. Commands run in the person's login shell (zsh -l), with the kit's bin folder on the
// PATH; named actions run the kit without a shell; file.read / file.write are done here. The output goes back once,
// cut to the last 20 000 characters. A command keeps the Mac awake while it runs (keep awake, lid closed too) and
// outlives a dropped channel: its result is kept until the server acknowledges it and goes out again after the
// reconnect. TASKDESK_MAC_CHANNEL=off turns the channel off.
//
// A command that restarts this service (scripts/install.sh, pnpm restart) would cut the channel it runs on and lose
// its result. Run here, those scripts only leave a mark ($TASKDESK_RESTART_MARK); the restart follows once the server
// acknowledged the result, in a one-shot launchd job of its own (scripts/restart-service.sh --detached).
import { claudeHere } from './claudethere.ts';
import { cuaPermissions } from './macperms.ts';
import { appleSpeechHelper } from './speech/apple.ts';
import { displayNameHere } from './computername.ts';
import { agentsCheck } from './agentready.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { getConf as macBrowserConf, listSites, macBrowserStatus, openChrome, preview as previewLogin, relayPasskey, sendTarget, sendToServer, startShare, stopShare } from './macbrowser.ts';
import { hasLoginsHelper, loginsAskHere, loginsDismissHere, loginsKeyFile, loginsKeyForPairing, loginsMintHere, registerHere, shareHere, canBindHere, canMintHere, refreshBind, refreshBindIfChanged } from './loginsmac.ts';
import { dismissAsk, onAsk, onChange, onRead, doneFile, onRun, setConfig, startItems, syncNow, tokensFile, shareWithPhone, configDue, trustedLoginsKey, forgetVault, changeable } from './macitemlogins.ts';
import { channelServer, meshChromePort, meshHeaders, refuseLocalData } from './linkedserver.ts';
import { ACTIONS, OUTPUT_MAX, actionArgv, checkAction, outputMaxOf } from './macactions.ts';
import { availableMb } from './places.ts';
import { awakeReady, awakeSettingChanged, setChannelBusy } from './awake.ts';
import { getSettings, saveSettings } from './settings.ts';
import { isToolSpawn, Leases } from './awakelease.ts';
import { lastSystem } from './system.ts';
import { pkgVersion, running, versionInfo } from './serverversion.ts';
import { cleanFeed, type ComputerFeed } from './computerupdate.ts';
import { channelOf, computerChannel, setComputerChannel } from './serverupdate.ts';
import { thisComputerChannel } from './devices.ts';
import { addGrant, allowed, askHere, dismissHere, endGrantHere, forgetPhoneHere, guardFile, guardInfo, hasHelper, pair, pairBegin, revokeGrant, setGuardHere, setWindowHere, unpair } from './macguardmac.ts';
import { homeData } from './datahome.ts';
import { clipEnd } from '../web/imagerefs.ts';

/** The same file: real paths (links resolved, also of a file not there yet), case-insensitive like APFS on the Mac. */
export function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    const abs = path.resolve(p);
    try {
      return fs.realpathSync.native(abs);
    } catch {
      try {
        return path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs));
      } catch {
        return abs;
      }
    }
  };
  const x = real(a), y = real(b);
  return process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

const FILE_MAX = 200_000;
const REPO = path.resolve(import.meta.dirname, '..');
const KIT_BIN = path.join(REPO, 'kit', 'bin');

/** Sets this computer's update channel (asked over the channel); a checkout run by hand has none and keeps it so. */
export function channelHere(input: unknown): { ok: true; channel: string } | { ok: false; error: string } {
  const channel = channelOf(input);
  if (!channel) return { ok: false, error: 'channel must be stable, beta or edge' };
  if (!computerChannel()) return { ok: false, error: 'This computer does not update itself (no update channel): it runs a checkout by hand.' };
  setComputerChannel(channel);
  return { ok: true, channel: computerChannel() ?? channel };
}

/**
 * How this Mac updates its own Dreamshift (computerupdate.ts): `script` = the service runs ~/.taskdesk/app (update-mac.sh);
 * `app` = the Mac app carries the service (TASKDESK_DESKTOP, electron/localservice.cjs) and its updater updates both;
 * null = a checkout run by hand (TASKDESK_INSTALL_HERE), which never updates itself.
 */
export function updateKind(env: NodeJS.ProcessEnv = process.env, repo = REPO, home = os.homedir()): 'script' | 'app' | null {
  if (env.TASKDESK_DESKTOP) return 'app';
  const appDir = env.TASKDESK_APP_DIR || path.join(homeData(home), 'app');
  return samePath(repo, appDir) && fs.existsSync(path.join(repo, 'scripts', 'update-mac.sh')) ? 'script' : null;
}
/** update-mac.sh's steps (and the Mac app's, electron/main.cjs), read by the open app and passed on to the server here. */
export const progressFile = (home = os.homedir()) => path.join(homeData(home), 'update-progress.json');
/** Update now for the Mac app that carries this service: the app takes the request (electron/main.cjs). */
export const requestFile = (home = os.homedir()) => path.join(homeData(home), 'update-request.json');

/** The step of an update that runs (or just ended) on this Mac, from the progress file; null when none is fresh. */
export function progressHere(home = os.homedir(), now = Date.now()): ComputerFeed | null {
  try {
    return cleanFeed(JSON.parse(fs.readFileSync(progressFile(home), 'utf8')), now);
  } catch {
    return null;
  }
}

/** Whether a newer version of this install's channel is out (the service's own version check, serverversion.ts);
 *  undefined when it cannot say (the Mac app's updater knows, not this service; no check yet). */
function availableHere(): boolean | undefined {
  if (updateKind() !== 'script') return undefined;
  const b = versionInfo(computerChannel()).behind;
  return b ? b.commits > 0 : undefined;
}

/**
 * Update now, asked by the person from their phone or the web (the named action taskdesk.update; the Mac guard asked
 * first when it is on). Starts the same update as the Mac's own Update Now and answers at once; the steps follow
 * through the progress file. Exported for the tests.
 */
export async function updateHere(o: { env?: NodeJS.ProcessEnv; repo?: string; home?: string; waitMs?: number; run?: (script: string) => Promise<{ code: number | null; out: string }> } = {}): Promise<RunResult> {
  const started = Date.now();
  const home = o.home ?? os.homedir();
  const kind = updateKind(o.env ?? process.env, o.repo ?? REPO, home);
  if (!kind) return { exitCode: 1, output: '', ms: 0, error: 'Dreamshift on this computer runs a checkout by hand, which does not update itself: pull it there.' };
  if (kind === 'app') {
    // The app polls for the request every 2 s and removes it when it starts the update.
    const file = requestFile(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: Date.now() }));
    const until = Date.now() + (o.waitMs ?? 10_000);
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      if (!fs.existsSync(file)) return { exitCode: 0, output: JSON.stringify({ state: 'started' }), ms: Date.now() - started };
    }
    fs.rmSync(file, { force: true });
    return { exitCode: 1, output: '', ms: Date.now() - started, error: 'The Dreamshift app on this computer is not open: open it there, it updates itself.' };
  }
  const script = path.join(o.repo ?? REPO, 'scripts', 'update-mac.sh');
  const run =
    o.run ??
    ((sc: string) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        // --now hands the update to a launchd job of its own and returns: the service's restart cannot end it halfway.
        const p = spawn('/bin/bash', [sc, '--now'], { cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.setEncoding('utf8').on('data', (d: string) => (out = (out + d).slice(-4000)));
        p.stderr.setEncoding('utf8').on('data', (d: string) => (out = (out + d).slice(-4000)));
        const t = setTimeout(() => p.kill('SIGTERM'), 60_000);
        p.on('error', (e) => (clearTimeout(t), resolve({ code: null, out: e.message })));
        p.on('close', (code) => (clearTimeout(t), resolve({ code, out })));
      }));
  const r = await run(script);
  if (r.code !== 0) return { exitCode: r.code, output: clipEnd(r.out, 2000), ms: Date.now() - started, error: 'The update did not start on this computer.' };
  return { exitCode: 0, output: JSON.stringify({ state: 'started' }), ms: Date.now() - started };
}

/** What this computer can do, in its hello and its stats ("spawn": it runs whole task sessions for the server; "logins-bind":
 *  the logins helper here is the signed bundle; "logins-mint": it opens a sealed connector's sign-in for its own use). */
const capsHere = (): string[] => ['spawn', 'resume', 'mcp-relay', 'passkey', 'guard', 'guard-ask', 'guard-end', 'guard-pair2', 'guard-window', 'logins-ask', 'items', 'update-channel', 'macbrowser', 'chrome-store', ...(process.platform === 'darwin' || process.platform === 'linux' ? ['awake'] : []), ...(updateKind() ? ['update-now'] : []), ...(hasHelper() ? ['guard-set'] : []), ...(hasLoginsHelper() ? ['logins-key', 'logins-share'] : []), ...(canBindHere() ? ['logins-bind'] : []), ...(canMintHere() ? ['logins-mint'] : [])];
/** The update fields of the hello and the stats: the step of an update that runs, and whether a newer version is out. */
const availableNow = () => {
  const a = availableHere();
  return a === undefined ? {} : { available: a };
};
const updateNow = () => {
  const f = progressHere();
  return { ...(f ? { update: f } : {}), ...availableNow() };
};

/** ws(s)://host/macchannel for the server address. */
export { channelServer };
export const channelUrl = (server: string) => `${server.replace(/^http/, 'ws')}/macchannel`;

type State = 'off' | 'connecting' | 'waiting-for-ok' | 'connected' | 'offline';
const status: { state: State; server: string | null; error: string | null; since: number | null; runs: number } = { state: 'off', server: null, error: null, since: null, runs: 0 };
export const macAgentStatus = () => ({ ...status });

let ws: WebSocket | null = null;
/** This agent instance: the server sends a command again after a reconnect only to the instance that got it. */
const AGENT = randomUUID();
/** Sends on the channel that is open now (a command outlives the connection it came on). */
const sendNow = (m: unknown) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));

/** Questions to the server (askServer) waiting for its `answer`. */
const waiting = new Map<string, (m: Record<string, unknown> | null) => void>();

/** Asks the server over the channel (a `t` of its own) and waits for its answer; null without a connection or after `ms`. */
export function askServer(m: { t: string } & Record<string, unknown>, ms = 8_000): Promise<Record<string, unknown> | null> {
  if (status.state !== 'connected') return Promise.resolve(null);
  const id = randomUUID();
  return new Promise((resolve) => {
    const done = (r: Record<string, unknown> | null) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(r);
    };
    const timer = setTimeout(() => done(null), ms);
    timer.unref();
    waiting.set(id, done);
    if (ws?.readyState !== WebSocket.OPEN) return done(null);
    sendNow({ ...m, id });
  });
}

/** An MCP message of a task's agent that runs here for the server (index.ts /servermcp/): passed to the server, which
 *  checks the task's owner and token. Null without a connection or an answer (2 min: a tool call can take a while). */
export async function serverMcp(task: string, connector: string, token: string, body: unknown): Promise<Record<string, unknown> | null> {
  // A local process must not pile up waiting calls: the agents of a few tasks make far fewer at once.
  if (openMcp >= MAX_OPEN_MCP) return { error: 'Too many Dreamshift tool calls at once on this computer.', busy: true };
  openMcp++;
  try {
    // A tool can run for a long time (a card the person answers later, a login approval): the answer waits until the
    // channel closes (then null: the caller must not repeat the call, the server may have run it).
    return await askServer({ t: 'mcp', task, connector, token, body }, 12 * 3600_000);
  } finally {
    openMcp--;
  }
}
const MAX_OPEN_MCP = 64;
let openMcp = 0;

/**
 * The server's commands: running, or done with the result kept until the server acknowledges it. A reconnect does
 * not stop them: the result goes out on the new connection (caps "resume"). Kept results expire after KEEP_MS.
 */
type Job = { state: 'running' } | { state: 'done'; result: RunResult; at: number };
const jobs = new Map<string, Job>();
const KEEP_MS = 30 * 60_000;
export const _jobs = jobs;

function onJob(m: { t?: string; id?: string; resume?: unknown } & Record<string, unknown>) {
  const id = m.id as string;
  const known = jobs.get(id);
  if (known) {
    // Sent again after a reconnect: still running (its result comes when it ends), or done (send the result again).
    if (known.state === 'done') sendNow({ t: 'result', id, ...known.result });
    return;
  }
  // Mac guard: nothing runs without the iPhone's grant once one is paired (passkeys ask for Touch ID themselves;
  // chrome-install writes only this Mac's own copy of the extension plus the bridge URL and token, installChromeExtension;
  // chrome-store only opens the one Web Store address this Mac builds itself, openChromeStore).
  const ok = m.t === 'passkey' || m.t === 'chrome-install' || m.t === 'chrome-store' ? { ok: true as const } : allowed(m);
  if (!ok.ok) {
    const r: RunResult = { exitCode: null, output: '', ms: 0, error: ok.error };
    jobs.set(id, { state: 'done', result: r, at: Date.now() });
    sendNow({ t: 'result', id, ...r, guard: ok.scope });
    return;
  }
  jobs.set(id, { state: 'running' });
  status.runs++;
  busyChanged();
  void execute(m).then((r) => {
    const script = takeRestartMark();
    if (script) {
      restart = { script };
      r = { ...r, output: `${r.output}${r.output && !r.output.endsWith('\n') ? '\n' : ''}${RESTART_NOTE}` };
      // The server may never acknowledge (the channel stays down): the update still loads, a little later.
      restartTimer = setTimeout(() => restartNow('no acknowledgement'), RESTART_WAIT_MS);
      restartTimer.unref();
    }
    jobs.set(id, { state: 'done', result: r, at: Date.now() });
    busyChanged();
    sendNow({ t: 'result', id, ...r });
  });
}

/** What the server hears with the result of a command that asked for a restart. */
export const RESTART_NOTE = '[Dreamshift] The command restarts the Dreamshift service on this Mac. It restarts right after this result reached the server; the Mac channel is back a few seconds later.';
/** Where install.sh / restart.sh leave the restart for later (in the commands' environment as TASKDESK_RESTART_MARK). */
export const restartMark = () => path.join(homeData(), 'restart-after-run');
const RESTART_WAIT_MS = 5 * 60_000;
let restart: { script: string } | null = null;
let restartTimer: NodeJS.Timeout | null = null;
/** How the service restarts (tests replace it). */
let restarter = (script: string) => {
  const p = spawn('/bin/bash', [script, '--detached'], { cwd: os.homedir(), stdio: 'ignore', detached: true });
  p.on('error', (e) => console.log(`[mac channel] restart failed: ${e.message}`));
  p.unref();
};
export function _setRestarter(fn: (script: string) => void) {
  restarter = fn;
}

/** The mark a command left: the restart script to run (only scripts/restart-service.sh of a checkout). */
function takeRestartMark(): string | null {
  let text: string;
  try {
    text = fs.readFileSync(restartMark(), 'utf8').trim();
    fs.rmSync(restartMark(), { force: true });
  } catch {
    return null;
  }
  if (path.isAbsolute(text) && path.basename(text) === 'restart-service.sh' && fs.existsSync(text)) return text;
  return path.join(REPO, 'scripts', 'restart-service.sh');
}

function restartNow(why: string) {
  if (!restart) return;
  const { script } = restart;
  restart = null;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  console.log(`[mac channel] restarting the service (${why})`);
  restarter(script);
}

function pruneJobs() {
  for (const [id, j] of jobs) if (j.state === 'done' && Date.now() - j.at > KEEP_MS) jobs.delete(id);
}
let stopped = false;
let retry = 2_000;
let timer: NodeJS.Timeout | null = null;

/** How often the agent looks for a server while none is known yet. */
let waitMs = 5_000;
/** Tests: look for a server sooner. */
export function _setServerWait(ms: number) {
  waitMs = ms;
}

export function startMacAgent() {
  stopped = false;
  if (timer) clearTimeout(timer);
  timer = null;
  const server = channelServer();
  status.server = server;
  if (!server) {
    // The service often starts before the app saves or joins a server (first setup): look again until it has one.
    // The channel switched off on purpose (TASKDESK_MAC_CHANNEL=off) stays off.
    if (process.env.TASKDESK_MAC_CHANNEL === 'off') return;
    timer = setTimeout(() => {
      if (!stopped) startMacAgent();
    }, waitMs);
    timer.unref();
    return;
  }
  // A mark from before this start is old: this start already loaded what it was for.
  fs.rmSync(restartMark(), { force: true });
  connect(server);
}

/** Tests: the channel drops like on a network change (no close frame); the agent reconnects by itself. */
/** The stats of the live channel (every 60 s); tests send them at once. */
/** Cua Driver on this Mac for the server's setup checklist (setupitems.ts `serverCuaState`): its two macOS switches.
 *  Runs only after the server tells this channel that computer use is on (`cuaAllowed` in `ready` / `ping`), never
 *  before the person's yes (#1046: even read-only status attributes app access to Dreamshift). Not a cap: `cua` there
 *  means the computer channel may start `cua-driver mcp` (Windows and Linux, computercua.ts), which a Mac does through
 *  its own service. */
let cuaAllowed = false;
let cuaLast: { at: number; value: { cua: { accessibility: boolean; screenRecording: boolean } } } | null = null;
const CUA_EVERY_MS = 5 * 60_000;
const CUA_TIMEOUT_MS = 5_000;
async function cuaHere(): Promise<{ cua?: { accessibility: boolean; screenRecording: boolean } | null }> {
  if (!cuaAllowed) return { cua: null };
  // Once both switches are on, ask at most every 5 minutes (stats go every minute); while missing or off, check each
  // minute so an install or granted permission ticks the checklist quickly.
  if (cuaLast && Date.now() - cuaLast.at < CUA_EVERY_MS) return cuaLast.value;
  let timedOut = false;
  try {
    const p = await Promise.race([
      cuaPermissions(),
      new Promise<null>((r) => setTimeout(() => { timedOut = true; r(null); }, CUA_TIMEOUT_MS)),
    ]);
    if (timedOut || !p) return {};
    if (p.installed) {
      const value = { cua: { accessibility: p.accessibility, screenRecording: p.screenRecording } };
      cuaLast = p.accessibility && p.screenRecording ? { at: Date.now(), value } : null;
      return value;
    }
  } catch {
    // reported as not there
  }
  cuaLast = null;
  return { cua: null };
}

/** Keep awake on this computer for the server's setup checklist (setupitems.ts `serverAwakeState`): `on` while this
 *  computer's own switches hold it awake for the server's sessions (Settings › Your computer here: keep awake, and
 *  "Also while the server runs chats here"), `ready` once it may (the pmset sudoers rule on macOS, polkit on Linux).
 *  A ready one is asked again at most every 5 minutes (`sudo -n -l` runs each time otherwise). */
let awakeLast: { at: number; ready: boolean } | null = null;
function awakeHere(): { awake: { on: boolean; ready: boolean } } | Record<string, never> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return {};
  try {
    const s = getSettings();
    if (!awakeLast || Date.now() - awakeLast.at >= CUA_EVERY_MS) awakeLast = { at: Date.now(), ready: awakeReady() };
    return { awake: { on: s.keepAwake && s.awakeServer, ready: awakeLast.ready } };
  } catch {
    return {};
  }
}

/** Settings › Your computer › Keep awake on the server (POST /api/mac/awake): turns keep awake for server work on or off
 *  here and updates the sleep lock at once. Turning on ensures keepAwake, awakeServer and awakeComputerUse are all on so
 *  the computer actually stays awake; turning off stops server-triggered wake holds without affecting local-only chats. */
function awakeSetHere(wanted: unknown): { ok: true; awake: { on: boolean; ready: boolean } } | { ok: false; error: string } {
  if (typeof wanted !== 'boolean') return { ok: false, error: 'on must be true or false' };
  if (process.platform !== 'darwin' && process.platform !== 'linux') return { ok: false, error: 'Keep awake is not supported on this computer.' };
  try {
    // Only the server part: the Mac's own "while an agent uses apps" switch stays as the person set it there.
    saveSettings(wanted ? { keepAwake: true, awakeServer: true } : { awakeServer: false });
    awakeSettingChanged();
    awakeLast = null;
    const cur = awakeHere();
    return { ok: true, awake: 'awake' in cur ? cur.awake : { on: wanted, ready: false } };
  } catch {
    return { ok: false, error: 'Keep awake could not be saved on this computer.' };
  }
}

/** Apple's on-device speech to text on this Mac (macOS 26, speech/apple.ts): the Mac app dictates with it by itself
 *  while it shows a server, so the server's checklist item `dictation` counts it (routes/setup.ts). A stat only. */
function speechHere(): { appleSpeech?: true } {
  try {
    return appleSpeechHelper() ? { appleSpeech: true } : {};
  } catch {
    return {};
  }
}

let sendStats: () => Promise<void> = async () => {};
export const _sendStats = () => sendStats();
export function _dropChannel() {
  ws?.terminate();
}

export function stopMacAgent() {
  stopped = true;
  if (timer) clearTimeout(timer);
  ws?.close();
  ws = null;
  status.state = 'off';
}

/** The agent CLIs ready on this computer (electron/agentsready.cjs), for the hello and stats once the server named them. */
const agents = agentsCheck();
const agentsNow = () => {
  const a = agents.now();
  return a ? { agents: a } : {};
};

/** The Mac app's Chrome relay port on the Dreamshift network, for the hello and stats (linkedserver.ts meshChromePort). */
const chromePortHere = (server: string) => {
  const port = meshChromePort(server);
  return port ? { chromePort: port } : {};
};

/** The server this channel is connected to now: a login the phone app sends (macBrowserOp) goes there. */
let connectedServer = '';

/**
 * The Dreamshift Chrome for the phone app (Settings › Agent browser, through the server: routes/browser.ts and
 * macchannel.ts macBrowserOnMac): the same calls as this computer's own Settings (routes/browser.ts `macbrowser`), run
 * here. A login goes to the server the channel is connected to, never to an address the server names. Changing the
 * server or SSH address stays on this computer. Exported for the tests.
 */
export async function macBrowserOp(m: { op?: unknown; site?: unknown; on?: unknown }, server = connectedServer): Promise<unknown> {
  const state = async () => ({ ...(await macBrowserStatus()), appServer: true });
  switch (m.op) {
    case 'status':
      return state();
    case 'sites':
      return listSites();
    case 'preview':
      return previewLogin(typeof m.site === 'string' ? m.site : '');
    case 'open':
      await openChrome();
      return state();
    case 'send': {
      if (!server) throw new Error('This computer is not connected to a Dreamshift server.');
      return sendToServer(typeof m.site === 'string' ? m.site : '', 'default', fetch, sendTarget({ ...macBrowserConf(), server: '' }, server, meshHeaders));
    }
    case 'share':
      if (m.on === true) await startShare();
      else stopShare();
      return state();
    default:
      throw new Error('Unknown Dreamshift Chrome call. Update Dreamshift on this computer.');
  }
}

function connect(server: string) {
  connectedServer = server;
  cuaAllowed = false;
  cuaLast = null;
  status.state = 'connecting';
  // A server on the Dreamshift network: through the Mac app's proxy, with its secret (linkedserver.ts meshHeaders).
  const sock = new WebSocket(channelUrl(server), { headers: { 'x-taskdesk': '1', ...meshHeaders(server) }, handshakeTimeout: 15_000, maxPayload: 4 * 1024 * 1024 });
  ws = sock;
  const send = (m: unknown) => sock.readyState === sock.OPEN && sock.send(JSON.stringify(m));
  let stats: NodeJS.Timeout | null = null;
  let progress: NodeJS.Timeout | null = null;
  let lastFeed = '';
  // Heartbeat: a server restart behind the network node's serve can leave this socket open with nobody behind it, and no
  // close ever comes. Nothing from the server within 30 s ends it, so the reconnect below runs. Anything counts: a
  // WebSocket pong, or any message (the server sends its own `ping` message every 25 s). The node's serve does not
  // always pass WebSocket pongs on; counting only them dropped the channel after every 60 s (02.12.2026).
  let alive = true;
  let beat: NodeJS.Timeout | null = null;
  sock.on('pong', () => (alive = true));
  sock.on('open', () => {
    beat = setInterval(() => {
      if (!alive) return sock.terminate();
      alive = false;
      sock.ping();
    }, 30_000);
    beat.unref();
    retry = 2_000;
    status.error = null;
    // caps "spawn": this Mac runs whole task sessions for the server (procs below). "logins-bind": the logins helper
    // here is the signed bundle (asked first, at most 3 s).
    void Promise.race([refreshBind().catch(() => false), new Promise((r) => setTimeout(r, 3_000))]).then(() => send({ t: 'hello', ...awakeHere(), ...speechHere(), host: process.env.TASKDESK_MAC_NAME || os.hostname().replace(/\.local$/, ''), label: displayNameHere(), version: process.env.npm_package_version || pkgVersion() || '', commit: running()?.commit.slice(0, 7), channel: thisComputerChannel(), agent: AGENT, platform: process.platform, caps: capsHere(), guard: guardInfo(), home: os.homedir(), port: Number(process.env.TASKDESK_PORT ?? 5270), node: process.execPath, ...machine(), claude: claudeHere(), ...agentsNow(), ...chromePortHere(server), ...updateNow() }));
    // The stats carry the caps too: a helper replaced while the channel stays (install.sh swaps the signed logins helper
    // without a service restart) changes them, and the server must know (logins-mint: Touch ID for sealed sign-ins).
    sendStats = () => refreshBindIfChanged().then(() => cuaHere()).then((cua) => void send({ t: 'stats', ...cua, ...awakeHere(), ...speechHere(), ...machine(), caps: capsHere(), channel: thisComputerChannel(), claude: claudeHere(), ...agentsNow(), ...chromePortHere(server), ...updateNow() }));
    stats = setInterval(() => void sendStats(), 60_000);
    // An update's steps (started here, from the phone, or by the Mac's own Update Now) go to the server as they come.
    lastFeed = JSON.stringify(progressHere());
    progress = setInterval(() => {
      const f = progressHere();
      const k = JSON.stringify(f);
      if (k === lastFeed) return;
      lastFeed = k;
      send({ t: 'update-progress', update: f, ...availableNow() });
    }, 2_000);
    progress.unref();
    stats.unref();
  });
  sock.on('message', (raw) => {
    alive = true;
    let m: { t?: string; id?: string; resume?: unknown; command?: string; cwd?: string; name?: string; args?: unknown; timeoutMs?: number; argv?: unknown; script?: unknown; env?: unknown; d?: unknown; signal?: unknown; grant?: unknown };
    try {
      m = JSON.parse(String(raw));
    } catch {
      return;
    }
    // The server's ping: answered, so the server hears from this Mac every 25 s, not only with the stats each minute.
    if (m.t === 'ping') {
      const nextAllowed = (m as { cuaAllowed?: unknown }).cuaAllowed;
      if (typeof nextAllowed === 'boolean' && nextAllowed !== cuaAllowed) {
        cuaAllowed = nextAllowed;
        cuaLast = null;
        void sendStats();
      }
      return send({ t: 'pong' });
    }
    if (m.t === 'pending') status.state = 'waiting-for-ok';
    else if (m.t === 'ready') {
      status.state = 'connected';
      status.since = Date.now();
      cuaAllowed = (m as { cuaAllowed?: unknown }).cuaAllowed === true;
      cuaLast = null;
      console.log(`[mac channel] connected to ${server}`);
      // Results that finished while the channel was down (the server acknowledges each).
      pruneJobs();
      for (const [id, j] of jobs) if (j.state === 'done') send({ t: 'result', id, ...j.result });
      // The agent commands the server may start here (agentready.ts): checked now, the answer goes out at once.
      const named = (m as { agents?: unknown }).agents;
      if (Array.isArray(named)) void agents.setBins(named).then(() => sendStats(), () => {});
      else if (cuaAllowed) void sendStats();
      // Item vaults (macitemlogins.ts): the phone key from the server, then the sync.
      startItems(sendNow);
    } else if ((m.t === 'run' || m.t === 'action' || m.t === 'passkey' || m.t === 'chrome-install' || m.t === 'chrome-store' || m.t === 'macbrowser') && typeof m.id === 'string') onJob(m as Parameters<typeof onJob>[0]);
    // Mac guard (macguardmac.ts): pairing with the iPhone (confirmed here), and the grants it signed.
    // Pairing (v2): first the phone's commitment, answered with this Mac's logins key (made now if there is none) and
    // a nonce; then the pairing itself, whose one code covers both keys (macguardmac.ts).
    else if (m.t === 'guard-pair-begin' && typeof m.id === 'string') {
      const id = m.id;
      const commit = (m as { commit?: unknown }).commit;
      void loginsKeyForPairing().then((loginsKey) => send({ t: 'guard-result', id, ...pairBegin(commit, loginsKey) }));
    } else if (m.t === 'guard-pair' && typeof m.id === 'string') {
      const id = m.id;
      const p = m as { publicKey?: unknown; nonce?: unknown };
      void pair(p.publicKey, undefined, p.nonce).then((r) => send({ t: 'guard-result', id, ...r, guard: guardInfo() }));
    } else if ((m.t === 'guard-grant' || m.t === 'guard-revoke' || m.t === 'guard-unpair') && typeof m.id === 'string') {
      const g = m as { text?: unknown; signature?: unknown };
      const r = m.t === 'guard-grant' ? addGrant(g.text, g.signature) : m.t === 'guard-revoke' ? revokeGrant(g.text, g.signature) : unpair(g.text, g.signature);
      send({ t: 'guard-result', id: m.id, ...r, guard: guardInfo() });
    }
    // End now from the person's app: only takes a grant away, so no signature (macguardmac.ts endGrantHere).
    else if (m.t === 'guard-end' && typeof m.id === 'string') send({ t: 'guard-result', id: m.id, ...endGrantHere((m as { grant?: unknown }).grant), guard: guardInfo() });
    // The person's own steps here (the app's switch, ⌘K): the guard on or off, forget the paired iPhone. The server
    // only asks; the Touch ID dialog here decides (macguardmac.ts setGuardHere, forgetPhoneHere).
    else if ((m.t === 'guard-set' || m.t === 'guard-forget') && typeof m.id === 'string') {
      const id = m.id;
      void (m.t === 'guard-set' ? setGuardHere((m as { on?: unknown }).on) : forgetPhoneHere()).then((r) => send({ t: 'guard-result', id, ...r, guard: guardInfo() }));
    }
    // How long one approval here lasts (⇧D): the computer's own setting. No Touch ID for it: the sheet of each approval
    // names the time, so the person sees what they approve.
    else if (m.t === 'guard-window' && typeof m.id === 'string') send({ t: 'guard-result', id: m.id, ...setWindowHere((m as { minutes?: unknown }).minutes), guard: guardInfo() });
    // The person picked this computer's own update channel on their phone or the web (POST /api/mac/update-channel):
    // the file update-mac.sh follows, like POST /api/update-channel here. Not a job: no command runs, it only picks
    // which of the releases of this install's own origin comes next.
    else if (m.t === 'update-channel' && typeof m.id === 'string') send({ t: 'guard-result', id: m.id, ...channelHere((m as { channel?: unknown }).channel) });
    // Settings › Your computer › Keep awake on the server (POST /api/mac/awake): switches keep awake for server work here.
    else if (m.t === 'awake' && typeof m.id === 'string') send({ t: 'guard-result', id: m.id, ...awakeSetHere((m as { on?: unknown }).on) });
    // Asked here too (Touch ID): the open request, and its end when the iPhone answered first.
    else if (m.t === 'guard-ask') {
      askHere(m as Parameters<typeof askHere>[0], (a) => sendNow({ t: 'guard-local', ...a }));
    } else if (m.t === 'guard-dismiss') dismissHere(m.id);
    // This computer as a device of its own (loginsmac.ts): its logins key for the person's vaults, and linking's half
    // here: the vaults only this computer holds, sealed to the phone this computer trusts (the guard pairing).
    else if (m.t === 'logins-key' && typeof m.id === 'string') {
      const id = m.id;
      void registerHere((m as { rebind?: unknown }).rebind === true).then((r) => send({ t: 'guard-result', id, ...r }));
    } else if (m.t === 'logins-share' && typeof m.id === 'string') {
      const id = m.id;
      const phoneKey = trustedLoginsKey((m as { key?: unknown }).key);
      if (!phoneKey) send({ t: 'guard-result', id, ok: false, error: 'This computer trusts no phone key: pair the phone with it first.' });
      else void shareHere(m as Record<string, unknown>, phoneKey).then((r) => send({ t: 'guard-result', id, ...r }));
    }
    // Website logins (loginsmac.ts): requests approved here with Touch ID.
    else if (m.t === 'logins-ask') loginsAskHere(m as Record<string, unknown>, (a) => sendNow({ t: 'logins-local', ...a }), sendNow);
    else if (m.t === 'logins-claimed' || m.t === 'logins-remint' || m.t === 'logins-forget') loginsMintHere(m as Record<string, unknown>, sendNow);
    else if (m.t === 'logins-dismiss') (loginsDismissHere(m.id), dismissAsk(m.id));
    // Item vaults (macitemlogins.ts): this Mac reads and writes them, only for signed or Touch ID approvals.
    else if (m.t === 'items-config') {
      if (setConfig(m as Record<string, unknown>)) {
        void shareWithPhone(m as Record<string, unknown>, sendNow);
        if (configDue()) void syncNow(sendNow);
      } else console.log('[items] the server sent no person: no sync');
    } else if ((m.t === 'items-read' || m.t === 'items-change' || m.t === 'items-run') && typeof m.id === 'string') {
      const id = m.id;
      void (m.t === 'items-read' ? onRead(m as Record<string, unknown>) : m.t === 'items-run' ? onRun(m as Record<string, unknown>, sendNow) : onChange(m as Record<string, unknown>, sendNow)).then((r) => sendNow({ t: 'items-result', id, ...r }));
    } else if (m.t === 'items-ask') void onAsk(m as Record<string, unknown>, sendNow);
    // A change the iPhone made itself: read that vault's list now (no secrets leave this Mac).
    // The person removed a vault: its token leaves this computer, its sync stops.
    else if (m.t === 'items-forget') {
      const { vault, before } = m as Record<string, unknown>;
      if (typeof vault === 'string' && vault.length <= 80 && typeof before === 'number')
        void forgetVault(vault, before).then((gone) => gone && sendNow({ t: 'items-sync', vaults: [], changeable: changeable() }));
    } else if (m.t === 'items-sync-now') {
      const v = (m as Record<string, unknown>).vault;
      if (typeof v === 'string' && v.length <= 80) void syncNow(sendNow, v);
    }
    else if (m.t === 'answer' && typeof m.id === 'string') waiting.get(m.id)?.(m as Record<string, unknown>);
    else if (m.t === 'ack' && typeof m.id === 'string') {
      if (jobs.get(m.id)?.state === 'done') jobs.delete(m.id);
      // Restart once every command ended and the server has all results (the restart would lose the others).
      if (restart && jobs.size === 0) restartNow('result delivered');
    } else if (status.state === 'connected' && typeof m.id === 'string') onProc(m.id, m, send);
  });
  sock.on('unexpected-response', (_req, res) => {
    status.error = `The server refused the channel (HTTP ${res.statusCode}).`;
    // Handling this event takes over ws's default handshake cleanup. End the attempt so close schedules a retry.
    sock.terminate();
  });
  sock.on('error', (e) => {
    status.error ??= e.message;
  });
  sock.on('close', (code) => {
    if (stats) clearInterval(stats);
    if (progress) clearInterval(progress);
    if (beat) clearInterval(beat);
    // Nothing runs on without the server: every process it started ends (the session can be resumed later).
    endProcs();
    if (ws !== sock) return;
    // Questions to the server get no answer on this socket any more.
    for (const done of [...waiting.values()]) done(null);
    ws = null;
    status.state = 'offline';
    status.since = null;
    if (code === 4403) status.error = 'The server did not allow this Mac.';
    if (stopped) return;
    timer = setTimeout(() => reconnect(server), retry);
    timer.unref();
    retry = Math.min(retry * 2, maxRetry(server));
  });
}

/**
 * The address a reconnect goes to: the one saved now (read again each time), else the last one. On the Dreamshift
 * network the address is the desktop app's proxy, http://127.0.0.1:<port> from server.json, and an app that restarts
 * (an update) may take another port when the last run's helper still holds the old one: a reconnect to the old port
 * would never reach the server again (#919).
 */
export function reconnectTarget(last: string, saved: string | null): string {
  return saved ?? last;
}

/** The longest wait between reconnects: short for the app's proxy on this computer (a refused connect costs nothing
 *  and the app is back within seconds after a restart), a minute for a server out on the network. */
export function maxRetry(server: string): number {
  return /^https?:\/\/127\.0\.0\.1:\d+$/.test(server) ? 10_000 : 60_000;
}

function reconnect(last: string) {
  if (stopped) return;
  const next = reconnectTarget(last, channelServer());
  if (next !== last) {
    console.log(`[mac channel] the server's address changed: ${last} -> ${next}`);
    status.server = next;
    retry = 2_000;
  }
  connect(next);
}

export type RunResult = { exitCode: number | null; output: string; ms: number; error?: string };

const CHROME_EXT_FILES = ['manifest.json', 'background.js', 'config.js'] as const;
const CHROME_EXT_SRC = path.join(REPO, 'chrome-extension', 'extension');

/** The two values the server may set in config.js: a loopback address (the desktop app's relay
 *  ws://127.0.0.1:<port>/chromebridge/v2, or a service on this machine at ws://127.0.0.1/chromebridge; never a remote
 *  one) and a hex pairing token. Anything else in the server's config.js is ignored: this computer writes config.js
 *  itself from these two values. */
export function chromeConfigFrom(cfg: unknown): { server: string; token: string } {
  const text = typeof cfg === 'string' ? cfg : '';
  const server = /server:\s*"(ws:\/\/127\.0\.0\.1:\d{4,5}\/chromebridge\/v2|ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/chromebridge)"/.exec(text)?.[1];
  if (!server) throw new Error('config.js must point to a /chromebridge endpoint');
  const token = /token:\s*"([A-Za-z0-9_-]{32,128})"/.exec(text)?.[1];
  if (!token) throw new Error('config.js has no valid pairing token');
  return { server, token };
}

/** Installs the Dreamshift Chrome Bridge unpacked extension into `~/.taskdesk/chrome-extension` (0700 dir, 0600 config.js).
 *  The extension's code (manifest.json, background.js) comes from this computer's own Dreamshift copy, never from the
 *  server: the extension can drive every tab, so a server must not be able to change its code without the Mac guard.
 *  From the server only the bridge URL and the token are taken (config.js is rebuilt here). When `openChrome` is true,
 *  opens `chrome://extensions` in Chrome and reveals the folder in Finder so the person can load it in one step. */
export function installChromeExtension(
  files: unknown,
  openChrome = false,
  baseDir = path.join(homeData(), 'chrome-extension'),
  srcDir = CHROME_EXT_SRC,
): { dir: string; openedChrome: boolean; hasChrome: boolean } {
  if (!files || typeof files !== 'object') throw new Error('missing extension files');
  const map = files as Record<string, unknown>;
  const keys = Object.keys(map);
  if (keys.length !== CHROME_EXT_FILES.length || !CHROME_EXT_FILES.every((k) => typeof map[k] === 'string')) {
    throw new Error('extension bundle must contain manifest.json, background.js and config.js');
  }
  const { server, token } = chromeConfigFrom(map['config.js']);
  // Every file of this computer's own copy (popup, confirm page, icons too), plus config.js rebuilt from URL and token.
  const own: Record<string, Buffer | string> = {};
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile() && r !== 'config.js' && r !== 'config.example.js' && !e.name.startsWith('.')) own[r] = fs.readFileSync(path.join(dir, e.name));
    }
  };
  walk(srcDir, '');
  own['config.js'] = `export const CONFIG = {\n  server: ${JSON.stringify(server)},\n  token: ${JSON.stringify(token)},\n};\n`;
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(baseDir, 0o700);
  for (const [k, content] of Object.entries(own)) {
    const mode = k === 'config.js' ? 0o600 : 0o644;
    const target = path.join(baseDir, k);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, content, { mode });
    fs.chmodSync(target, mode);
  }
  // Chrome by name on purpose: this installs the Dreamshift Chrome extension (Your Chrome, server/chromebridge.ts), which
  // only Chrome loads (chrome://extensions). Without Chrome it only writes the files and says so (hasChrome false).
  const hasChrome = process.platform === 'darwin' && fs.existsSync('/Applications/Google Chrome.app');
  let openedChrome = false;
  if (openChrome && process.platform === 'darwin') {
    if (hasChrome) {
      try {
        spawn('/usr/bin/open', ['-a', 'Google Chrome', 'chrome://extensions'], { detached: true, stdio: 'ignore' }).unref();
        openedChrome = true;
      } catch {}
    }
    try {
      spawn('/usr/bin/open', ['-R', baseDir], { detached: true, stdio: 'ignore' }).unref();
    } catch {}
  }
  return { dir: baseDir, openedChrome, hasChrome };
}

/** Opens `url` in Google Chrome here (in /Applications or ~/Applications), else in the default browser. */
function openInChrome(url: string): { openedChrome: boolean; hasChrome: boolean } {
  const app = ['/Applications/Google Chrome.app', path.join(os.homedir(), 'Applications', 'Google Chrome.app')].find((a) => fs.existsSync(a));
  spawn('/usr/bin/open', app ? ['-a', app, url] : [url], { detached: true, stdio: 'ignore' }).unref();
  return { openedChrome: !!app, hasChrome: !!app };
}
let storeOpener = openInChrome;
/** The tests' stand-in for `open`. */
export function setStoreOpener(f: typeof openInChrome) {
  storeOpener = f;
}

/** The phone app's "Open on my computer" (macchannel.ts openChromeStoreOnMac): the Dreamshift extension's page in the
 *  Chrome Web Store, in Chrome here. The server sends only the extension's id; the address is built here, so nothing
 *  but that one store page can open. Adding the extension is Chrome's own button on that page. */
export function openChromeStore(ext: unknown): { url: string; openedChrome: boolean; hasChrome: boolean } {
  if (typeof ext !== 'string' || !/^[a-p]{32}$/.test(ext)) throw new Error('not a Chrome extension id');
  const url = `https://chromewebstore.google.com/detail/${ext}`;
  return { url, ...storeOpener(url) };
}

/** One job from the server. Exported for the tests. */
export async function execute(m: { t?: string; command?: string; cwd?: string; name?: string; args?: unknown; timeoutMs?: number; origin?: unknown; op?: unknown; publicKey?: unknown; files?: unknown; openChrome?: unknown; ext?: unknown }): Promise<RunResult> {
  const started = Date.now();
  const timeoutMs = Math.min(Math.max(Number(m.timeoutMs) || 600_000, 1_000), 600_000);
  try {
    // A passkey request of the server browser: confirmed in the Dreamshift Chrome here (macbrowser.ts, passkey.ts).
    if (m.t === 'passkey') return { exitCode: 0, output: await relayPasskey(m, timeoutMs), ms: Date.now() - started };
    // The Dreamshift Chrome from the phone app (macBrowserOp; the guard asked first for send and share, scopeOf).
    if (m.t === 'macbrowser') return { exitCode: 0, output: JSON.stringify(await macBrowserOp(m as { op?: unknown; site?: unknown; on?: unknown })), ms: Date.now() - started };
    // One-click Chrome bridge extension install/update (triggered by the person in Settings › Your computer).
    if (m.t === 'chrome-store') return { exitCode: 0, output: JSON.stringify(openChromeStore(m.ext)), ms: Date.now() - started };
    if (m.t === 'chrome-install') {
      const res = installChromeExtension(m.files, m.openChrome === true);
      return { exitCode: 0, output: JSON.stringify(res), ms: Date.now() - started };
    }
    if (m.t === 'run') {
      if (typeof m.command !== 'string' || !m.command.trim()) return { exitCode: null, output: '', ms: 0, error: 'empty command' };
      const r = await run(process.env.SHELL || '/bin/zsh', ['-lc', m.command], cwdOf(m.cwd), timeoutMs, started);
      awakeLast = null; // a command may just have added the keep awake rule (the setup card's): look again at the next stats
      return r;
    }
    const checked = checkAction({ name: m.name, args: m.args });
    if ('error' in checked) return { exitCode: null, output: '', ms: 0, error: checked.error };
    const a = checked.action;
    // This computer's own Dreamshift data (tasks, chats, memory; linkedserver.ts) stays on this computer.
    const at = (f: string) => samePath(expand(a.args!.path), f);
    const refused = a.name === 'file.read' || a.name === 'file.write' ? (at(guardFile()) ? 'The Mac guard file stays on this Mac.' : at(loginsKeyFile()) ? 'The logins key file stays on this Mac.' : at(tokensFile()) ? 'The 1Password tokens stay on this Mac.' : at(doneFile()) ? 'The list of changes this Mac ran stays on this Mac.' : refuseLocalData(expand(a.args!.path))) : null;
    if (refused) return { exitCode: 1, output: '', ms: Date.now() - started, error: refused };
    if (a.name === 'file.read') {
      const file = expand(a.args!.path);
      const st = fs.statSync(file);
      if (!st.isFile()) return { exitCode: 1, output: '', ms: Date.now() - started, error: 'not a file' };
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(st.size, FILE_MAX));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      return { exitCode: 0, output: buf.toString('utf8') + (st.size > FILE_MAX ? `\n… (${st.size - FILE_MAX} more bytes)` : ''), ms: Date.now() - started };
    }
    if (a.name === 'file.write') {
      const file = expand(a.args!.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, a.args!.content);
      return { exitCode: 0, output: `Wrote ${Buffer.byteLength(a.args!.content)} bytes to ${file}`, ms: Date.now() - started };
    }
    // Update now from the person's phone or the web (POST /api/mac/update): this install's own update, no shell.
    if (a.name === 'taskdesk.update') return await updateHere();
    const argv = actionArgv(a);
    if (!argv || !ACTIONS[a.name]) return { exitCode: null, output: '', ms: 0, error: 'unknown action' };
    return await run(path.join(KIT_BIN, 'dreamshift'), argv, os.homedir(), timeoutMs, started, outputMaxOf(a.name));
  } catch (e) {
    return { exitCode: 1, output: '', ms: Date.now() - started, error: (e as Error).message };
  }
}

function expand(p: string): string {
  const full = p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
  if (!path.isAbsolute(full)) throw new Error('Use an absolute path (or ~/…).');
  return full;
}

function cwdOf(cwd?: string): string {
  try {
    const d = cwd ? expand(cwd) : os.homedir();
    return fs.statSync(d).isDirectory() ? d : os.homedir();
  } catch {
    return os.homedir();
  }
}

function run(bin: string, args: string[], cwd: string, timeoutMs: number, started: number, max = OUTPUT_MAX): Promise<RunResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: [KIT_BIN, '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':'), TASKDESK_MAC_CHANNEL_RUN: '1', TASKDESK_RESTART_MARK: restartMark() };
    // Never the service's own sockets: a test instance started here must not bind them (env.ts).
    delete env.TASKDESK_SOCKET;
    delete env.TASKDESK_ADMIN_SOCKET;
    // Its own process group: a command that restarts this service (install.sh unloads and loads the launchd job) is
    // not killed with it and can finish; a timeout stops the whole group.
    const p = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    const add = (d: string) => {
      out = (out + d).slice(-max * 2);
    };
    p.stdout.setEncoding('utf8').on('data', add);
    p.stderr.setEncoding('utf8').on('data', add);
    const t = setTimeout(() => killGroup(p, 'SIGTERM'), timeoutMs);
    p.on('error', (e) => {
      clearTimeout(t);
      resolve({ exitCode: null, output: out.slice(-max), ms: Date.now() - started, error: e.message });
    });
    p.on('close', (code, signal) => {
      clearTimeout(t);
      resolve({ exitCode: code ?? null, output: out.slice(-max), ms: Date.now() - started, ...(signal ? { error: `stopped (${signal})${Date.now() - started >= timeoutMs ? ' after the time limit' : ''}` } : {}) });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Processes for the server: the Claude Code session of a task that runs on this Mac (server: macplace.ts), and
// Dreamshift's own short steps for it (is the folder there, clone it, copy a file for a card). The server starts them
// only for its owner's task on this paired Mac. Each runs in its own process group, so a stop ends all it started;
// while one runs, keep awake holds the Mac awake.

const procs = new Map<string, ChildProcess>();
/** Of the service's environment, never these into a session here (a key or another Claude folder would win). */
const DROP = /^(ANTHROPIC_[A-Z_]+|CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_ENTRYPOINT|TASKDESK_[A-Z_]+|npm_[a-z_]+|NODE_OPTIONS)$/;
/** What the server may set (ANTHROPIC_API_KEY: another provider's key for one session, like the Claude token). */
const ENV_OK = /^(ANTHROPIC_MODEL|ANTHROPIC_API_KEY|CLAUDE_CODE_[A-Z_]+|CLAUDE_AGENT_SDK_VERSION|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE|MAX_THINKING_TOKENS|TASKDESK_SESSION|TASKDESK_TASK|TASKDESK_BOT_LEVEL)$/;
/** Another agent's session (kind `agent`: Antigravity, an ACP agent; runner.ts computerAcp) also gets its own key and
 *  fixed settings (GEMINI_API_KEY, GOOSE_MODE, …), never what decides which programs run or how. */
const AGENT_ENV_OK = /^[A-Z][A-Z0-9_]{0,63}$/;
const AGENT_ENV_NO = /^(PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|NODE_OPTIONS|NODE_PATH|LD_[A-Z_]+|DYLD_[A-Z_]+|BASH_ENV|ENV|ZDOTDIR|IFS|PS4)$/;
export const agentEnvOk = (k: string) => AGENT_ENV_OK.test(k) && !AGENT_ENV_NO.test(k) && !DROP.test(k);

/** Memory, CPU and disk for the server's sidebar line. With the 5 s samples (system.ts) the same numbers as this
 *  Mac's own footer: memory from the kernel's pressure level, CPU over the last minute, free disk of the home volume. */
function machine() {
  const MB = 2 ** 20;
  const s = lastSystem();
  const memTotalMb = Math.round(os.totalmem() / MB);
  return {
    memTotalMb,
    memAvailableMb: s?.memTotal ? Math.round((s.memTotal - s.memUsed) / MB) : availableMb(),
    cpus: os.availableParallelism(),
    load: Math.round(os.loadavg()[0] * 100) / 100,
    ...(s ? { cpuPct: s.cpuAvg, ...(s.total ? { diskFree: s.free, diskTotal: s.total } : {}) } : {}),
  };
}

/** Sessions and running commands keep the Mac awake (keep awake, ⇧W): a command must not stop when the lid closes.
 *  Tool processes (Cua Driver, the Mac's Chrome tools) are shared and live on: they keep it awake only while used, by a
 *  lease that every request and answer renews and that ends a minute after the last one or at exit (awakelease.ts). */
type Proc = ChildProcess & { session?: boolean; tool?: boolean };
const leases = new Leases();
let leaseTimer: NodeJS.Timeout | null = null;
const busyChanged = () => {
  const now = Date.now();
  setChannelBusy(
    [...procs.values()].filter((p) => (p as Proc).session && !(p as Proc).tool).length + [...jobs.values()].filter((j) => j.state === 'running').length,
    leases.active(now),
  );
  if (leaseTimer) clearTimeout(leaseTimer);
  const next = leases.nextEnd(now);
  leaseTimer = next === null ? null : setTimeout(busyChanged, next - now + 50);
  leaseTimer?.unref();
};
const used = (id: string) => {
  if (leases.touch(id, Date.now())) busyChanged();
};

function killGroup(p: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (p.pid) process.kill(-p.pid, signal);
  } catch {
    try {
      p.kill(signal);
    } catch {
      // gone
    }
  }
}

function endProcs() {
  for (const p of procs.values()) {
    killGroup(p, 'SIGTERM');
    setTimeout(() => killGroup(p, 'SIGKILL'), 5_000).unref();
  }
}

/** spawn / stdin / stdin-end / kill from the server. Exported for the tests. */
export function onProc(id: string, m: { t?: string; kind?: unknown; argv?: unknown; script?: unknown; cwd?: string; env?: unknown; d?: unknown; signal?: unknown; grant?: unknown }, send: (m: unknown) => void) {
  if (m.t === 'spawn') {
    if (procs.has(id)) return;
    const ok = allowed(m as Parameters<typeof allowed>[0]);
    if (!ok.ok) return send({ t: 'exit', id, code: null, error: ok.error, guard: ok.scope });
    const argv = Array.isArray(m.argv) ? m.argv.filter((a): a is string => typeof a === 'string') : [];
    const script = typeof m.script === 'string' ? m.script : null;
    if (!script && !argv.length) return send({ t: 'exit', id, code: null, error: 'nothing to run' });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !DROP.test(k)) env[k] = v;
    env.PATH = [KIT_BIN, path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':');
    const agent = m.kind === 'agent';
    if (m.env && typeof m.env === 'object') for (const [k, v] of Object.entries(m.env as Record<string, unknown>)) if (typeof v === 'string' && (ENV_OK.test(k) || (agent && agentEnvOk(k)))) env[k] = v;
    const shell = process.env.SHELL || '/bin/zsh';
    // A login shell finds `claude` (and the person's own PATH); "$@" keeps every argument as it is.
    const args = script ? ['-lc', script] : ['-lc', 'c=$(command -v "$1" 2>/dev/null) || c="$HOME/.local/bin/$1"; shift; exec "$c" "$@"', 'taskdesk', ...argv];
    let p: ChildProcess;
    try {
      p = spawn(shell, args, { cwd: cwdOf(m.cwd), env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      return send({ t: 'exit', id, code: null, error: (e as Error).message });
    }
    (p as Proc).session = !script;
    (p as Proc).tool = !script && isToolSpawn(m);
    if ((p as Proc).tool) leases.touch(id, Date.now());
    p.stdin?.on('error', () => {}); // EPIPE when it exited first: never crash the service
    procs.set(id, p);
    busyChanged();
    p.stdout!.on('data', (d: Buffer) => {
      if ((p as Proc).tool) used(id);
      send({ t: 'out', id, d: d.toString('base64') });
    });
    p.stderr!.on('data', (d: Buffer) => send({ t: 'err', id, d: d.toString('base64') }));
    p.stdin!.on('error', () => {});
    let failed: string | null = null;
    p.on('error', (e) => (failed = e.message));
    p.on('close', (code, signal) => {
      procs.delete(id);
      leases.drop(id);
      busyChanged();
      send({ t: 'exit', id, code, signal, ...(failed ? { error: failed } : {}) });
    });
    return;
  }
  const p = procs.get(id);
  if (!p) return;
  if (m.t === 'stdin' && typeof m.d === 'string') {
    if ((p as Proc).tool) used(id);
    p.stdin?.write(Buffer.from(m.d, 'base64'));
  }
  else if (m.t === 'stdin-end') p.stdin?.end();
  else if (m.t === 'kill') killGroup(p, m.signal === 'SIGKILL' || m.signal === 'SIGINT' ? m.signal : 'SIGTERM');
}

export const _procs = procs;
