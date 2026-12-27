// Adding people to a shared server from the app (addperson.ts). An admin's own click only: an agent never adds a person.
//   GET  /api/people-admin        → { people, mesh, status, me }  (admins; me: who looks). Each person: { id, name,
//                                   admin, invited?, setup?, invite? }: `invited` until they joined (invites.ts),
//                                   `setup` (account | gateway | invite) while root sets them up (they are not in
//                                   people.json yet), `invite` { code, expires } while their invite link is valid.
//   POST /api/people-admin {name, admin?} → { rid, id }  (admins; only with the Dreamshift network set up). The person
//                                   shows at once with `setup`; root needs seconds, no restart.
//   POST /api/people-admin/:id/invite → { code, expires }  a new invite link for a person who has not joined
//                                   (the person's next ones they make themselves)
//   POST /api/people-admin/:id {admin} → { id, admin }  a person's role (never your own, never the last admin)
//   DELETE /api/people-admin/:id → { id, name, rid?, stopped, paused, devices, note? }  remove from the server
//                                   (never yourself, never the last admin; removeperson.ts says what goes and stays)
import { byAgent } from '../ctx.ts';
import crypto from 'node:crypto';
import os from 'node:os';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { isAdmin } from '../authz.ts';
import { getPerson, isMultiplayer, listPeople, setAdmin } from '../people.ts';
import { SOLO_USER, inviteCode, meshConfig, peopleWithDevices } from '../mesh.ts';
import { addStatus, checkNewPerson, checkRemove, checkRoleChange, idFromName, removedIds, soloToTeamCommands, writeRequest, type AddStep } from '../addperson.ts';
import { isServer } from '../mode.ts';
import { userName } from '../settings.ts';
import { removePerson } from '../removeperson.ts';
import { broadcast, listTasks } from '../store.ts';
import { dropInvited, invitedList, isInvited, noteInvited, setInviteCode, syncAddStatus } from '../invites.ts';

/** One row of the Team page. */
type Row = { id: string; name: string; admin: boolean; invited?: true; setup?: AddStep; invite?: { code: string; expires: number } };

/** Who joined already among the invited (a device of theirs on the network): off the invited list. Headscale away: as
 *  it was. */
async function noteDevices(mesh: boolean): Promise<void> {
  const inv = Object.keys(invitedList());
  if (!mesh || !inv.length) return;
  const joined = await peopleWithDevices().catch(() => new Set<string>());
  for (const id of inv) if (joined.has(id)) dropInvited(id);
}

