// The person's devices and clipboard_set (clipboard.ts):
//   POST /api/clipboard/here         {client, device: desktop|web}: a window was used (a click or a key)
//   GET  /api/clipboard              the newest clip no device copied yet (a window that opens, the phone's poll)
//   GET  /api/clipboard/<id>         one clip (a notification's Copy)
//   POST /api/clipboard/<id>/copied  {on}: a device put it into its clipboard
//   POST /api/settings/clipboard     {on}: the person's switch (Settings › Behavior)
// The person's own apps only: an agent gets 403 (it uses the clipboard_set tool).
import { byAgent } from '../ctx.ts';
import type { Router } from './router.ts';
import { json, readBody, route } from './router.ts';
import { clipRow, getClip, markCopied, noteWindowUse, pendingClip } from '../clipboard.ts';
import { getSettings, saveSettings } from '../settings.ts';
import { getTask, patchEvent } from '../store.ts';

const shown = (c: { id: string; text: string; note?: string; taskId: string }) => ({ id: c.id, text: c.text, note: c.note ?? '', taskId: c.taskId, title: getTask(c.taskId)?.title ?? '' });

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    const isSetting = parts[1] === 'settings' && parts[2] === 'clipboard' && parts.length === 3 && method === 'POST';
    if (parts[1] !== 'clipboard' && !isSetting) return false;
    if (byAgent(ctx)) return json(res, 403, { error: 'Only the person\'s own apps use this; agents use the clipboard_set tool.' });
    if (isSetting) {
      const body = await readBody(req);
      if (typeof body.on !== 'boolean') return json(res, 400, { error: 'on must be true or false' });
      return json(res, 200, saveSettings({ clipboard: body.on }));
    }
    if (parts.length === 3 && parts[2] === 'here' && method === 'POST') {
      const body = await readBody(req, 4096);
      const device = body.device === 'desktop' ? 'desktop' : 'web';
      noteWindowUse(String(body.client ?? ''), device, ctx.person);
      return json(res, 200, { ok: true });
    }
    if (parts.length === 2 && method === 'GET') {
      const c = getSettings().clipboard ? pendingClip(ctx.person) : null;
      return json(res, 200, { clip: c ? shown(c) : null });
    }
    const id = parts[2] ?? '';
    if (parts.length === 3 && method === 'GET') {
      const c = getClip(id, ctx.person);
      return c ? json(res, 200, { clip: shown(c) }) : json(res, 404, { error: 'This text is no longer there (Dreamshift keeps it 15 minutes).' });
    }
    if (parts.length === 4 && parts[3] === 'copied' && method === 'POST') {
      const body = await readBody(req, 4096);
      const on = ['desktop', 'web', 'iphone', 'android'].includes(String(body.on)) ? String(body.on) : 'web';
      const was = getClip(id, ctx.person)?.copied;
      const c = markCopied(id, ctx.person, on);
      if (!c) return json(res, 404, { error: 'This text is no longer there (Dreamshift keeps it 15 minutes).' });
      // The clip's activity row says where it went (one row per clip; the first copy counts).
      if (!was && c.row) patchEvent(c.taskId, c.row, { text: clipRow(c) });
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Not found' });
  });
}
