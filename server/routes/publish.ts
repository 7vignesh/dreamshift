// Published pages (server/publish.ts), like Conductor's Publish. Registered before routes/tasks.ts, which reads the
// body of every POST under /api/tasks/:id.
//   GET    /api/tasks/:id/published        → { available, pages: [{ key, title, url, at, versions: [{ n, at, event, url }] }] }
//   POST   /api/tasks/:id/publish {event}  → the page of that widget event made public (the person only, never an agent)
//   POST   /api/tasks/:id/widget-local-browser {event} → { url }: that widget page's local browser address (widgetpage.ts), for
//          its Open in the local browser button (older widgets got none when they were made; legacy /widget-preview also accepted)
//   DELETE /api/published/:key             → Unpublish: the link stops working, every version is deleted (the person only)
import path from 'node:path';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { byAgent, type Ctx } from '../ctx.ts';
import { can } from '../authz.ts';
import { getEvents, getTask, DATA_DIR } from '../store.ts';
import { widgetLocalBrowser } from '../widgetpage.ts';
import { getPublished, listPublished, pageUrl, publishBase, publishPage, unpublish, type Published } from '../publish.ts';

const dir = () => path.join(DATA_DIR, 'published');
const PERSON_ONLY = 'Only the person publishes or unpublishes a page, with the Publish button in its full screen: it makes the page public.';

function shown(base: string, p: Published) {
  return { key: p.key, title: p.title, at: p.at, url: pageUrl(base, p.key), versions: p.versions.map((v) => ({ n: v.n, at: v.at, event: v.event, url: pageUrl(base, p.key, v.n) })) };
}

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    const base = publishBase();
    if (parts[0] === 'api' && parts[1] === 'tasks' && parts.length === 4 && (parts[3] === 'published' || parts[3] === 'publish' || parts[3] === 'widget-local-browser' || parts[3] === 'widget-preview')) {
      const task = getTask(parts[2]);
      if (!task || !can(ctx, task, 'read')) return json(res, 404, { error: 'No such chat.' });
      if (method === 'GET' && parts[3] === 'published') {
        return json(res, 200, { available: !!base, pages: base ? listPublished(dir(), task.id).map((p) => shown(base, p)) : [] });
      }
      if (method === 'POST' && (parts[3] === 'widget-local-browser' || parts[3] === 'widget-preview')) {
        const body = (await readBody(req)) as { event?: unknown };
        const url = typeof body?.event === 'string' ? widgetLocalBrowser(task.id, body.event, can(ctx, task, 'rename')) : null;
        return url ? json(res, 200, { url }) : json(res, 404, { error: 'No such page in this chat.' });
      }
      if (method === 'POST' && parts[3] === 'publish') {
        if (byAgent(ctx)) return json(res, 403, { error: PERSON_ONLY });
        if (!can(ctx, task, 'rename')) return json(res, 403, { error: 'Only the chat’s owner publishes its pages.' });
        if (!base) return json(res, 409, { error: 'Publishing is not set up on this server (scripts/server/pages.sh).' });
        const body = (await readBody(req)) as { event?: unknown };
        const ev = getEvents(task.id).find((e) => e.id === body?.event);
        const html = ev && ev.kind === 'activity' && (ev as { act?: string }).act === 'widget' ? (ev as { html?: string }).html : undefined;
        if (!ev || !html) return json(res, 404, { error: 'No such page in this chat.' });
        const title = (ev as { title?: string }).title ?? 'Visual';
        const r = publishPage(dir(), { task: task.id, ...(task.owner ? { owner: task.owner } : {}), title, html, event: ev.id });
        return json(res, 200, { ...shown(base, r.page), version: r.version.n, added: r.added });
      }
      return false;
    }
    if (parts[0] === 'api' && parts[1] === 'published' && parts.length === 3 && method === 'DELETE') {
      if (byAgent(ctx)) return json(res, 403, { error: PERSON_ONLY });
      const p = getPublished(dir(), parts[2]);
      if (!p) return json(res, 404, { error: 'No such published page.' });
      const task = getTask(p.task);
      const mine = task ? can(ctx, task, 'rename') : ctx.person === null || p.owner === ctx.person;
      if (!mine) return json(res, 403, { error: 'Only the chat’s owner unpublishes its pages.' });
      unpublish(dir(), p.key);
      return json(res, 200, { ok: true });
    }
    return false;
  });
}
