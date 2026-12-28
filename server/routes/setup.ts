// The setup checklist (server/setupitems.ts, web/SetupChecklist.tsx).
//   GET  /api/setup-items              { platform, items: [definition + state], open } for the person
//   POST /api/setup-items/<id>         { action: done|undone|skip|decline|unskip|start, note? } (decline: "no, not needed"; unskip clears skip and decline; start: running in background): `by` is "agent" when a task's agent
//                                      calls it (the `api` tool), else "person"
//   POST /api/setup-items/agent        { ids? }: starts the "Set up Dreamshift" task with the open, not skipped items
//                                      (or only `ids`); a second click while it works opens it again
//   GET  /api/mac-permissions          (Mac) { installed, accessibility, screenRecording }: Cua Driver's own permissions (read-only)
//   POST /api/mac-permissions/cua      (Mac) opens Cua Driver's guide that walks through both switches
//   POST /api/github/login             { star? }: the GitHub sign-in in a terminal; star: true stars Dreamshift after it worked
//   GET  /api/github/login/<id>        { code, url, done, ok }: that sign-in's one-time code (the phone apps, no terminal view)
//   GET  /api/github/app               the GitHub App the sign-in uses { slug, clientId, own, installUrl, signedIn }
//   POST /api/github/app               { slug, clientId } the person's own app | { reset: true } Dreamshift Agents (the
//                                      person only; another app drops the old sign-in: { signedOut: true })
//   POST /api/github/logout            signs the person out of GitHub (gh and the app's token; the person only, never an
//                                      agent): { signedOut, login, left }
//   POST /api/setup/create-server      { provider?, size? }: opens "Create my server" in the person's open desktop app
//                                      (also for the setup agent); 409 with the docs/deploy.md way when none is open
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Router } from './router.ts';
import { DEMO, json, readBody, route } from './router.ts';
import { byAgent, type Ctx } from '../ctx.ts';
import { canAttachTerminal, ctxPerson, personHome, trackTerminal } from '../authz.ts';
import { githubDeviceOf } from '../ghdevice.ts';
import { MODE, cloudAccountUrl, isServer } from '../mode.ts';
import { getProvider, listProviders, shownProviders } from '../providers.ts';
import { defaultProvider } from '../modelready.ts';
import { parseServerAccounts } from '../serveraccounts.ts';
import { listPlaces } from '../places.ts';
import { securityDone, serverSecurity } from '../serversecurity.ts';
import { linkedServer } from '../linkedserver.ts';
import { macGuardShown, macStatus } from '../macchannel.ts';
import { computerLabel } from '../../web/device.ts';
import { phoneSeen, phonesOf } from '../push.ts';
import { summary, whatsappAvailable } from '../whatsapp.ts';
import { channelStates } from './channels.ts';
import { vaultsOf } from '../sitelogins.ts';
import { accountsOf } from '../vault.ts';
import { isMultiplayer } from '../people.ts';
import { NAME_RULE, getSettings, saveSettings, setOwnName, userName } from '../settings.ts';
import { starRepo } from '../githubstar.ts';
import { modelFor } from './accounts.ts';
import { claudeConfigured, forgetGhToken } from '../accounts.ts';
import { broadcast, createTask, getTask, type Task } from '../store.ts';
import { STEP_ACTIONS, cleanSteps, cloudFirstName, computerEffect, computerOn, defaultSteps, isRetiredStep, isStepId, loadTour, retiredNote, mark, saveTour, usesOf, view, type Action as StepAction, type StepId, type Tour, type Who } from '../onboarding.ts';
import { invalidateClaudeLogin, modelsReady } from '../modelready.ts';
import { INSTALL_IDS, demoStatus, installStatus, startInstall, type InstallId } from '../installer.ts';
import { claudeBin } from '../runner.ts';
import { isAdmin } from '../authz.ts';
import { featuresOf } from '../../web/features.ts';
import { clip } from '../../web/imagerefs.ts';
import { picksReady } from '../connectorpicks.ts';
import { setupAgentPrompt } from '../setupPrompt.ts';
import { origin } from './tasks.ts';
import { send } from '../runner.ts';
import { setupBase } from './system.ts';
import { dictationStatus } from '../dictate.ts';
import { cuaPermissions, startCuaGrant } from '../macperms.ts';
import { GH_LOGIN_CARD, forgetGithubLogin, ghLoginCommand, githubApp, githubAppProblem, githubLoginSettled, githubLogout, setGithubApp } from '../github.ts';
import { openTerminal, terminalOutput } from '../terminal.ts';
import { ACTIONS, applyAction, isItemId, sessionItems, isMailConnector, itemsFor, loadStored, localCuaState, loginsState, openItems, phoneState, resolve, saveStored, serverCuaState, messengerState, type Action, type Detected, type ItemId, type Platform } from '../setupitems.ts';
import { createServerPreset, desktopOpen } from '../desktopwindows.ts';
import { kitLink } from '../kitcmd.ts';
import { personServerNames } from '../mcp.ts';

