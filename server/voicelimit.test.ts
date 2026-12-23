import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Ctx } from './ctx.ts';

const { Router } = await import('./routes/router.ts');
const { register: system } = await import('./routes/system.ts');
const { register: speech } = await import('./routes/speech.ts');

for (const path of ['/api/voice', '/api/dictate', '/api/speech/test'])
  test(`POST ${path}: a recording over 30 MB gets its 413 while it is still being sent, not a dropped connection`, async () => {
    const router = new Router();
    system(router);
    speech(router);
    const ctx = { person: null, actor: { kind: 'system' } } as unknown as Ctx;
    let got!: http.IncomingMessage;
    const server = http.createServer((req, res) => void router.handle(ctx, (got = req), res, new URL(req.url ?? '/', 'http://127.0.0.1')));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST' }).on('error', () => {});
    req.write(Buffer.alloc(30 * 1024 * 1024 + 1));
    const [res] = (await once(req, 'response')) as [http.IncomingMessage];
    assert.equal(res.statusCode, 413);
    req.end(Buffer.alloc(1_000_000));
    assert.match(Buffer.concat(await res.toArray()).toString(), /too long/i);
    await new Promise((r) => server.close(r));
    assert.equal(got.complete, true, 'the rest of the recording was taken, so the connection was not reset');
  });