export function register(router: Router) {
  let removing = false;
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'people-admin' || parts.length < 2 || parts.length > 4 || (parts.length === 4 && parts[3] !== 'invite')) return false;
    if (!isMultiplayer()) {
      // A server for one person: Team shows that person alone and the commands that make it a team server (the same
      // shape as below, plus `solo`). A computer's own install has nothing to share.
      if (!isServer() || parts.length !== 2 || method !== 'GET') return json(res, 404, { error: 'People are for a shared server.' });
      if (byAgent(ctx)) return json(res, 403, { error: 'Only an admin adds people, with their own click.' });
      const name = userName(null);
      return json(res, 200, {
        people: [{ id: SOLO_USER, name: name || 'Admin', admin: true }],
        mesh: !!meshConfig(),
        status: { installed: false },
        me: SOLO_USER,
        solo: { commands: soloToTeamCommands({ name, home: os.homedir() }) },
      });
    }
    if (!isAdmin(ctx) || byAgent(ctx)) return json(res, 403, { error: 'Only an admin adds people, with their own click.' });
    if (parts.length >= 3) {
      // A person's own click only: the rules below are about who clicks (never yourself), so a person must click.
      if (!ctx.person || ctx.actor.kind !== 'person' || ctx.actor.person !== ctx.person) return json(res, 403, { error: 'Only an admin changes people, with their own click.' });
      const id = parts[2];
      if (parts.length === 4) {
        if (method !== 'POST') return false;
        if (!meshConfig()) return json(res, 409, { error: 'Invite links are for a server on the Dreamshift network. Set the network up first (scripts/server/mesh.sh, docs/mesh.md).' });
        if (!getPerson(id)) return json(res, 404, { error: 'This person is not on this server.' });
        await noteDevices(true);
        if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin changes people, with their own click.' });
        if (!getPerson(id)) return json(res, 404, { error: 'This person is not on this server.' });
        if (!isInvited(id)) return json(res, 409, { error: 'This person has joined already. They make invite links for their other devices themselves.' });
        const r = await inviteCode(id);
        if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin changes people, with their own click.' });
        if (!getPerson(id)) return json(res, 404, { error: 'This person is not on this server.' });
        if (!isInvited(id)) return json(res, 409, { error: 'This person has joined already. They make invite links for their other devices themselves.' });
        if (!r.ok) return json(res, r.status, { error: r.error });
        const expires = Date.parse(r.expires);
        setInviteCode(id, r.code, expires);
        return json(res, 200, { code: r.code, expires });
      }
      if (method === 'POST') {
        const body = (await readBody(req, 1024)) as { admin?: unknown };
        // The sender's role may have changed while the body was being read.
        if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin changes people, with their own click.' });
        if (typeof body.admin !== 'boolean') return json(res, 400, { error: 'Say admin: true or false.' });
        const why = checkRoleChange(ctx.person, id, body.admin, listPeople());
        if (why) return json(res, getPerson(id) ? 409 : 404, { error: why });
        const p = setAdmin(id, body.admin);
        if (!p) return json(res, 500, { error: 'Dreamshift could not change people.json.' });
        // That person's open app reads /api/me again, as after a name change: an admin's pages (Team) go away at once.
        broadcast({ type: 'me', person: p.id });
        return json(res, 200, { id: p.id, admin: p.admin });
      }
      if (method === 'DELETE') {
        const why = checkRemove(ctx.person, id, listPeople());
        if (why) return json(res, getPerson(id) ? 409 : 404, { error: why });
        // Keep the root request slot available while removal is awaiting network cleanup.
        if (removing) return json(res, 409, { error: 'Another change to the people on this server is running. Wait until it is done.' });
        removing = true;
        try {
          const r = await removePerson(id);
          if (!r.ok) return json(res, r.status, { error: r.error });
          const { ok: _ok, ...out } = r;
          return json(res, 200, out);
        } finally {
          removing = false;
        }
      }
      return false;
    }
    const mesh = !!meshConfig();
    if (method === 'GET') {
      const now = Date.now();
      const status = syncAddStatus(now);
      await noteDevices(mesh);
      if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin adds people, with their own click.' });
      const inv = invitedList();
      const invite = (id: string) => {
        const e = inv[id];
        return e?.code && e.expires && e.expires > now ? { invite: { code: e.code, expires: e.expires } } : {};
      };
      const people: Row[] = listPeople().map((p) => ({ id: p.id, name: p.name, admin: p.admin, ...(inv[p.id] ? { invited: true as const, ...invite(p.id) } : {}) }));
      // Added, and root is still at it: the row shows the step (a request not picked up yet: the account).
      for (const [id, e] of Object.entries(inv)) {
        if (people.some((p) => p.id === id)) continue;
        const step = status.rid === e.rid && status.state === 'running' ? (status.step ?? 'account') : 'account';
        people.push({ id, name: e.name, admin: e.admin, invited: true, setup: step });
      }
      return json(res, 200, { people, mesh, status, ...(ctx.person ? { me: ctx.person } : {}) });
    }
    if (method === 'POST') {
      const body = (await readBody(req, 4096)) as { name?: unknown; admin?: unknown };
      if (!isAdmin(ctx)) return json(res, 403, { error: 'Only an admin adds people, with their own click.' });
      if (removing) return json(res, 409, { error: 'Another change to the people on this server is running. Wait until it is done.' });
      const status = addStatus();
      if (!status.installed) return json(res, 409, { error: 'This server cannot add people from the app yet: an admin runs scripts/install-server.sh once.' });
      // A run that never ended (the machine restarted under it) does not block for ever.
      if (status.state === 'running' && Date.now() - (status.at ?? 0) < 30 * 60_000) return json(res, 409, { error: 'Another person is being added. Wait until it is done.' });
      const rid = crypto.randomBytes(8).toString('hex');
      const checked = checkNewPerson(
        { name: String(body.name ?? ''), admin: body.admin === true },
        // Also the people still being set up (not in people.json yet): never the same id or name twice.
        [...listPeople().map((p) => ({ id: p.id, name: p.name })), ...Object.entries(invitedList()).filter(([id]) => !getPerson(id)).map(([id, e]) => ({ id, name: e.name })), ...removedIds(new Set(listPeople().map((p) => p.id)), listTasks().map((t) => t.owner), idFromName(String(body.name ?? '')))],
        mesh,
        rid,
      );
      if (!checked.ok) return json(res, 400, { error: checked.error });
      try {
        writeRequest(checked.request);
      } catch (e) {
        return json(res, 409, { error: (e as Error).message });
      }
      const r = checked.request;
      noteInvited(r.id, { name: r.name, admin: r.admin, at: Date.now(), rid });
      return json(res, 200, { rid, id: r.id });
    }
    return false;
  });
}