/** The messenger item (id 'whatsapp'): WhatsApp's cheap summary of `GET /api/whatsapp` and every other messenger's
 *  `GET /api/channels/<id>`; done once any of them is linked with someone allowed. */
const MESSENGER_LABELS: Record<string, string> = { telegram: 'Telegram', slack: 'Slack', discord: 'Discord', email: 'Email' };
function messengersState(person: string | null): Detected {
  const wa = whatsappAvailable() ? summary(person) : null;
  return messengerState([
    { label: 'WhatsApp', available: !!wa, linked: !!wa?.linked, allowed: wa?.allowed ?? 0, connected: wa?.state === 'connected' },
    ...channelStates(person).map((c) => ({ ...c, label: MESSENGER_LABELS[c.id] ?? c.id })),
  ]);
}

const platform: Platform = MODE === 'server' ? 'server' : 'mac';

/** Mail and calendar: a Google or Microsoft connector (isMailConnector), or a protected account (vault.ts). */
function mailState(person: string | null, connections: string[]): Detected {
  const open = connections.filter(isMailConnector);
  const prot = isServer() ? accountsOf(isMultiplayer() ? (person ?? '') : '').map((a) => a.email) : [];
  if (!open.length && !prot.length) return { ok: false };
  return { ok: true, detail: [...prot.map((e) => `${e} (protected)`), ...open].join(', ') };
}
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The real checks. What has none (notifications: only the browser knows) stays on the stored marks. */
async function detect(ctx: Ctx): Promise<Partial<Record<ItemId, Detected>>> {
  const person = ctx.person;
  if (DEMO)
    return {
      model: { ok: true, detail: 'alex@example.com' },
      place: { ok: platform === 'server', detail: platform === 'server' ? 'Runs on this server' : undefined },
      folders: { ok: true, detail: '12 folders' },
      connectors: { ok: true, detail: '5 connectors' },
      desktop: { ok: true, detail: 'Desktop app' },
    };
  const s = setupBase(ctx);
  const others = shownProviders().filter((p) => p.kind !== 'claude');
  const login = s.login && typeof s.login === 'object' && 'email' in s.login ? String((s.login as { email?: string }).email ?? '') : '';
  const envAccounts = isServer() ? parseServerAccounts() : [];
  // A shared server's accounts live in its registry (added on the Models page or in the tour), not only in the env.
  const claudeHere = isServer() && isMultiplayer() && claudeConfigured(person);
  const server = envAccounts.length ? envAccounts : claudeHere ? [null] : [];
  const model: Detected = login || server.length || others.length
    ? { ok: true, detail: [login || (server.length ? plural(server.length, 'Claude account') : ''), ...others.map((p) => p.name)].filter(Boolean).join(', ') }
    : { ok: false };
  const places = listPlaces(person).filter((p) => p.id !== 'mac');
  // A shared server: the person's own connectors, from their kit (the service's ~/.claude.json holds none of them).
  const me = isMultiplayer() ? ctxPerson(ctx) : undefined;
  const names = me ? ((await personServerNames(me)) ?? []) : s.connections;
  const conns = names.filter((c) => !/^taskdesk$/i.test(c));
  const wa = messengersState(person);
  const phones = phonesOf(person);
  const ui = s.caps;
  const stored = loadStored(person);
  const out: Partial<Record<ItemId, Detected>> = {
    model,
    // A local install: done once the desktop app has a server of its own, or an SSH place.
    place: platform === 'server' ? { ok: true, detail: `Runs on ${os.hostname()}` } : linkedServer() ? { ok: true, detail: 'Server set up' } : places.length ? { ok: true, detail: `This computer + ${plural(places.length, 'place')}` } : { ok: false },
    folders: s.folders > 0 ? { ok: true, detail: plural(s.folders, 'folder') } : { ok: false },
    connectors: conns.length ? { ok: true, detail: plural(conns.length, 'connector') } : { ok: false },
    iphone: phoneState({ mesh: ui.mesh, phones: phones.map((d) => d.name ?? ''), seen: phoneSeen(person) }),
    whatsapp: wa,
    desktop: stored.desktopAt ? { ok: true, detail: 'Desktop app seen' } : { ok: false },
    mail: mailState(person, names),
  };
  // The GitHub CLI's login (as the person): known within a minute of a sign-in; the app asks again by itself.
  const gh = await githubLoginSettled(isMultiplayer() ? ctxPerson(ctx) : undefined);
  out.github = gh ? { ok: true, detail: gh } : { ok: false };
  out.dictation = dictationStatus(person).installed ? { ok: true, detail: 'Installed' } : { ok: false, detail: 'Not set up (Settings › Voice)' };
  // On a server the Mac app dictates with Apple's speech to text on that Mac (macOS 26) by itself: it counts too.
  if (platform === 'server' && !out.dictation.ok && macStatus(person).macs.some((m) => m.online && m.info?.appleSpeech)) out.dictation = { ok: true, detail: 'Apple Speech on your computer' };
  if (platform === 'server') {
    out.logins = loginsState(vaultsOf(isMultiplayer() ? (person ?? '') : ''));
    const sec = serverSecurity();
    out.security = !sec.installed ? { ok: false, na: 'Comes with the next server update' } : securityDone(sec) ? { ok: true, detail: `Firewall on, SSH ${sec.ssh === 'private' ? 'only over the Dreamshift network' : sec.ssh === 'public' ? 'public' : 'off'}` } : isAdmin(ctx) ? { ok: false } : { ok: false, na: 'An admin of this server sets it up' };
    const mac = macStatus(person);
    out.mac = mac.online ? { ok: true, detail: 'Online' } : mac.macs.length || macGuardShown(person) ? { ok: true, detail: 'Paired, offline now' } : mac.pending ? { ok: false, detail: `${computerLabel(mac.pending)} waits for your OK (⇧D)` } : { ok: false };
    // Computer use on the person's computer (a yes in the tour comes back here as an open item the agent installs).
    // A Mac reports Cua Driver and its two switches (info.cua); a ready one counts first.
    const cuaMacs = mac.macs.flatMap((m) => (m.online && m.info?.cua ? [m.info.cua] : []));
    const windows = mac.macs.find((m) => m.online && m.info?.cuaFailed)?.info?.cuaFailed ?? null;
    out.cua = serverCuaState({ windows, allowed: getSettings(ctx.person ?? null).features.computerUse === true, computer: mac.macs.length > 0, cua: mac.macs.some((m) => m.online && !!m.info?.caps.includes('cua')), mac: cuaMacs.find((c) => c.accessibility && c.screenRecording) ?? cuaMacs[0] ?? null });
  } else {
    out.chrome = s.chrome ? (s.connections.some((c) => /chrome-devtools/i.test(c)) ? { ok: true, detail: 'Chrome and its connector' } : { ok: false, detail: 'Connector not added (Settings › Connectors: Chrome DevTools)' }) : { ok: false, detail: 'Google Chrome is not installed' };
    // Cua Driver is not touched before the person's yes to computer use: running it (even its read-only status) makes
    // macOS attribute app access to Dreamshift, and its notice came in the middle of the first-start tour.
    out.cua = getSettings(ctx.person ?? null).features.computerUse === true ? await cuaState(s.connections.some((c) => /cua/i.test(c))) : { ok: false, detail: 'Waiting for your yes to computer use' };
  }
  return out;
}

