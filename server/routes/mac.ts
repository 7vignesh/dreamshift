// The Mac channel in the app: the person's Mac (online, a Mac that waits for an OK) and the
// log (server mode, macchannel.ts); on the Mac the state of its end (macagent.ts). POST /api/mac/update-channel
// {channel, mac?}: a paired computer's own update channel (the person only). POST /api/mac/update {mac?}: Update now on
// a paired computer's own install (the person only; computerupdate.ts).
import { byAgent } from '../ctx.ts';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { isServer } from '../mode.ts';
import { answerPairing, forgetRefused, macAuto, macGuardShown, macLog, macStatus, setAwakeOn, setMacAuto, resolveMac, setPrimaryMac, renameMac, setChannelOn, unpair, updateComputerNow } from '../macchannel.ts';
import { channelOf } from '../serverupdate.ts';
import { macAgentStatus } from '../macagent.ts';
import { ACTIONS } from '../macactions.ts';
import { forgetMacPhone, setMacGuard, setMacWindow, unpairQueued } from '../macguard.ts';
import { removeMacKey } from '../sitelogins.ts';
import { dismissAllOnMac } from '../loginsonmac.ts';
import { closeComputer } from '../runner.ts';
import { MAC_PLACE } from '../macplace.ts';
import { listTasks } from '../store.ts';

/**
 * The Mac guard as the Mac said (its own setting): on, an iPhone paired, and whether it can switch it with Touch ID.
 * While the Mac is offline: what it said last (`live: false`), so a paired iPhone still shows as paired.
 */
