// Notifications of the web UI in a browser: its Web Push subscription (webpush.ts). The browser subscribes with the
// server's VAPID public key (GET /api/webpush) after the person allowed notifications, and gives the subscription here.
// Only the person's own browser: an agent (the `api` tool) never subscribes, unsubscribes or tests one.
import { byAgent } from '../ctx.ts';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { addWebSub, removeWebSub, sendWebPush, setWebSubOff, vapid, webSubscriptions } from '../webpush.ts';
import { inLang, kindsOf } from '../push.ts';

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[1] !== 'webpush') return false;
    if (byAgent(ctx)) return json(res, 403, { error: 'Only the person can do this.' });
    const mine = (endpoint: unknown) => webSubscriptions().find((s) => s.endpoint === endpoint && s.person === ctx.person);
    if (parts.length === 2 && method === 'GET') {
      const v = vapid();
      const asked = url.searchParams.get('endpoint');
      const sub = asked ? mine(asked) : undefined;
      // off: the kinds this browser turned off (What reaches this device), for the person's own subscription only.
      return json(res, 200, { publicKey: v?.publicKey ?? null, endpoint: asked ? !!sub : undefined, ...(sub ? { off: sub.off ?? [] } : {}) });
    }
    if (method !== 'POST') return false;
    const body = await readBody(req);
    if (parts.length === 2) {
      try {
        const sub = body.subscription && typeof body.subscription === 'object' ? (body.subscription as Record<string, unknown>) : {};
        addWebSub({ endpoint: sub.endpoint, keys: sub.keys, name: body.name, ...(Array.isArray(body.off) ? { off: kindsOf(body.off) } : {}) }, ctx.person);
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
    }
    if (parts.length === 3 && parts[2] === 'remove') {
      if (typeof body.endpoint === 'string') removeWebSub(body.endpoint, ctx.person);
      return json(res, 200, { ok: true });
    }
    if (parts.length === 3 && parts[2] === 'kinds') {
      // The kinds of notifications this browser does not want (like a phone's `off`, push.ts `wants`).
      if (typeof body.endpoint !== 'string') return json(res, 400, { error: 'endpoint missing' });
      const off = kindsOf(body.off);
      if (!setWebSubOff(body.endpoint, ctx.person, off)) return json(res, 404, { error: 'This browser is not subscribed' });
      return json(res, 200, { ok: true, off });
    }
    if (parts.length === 3 && parts[2] === 'test') {
      const sub = mine(body.endpoint);
      if (!sub) return json(res, 404, { error: 'This browser is not subscribed' });
      const r = await sendWebPush(sub, { title: 'Dreamshift', body: inLang(ctx.person, 'Notifications work.'), tag: 'test' });
      return json(res, 200, { ok: r.ok, status: r.status });
    }
    return false;
  });
}