async function checklist(ctx: Ctx) {
  const items = itemsFor(platform);
  const states = resolve(items, await detect(ctx), loadStored(ctx.person));
  return {
    platform,
    items: items.map((i, n) => ({ title: i.title, about: i.about, optional: !!i.optional, ...(i.recommended ? { recommended: true } : {}), manual: i.manual, ...(i.phone ? { phone: i.phone } : {}), you: i.agent.you, ...states[n] })),
    open: states.filter((s) => s.state === 'todo' || s.state === 'running').length,
    agentTask: setupTaskOf(ctx.person)?.status === 'working' ? setupTaskOf(ctx.person)!.id : null,
    // The setup task while it is not archived (working or waiting for the person): the app shows the checklist next to it.
    setupTask: setupTaskOf(ctx.person)?.id ?? null,
  };
}

/** The person's setup task, while it is not archived. */
function setupTaskOf(person: string | null) {
  const id = loadStored(person).task;
  const t = id ? getTask(id) : undefined;
  return t && t.status !== 'archived' ? t : undefined;
}
const homeOf = (ctx: Ctx) => {
  const p = ctxPerson(ctx);
  return p ? personHome(p) : os.homedir();
};

/** Cua Driver as the desktop app finds it (electron/cuadriver.cjs): on Windows the one the app keeps, on Linux one on the PATH. */
const cuaDriver = createRequire(import.meta.url)('../../electron/cuadriver.cjs') as { find(o: { platform: string }): string | null };

