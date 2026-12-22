// Shared sounds for "Sound when a task needs you" (server/sounds.ts).
//   GET    /api/sounds            [{ id, name, by?, at, mine, removable }]
//   GET    /api/sounds/:id        the audio file
//   POST   /api/sounds?name=…     the file as the body (at most 1 MB) → the sound
//   DELETE /api/sounds/:id        the one who added it, or an admin
import fs from 'node:fs';
import { pipeline } from 'node:stream';
import type { Router } from './router.ts';
import { chunksOf, json, route, tooLarge } from './router.ts';
import { isAdmin } from '../authz.ts';
import { addSound, listSounds, removeSound, soundFile, SOUND_MAX } from '../sounds.ts';

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'sounds') return false;
    const person = ctx.person ?? undefined;
    try {
      if (parts.length === 2 && method === 'GET') return json(res, 200, listSounds().map(({ id, name, by, at }) => ({ id, name, by, at, mine: !!person && by === person, removable: isAdmin(ctx) || (!!person && by === person) })));
      if (parts.length === 2 && method === 'POST') {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of chunksOf(req)) {
          size += c.length;
          if (size > SOUND_MAX) return tooLarge(req, res, `A sound can be at most ${SOUND_MAX / 1000} KB.`);
          chunks.push(c);
        }
        return json(res, 200, addSound(Buffer.concat(chunks), url.searchParams.get('name') ?? 'sound', person));
      }
      if (parts.length === 3 && method === 'GET') {
        const f = soundFile(parts[2]);
        if (!f) return json(res, 404, { error: 'No such sound.' });
        res.writeHead(200, { 'content-type': f.type, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
        // pipeline: a read error (the file became unreadable) ends this response instead of an unhandled 'error' event.
        pipeline(fs.createReadStream(f.file), res, () => {});
        return true;
      }
      if (parts.length === 3 && method === 'DELETE') {
        removeSound(parts[2], { person, admin: isAdmin(ctx) });
        return json(res, 200, { ok: true });
      }
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    return json(res, 404, { error: 'Not found' });
  });
}
