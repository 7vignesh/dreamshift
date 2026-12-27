// The Dreamshift network (mesh.ts, meshshare.ts, docs/mesh.md): the person's devices and network-only share links.
//   GET    /api/mesh[?self=<ip>]     → { on, control, devices }; a device that is the person's computer running tasks has
//                                       `place` (its place id, "my-mac"): the apps show it once, as that place; each has
//                                       `kind` (phone, computer, server) and the one that asks has `self: true`
//   POST   /api/mesh/join {kind}     → { code, control, target, expires, short? }: a one-time code for a new device (the
//                                       person only, never an agent); a phone's also as `short` {address, code} to type
//                                       by hand while the server's own sign-in address listens and was reached from
//                                       outside (paircodes.ts), else `shortPort` (the port to open for it)
//   POST   /api/mesh/join {kind: "desktop", claim, key}
//                                     → { sent, control, expires }: "Connect from my phone": the desktop invite link goes
//                                       sealed to the key of the computer whose QR code had `claim` and `key`
//                                       (phonejoin.ts), never back here
//   DELETE /api/mesh/join            → the person's typed phone code goes (the box showing it closed)
//   DELETE /api/mesh/devices/:id     → the person's own device leaves the network
//   GET    /api/mesh/hostkeys        → { keys }: the server's public SSH host keys, for the desktop app (meshlive.mjs pins them)
//   GET    /api/mesh/shares          → { shares }: network-only share links visible to the caller (#1240)
//   POST   /api/mesh/shares          → { share, path, link }: publish a local port on the server's network
//   DELETE /api/mesh/shares/:id      → stop sharing a port (owner or admin)
//   POST   /api/mesh/switch-seen     → the person closed the "now uses the Dreamshift network" notice (meshswitch.ts;
//                                       the person only, never an agent; kept per person, so it closes on every app)
import { byAgent } from '../ctx.ts';
import type { IncomingMessage } from 'node:http';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { SOLO_USER, customDeviceName, joinCode, meshConfig, meshDevices, removeDevice, renameDevice, selfDeviceId, sshHostKeys } from '../mesh.ts';
import { viaUnixSocket } from '../identity.ts';
import { forwardedFor, macCustomName, macStatus, renameMac, unpair } from '../macchannel.ts';
import { createShare, deleteShare, listShares, shareDeepLink, sharePath } from '../meshshare.ts';
import { isAdmin } from '../authz.ts';
import { isMultiplayer } from '../people.ts';
import { mobileToken, mobileTokenFor } from '../mobile.ts';
import { placeOfDevice } from '../macplace.ts';
import { deviceLabels, personName } from '../devicename.ts';
import { getSettings, saveSettings } from '../settings.ts';
import { readMeshSwitch } from '../meshswitch.ts';
import { dropPairCodes, makePairCode } from '../paircodes.ts';
import { signinReturnBase, signinReturnStatus } from '../signinreturn.ts';
import { displayAddress } from '../../web/paircode.ts';
import { BAD_CODE, parseClaim, parsePub, sendToClaim } from '../phonejoin.ts';

const blockedPorts = () => [Number(process.env.TASKDESK_PORT || 5270), Number(process.env.TASKDESK_MOBILE_PORT || 5272)].filter((n) => Number.isInteger(n) && n > 0);