/** Computer use is done when Cua Driver is installed and its connector is added; on a Mac also both permissions are on. */
async function cuaState(connector: boolean): Promise<Detected> {
  if (process.platform === 'darwin') {
    const p = await cuaPermissions();
    return localCuaState({ installed: p.installed, connector, perms: p });
  }
  return localCuaState({ installed: !!cuaDriver.find({ platform: process.platform === 'win32' ? 'windows' : process.platform }), connector, perms: null });
}

/** The answer of a setup start while no model is ready: the web matches it (`openSetupTask`) and translates it. */
export const NO_MODEL_YET = 'Connect a model first: then your agent finishes the setup with you.';

/** Each person's setup start still on its way (the checks take a moment). */
const setupStarts = new Map<string, Promise<unknown>>();

/** Starts the "Set up Dreamshift" task with the open, not skipped items (or only `want`); the open one while it works.
 *  One start at a time per person: a second click waits for the first and gets its task. */
function startSetupAgent(ctx: Ctx, want: string[] | null): Promise<{ task: Task; reused?: true } | { error: string }> {
  const key = ctx.person ?? '';
  const start = (setupStarts.get(key) ?? Promise.resolve()).then(() => startSetupNow(ctx, want));
  const over = start.catch(() => {}).then(() => {
    if (setupStarts.get(key) === over) setupStarts.delete(key);
  });
  setupStarts.set(key, over);
  return start;
}

async function startSetupNow(ctx: Ctx, want: string[] | null): Promise<{ task: Task; reused?: true } | { error: string }> {
  const open = setupTaskOf(ctx.person);
  // `reused`: no new chat, so Undo in the app has nothing to take back (web/undoapi.ts setupAgent).
  if (open && open.status === 'working') return { task: open, reused: true };
  const items = itemsFor(platform);
  const states = resolve(items, await detect(ctx), loadStored(ctx.person));
  const left = want ? items.filter((i) => want.includes(i.id) && states.find((s) => s.id === i.id)?.state !== 'na') : openItems(items, states);
  if (!left.length) return { error: 'Nothing open on the checklist.' };
  // No model yet (a fresh install, "Connect later" in the tour): an agent cannot start, so no chat that fails at once
  // (#5763). The app opens the model accounts with this sentence instead; the tour's finish checks the same.
  if (!DEMO && !(await modelsReady(ctx.person, claudeBin())).ready) return { error: NO_MODEL_YET };
  // The whole setup: only what the session asks, in its order; the rest goes into "Set up the rest" at its end.
  const { ask: todo, later } = want ? { ask: left, later: [] } : sessionItems(left, { platform, developer: getSettings(ctx.person ?? null).features.developer });
  // The person's default model (⇧A), else Claude when signed in, else the first provider that is ready.
  const use = defaultProvider(ctx.person);
  const provider = use.provider;
  const model = await modelFor(getProvider(provider), use.model);
  if (model === null) return { error: `Pick a model for ${getProvider(provider).name} first.` };
  const name = ctxPerson(ctx)?.name ?? userName();
  // The brief lists the most used services once: wait briefly for their popularity (never by stars alone).
  if (todo.some((i) => i.id === 'connectors')) await picksReady(8_000);
  const task = createTask({
    prompt: setupAgentPrompt({ platform, items: todo, later, name, only: !!want, language: getSettings(ctx.person ?? null).language }),
    cwd: homeOf(ctx), provider, model, place: 'mac',
    title: todo.length === 1 ? `Set up ${todo[0].title.toLowerCase()}` : 'Set up Dreamshift',
    ...origin(ctx),
  });
  saveStored(ctx.person, { ...loadStored(ctx.person), task: task.id });
  // A Dreamshift line, not the person's message: the chat shows only its first line, not the whole brief.
  void send(task.id, task.prompt, 'continue', 'system', undefined, { person: ctx.person ?? null, origin: { kind: 'automation', jobId: 'setup' } });
  broadcast({ type: 'setup-items', ...(ctx.person ? { person: ctx.person } : {}) });
  return { task };
}

/**
 * The setup session moved over from the person's computer (joinhandover.ts): a task with the server's setup brief for
 * the open items, the chat so far copied in by `copy` before its first turn, `lead` in front of the brief. It goes on
 * at once (without a ready model it waits like at a usage limit and goes on once one is added).
 */
