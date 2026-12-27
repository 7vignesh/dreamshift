// This machine: the setup check, folders, disk/memory/CPU and "Let an agent fix it", keep awake, the build, terminals, dictation.
import type http from 'node:http';
import { cleanEnv } from '../env.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { GIT_STATUS_CAP, runCapped } from '../capout.ts';
import { clip } from '../../web/imagerefs.ts';
import os from 'node:os';
import path from 'node:path';
import { meshConfig } from '../mesh.ts';
import type { Router } from './router.ts';
import { DEMO, DEMO_CONNECTIONS, DEMO_LOGIN, DIST, RECORDING_LIMIT, ROOT, expandHome, json, readBody, readCapped, route } from './router.ts';
import { modelFor } from './accounts.ts';
import { claudeBin } from '../runner.ts';
import { projectsRoot, recentFolders, subfolders } from '../folderpick.ts';
import { getProvider, listProviders } from '../providers.ts';
import { defaultProvider, modelsReady } from '../modelready.ts';
import { claudeInstalled } from '../claudebin.ts';
import { chromeInstalled } from '../chromeinstalled.ts';
import { activeAccount, chromeProfiles, cliLogin, connections, hasKit } from '../accounts.ts';
import { broadcast, createTask, getEvents, getTask, listTasks, tasksFor } from '../store.ts';
import { OWNER_AVATAR, avatarState, avatarUrl, setUpload, withAvatars } from '../avatars.ts';
import { readRoutes, routeOutcomes } from '../routelog.ts';
import { readAuthEvents, summarizeAuthEvents } from '../authevents.ts';
import { boxDraftOf, cleanup, dictationStatus, finishText, heardLanguage, languagesOfPerson, transcribe } from '../dictate.ts';
import { applySnippets, spokenMarks } from '../dictformat.ts';
import { languagesOf, speechPrefs } from '../speech/prefs.ts';
import { saveVoice, voiceOf, voiceText } from '../voice.ts';
import { openTerminal } from '../terminal.ts';
import { botsShown, getSettings, saveSettings, userName } from '../settings.ts';
import { systemFixPrompt } from '../prompts.ts';
import { awakeReady, awakeStatus } from '../awake.ts';
import { lidHeld } from '../awakehold.ts';
import { systemStatus, type SystemStatus } from '../system.ts';
import { computerDir, loadHistory } from '../loadhistory.ts';
import { macStatusOf } from '../macchannel.ts';
import { meshSwitchFor, readMeshSwitch } from '../meshswitch.ts';
import { MODE, caps, cloudAccountUrl, isServer } from '../mode.ts';
import { serverLabel } from '../servername.ts';
import { linkedServer } from '../linkedserver.ts';
import { uiCaps } from '../caps.ts';
import { mobileListening } from '../mobile.ts';
import { needingFor, pushConfigured } from '../push.ts';
import { relayUrl } from '../pushrelay.ts';
import { providers as vaultProviders } from '../vault.ts';
import { hasVaults } from '../sitelogins.ts';
import { incognitoAvailable } from '../incognito.ts';
import { whatsappAvailable } from '../whatsapp.ts';
import { byAgent, type Ctx } from '../ctx.ts';
import { actingPerson, ctxPerson, insideHome, isAdmin, personHome, trackTerminal } from '../authz.ts';
import { isMultiplayer, listPeople, publicPeople, renamePerson, type Person } from '../people.ts';
import { runAs } from '../runas.ts';
import { origin, sendAs } from './tasks.ts';
import { retroEpisodes } from '../retro.ts';
import { chatStepsMode } from '../../web/turnfold.ts';

/** "Steps in the chat" for the phones' /api/me: the mode in effect and the person's own choice (null: the default). */
const chatStepsMe = () => {
  const s = getSettings();
  return { chatSteps: chatStepsMode(s.chatSteps, s.features.developer), chatStepsSet: s.chatSteps };
};

/** The home folder for a request: the person's in multiplayer, this user's otherwise. */
const homeOf = (ctx: Ctx) => {
  const p = ctxPerson(ctx);
  return p ? personHome(p) : os.homedir();
};

