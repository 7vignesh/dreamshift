// Send timing in the Inbox (server/inboxsend.ts, docs/inbox.md "Send timing"). Registered before routes/inbox.ts, which
// answers every other /api/inbox/… path.
//   GET    /api/inbox/outbox                        { undoSeconds, items, followups } (read only: agents too)
//   POST   /api/inbox/outbox                        { key, kind: reply|compose, thread? | source?, body, sendAt?, tz?, remind? }
//                                                   → { item, thread? }: Send with the undo window, or Send later (403 for agents)
//   POST   /api/inbox/outbox/:id/cancel             Undo, Cancel or Edit while it waits; the text goes back to the compose (403 for agents)
//   POST   /api/inbox/outbox/:id/restore            Undo of a cancelled send later (403 for agents)
//   POST   /api/inbox/outbox/followups/:id/cancel   no "remind me" for this conversation after all (403 for agents)
//   POST   /api/inbox/outbox/settings               { undoSeconds: 0|5|10|20 } the person's undo window (403 for agents)
import { byAgent } from '../ctx.ts';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { cancelFollowUp, cancelSend, createSend, readOut, restoreSend, setUndoSeconds, undoSecondsFor } from '../inboxsend.ts';
import { briefThread, findThread } from '../inbox.ts';

const brief = (person: string | null, id: string | undefined) => {
  const t = id ? findThread(person, id) : undefined;
  return t ? briefThread(t) : undefined;
};

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'inbox' || parts[2] !== 'outbox') return false;
    const person = ctx.person;
    const agent = byAgent(ctx);
    const mine = (what: string) => json(res, 403, { error: `Only the person ${what} (their own click).` });
    try {
      if (parts.length === 3 && method === 'GET') {
        const d = readOut(person);
        return json(res, 200, { undoSeconds: undoSecondsFor(person), items: d.items, followups: d.followups });
      }
      if (parts.length === 3 && method === 'POST') {
        if (agent) return mine('sends, schedules or reminds');
        const { item } = await createSend(person, await readBody(req));
        return json(res, 200, { item, thread: brief(person, item.thread) });
      }
      if (parts[3] === 'settings' && parts.length === 4 && method === 'POST') {
        if (agent) return mine('changes the undo window');
        const body = await readBody(req);
        return json(res, 200, { undoSeconds: setUndoSeconds(person, body.undoSeconds) });
      }
      if (parts[3] === 'followups' && parts[5] === 'cancel' && parts.length === 6 && method === 'POST') {
        if (agent) return mine('changes a reminder');
        return json(res, 200, { followup: cancelFollowUp(person, parts[4]) });
      }
      if (parts.length === 5 && method === 'POST' && (parts[4] === 'cancel' || parts[4] === 'restore')) {
        if (agent) return mine('cancels or edits a send');
        const item = parts[4] === 'cancel' ? await cancelSend(person, parts[3]) : await restoreSend(person, parts[3]);
        return json(res, 200, { item, thread: brief(person, item.thread) });
      }
    } catch (e) {
      const m = (e as Error).message;
      return json(res, /^No such/.test(m) ? 404 : /going out right now|went out already|changed the text/.test(m) ? 409 : 400, { error: m });
    }
    return json(res, 404, { error: 'Not found' });
  });
}