export async function startMovedSetup(ctx: Ctx, o: { title: string; lead: string; copy: (taskId: string) => void }): Promise<Task> {
  const items = itemsFor(platform);
  const states = resolve(items, await detect(ctx), loadStored(ctx.person));
  const { ask: todo, later } = sessionItems(openItems(items, states), { platform, developer: getSettings(ctx.person ?? null).features.developer });
  const use = defaultProvider(ctx.person);
  const model = (await modelFor(getProvider(use.provider), use.model)) ?? '';
  const name = ctxPerson(ctx)?.name ?? userName();
  if (todo.some((i) => i.id === 'connectors')) await picksReady(8_000);
  const task = createTask({
    prompt: setupAgentPrompt({ platform, items: todo, later, name, language: getSettings(ctx.person ?? null).language }),
    cwd: homeOf(ctx), provider: use.provider, model, place: 'mac',
    title: o.title,
    ...origin(ctx),
  });
  o.copy(task.id);
  saveStored(ctx.person, { ...loadStored(ctx.person), task: task.id });
  void send(task.id, `${o.lead}\n\n${task.prompt}`, 'continue', 'system', undefined, { person: ctx.person ?? null, origin: { kind: 'automation', jobId: 'setup' } });
  broadcast({ type: 'setup-items', ...(ctx.person ? { person: ctx.person } : {}) });
  return task;
}

// The welcome tour on the server (server/onboarding.ts): the app and an outside agent drive the same tour.
//   GET  /api/onboarding   { steps: [{id, title, state: open|done|skipped, by?, at?, value?, how}], current, finished, then?, task? }
//   POST /api/onboarding   { step, action: done|skip|reopen, value?, by?: 'agent' }  |  { action: 'finish', then?: 'agent'|'none' }
//                          |  { action: 'steps', steps: [...] } (the app registers the screens it shows)
// Each effect runs through the same functions as the app's own buttons; `by` is "agent" when a task's agent calls it.
const macHere = platform === 'mac' && process.platform === 'darwin';
/** The kit's command for Cua Driver's connector: install.sh's link, else the one on the PATH (the desktop app's own). */
const kitCommand = () => kitLink() ?? 'dreamshift';
/** Demo mode: when the made-up install started (installer.ts `demoStatus`). */
let demoInstallAt: number | null = null;
const stepsOf = (t: Tour): StepId[] => t.steps?.length ? t.steps : defaultSteps(macHere, isServer());
const tourFinished = () => getSettings().onboardedAt !== null;
const tourView = (person: string | null) => {
  const t = loadTour(person);
  const cloud = !!cloudAccountUrl();
  const finished = tourFinished();
  const firstName = cloud && !finished && !t.marks.hello ? cloudFirstName(person) : undefined;
  return view(t, stepsOf(t), finished, cloud, firstName);
};
const whoOf = (ctx: Ctx): Who => (byAgent(ctx) ? 'agent' : 'person');
class Refused extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

/** The effect of a step, through the existing settings and checklist functions. Throws Refused when it cannot be done. */
async function stepEffect(ctx: Ctx, step: StepId, action: StepAction, value: unknown, by: Who): Promise<unknown> {
  const item = (id: 'model' | 'github' | 'cua', a: 'skip' | 'decline' | 'unskip') => saveStored(ctx.person, applyAction(loadStored(ctx.person), id, a, by));
  if (action === 'reopen') return value;
  switch (step) {
    case 'hello': {
      if (action !== 'done' || value === undefined) return value;
      const name = typeof value === 'string' ? clip(value.trim(), 40) : '';
      if (!name) throw new Refused('value: the first name, a non-empty string.', 400);
      // On a shared server a name is how people see each other: only the person gives their own, never an agent (it may
      // mark the step done without a value). A single computer has one person: an outside agent may set it there.
      if (isMultiplayer() && (byAgent(ctx))) throw new Refused('Only the person gives their name: mark the step done without a value, or ask them.', 403);
      // As POST /api/settings: each person's own name (on a shared server in people.json), shown at once everywhere.
      if (isMultiplayer() ? !!ctxPerson(ctx) : isAdmin(ctx)) {
        if (!setOwnName(name, ctx.person)) throw new Refused(NAME_RULE, 400);
        broadcast({ type: 'me', ...(ctx.person ? { person: ctx.person } : {}) });
      }
      return name;
    }
    case 'use': {
      if (action !== 'done' || value === undefined) return value;
      const u = usesOf(value);
      if (!u) throw new Refused('value: {everyday: boolean, dev: boolean} with at least one true (or "everyday", "dev", "both").', 400);
      saveSettings({ features: featuresOf({ ...getSettings(ctx.person ?? null).features, developer: u.dev }) }, ctx.person ?? null);
      return u;
    }
    case 'model': {
      if (action === 'skip') {
        item('model', 'skip');
        return value;
      }
      const m = DEMO ? { ready: true, which: ['Claude'] } : await modelsReady(ctx.person, claudeBin());
      if (!m.ready) throw new Refused('No model is ready yet. Connect one first: Claude (`claude auth login`, or POST /api/accounts/add on a server) or another provider (GET /api/providers, POST /api/providers); GET /api/setup says models.ready. Or skip this step.');
      return m.which;
    }
    case 'github': {
      if (action === 'skip') {
        item('github', 'skip');
        return value;
      }
      const gh = await githubLoginSettled(isMultiplayer() ? ctxPerson(ctx) : undefined);
      if (!gh) throw new Refused(`GitHub is not signed in yet: the person signs in (\`${GH_LOGIN_CARD}\`, or the tour's Sign in). Or skip this step.`);
      return gh;
    }
    case 'computer':
    case 'access': {
      // 'computer' Skip is the tour's "Not now": computer use off, its checklist item declined, no permissions asked.
      // Where the permissions screen follows (the Mac app: on its own service, and on a server when the app reads Cua
      // Driver on the Mac itself, so its list has 'access'), only that screen turns computer use on: its Skip installs
      // nothing and starts nothing (#1373, computerEffect in onboarding.ts). The setting is the person's own (a server).
      const permissions = stepsOf(loadTour(ctx.person)).includes('access');
      const mine = ctx.person ?? null;
      const fx = computerEffect(step, action, { value, permissions, current: getSettings(mine).features.computerUse });
      if (!fx) throw new Refused('value: "on" or "off".', 400);
      if (fx.computerUse !== undefined) saveSettings({ features: featuresOf({ ...getSettings(mine).features, computerUse: fx.computerUse }) }, mine);
      if (fx.item) item('cua', fx.item);
      if (step === 'access') return value;
      return action === 'done' ? (computerOn(value) ? 'on' : 'off') : undefined;
    }
    default:
      return value;
  }
}