/** The caller's address on the network: serve's X-Forwarded-For over its socket, else the phone's own `?self=`. */
function callerAddress(req: IncomingMessage, url: URL): string | null {
  if (viaUnixSocket(req)) {
    const f = forwardedFor(req);
    if (f) return f;
  }
  const hint = url.searchParams.get('self');
  return hint && /^[0-9a-f.:]{2,45}$/i.test(hint) ? hint : null;
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'mesh') return false;
    const cfg = meshConfig();
    if (method === 'POST' && parts[2] === 'switch-seen' && parts.length === 3) {
      if (byAgent(ctx)) return json(res, 403, { error: 'Only the person can close this notice.' });
      const raw = readMeshSwitch();
      if (raw?.ok) saveSettings({ meshSwitchSeen: raw.at });
      return json(res, 200, { ok: true });
    }
    try {
      if (method === 'GET' && parts.length === 2) {
        const devices = cfg ? await meshDevices(ctx) : [];
        const self = selfDeviceId(devices, callerAddress(req, url));
        // Matched by the raw network name, shown as "<name>'s <model>" (devicename.ts); the computer that is a place
        // counts first, so its row and the place read the same.
        const rows = devices.map((d) => ({ ...d, place: placeOfDevice(ctx.person, d.name, d.id) }));
        const names = deviceLabels(rows.map((d) => ({ name: d.name, kind: d.kind, first: !!d.place })), personName(ctx.person), getSettings().language);
        const shownName = (d: (typeof rows)[number], i: number) => customDeviceName(ctx, d.id) ?? (d.place ? macCustomName(ctx.person, d.id) : null) ?? names[i];
        return json(res, 200, { on: !!cfg, control: cfg?.control ?? null, devices: rows.map(({ ips: _ips, ...d }, i) => ({ ...d, name: shownName(rows[i], i), ...(d.id === self ? { self: true } : {}) })) });
      }
      if (method === 'POST' && parts[2] === 'join' && parts.length === 3) {
        const body = (await readBody(req)) as { kind?: unknown; claim?: unknown; key?: unknown };
        const phone = body?.kind === 'phone';
        // "Connect from my phone": the desktop's QR code names a claim; the invite goes to it sealed, never back here.
        const claim = typeof body?.claim === 'string' ? body.claim : null;
        const pub = typeof body?.key === 'string' ? body.key : '';
        if (claim && (phone || !parseClaim(claim) || !parsePub(pub))) return json(res, 400, { error: BAD_CODE });
        const r = await joinCode(ctx, phone ? 'phone' : 'desktop');
        res.setHeader('cache-control', 'no-store');
        if (!r.ok) return json(res, r.status, { error: r.error });
        if (claim) {
          const sent = await sendToClaim(claim, pub, r.code, Date.parse(r.expires), r.control);
          if (!sent.ok) return json(res, sent.status, { error: sent.error });
          return json(res, 200, { sent: true, control: r.control, expires: r.expires });
        }
        // The phone app also needs the person's phone-listener token (as in /api/mobile/pair): one scan does both.
        const code = phone ? `${r.code}&token=${encodeURIComponent(isMultiplayer() && ctx.person ? mobileTokenFor(ctx.person) : mobileToken())}` : r.code;
        // The same link as a code to type by hand, where the phone can ask for it: the public sign-in address, once
        // something outside this server reached it (else the phone could not either: a hint about its port instead).
        const base = phone ? signinReturnBase() : null;
        const reached = !!base && signinReturnStatus().reachedAt !== null;
        const owner = ctx.person ?? SOLO_USER;
        const short = base && reached ? makePairCode(code, Date.parse(r.expires), owner, r.keyId ?? null) : null;
        if (phone && !short) dropPairCodes(owner);
        const extra = base && short ? { short: { address: displayAddress(base.host, base.port), code: short } } : base && !reached ? { shortPort: base.port } : {};
        return json(res, 200, { code, control: r.control, target: r.target, expires: r.expires, ...extra });
      }
      if (method === 'DELETE' && parts[2] === 'join' && parts.length === 3) {
        // The box or dialog that showed the code closed: its typed code goes (the QR code's key stays until it expires).
        if (byAgent(ctx)) return json(res, 403, { error: 'Only the person can do this.' });
        dropPairCodes(ctx.person ?? SOLO_USER);
        return json(res, 200, { ok: true });
      }
      if (method === 'GET' && parts[2] === 'hostkeys' && parts.length === 3) {
        return json(res, 200, { keys: cfg ? sshHostKeys() : [] });
      }
      if (method === 'DELETE' && parts[2] === 'devices' && parts.length === 4) {
        if (!(await removeDevice(ctx, parts[3]))) return json(res, 404, { error: 'No such device of yours.' });
        // A computer paired through the Mac channel (often at once, when it joined with the person's own desktop code)
        // is forgotten too: removing it from the network must not leave it listed as a paired computer.
        if (macStatus(ctx.person).macs.some((m) => m.id === parts[3])) unpair(ctx.person, parts[3]);
        return json(res, 200, { ok: true });
      }
      if (method === 'POST' && parts[2] === 'devices' && parts[4] === 'rename' && parts.length === 5) {
        const body = (await readBody(req)) as { name?: unknown };
        const r = await renameDevice(ctx, parts[3], typeof body?.name === 'string' ? body.name : '');
        if (!r.ok) return json(res, r.status, { error: r.error });
        try {
          if (macStatus(ctx.person).macs.some((m) => m.id === parts[3])) renameMac(ctx.person, parts[3], r.name);
        } catch {}
        return json(res, 200, { ok: true, name: r.name });
      }
      if (method === 'GET' && parts[2] === 'shares' && parts.length === 3) {
        const shares = listShares(ctx.person, isMultiplayer()).map((s) => ({ ...s, path: sharePath(s.id), link: shareDeepLink(s.id) }));
        return json(res, 200, { shares });
      }
      if (method === 'POST' && parts[2] === 'shares' && parts.length === 3) {
        const body = (await readBody(req)) as { port?: unknown; label?: unknown; people?: unknown; task?: unknown };
        const people = Array.isArray(body?.people) ? body.people.map(String) : [];
        const share = createShare({
          port: Number(body?.port),
          label: typeof body?.label === 'string' ? body.label : undefined,
          owner: ctx.person ?? '',
          people,
          task: typeof body?.task === 'string' ? body.task : undefined,
          blockedPorts: blockedPorts(),
          multi: isMultiplayer(),
        });
        return json(res, 201, { share, path: sharePath(share.id), link: shareDeepLink(share.id) });
      }
      if (method === 'DELETE' && parts[2] === 'shares' && parts.length === 4) {
        const out = deleteShare(parts[3], ctx.person, isMultiplayer(), isAdmin(ctx));
        if (out === 'not_found') return json(res, 404, { error: 'No such share link.' });
        if (out === 'forbidden') return json(res, 403, { error: 'Only the owner or an admin can stop this share link.' });
        return json(res, 200, { ok: true });
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return false;
  });
}