function guardView(person: string | null) {
  const info = macStatus(person).info;
  const g = macGuardShown(person);
  if (!g) return null;
  const queued = unpairQueued(person);
  return { on: g.on, paired: g.paired && !(queued && !g.live), live: g.live, setOnMac: !!info?.caps.includes('guard-set'), unpairQueued: queued, window: g.window ?? 120, setWindow: !!info?.caps.includes('guard-window') };
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[1] !== 'mac') return false;
    if (!isServer()) return method === 'GET' && parts.length === 2 ? json(res, 200, { side: 'mac', agent: macAgentStatus() }) : json(res, 404, { error: 'Not found' });
    if (method === 'GET' && parts.length === 2) {
      return json(res, 200, { side: 'server', ...macStatus(ctx.person), guard: guardView(ctx.person), auto: macAuto(ctx.person), log: macLog(ctx.person), actions: Object.entries(ACTIONS).map(([name, d]) => ({ name, about: d.about, args: d.args, writes: d.writes })) });
    }
    if (method !== 'POST') return false;
    const body = await readBody(req);
    try {
      // Trusting a computer and letting agents run on it without asking are the person's own clicks, never an agent's
      // (an agent could otherwise pair a machine it controls as "your computer").
      const agent = byAgent(ctx);
      if (agent && ((parts[2] === 'pairing' && body.allow === true) || (parts[2] === 'auto' && body.on === true))) return json(res, 403, { error: 'Only the person can do this, in Settings › Your computer.' });
      // Turning the guard off and forgetting the phone weaken it: an agent never even asks the computer for them (the
      // computer's Touch ID would still decide, but a dialog an agent raised must not be what the person confirms).
      if (agent && parts[2] === 'guard' && (body.on === false || parts[3] === 'forget')) return json(res, 403, { error: 'Only the person can do this, in Settings › Your computer.' });
      if (parts[2] === 'pairing') {
        answerPairing(ctx.person, body.allow === true, typeof body.mac === 'string' ? body.mac : undefined);
        return json(res, 200, macStatus(ctx.person));
      }
      // "Run on my Mac without asking": the person's own setting.
      if (parts[2] === 'auto') {
        if (typeof body.on !== 'boolean') return json(res, 400, { error: 'on must be true or false' });
        return json(res, 200, setMacAuto(ctx.person, body.on));
      }
      // Settings › Your computer › Keep awake: whether a paired computer stays awake while this server runs chats or tools there.
      if (parts[2] === 'awake' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person can do this, in Settings › Your computer.' });
        if (typeof body.on !== 'boolean') return json(res, 400, { error: 'on must be true or false' });
        const r = await setAwakeOn(ctx.person, typeof body.mac === 'string' ? body.mac : undefined, body.on);
        return r.ok ? json(res, 200, { ok: true, awake: r.awake, ...macStatus(ctx.person) }) : json(res, r.status, { error: r.error });
      }
      // The Mac guard: the Mac asks for Touch ID and decides (macguardmac.ts setGuardHere); the server only asks. Waits
      // for the person at the Mac (up to two minutes).
      if (parts[2] === 'guard' && parts.length === 3) {
        if (typeof body.on !== 'boolean') return json(res, 400, { error: 'on must be true or false' });
        const r = await setMacGuard(ctx.person, body.on);
        return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, guard: guardView(ctx.person) } : { error: r.error ?? 'Not changed.' });
      }
      // How long one approval on the computer lasts: the person's own pick (a longer time weakens the guard).
      if (parts[2] === 'guard' && parts[3] === 'window') {
        if (agent) return json(res, 403, { error: 'Only the person can do this, in Settings › Your computer.' });
        if (typeof body.minutes !== 'number') return json(res, 400, { error: 'minutes must be a number' });
        const r = await setMacWindow(ctx.person, body.minutes);
        return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, guard: guardView(ctx.person) } : { error: r.error ?? 'Not changed.' });
      }
      // Forget the paired iPhone on the Mac (Touch ID there): the server's copy of that pairing goes too.
      if (parts[2] === 'guard' && parts[3] === 'forget') {
        const r = await forgetMacPhone(ctx.person);
        if (r.ok && isServer()) {
          // That computer only (the default one, where the phone was forgotten). Single-user server mode keeps the
          // server's records under '' (like the phone's unpair route, mobile.ts).
          const who = ctx.person ?? '';
          const d = resolveMac(ctx.person);
          const node = d.ok ? d.id : null;
          removeMacKey(who, { pairing: true, node });
          dismissAllOnMac(who, node);
        }
        return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, guard: guardView(ctx.person) } : { error: r.error ?? 'Not changed.' });
      }
      // Several Macs: which one is the default (run_on_mac without `mac`, "my-mac").
      if (parts[2] === 'primary') {
        if (agent) return json(res, 403, { error: 'Only the person can do this, in Settings > Your computer.' });
        if (typeof body.mac !== 'string') return json(res, 400, { error: 'mac must be a Mac id' });
        setPrimaryMac(ctx.person, body.mac);
        return json(res, 200, macStatus(ctx.person));
      }
      // "I'm closing my computer": every task there moves to the server (closeComputer in runner.ts). Answers at once
      // with how many; the moves go on behind (each task's chat shows its own).
      if (parts[2] === 'closing') {
        // The person's own click (the app, the menu, the phone app): it stops agents and pushes their folders.
        if (agent) return json(res, 403, { error: 'Only the person can do this: ⇧D › I\'m closing my computer.' });
        const person = ctx.person;
        const moving = listTasks().filter((t) => t.place === MAC_PLACE && (t.owner ?? null) === person && t.status !== 'archived' && !t.incognito);
        const working = moving.filter((t) => t.status === 'working').length;
        void closeComputer(person).catch((e) => console.error(`[closing] ${String(e)}`));
        return json(res, 200, { moving: moving.length, working });
      }
      // Settings › Maintenance › Update settings: the update channel of a paired computer's own install (its service on
      // a Mac, the desktop app on Windows and Linux), the person's own pick on the web or the phone; never an agent's.
      if (parts[2] === 'update-channel' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person picks the update channel of their computer, in Settings › Maintenance.' });
        const channel = channelOf(body.channel);
        if (!channel) return json(res, 400, { error: 'channel must be stable, beta or edge' });
        const r = await setChannelOn(ctx.person, typeof body.mac === 'string' ? body.mac : undefined, channel);
        return r.ok ? json(res, 200, { ok: true, channel: r.channel, ...macStatus(ctx.person) }) : json(res, r.status, { error: r.error });
      }
      // Settings › Maintenance › Your computers › Update now: the computer updates its own install to the newest version
      // of its channel (with the Computer guard on, after its approval). The person's click only, never an agent's: an
      // update restarts Dreamshift there and may end the work running on it.
      if (parts[2] === 'update' && parts.length === 3) {
        if (agent) return json(res, 403, { error: 'Only the person updates Dreamshift on their computer, in Settings › Maintenance.' });
        const r = await updateComputerNow(ctx.person, typeof body.mac === 'string' ? body.mac : undefined);
        return r.ok ? json(res, 200, { ok: true, state: r.state, ...macStatus(ctx.person) }) : json(res, r.status, { error: r.error });
      }
      // A refused computer may ask again (the person's or their agent's click: it pairs nothing).
      if (parts[2] === 'refused' && parts[3] === 'forget') {
        if (typeof body.mac !== 'string') return json(res, 400, { error: 'mac must be a computer id' });
        forgetRefused(ctx.person, body.mac);
        return json(res, 200, macStatus(ctx.person));
      }
      if (parts[2] === 'rename') {
        if (agent) return json(res, 403, { error: 'Only the person can do this, in Settings > Your computer.' });
        if (typeof body.mac !== 'string' || typeof body.name !== 'string') return json(res, 400, { error: 'mac and name are needed' });
        renameMac(ctx.person, body.mac, body.name);
        return json(res, 200, macStatus(ctx.person));
      }
      if (parts[2] === 'unpair') {
        if (agent) return json(res, 403, { error: 'Only the person can do this, in Settings > Your computer.' });
        unpair(ctx.person, typeof body.mac === 'string' ? body.mac : undefined);
        return json(res, 200, macStatus(ctx.person));
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return false;
  });
}
