// A file over 50 MB gets its 413 and message (routes/media.ts through readCapped), not a dropped connection: the app
// then says the file is too large instead of retrying (web/uploadfile.ts).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Ctx } from './ctx.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-uploadlimit-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;

const { Router } = await import('./routes/router.ts');
const { register: media } = await import('./routes/media.ts');

const serve = async () => {
  const router = new Router();
  media(router);
  const ctx = { person: null, actor: { kind: 'system' } } as unknown as Ctx;
  const seen: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => void router.handle(ctx, (seen[0] = req), res, new URL(req.url ?? '/', 'http://127.0.0.1')));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, seen, port: (server.address() as AddressInfo).port };
};

test('POST /api/upload: a file over 50 MB gets its 413 and message while it is still being sent', async () => {
  const { server, seen, port } = await serve();
  const req = http.request({ host: '127.0.0.1', port, path: '/api/upload?name=big.bin', method: 'POST' }).on('error', () => {});
  req.write(Buffer.alloc(50 * 1024 * 1024 + 1));
  const [res] = (await once(req, 'response')) as [http.IncomingMessage];
  assert.equal(res.statusCode, 413);
  req.end(Buffer.alloc(1_000_000));
  assert.deepEqual(JSON.parse(Buffer.concat(await res.toArray()).toString()), { error: 'The file is larger than 50 MB.' });
  await new Promise((r) => server.close(r));
  assert.equal(seen[0]!.complete, true, 'the rest of the file was taken, so the connection was not reset');
});

test('POST /api/upload: a file under the limit is saved and its path answered', async () => {
  const { server, port } = await serve();
  const res = await fetch(`http://127.0.0.1:${port}/api/upload?name=note.txt`, { method: 'POST', body: 'hello' });
  const body = (await res.json()) as { path: string; name: string; size: number };
  await new Promise((r) => server.close(r));
  assert.equal(res.status, 200);
  assert.equal(body.size, 5);
  assert.equal(fs.readFileSync(body.path, 'utf8'), 'hello');
});
