// The messengers of the assistant chat besides WhatsApp (channels.ts; WhatsApp keeps routes/whatsapp.ts).
//   GET  /api/channels/<id>            the state: { available, state, linked, allow, … (no secret) }
//   POST /api/channels/<id>/setup      { … } the messenger's keys (a bot token, a mailbox) → state
//   POST /api/channels/<id>/link       a one-time code (30 min) to send to the bot once → state + { code, link?, until }
//   POST /api/channels/<id>/allow      { ids: [...] } who may write → state
//   POST /api/channels/<id>/unlink     forgets the keys and stops → state
// Setup, link and allow are the person's own: never an agent (the allowlist is the door to everything their agents
// can do). Reading the state is fine for their agent too.
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { byAgent, type Ctx } from '../ctx.ts';

/** One messenger's API (each adapter fills it). */
export type ChannelApi = {
  available(): boolean;
  status(person: string | null): unknown;
  setup(person: string | null, body: Record<string, unknown>): Promise<unknown>;
  link(person: string | null): unknown;
  allow(person: string | null, ids: unknown): unknown;
  unlink(person: string | null): unknown;
};

const apis = new Map<string, ChannelApi>();
export const addChannelApi = (id: string, a: ChannelApi) => void apis.set(id, a);

/** Every messenger's state besides WhatsApp, as `GET /api/channels/<id>` gives it (the setup checklist reads them). */
export function channelStates(person: string | null): { id: string; available: boolean; linked: boolean; allowed: number; connected: boolean }[] {
  return [...apis].map(([id, a]) => {
    if (!a.available()) return { id, available: false, linked: false, allowed: 0, connected: false };
    const s = (a.status(person) ?? {}) as { linked?: boolean; allow?: unknown[]; state?: string };
    return { id, available: true, linked: !!s.linked, allowed: Array.isArray(s.allow) ? s.allow.length : 0, connected: s.state === 'connected' };
  });
}


export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'channels' || parts.length < 3) return false;
    // The adapters register themselves when their module loads (index.ts imports them all).
    const a = apis.get(parts[2]);
    if (!a) return json(res, 404, { error: `No messenger "${parts[2]}".` });
    if (!a.available()) return json(res, 404, { error: `This messenger is off on this server.` });
    const person = ctx.person;
    try {
      if (parts.length === 3 && method === 'GET') return json(res, 200, a.status(person));
      if (parts.length === 4 && method === 'POST') {
        const body = await readBody(req);
        if (['setup', 'link', 'allow', 'unlink'].includes(parts[3]) && byAgent(ctx)) return json(res, 403, { error: 'Only the person can do this, in Settings › Messenger apps.' });
        if (parts[3] === 'setup') return json(res, 200, await a.setup(person, body));
        if (parts[3] === 'link') return json(res, 200, a.link(person));
        if (parts[3] === 'allow') return json(res, 200, a.allow(person, body.ids));
        if (parts[3] === 'unlink') return json(res, 200, a.unlink(person));
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return false;
  });
}