/** Folders for the new-task picker: folders of recent tasks first, then git repos under ~/Github and ~/Source, most recently used first. */
export function folders(ctx: Ctx): { path: string; recent: boolean }[] {
  // Multiplayer: the person's own tasks and their home folder.
  const mine = ctx.person === null ? listTasks() : listTasks().filter((t) => t.owner === ctx.person);
  // A folder of a task that ran here and is gone now (a removed worktree, a deleted clone) is no choice: a task
  // started in it ends at once (Claude Code exits with code 2). Folders of tasks on other places are not checked.
  const recent = recentFolders(mine, fs.existsSync);
  const found: { path: string; used: number }[] = [];
  const home = homeOf(ctx);
  const lastUsed = (dir: string) => {
    for (const f of ['.git/index', '.git/HEAD', '.git']) {
      try {
        return fs.statSync(path.join(dir, f)).mtimeMs;
      } catch {
        // try the next one
      }
    }
    return 0;
  };
  const scan = (dir: string, depth: number) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (fs.existsSync(path.join(full, '.git'))) found.push({ path: full, used: lastUsed(full) });
      else if (depth > 0) scan(full, depth - 1);
    }
  };
  scan(path.join(home, 'Github'), 2);
  scan(path.join(home, 'GitHub'), 2);
  for (const dir of ['Source', 'Projects', 'Developer', 'Code', 'code', 'dev', 'repos', 'src', 'Documents/GitHub']) scan(path.join(home, dir), 1);
  found.sort((a, b) => b.used - a.used);
  const seen = new Set(recent);
  // On macOS ~/Github and ~/GitHub are the same folder: keep each repo once.
  const real = new Set<string>();
  for (let i = found.length - 1; i >= 0; i--) {
    let r = found[i].path;
    try {
      r = fs.realpathSync.native(r).toLowerCase();
    } catch {
      // keep the path as it is
    }
    if (real.has(r)) found.splice(i, 1);
    else real.add(r);
  }
  return [...recent.map((p) => ({ path: p, recent: true })), ...found.filter((f) => !seen.has(f.path)).map((f) => ({ path: f.path, recent: false }))];
}

const GB = 1024 ** 3;
// TASKDESK_DEMO_WARN=1: the demo Mac is near its limits (disk and memory), to show the warning.
const DEMO_SYSTEM: SystemStatus = process.env.TASKDESK_DEMO_WARN === '1'
  ? { free: 19 * GB, total: 460 * GB, low: true, saveError: null, cpu: 34, cpuAvg: 41, cpuHigh: false, memUsed: 22.6 * GB, memTotal: 24 * GB, memLow: true }
  : { free: 210 * GB, total: 460 * GB, low: false, saveError: null, cpu: 18, cpuAvg: 21, cpuHigh: false, memUsed: 11.4 * GB, memTotal: 24 * GB, memLow: false };
const gbText = (b: number) => `${(b / GB).toFixed(1)} GB`;
/** What is near its limit, in words for the fix prompt. */
function systemProblems(s: SystemStatus): string[] {
  const out: string[] = [];
  if (s.saveError) out.push(`the disk is full and Dreamshift cannot save (${s.saveError})`);
  else if (s.low) out.push(`the disk is almost full (${gbText(s.free)} free of ${gbText(s.total)})`);
  if (s.memLow) out.push(`memory is almost full (${gbText(s.memUsed)} of ${gbText(s.memTotal)} used)`);
  if (s.cpuHigh) out.push(`the CPU is at ${s.cpuAvg}% on average over the last minute`);
  return out;
}
const problemNames = (s: SystemStatus) =>
  [s.low || s.saveError ? 'disk' : '', s.memLow ? 'memory' : '', s.cpuHigh ? 'CPU' : ''].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1');

