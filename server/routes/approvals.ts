// Live accesses in the app (server/liveaccess.ts): what the person approved that still runs, and End now.
//   GET  /api/approvals/live   { live: LiveAccess[] }: the person's (or their own agent's) view; no token, no secret
//   POST /api/approvals/end    { kind: "account" | "login" | "computer", id }: ends one live access now
// Ending only takes rights away, so the person's own browser or desktop app may do it (approving stays on the phone,
// the computer's Touch ID or Windows Hello). Still the person's own click: never an agent (the `api` tool, a task's
// via), never "nobody", never a local caller on a shared server (there every local user would count as the node's owner).
import { byAgent } from '../ctx.ts';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { personOf } from '../requestperson.ts';
import { isMultiplayer } from '../people.ts';
import { fromThisMachine } from '../identity.ts';
import { broadcast } from '../store.ts';
import { endLiveAccess, liveAccesses } from '../liveaccess.ts';

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'approvals' || parts.length !== 3) return false;
    const p = personOf(ctx);
    if (p === null) return json(res, 403, { error: 'Forbidden' });
    if (parts[2] === 'live' && method === 'GET') return json(res, 200, { live: liveAccesses(p) });
    if (parts[2] !== 'end' || method !== 'POST') return json(res, 404, { error: 'Not found' });
    if (byAgent(ctx)) return json(res, 403, { error: 'Only the person ends an access (Settings, or the phone app). Ask them if it should end.' });
    if (isMultiplayer() && fromThisMachine(req)) return json(res, 403, { error: 'End it in the app or the phone app, not from the server itself.' });
    try {
      const body = await readBody(req, 4096);
      const live = await endLiveAccess(p, body.kind, body.id);
      // Every open app of the person reloads its lists (the approvals card, these lists).
      broadcast({ type: 'site-logins', ...(p ? { person: p } : {}) });
      return json(res, 200, { ok: true, live });
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
  });
}