async function onboardingRoute(ctx: Ctx, body: Record<string, unknown>) {
  const person = ctx.person;
  // An outside agent over plain HTTP (Claude Code in a terminal) says so with `by: "agent"`; a task's agent is known.
  const by: Who = body.by === 'agent' ? 'agent' : whoOf(ctx);
  let t = loadTour(person);
  if (body.action === 'welcome') {
    if (cloudAccountUrl() && !tourFinished() && !t.cloudWelcomeAt) {
      saveTour(person, { ...t, cloudWelcomeAt: Date.now() });
    }
    return tourView(person);
  }
  if (body.action === 'steps') {
    const steps = cleanSteps(body.steps, macHere, isServer());
    if (!steps) throw new Refused(`steps: a list of ${defaultSteps(macHere, isServer()).join(', ')}`, 400);
    saveTour(person, { ...t, steps });
    return tourView(person);
  }
  if (body.action === 'finish') {
    const then = body.then === 'agent' ? 'agent' : 'none';
    // The same end as the tour's own: onboarded, then (with a ready model) the setup task.
    // A fresh install completing onboarding on v0.6.0+ starts directly as Dreamshift (no rebrand reveal needed).
    const firstOnboard = getSettings().onboardedAt === null;
    saveSettings({ onboardedAt: Date.now(), ...(firstOnboard ? { brandRevealed: true } : {}) });
    t = { ...t, finishedAt: Date.now(), finishedBy: by, then };
    delete t.task;
    let note: string | undefined;
    if (then === 'agent') {
      const ready = DEMO || (await modelsReady(person, claudeBin())).ready;
      if (!ready) note = 'No model is ready, so no setup chat started; the checklist stays open.';
      else {
        const r = await startSetupAgent(ctx, null);
        if ('error' in r) note = r.error;
        else t.task = r.task.id;
      }
    }
    saveTour(person, t);
    return { ...tourView(person), ...(note ? { note } : {}) };
  }
  const step = body.step;
  // A step the tour no longer has ('install'): an older agent's call goes through unchanged, with a note.
  if (isRetiredStep(step)) return { ...tourView(person), note: retiredNote(step) };
  if (!isStepId(step)) throw new Refused(`step: one of ${stepsOf(t).join(', ')}`, 400);
  if (!stepsOf(t).includes(step)) throw new Refused(`The step "${step}" is not part of the tour here (${stepsOf(t).join(', ')}).`, 404);
  const action = String(body.action ?? 'done') as StepAction;
  if (!STEP_ACTIONS.includes(action)) throw new Refused(`action: ${STEP_ACTIONS.join(', ')}, or finish`, 400);
  const value = await stepEffect(ctx, step, action, body.value, by);
  t = mark(loadTour(person), step, action, by, value);
  saveTour(person, t);
  broadcast({ type: 'setup-items', ...(person ? { person } : {}) });
  return tourView(person);
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'onboarding' || parts.length !== 2) return false;
    try {
      if (method === 'GET') return json(res, 200, tourView(ctx.person));
      if (method === 'POST') return json(res, 200, await onboardingRoute(ctx, await readBody(req)));
    } catch (e) {
      return json(res, e instanceof Refused ? e.status : 400, { error: (e as Error).message });
    }
    return false;
  });
  // "Install what Dreamshift needs" (installer.ts): Claude Code, the GitHub CLI and on a Mac Cua Driver, on this computer.
  //   GET  /api/install   { items: [{id, title, about, state, error?}], running, progress, now, log, ready }
  //   POST /api/install   { only?: ["claude"] }  starts what is missing (failed ones again; the optional "clt" only by name); answers the status
  router.add(async (_ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'install' || parts.length !== 2) return false;
    if (DEMO) {
      if (method === 'POST') demoInstallAt ??= Date.now();
      return json(res, 200, demoStatus(demoInstallAt));
    }
    if (isServer()) return json(res, 404, { error: 'On a server its admin installs what Dreamshift needs.' });
    if (method === 'GET') return json(res, 200, installStatus());
    if (method === 'POST') {
      const body = await readBody(req);
      const only = Array.isArray(body.only) ? body.only.filter((x): x is InstallId => INSTALL_IDS.includes(x)) : undefined;
      const st = startInstall({ kit: kitCommand(), only, onChange: () => { invalidateClaudeLogin(); broadcast({ type: 'setup-items' }); } });
      return json(res, 200, st);
    }
    return false;
  });
  router.add(async (_ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'mac-permissions') return false;
    if (platform !== 'mac') return json(res, 404, { error: 'Mac permissions exist only on a Mac.' });
    if (parts.length === 2 && method === 'GET') return json(res, 200, await cuaPermissions());
    if (parts.length === 3 && parts[2] === 'cua' && method === 'POST') {
      if (!startCuaGrant()) return json(res, 400, { error: 'Cua Driver is not installed.' });
      return json(res, 200, await cuaPermissions());
    }
    return false;
  });
  // The GitHub sign-in for an app without a terminal view (the phone apps' tour and checklist): the one-time code and
  // GitHub's device page, read from the sign-in's terminal (ghdevice.ts); only the person it runs for.
  //   GET /api/github/login/<terminalId>   { code, url, done, ok }
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'github' || parts[2] !== 'login' || parts.length !== 4 || method !== 'GET') return false;
    if (byAgent(ctx)) return json(res, 403, { error: 'The GitHub sign-in is the person\'s own.' });
    const out = canAttachTerminal(ctx, parts[3]) ? terminalOutput(parts[3]) : null;
    if (!out) return json(res, 404, { error: 'No such sign-in.' });
    res.setHeader('cache-control', 'no-store');
    return json(res, 200, githubDeviceOf(out.output, out.exitCode));
  });
  // The GitHub sign-in in a terminal of the app (the setup checklist's GitHub item): as the person, a device code.
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'github' || parts[2] !== 'login' || parts.length !== 3 || method !== 'POST') return false;
    const me = ctxPerson(ctx);
    if (isMultiplayer() && !me) return json(res, 403, { error: 'You are not a person of this server.' });
    if (byAgent(ctx)) return json(res, 403, { error: 'The GitHub sign-in is the person\'s own: put the command on a card instead.' });
    const who = isMultiplayer() ? (me ?? undefined) : undefined;
    // `star`: the "Star Dreamshift on GitHub" tickbox next to the button (ticked by default, the person can untick it):
    // once the sign-in worked, that new login stars the repository, like the star prompt's own button.
    const star = (await readBody(req).catch(() => ({} as Record<string, unknown>))).star === true;
    const person = ctx.person ?? null;
    forgetGithubLogin(who);
    const id = openTerminal({ cwd: homeOf(ctx), command: ghLoginCommand(), person: !byAgent(ctx), onExit: (code) => {
      forgetGithubLogin(who);
      forgetGhToken();
      broadcast({ type: 'setup-items', ...(person ? { person } : {}) });
      if (star && code === 0 && getSettings(person).githubStar !== 'starred') void starRepo(who).then((ok) => { if (ok) saveSettings({ githubStar: 'starred' }, person); });
    } });
    trackTerminal(id, ctx.person);
    return json(res, 200, { terminalId: id });
  });
  // Which GitHub App the sign-in uses (Settings › Connectors › GitHub): Dreamshift Agents, or the person's own (self-hosting). A change
  // is the person's own click (it signs them out when the token belongs to the other app), never an agent's.
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'github' || parts[2] !== 'app' || parts.length !== 3) return false;
    const me = ctxPerson(ctx);
    if (isMultiplayer() && !me) return json(res, 403, { error: 'You are not a person of this server.' });
    const who = isMultiplayer() ? (me ?? undefined) : undefined;
    try {
      if (method === 'GET') return json(res, 200, await githubApp(who));
      if (method !== 'POST') return false;
      if (byAgent(ctx)) return json(res, 403, { error: 'Only the person changes the GitHub App, in Settings › Connectors › GitHub (it signs them out of GitHub).' });
      const body = await readBody(req);
      const app = body.reset === true ? null : { slug: String(body.slug ?? '').trim(), clientId: String(body.clientId ?? '').trim() };
      const bad = app && githubAppProblem(app);
      if (bad) return json(res, 400, { error: bad });
      const r = await setGithubApp(who, app);
      if (r.signedOut) forgetGhToken();
      broadcast({ type: 'setup-items', ...(ctx.person ? { person: ctx.person } : {}) });
      return json(res, 200, r);
    } catch (e) {
      return json(res, 500, { error: (e as Error).message });
    }
  });
  // Sign out of GitHub (Settings › Connectors › GitHub): the person's own click, never an agent's (agents would lose
  // their own GitHub access; a card asks the person instead). gh forgets its github.com logins and the app's token goes
  // (kit/lib/github.mjs `logout`); a GitHub item ticked by hand goes back to open, so the page offers Sign in again.
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'github' || parts[2] !== 'logout' || parts.length !== 3 || method !== 'POST') return false;
    const me = ctxPerson(ctx);
    if (isMultiplayer() && !me) return json(res, 403, { error: 'You are not a person of this server.' });
    if (byAgent(ctx)) return json(res, 403, { error: 'Only the person signs out of GitHub, in Settings › Connectors › GitHub (their agents lose GitHub until they sign in again).' });
    const who = isMultiplayer() ? (me ?? undefined) : undefined;
    try {
      const r = await githubLogout(who);
      saveStored(ctx.person, applyAction(loadStored(ctx.person), 'github', 'undone', 'person'));
      return json(res, 200, r);
    } catch (e) {
      return json(res, 500, { error: (e as Error).message });
    } finally {
      forgetGhToken();
      broadcast({ type: 'setup-items', ...(ctx.person ? { person: ctx.person } : {}) });
    }
  });
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'setup-items') return false;
    try {
      if (parts.length === 2 && method === 'GET') return json(res, 200, await checklist(ctx));
      if (parts.length === 3 && parts[2] === 'agent' && method === 'POST') {
        const body = await readBody(req);
        const r = await startSetupAgent(ctx, Array.isArray(body.ids) ? body.ids.map(String) : null);
        return 'error' in r ? json(res, 400, { error: r.error }) : json(res, 200, r.reused ? { ...r.task, reused: true } : r.task);
      }
      if (parts.length === 3 && method === 'POST') {
        const id = parts[2];
        if (!isItemId(id) || !itemsFor(platform).some((i) => i.id === id)) return json(res, 404, { error: `No setup item "${id}" here.` });
        const body = await readBody(req);
        const action = String(body.action ?? 'done') as Action;
        if (!(ACTIONS as string[]).includes(action)) return json(res, 400, { error: `action: ${ACTIONS.join(', ')}` });
        const by = byAgent(ctx) ? 'agent' : 'person';
        saveStored(ctx.person, applyAction(loadStored(ctx.person), id, action, by, typeof body.note === 'string' ? body.note : undefined));
        broadcast({ type: 'setup-items', ...(ctx.person ? { person: ctx.person } : {}) });
        return json(res, 200, await checklist(ctx));
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return false;
  });
  // "Create my server" in the person's desktop app: the window gets `create-server` and asks the app (preload
  // openCreateServer), which opens the setup wizard at its hosting companies (web/ServerWizard.tsx). The provider's API
  // key is still pasted there by the person, never through here.
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'setup' || parts[2] !== 'create-server' || parts.length !== 3 || method !== 'POST') return false;
    const body = await readBody(req).catch(() => ({} as Record<string, unknown>));
    const preset = createServerPreset(body);
    const person = ctx.person ?? null;
    if (!desktopOpen(person)) return json(res, 409, { error: NO_DESKTOP, fallback: 'docs/deploy.md' });
    broadcast({ type: 'create-server', preset, ...(person ? { person } : {}) });
    return json(res, 200, { ok: true, preset, note: 'Sent to the open desktop app: its window now shows Create my server. The person picks or confirms the provider there and pastes the API token on that page (never in the chat). If the window still shows Dreamshift, the desktop app is older than this call: walk them through docs/deploy.md instead.' });
  });
}

const NO_DESKTOP =
  'Create my server is a page of the Dreamshift desktop app, and no desktop app window is open here. Ask the person to open the desktop app (Mac, Windows or Linux) and call this again; or, without it, walk them through docs/deploy.md: Make a setup token at dreamshift.dev/setup/ and paste the user data it shows into a new Ubuntu 24.04 machine at their provider.';