/** What is set up here, for the UI to show only what works (caps.ts). */
export function capsFor(ctx: Ctx) {
  const p = ctxPerson(ctx);
  const mp = isMultiplayer();
  return uiCaps({
    mode: MODE,
    multiplayer: mp,
    person: p ? { admin: !!p.admin } : null,
    linkedServer: isServer() ? null : linkedServer(),
    mobileListening: mobileListening(),
    pushConfigured: pushConfigured() || relayUrl() !== null, // the public phone app can always go through the push relay
    dictationInstalled: dictationStatus(ctx.person).installed,
    voice: getSettings().voice,
    loginVaults: isServer() && hasVaults(mp ? (p?.id ?? '') : ''),
    vaultProviders: isServer() ? vaultProviders().length : 0,
    sudoersReady: awakeReady,
    awakeLid: lidHeld(process.platform),
    incognito: incognitoAvailable(),
    bots: botsShown(mp ? (p?.id ?? null) : null),
    mesh: meshConfig() !== null,
  });
}

/** What the welcome tour checks on this Mac: Claude Code, its login, Chrome with Claude in Chrome, folders, connectors,
 * and `models`: whether at least one provider can run (Claude, Codex, OpenRouter, local models, …; modelready.ts). */
async function setupCheck(ctx: Ctx) {
  return { ...setupBase(ctx), models: DEMO ? { ready: true, which: ['Claude'] } : await modelsReady(ctx.person, claudeBin()) };
}

export function setupBase(ctx: Ctx) {
  if (DEMO)
    return {
      name: userName(), claude: true, login: DEMO_LOGIN, chrome: caps.chromeLocal, extension: caps.chromeLocal,
      profiles: caps.chromeLocal ? [{ name: 'Work', email: 'alex@example.com', extension: true }] : [],
      folders: 12, connections: DEMO_CONNECTIONS, kit: false, walkthrough: true, root: ROOT, mode: MODE, hub: serverLabel(getSettings().language), incognito: false, whatsapp: false, caps: capsFor(ctx),
    };
  const claude = claudeInstalled();
  const profiles = chromeProfiles();
  const home = homeOf(ctx);
  const root = projectsRoot(home);
  return {
    name: ctxPerson(ctx)?.name ?? userName(),
    claude,
    login: cliLogin() ?? activeAccount(),
    chrome: caps.chromeLocal && chromeInstalled(),
    extension: profiles.some((p) => p.extension),
    profiles: profiles.map((p) => ({ name: p.name, email: p.email, extension: p.extension })),
    folders: folders(ctx).filter((f) => f.path !== home && f.path !== root).length,
    connections: connections(),
    kit: hasKit(),
    walkthrough: walkthroughReady(),
    root: ROOT,
    /** 'mac' or 'server' (TASKDESK_MODE): the app hides what only works on a Mac. */
    mode: MODE,
    ...(cloudAccountUrl() ? { hosted: true } : {}),
    /** The machine's name: "This computer", or the server's "<name>'s server" in the person's language (servername.ts). */
    hub: serverLabel(getSettings().language),
    /** This server can run incognito tasks (incognito.ts): New task shows the switch. */
    incognito: incognitoAvailable(),
    /** This server runs the WhatsApp chat (whatsapp.ts; TASKDESK_WHATSAPP=off turns it off): the app shows WhatsApp. */
    whatsapp: whatsappAvailable(),
    /** What is set up here (caps.ts): the UI hides what would not work. */
    caps: capsFor(ctx),
  };
}

