// GET /api/server-update: how this server updates itself (serverupdate.ts) and how far it is behind the newest
// Dreamshift (serverversion.ts, `version`). POST: update now (everyone of the server), switch the channel or automatic updates (an
// admin, or their agent through the `api` tool). Server mode only.
// GET /api/version: the code this service runs and how far it is behind (both modes; the desktop app asks it to tell
// an old server apart: a server without this route predates it), and its update channel.
// GET /api/track?platform=ios|android&build=<n>&source=store|testflight: one track, SERVER = DESKTOP = MOBILE (track.ts):
// the server's channel, whether that phone build can be on it, and what to do when it can not.
// GET /api/devices: the Dreamshift version and channel of this server (or computer) and of every device of the person
// heard from in 30 days (devices.ts). POST /api/devices/seen {kind: desktop, id, name, version, build, channel}: a
// desktop app's own report.
// POST /api/update-channel {channel}: a computer's own channel (Mac mode; the file update-mac.sh follows). A server
// switches through POST /api/server-update.
// GET /api/server-security: the security hardening of this server (serversecurity.ts): firewall, updates, fail2ban,
// how SSH is reached, the ports that listen.
// Server Security (securityguard.ts): GET /api/server-security has `guard` (settings, last scan, updates, actions, bot);
// GET /api/server-security/findings every finding; POST /api/server-security/settings {mode, delayDays, rebootWindow,
// emergency, pauseHours} (the person only; an agent puts the three-choice card up, 202); POST /api/server-security/action {action, args, reason} leaves a request for
// root's broker (an agent counts as the bot; open-port and start-container from an agent put a card up, 202);
// GET /api/server-security/action/<id> root's answer.
// GET /api/server-dictation: local speech to text on this server (serverdictation.ts): whether whisper.cpp works here and
// the last install. POST {action: install}: an admin asks root to build whisper.cpp, download its model and turn it on
// (scripts/server/dictation.sh); an agent puts a card up instead (202), applied on an admin's click. Server mode only. POST {action: check|apply|undo|confirm, closeSsh?}: an admin (or their
// agent, the setup session's `security` item, for check and apply) asks root to do it (scripts/server/secure.sh);
// closing SSH, undo and confirm from an agent put a card up instead (202). Server mode only.
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { isAdmin } from '../authz.ts';
import { LOCAL_AGENT, byAgent } from '../ctx.ts';
import { getTask } from '../store.ts';
import { publicPeople } from '../people.ts';
import { desktopService, isServer } from '../mode.ts';
import { channelOf, computerChannel, readRequest, requestUpdate, serverUpdate, setComputerChannel } from '../serverupdate.ts';
import { followChannel } from '../channelfollow.ts';
import { versionInfo } from '../serverversion.ts';
import { dictationRequest, proposeDictation, requestDictation, serverDictation } from '../serverdictation.ts';
import { PERSON_ONLY, SECURITY_ACTIONS, byHandNote, personActionsInApp, proposeSecurity, requestSecurity, securityRequest, serverSecurity, type SecurityAction } from '../serversecurity.ts';
import { PERSON_ONLY_ACTIONS, actionRequest, actionResult, applyGuardSettings, guardInstalled, guardOverview, proposeGuardAction, proposeGuardMode, readScan, requestAction, settingsPatch } from '../securityguard.ts';
import { knownBuilds, phoneChannels, trackReport, type Platform, type Source } from '../track.ts';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { noteDevice, seenDevices, thisComputerChannel, type SeenDevice } from '../devices.ts';