/** The ui-walkthrough skill (UI videos for the agents' reports) with its browser and ffmpeg. */
function walkthroughReady(): boolean {
  const dir = path.join(os.homedir(), '.claude/skills/ui-walkthrough');
  if (!fs.existsSync(path.join(dir, 'SKILL.md')) || !fs.existsSync(path.join(dir, 'node_modules/playwright'))) return false;
  try {
    execFileSync('/bin/sh', ['-c', 'command -v ffmpeg'], { stdio: 'ignore', env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}` } });
    return true;
  } catch {
    return false;
  }
}

type GitInfo = { branch: string | null; changed: number; ahead: number };

// Per folder: the running `git status`, and one follow-up run shared by everyone who asked meanwhile.
const gitInfoRuns = new Map<string, { run: Promise<GitInfo>; next?: Promise<GitInfo> }>();

/**
 * Branch and uncommitted changes of the task folder, for the header and the side panel. Async, since sync git here
 * froze the whole service. The long timeout lets git finish once and save its refreshed index.
 */
export function gitInfo(cwd: string): Promise<GitInfo> {
  const running = gitInfoRuns.get(cwd);
  if (running) return (running.next ??= running.run.then(() => gitInfo(cwd)));
  // Without the service's keys in git's environment, and no fsmonitor hook of the repository's config.
  const run = runCapped('git', ['-c', 'core.fsmonitor=false', '-C', cwd, 'status', '--porcelain=v2', '--branch'], { env: cleanEnv(), timeoutMs: 15_000, cap: GIT_STATUS_CAP })
    .then((r) => parseGitStatus(r.code === 0 || r.over ? r.out : null))
    .finally(() => gitInfoRuns.delete(cwd));
  gitInfoRuns.set(cwd, { run });
  return run;
}

/** `git status --porcelain=v2 --branch` in the gitInfo shape (branch "HEAD" when detached, as rev-parse says). */
export function parseGitStatus(out: string | null): GitInfo {
  if (out === null) return { branch: null, changed: 0, ahead: 0 };
  let branch: string | null = null;
  let ahead = 0;
  let changed = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const b = line.slice(14).trim();
      branch = b === '(detached)' ? 'HEAD' : b;
    } else if (line.startsWith('# branch.ab ')) ahead = Number(/\+(\d+)/.exec(line)?.[1] ?? 0) || 0;
    else if (line && !line.startsWith('#')) changed++;
  }
  return { branch, changed, ahead };
}

/**
 * gitInfo for a person's folder (multiplayer): git runs as them through the run-as wrapper, since the service may
 * not read another user's repository as its own (and never marks it safe for itself). One call, 5 s at most.
 * Without a person: gitInfo as before.
 */
export async function gitInfoAs(person: Person | undefined, cwd: string): Promise<GitInfo> {
  if (!person || !isMultiplayer()) return gitInfo(cwd);
  const out = await new Promise<string | null>((resolve) => {
    let child: ReturnType<typeof runAs>;
    try {
      child = runAs(person, 'git', ['status', '--porcelain=v2', '--branch'], { cwd });
    } catch {
      return resolve(null);
    }
    let text = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (text += d));
    child.stderr?.resume();
    const timer = setTimeout(() => child.kill(), 5000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    // close, not exit: all of stdout has arrived by then.
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? text : null);
    });
  });
  return parseGitStatus(out);
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[1] === 'dictate' && parts[2] === 'cleanup' && method === 'POST') {
      const body = await readBody(req);
      const prefs = speechPrefs(ctx.person);
      let text = clip(String(body.text ?? ''), 20000);
      // `finish`: text made on the person's device (Apple Speech on their Mac or phone): it gets the fixes every engine
      // here gets first (their dictionary, filler words, spoken marks), then the clean-up and snippets.
      if (body.finish === true) text = finishText(text, prefs, /^[a-z]{2,3}$/.test(String(body.language)) ? String(body.language) : 'auto', getSettings(ctx.person ?? null).language);
      else text = spokenMarks(text, languagesOfPerson(ctx.person));
      const withSnippets = (t: string) => (prefs.snippets.length ? applySnippets(t, prefs.snippets).text : t);
      if (body.polish === false) return json(res, 200, { text: withSnippets(text) });
      try {
        return json(res, 200, { text: await cleanup(text, ctx.person, boxDraftOf(body.before, body.after)) });
      } catch (e) {
        return json(res, 503, { error: (e as Error).message, text: withSnippets(text) });
      }
    }
    // A voice message (voice.ts): saved and transcribed in the background; the reply or new task carries its id.
    if (parts[1] === 'voice' && !parts[2] && method === 'POST') {
      const recording = await readCapped(req, res, RECORDING_LIMIT, 'The recording is too long.');
      if (!recording) return true;
      if (!dictationStatus(ctx.person).installed) return json(res, 503, { error: 'Speech to text is not set up on this Dreamshift.' });
      if (!getSettings().voice) return json(res, 403, { error: 'Voice input is off (Settings › Voice).' });
      try {
        // `before`/`after`: the box's text around the cursor (dictation into a box), for the clean-up.
        return json(res, 200, saveVoice(recording, ctx.person, url.searchParams.get('lang') ?? 'auto', boxDraftOf(url.searchParams.get('before'), url.searchParams.get('after'))));
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
    }
    // The text of a recording for the person's own reply box (dictated, not sent yet): waits up to 50 s, then says
    // pending and the app asks again. Only the person who recorded it.
    if (parts[1] === 'voice' && parts[3] === 'text' && !parts[4] && method === 'GET') {
      if (!voiceOf(parts[2], ctx.person)) return json(res, 404, { error: 'This recording is not here (record it again).' });
      return json(res, 200, await voiceText(parts[2]));
    }
    if (parts[1] === 'dictate' && !parts[2]) {
      // `installed` is false while the person turned voice input off: every client then hides its mic and keys
      // (web/Voice.tsx, the Mac app's hold-fn, the iPhone); `off` says why.
      if (method === 'GET') {
        const s = dictationStatus(ctx.person);
        const off = !getSettings().voice;
        // `languages`: the person's dictation languages, for engines on their device (Apple Speech needs one).
        return json(res, 200, { ...s, installed: s.installed && !off, off, languages: languagesOf(speechPrefs(ctx.person), getSettings(ctx.person).language) });
      }
      if (method === 'POST') {
        if (!getSettings().voice) return json(res, 403, { error: 'Voice input is off (Settings › Voice).' });
        const recording = await readCapped(req, res, RECORDING_LIMIT, 'Too long');
        if (!recording) return true;
        const lang = url.searchParams.get('lang') ?? 'auto';
        try {
          const text = await transcribe(recording, /^(auto|[a-z]{2,3}(-[A-Za-z0-9]{2,8})?)$/.test(lang) ? lang : 'auto', { person: ctx.person });
          // `language`: what the text is in, so the next request of the same dictation can skip detection.
          return json(res, 200, { text, language: heardLanguage(text, ctx.person) });
        } catch (e) {
          return json(res, 503, { error: (e as Error).message });
        }
      }
    }
    // The person closed the shared server's notice (GET /api/me `sharedChats`): on all their devices. Their own click.
    if (parts[1] === 'me' && parts[2] === 'shared-chats-seen' && parts.length === 3 && method === 'POST') {
      if (byAgent(ctx)) return json(res, 403, { error: 'Only the person can close this notice.' });
      saveSettings({ sharedChatsSeen: true });
      broadcast({ type: 'me' });
      return json(res, 200, { ok: true });
    }
    // The chats that need the person now, as the badge counts them (push.ts needingFor): the desktop app's watcher of
    // a saved server it does not show (electron/watch.cjs) counts and notifies from this. Only chats in the person's list.
    if (parts[1] === 'me' && parts[2] === 'needs-you' && parts.length === 3 && method === 'GET') {
      if (ctx.actor.kind === 'agent') return json(res, 403, { error: 'Only the person’s own apps read this.' });
      const p = ctx.person ?? null;
      const mine = new Set(tasksFor(p).map((t) => t.id));
      return json(res, 200, needingFor(p).filter((t) => mine.has(t.id)).map((t) => ({ id: t.id, title: t.title, pending: t.pending ?? null, asking: !!t.asking })));
    }
    if (parts[1] === 'me' && method === 'GET') {
      const p = ctxPerson(ctx);
      // addsAccounts: the app (also the phone) adds Claude accounts and provider keys through the API here (a single
      // computer, or a shared server); a single-user server takes them in its env file.
      const cloud = cloudAccountUrl();
      const cloudField = cloud ? { cloudUrl: cloud } : {};
      // The admins' notice about the Dreamshift network's automatic switch (meshswitch.ts, scripts/server/mesh-auto.sh).
      const uc = capsFor(ctx);
      const meshSwitch = isServer() && uc.admin ? meshSwitchFor(readMeshSwitch(), uc.mesh, getSettings().meshSwitchSeen) : null;
      const meshField = meshSwitch ? { meshSwitch } : {};
      // hub: this server's own name ("Janik's server", servername.ts) for the phone apps' saved servers and switcher (else they show the host).
      const hubField = isServer() ? { hub: serverLabel(getSettings().language) } : {};
      if (!p) return json(res, 200, { ...cloudField, ...meshField, ...hubField, person: null, name: userName(), avatar: avatarUrl(OWNER_AVATAR), multiplayer: false, addsAccounts: !isServer() || isMultiplayer(), workingChip: getSettings().workingChip, voice: getSettings().voice, language: getSettings().language, namesInAppLanguage: getSettings().namesInAppLanguage, brandRevealed: getSettings().brandRevealed, ...chatStepsMe(), caps: uc });
      // A shared server's one-time notice (every app shows it until the person closes it): teammates read your chats, and
      // what they send waits for your OK (teammatemsg.ts).
      const sharedField = getSettings().sharedChatsSeen ? {} : { sharedChats: true };
      return json(res, 200, { ...cloudField, ...meshField, ...hubField, ...sharedField, person: p.id, name: p.name, admin: p.admin, avatar: avatarUrl(p.id), multiplayer: true, addsAccounts: true, people: withAvatars(publicPeople()), incognito: incognitoAvailable(), workingChip: getSettings().workingChip, voice: getSettings().voice, language: getSettings().language, namesInAppLanguage: getSettings().namesInAppLanguage, brandRevealed: getSettings().brandRevealed, ...chatStepsMe(), caps: uc });
    }
    // Multiplayer: who is on this Dreamshift (names and colors for owners and authors); single-user: nobody.
    if (parts[1] === 'people' && parts.length === 2 && method === 'GET') {
      return json(res, 200, isMultiplayer() ? withAvatars(listPeople().map((p) => ({ id: p.id, name: p.name, ...(p.color ? { color: p.color } : {}) }))) : []);
    }
    // The person's own profile picture: GET what is set, POST {data: base64 image} to upload. Without one the apps
    // draw the initial. Like the name, never an agent's: it is how people see each other.
    if (parts[1] === 'profile-picture' && parts.length === 2) {
      // Alone on a computer or server there is no person list: the one owner keeps the picture under OWNER_AVATAR.
      const me = isMultiplayer() ? ctxPerson(ctx) : { id: OWNER_AVATAR };
      if (!me) return json(res, 403, { error: 'You are not a person of this server.' });
      if (method === 'GET') return json(res, 200, avatarState(me.id));
      if (method !== 'POST') return false;
      if (byAgent(ctx) || (isMultiplayer() && !actingPerson(ctx))) return json(res, 403, { error: 'Only the person changes their profile picture.' });
      const body = await readBody(req, 2 * 1024 * 1024);
      try {
        if (typeof body.data === 'string') setUpload(me.id, Buffer.from(body.data.replace(/^data:[^,]*,/, ''), 'base64'));
        else return json(res, 400, { error: 'data is needed.' });
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
      broadcast({ type: 'me' });
      return json(res, 200, avatarState(me.id));
    }
    // An admin renames another person (POST /api/people/<id> {name}); everyone renames only themselves (POST /api/settings
    // {name}). Never an agent: names are how people see each other.
    if (parts[1] === 'people' && parts.length === 3 && method === 'POST') {
      if (!isMultiplayer()) return json(res, 404, { error: 'A shared server only.' });
      if (!isAdmin(ctx) || byAgent(ctx)) return json(res, 403, { error: 'Only an admin renames another person (everyone renames themselves in Settings › Profile).' });
      const body = await readBody(req);
      const p = renamePerson(parts[2], typeof body.name === 'string' ? body.name : '');
      if (!p) return json(res, 400, { error: 'An existing person and a name of one line.' });
      broadcast({ type: 'me', person: p.id });
      return json(res, 200, { id: p.id, name: p.name });
    }
    if (parts[1] === 'folders' && parts.length === 2) return json(res, 200, folders(ctx));
    // The reply box's folder picker: the subfolders of a task's folder (only inside the person's own home).
    if (parts[1] === 'folders' && parts[2] === 'sub' && method === 'GET') {
      const dir = expandHome(url.searchParams.get('dir') ?? '', homeOf(ctx));
      const me = ctxPerson(ctx);
      if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir) || (me && !insideHome(me, dir))) return json(res, 200, { dir, folders: [] });
      return json(res, 200, { dir, folders: subfolders(dir) });
    }
    if (parts[1] === 'folder-info') {
      const dir = expandHome(url.searchParams.get('cwd') ?? '', homeOf(ctx));
      const me = ctxPerson(ctx);
      if (!dir || !fs.existsSync(dir) || (me && !insideHome(me, dir))) return json(res, 200, { exists: false, branch: null, changed: 0, ahead: 0 });
      // `instructions`: the folder has a CLAUDE.md or AGENTS.md (the new-task view offers to write one when not).
      const instructions = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md'].some((f) => fs.existsSync(path.join(dir, f)));
      return json(res, 200, { exists: true, instructions, ...(await gitInfoAs(me, dir)) });
    }
    if (parts[1] === 'awake' && method === 'GET') return json(res, 200, awakeStatus());
    // Settings › Load: the last 1 to 30 days of one-minute samples as chart buckets, stats and the upgrade verdict.
    // Server mode: `computer` names the person's paired computer (null without one); `?machine=computer` gives its
    // history instead of the server's (loadhistory.ts keeps it while the computer is online).
    if (parts[1] === 'system' && parts[2] === 'history' && method === 'GET') {
      const days = Math.min(30, Math.max(1, Math.round(Number(url.searchParams.get('days')) || 7)));
      const st = isServer() ? macStatusOf(ctx.person) : null;
      const paired = st?.paired ?? null;
      const computer = st && 'label' in st ? { name: st.label } : null;
      if (url.searchParams.get('machine') === 'computer') {
        if (!paired) return json(res, 404, { error: 'No computer is paired.' });
        return json(res, 200, { ...loadHistory(days, computerDir(ctx.person)), computer });
      }
      return json(res, 200, { ...loadHistory(days), computer });
    }
    if (parts[1] === 'system' && method === 'GET' && parts.length === 2) return json(res, 200, DEMO ? DEMO_SYSTEM : await systemStatus());
    if (parts[1] === 'system' && parts[2] === 'fix' && method === 'POST') {
      // "Let an agent fix it": one task on this Mac, in the home folder. A click while that task is not archived opens it again.
      // Multiplayer: the server's admin only, as their task in their home folder.
      if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin can do this.' });
      const me = ctxPerson(ctx)?.id;
      const open = listTasks().find((t) => t.systemFix && t.status !== 'archived' && (!me || t.owner === me));
      if (open) return json(res, 200, open);
      const s = DEMO ? DEMO_SYSTEM : await systemStatus();
      const problems = systemProblems(s);
      if (!problems.length) return json(res, 400, { error: 'Disk, memory and CPU are fine right now.' });
      // The person's default for new tasks; on Automatic (no saved pick) the provider Automatic starts on, not Claude:
      // a person on ChatGPT or Gemini alone has no Claude to run it.
      const use = getSettings().use;
      const provider = use && listProviders().some((p) => p.id === use.provider) ? use.provider : defaultProvider(me ?? null).provider;
      const model = await modelFor(getProvider(provider), provider === use?.provider ? use.model : undefined);
      if (model === null) return json(res, 400, { error: `Pick a model for ${getProvider(provider).name} first.` });
      const task = createTask({
        prompt: systemFixPrompt(ctxPerson(ctx)?.name ?? userName(), problems), cwd: homeOf(ctx), provider, model, place: 'mac',
        title: `Free up ${problemNames(s)} on ${isServer() ? 'this server' : 'this computer'}`, systemFix: true, ...origin(ctx),
      });
      void sendAs(ctx, task.id, task.prompt, 'continue');
      return json(res, 200, task);
    }
    if (parts[1] === 'retro' && parts[2] === 'episodes' && method === 'GET') {
      // The nightly retro's input: the interruptions of the caller's own tasks (server/retro.ts, kit/retro).
      const since = Date.parse(url.searchParams.get('since') ?? '') || Date.now() - 864e5;
      const until = Date.parse(url.searchParams.get('until') ?? '') || Date.now();
      return json(res, 200, retroEpisodes(ctx.person, since, until));
    }
    if (parts[1] === 'auth-events' && method === 'GET') {
      // The sign-in log (authevents.ts): renewals, refusals and sign-outs of AI provider logins. A person sees their own
      // rows; an admin's own `?all=1` (not their agent's) sees everyone's (server diagnosis). Never a secret in a row.
      const since = Date.parse(url.searchParams.get('since') ?? '') || Date.now() - 7 * 864e5;
      const until = Date.parse(url.searchParams.get('until') ?? '') || Date.now();
      const all = url.searchParams.get('all') === '1' && isAdmin(ctx) && !byAgent(ctx);
      const rows = readAuthEvents(since, until, all ? null : ctx.person);
      return json(res, 200, { summary: summarizeAuthEvents(rows), events: rows });
    }
    if (parts[1] === 'retro' && parts[2] === 'routes' && method === 'GET') {
      // The nightly retro's router calibration: Automatic's picks and moves up of the caller's own tasks (routelog.ts).
      const since = Date.parse(url.searchParams.get('since') ?? '') || Date.now() - 864e5;
      const until = Date.parse(url.searchParams.get('until') ?? '') || Date.now();
      const rows = readRoutes(since, until, ctx.person);
      const outcomes = routeOutcomes(rows, (id) => {
        if (!getTask(id)) return undefined;
        // Automatic retries continue the same request and do not count as extra turns for calibration.
        return getEvents(id).filter((e) => e.kind === 'user' && !e.resume).length;
      });
      const count = (v: string) => outcomes.filter((o) => o.verdict === v).length;
      const effort = {
        low: outcomes.filter((o) => o.startEffort === 'low').length,
        medium: outcomes.filter((o) => o.startEffort === 'medium').length,
        high: outcomes.filter((o) => o.startEffort === 'high').length,
      };
      return json(res, 200, { summary: { tasks: outcomes.length, sonnet: outcomes.filter((o) => o.start === 'sonnet').length, opus: outcomes.filter((o) => o.start === 'opus').length, effort, underPicks: count('under-pick'), check: count('check') }, outcomes, rows });
    }
    if (parts[1] === 'setup' && method === 'GET') return json(res, 200, await setupCheck(ctx));
    if (parts[1] === 'build') {
      // The UI loads a new version when this changes. It is the content of index.html (its asset names carry content
      // hashes), not its time: a deploy that rebuilds the same UI is no new version.
      return json(res, 200, { build: uiBuild() });
    }
    if (parts[1] === 'terminal' && method === 'POST') {
      const body = await readBody(req);
      // Multiplayer: the terminal runs as the person (terminal.ts, through the run-as wrapper), in their home.
      const me = ctxPerson(ctx);
      if (ctx.person !== null && !me) return json(res, 403, { error: 'You are not a person of this server.' });
      const cwd = expandHome(String(body.cwd || homeOf(ctx)), homeOf(ctx));
      if (me && !insideHome(me, cwd)) return json(res, 400, { error: 'Pick a folder in your home folder.' });
      // claude: Claude Code itself (for /mcp sign-ins of connectors), else a shell.
      const id = openTerminal({ cwd, ...(body.claude === true ? { command: 'claude' } : {}), person: !byAgent(ctx) });
      trackTerminal(id, ctx.person);
      return json(res, 200, { terminalId: id });
    }
    return false;
  });
}

let buildCache: { mtimeMs: number; build: string } | null = null;
function uiBuild(): string {
  try {
    const file = path.join(DIST, 'index.html');
    const { mtimeMs } = fs.statSync(file);
    if (buildCache?.mtimeMs !== mtimeMs) buildCache = { mtimeMs, build: createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16) };
    return buildCache.build;
  } catch {
    return '0'; // not built
  }
}