/** The origin of the running checkout (its own repository, so a fork compares against itself). */
function originOf(): string | null {
  try {
    return execFileSync('git', ['-c', 'safe.directory=*', '-C', fileURLToPath(new URL('../..', import.meta.url)), 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim() || null;
  } catch {
    return null;
  }
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[1] === 'version' && parts.length === 2 && method === 'GET') {
      const channel = isServer() ? serverUpdate().channel : computerChannel();
      // A computer without a channel file (a checkout run by hand) follows the trunk, like edge.
      // `desktop`: the desktop app's own service (it keeps Cua Driver on a Mac, electron/cuadriver.cjs).
      return json(res, 200, { mode: isServer() ? 'server' : 'mac', ...(desktopService() ? { desktop: true } : {}), ...(channel ? { channel } : {}), ...versionInfo(channel ?? (isServer() ? undefined : 'edge')) });
    }
    if (parts[1] === 'track' && parts.length === 2 && method === 'GET') {
      const server = isServer() ? (serverUpdate().channel ?? 'edge') : thisComputerChannel(ctx.person);
      const platform = url.searchParams.get('platform') === 'android' ? 'android' : url.searchParams.get('platform') === 'ios' ? 'ios' : null;
      const build = Number(url.searchParams.get('build'));
      const src = url.searchParams.get('source');
      const source: Source = src === 'store' || src === 'testflight' ? src : 'unknown';
      if (!platform) return json(res, 200, { server, state: 'unknown', phone: [], actions: [] });
      const builds = knownBuilds(originOf());
      // Settings › Maintenance › Versions (devices.ts): this phone, its version and the channels its build can be on.
      // Older builds send no `device`: one entry per platform then.
      const q = url.searchParams;
      noteDevice(ctx.person, { kind: platform === 'ios' ? 'iphone' : 'android', id: q.get('device') || platform, name: q.get('name') || (platform === 'ios' ? 'iPhone' : 'Android phone'), version: q.get('version'), build, channels: phoneChannels(platform as Platform, build, builds, source) });
      return json(res, 200, trackReport(server, platform as Platform, build, builds, source));
    }
    // Settings › Maintenance › Versions: this server (or this computer) first, then every device of the person heard from.
    if (parts[1] === 'devices' && parts.length === 2 && method === 'GET') {
      const v = versionInfo();
      const self: SeenDevice = {
        id: 'self',
        kind: isServer() ? 'server' : 'computer',
        name: os.hostname().replace(/\.local$/, ''),
        ...(v.version ? { version: v.version } : {}),
        ...(v.commit ? { commit: v.commit.slice(0, 7) } : {}),
        channel: isServer() ? (serverUpdate().channel ?? 'edge') : thisComputerChannel(ctx.person),
        at: Date.now(),
      };
      return json(res, 200, { devices: [self, ...seenDevices(ctx.person)] });
    }
    // A desktop app tells the server its own version and channel (web/App.tsx, at start).
    if (parts[1] === 'devices' && parts[2] === 'seen' && parts.length === 3 && method === 'POST') {
      const b = await readBody(req);
      if (b.kind !== 'desktop') return json(res, 400, { error: 'kind must be desktop' });
      const d = noteDevice(ctx.person, b);
      return d ? json(res, 200, d) : json(res, 400, { error: 'id is missing' });
    }
    if (parts[1] === 'update-channel' && parts.length === 2 && method === 'POST') {
      if (isServer()) return json(res, 404, { error: 'A server switches its channel in Settings › Maintenance › Server updates (POST /api/server-update).' });
      if (byAgent(ctx)) return json(res, 403, { error: 'Only the owner of this computer can change its update channel.' });
      if (!isAdmin(ctx)) return json(res, 403, { error: 'Only the owner of this computer can change its update channel.' });
      const channel = channelOf((await readBody(req)).channel);
      if (!channel) return json(res, 400, { error: 'channel must be stable, beta or edge' });
      if (!computerChannel()) return json(res, 409, { error: 'This computer does not update itself (no update channel): it runs a checkout by hand.' });
      setComputerChannel(channel);
      return json(res, 200, { mode: 'mac', channel, ...versionInfo(channel) });
    }
    // Server Security (securityguard.ts, docs/server-security.md): settings, every finding, actions through root's broker.
    if (parts[1] === 'server-security' && (parts.length === 3 || (parts.length === 4 && parts[2] === 'action'))) {
      if (!isServer()) return json(res, 404, { error: 'Server Security runs on a server only.' });
      if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin of this server can see or change its security.' });
      const agentTask = ctx.actor.kind === 'agent' ? ctx.actor.taskId : ctx.via;
      const task = agentTask ? getTask(agentTask) : undefined;
      const canPropose = task && (task.owner ?? null) === ctx.person;
      if (parts[2] === 'findings' && parts.length === 3 && method === 'GET') return json(res, 200, { scan: readScan() });
      if (parts[2] === 'action' && parts.length === 4 && method === 'GET') {
        const r = actionResult(parts[3]!);
        return json(res, 200, r ?? { id: parts[3], pending: true });
      }
      if (method !== 'POST') return false;
      if (parts[2] === 'settings') {
        // The person's own choice (Settings, or Dreamshift's card): an agent only puts that card up (202).
        if (agentTask) {
          if (!canPropose) return json(res, 403, { error: 'Only the person changes Server Security.' });
          return json(res, 202, { asked: true, note: proposeGuardMode(task.id) });
        }
        const patch = settingsPatch(await readBody(req));
        if (typeof patch === 'string') return json(res, 400, { error: patch });
        await applyGuardSettings(patch, ctx.person ?? null);
        return json(res, 200, { ...serverSecurity(), guard: guardOverview() });
      }
      if (parts[2] === 'action' && parts.length === 3) {
        const r = actionRequest(await readBody(req));
        if (typeof r === 'string') return json(res, 400, { error: r });
        if (!guardInstalled()) return json(res, 409, { error: 'Server Security is not set up on this server yet. It comes with the next update (Settings › Maintenance › Server updates › Update now).' });
        if (agentTask && PERSON_ONLY_ACTIONS.includes(r.action)) {
          if (!canPropose) return json(res, 403, { error: 'Only the person takes this step.' });
          return json(res, 202, { asked: true, note: proposeGuardAction(task.id, r) });
        }
        // An agent is always the bot to root (its narrower rules); the person's own click is the person.
        const id = requestAction(r, agentTask ? 'bot' : 'person', ctx.person ?? null);
        return json(res, 202, { id, pending: true, note: `Root checks it now: GET /api/server-security/action/${id} gives the result.` });
      }
      return false;
    }
    if (parts[1] === 'server-security' && parts.length === 2) {
      if (!isServer()) return json(res, 404, { error: 'Only a server is hardened this way.' });
      if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin of this server can see or change its security.' });
      if (method === 'GET') return json(res, 200, { ...serverSecurity(), guard: guardOverview() });
      if (method !== 'POST') return false;
      const a = securityRequest(await readBody(req));
      if (!SECURITY_ACTIONS.includes(a as SecurityAction)) return json(res, 400, { error: a });
      // Closing public SSH, opening it again and the confirmation: the person's own click. An agent gets a card up.
      if (PERSON_ONLY.includes(a as SecurityAction) && (ctx.actor.kind === 'agent' || ctx.via)) {
        // The api tool sets `via` to the task id (an agent's call), so `via` is the agent here, never a reason to refuse.
        const agentTask = ctx.actor.kind === 'agent' ? ctx.actor.taskId : ctx.via;
        // An agent of no known task (LOCAL_AGENT, or an id with no task) has no chat to put the card in.
        if (!agentTask || agentTask === LOCAL_AGENT || !getTask(agentTask)) return json(res, 403, { error: 'Only the person closes or opens SSH.' });
        return json(res, 202, { asked: true, note: proposeSecurity(agentTask, a as SecurityAction) });
      }
      // A single-user server: root does not take these from the app (its agents could write the request too).
      if (PERSON_ONLY.includes(a as SecurityAction) && !personActionsInApp()) return json(res, 409, { error: byHandNote(a as SecurityAction) });
      if (!serverSecurity().installed) {
        return json(res, 409, { error: 'The security hardening is not set up on this server yet. It comes with the next update (Settings › Maintenance › Server updates › Update now), or run once as root: sudo /opt/taskdesk-deploy/scripts/server/secure.sh apply' });
      }
      requestSecurity(a as SecurityAction);
      return json(res, 200, serverSecurity());
    }
    if (parts[1] === 'server-dictation' && parts.length === 2) {
      if (!isServer()) return json(res, 404, { error: 'Only a server installs speech to text this way. On a Mac: ./scripts/install.sh.' });
      if (method === 'GET') return json(res, 200, { ...serverDictation(), admin: isAdmin(ctx) });
      if (method !== 'POST') return false;
      const a = dictationRequest(await readBody(req));
      if (a !== 'install') return json(res, 400, { error: a });
      // Root builds and installs software here: an admin's own click. An admin's agent gets a card up for it.
      const agentTask = ctx.actor.kind === 'agent' ? ctx.actor.taskId : ctx.via;
      if (agentTask) {
        if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin of this server installs speech to text, by their own click.' });
        return json(res, 202, { asked: true, note: proposeDictation(agentTask) });
      }
      if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin of this server can install speech to text.' });
      if (!serverDictation().installed) {
        return json(res, 409, { error: 'Installing speech to text from the app is not set up on this server yet. It comes with the next update (Settings › Maintenance › Server updates › Update now), or run once as root: sudo /opt/taskdesk-deploy/scripts/server/dictation.sh install' });
      }
      requestDictation();
      return json(res, 200, { ...serverDictation(), admin: true });
    }
    if (parts[1] !== 'server-update' || parts.length !== 2) return false;
    if (!isServer()) return json(res, 404, { error: 'Only a server updates this way. On a Mac: Dreamshift › Update Now.' });
    if (method === 'GET') {
      const s = serverUpdate();
      const admin = isAdmin(ctx);
      // Who can change channel and automatic updates (named to the others).
      const admins = admin ? undefined : publicPeople().filter((p) => p.admin).map((p) => p.name);
      return json(res, 200, { ...s, admin, ...(admins ? { admins } : {}), version: versionInfo(s.channel) });
    }
    if (method !== 'POST') return false;
    const r = readRequest(await readBody(req));
    if (typeof r === 'string') return json(res, 400, { error: r });
    // Everyone of the server may update it now (only merged code goes live, working tasks resume); the channel and
    // automatic updates stay an admin's choice.
    const admin = isAdmin(ctx);
    if (!admin && (r.channel !== undefined || r.auto !== undefined)) return json(res, 403, { error: 'Only an admin of this server can change the channel or automatic updates.' });
    const s = serverUpdate();
    if (!s.installed) {
      return json(res, 409, {
        error: 'Automatic updates are not set up on this server yet. Run once as root: sudo /opt/taskdesk-deploy/scripts/update-server.sh (or the install-server.sh of your checkout); after that every update goes through Dreamshift.',
      });
    }
    requestUpdate(r);
    // One channel: every connected computer moves with the server (offline ones when they are back, channelfollow.ts).
    if (r.channel) followChannel(r.channel);
    return json(res, 200, { ...serverUpdate(), admin });
  });
}
