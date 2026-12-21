// POST /api/client-error: an agent asking as the person (via set) is refused like on every person-only route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { LOCAL_CTX } from './ctx.ts';
import { Router } from './routes/router.ts';
import { register } from './routes/errors.ts';

test('POST /api/client-error refuses an agent asking with via', async () => {
  const router = new Router();
  register(router);
  let status = 0;
  const res = { headersSent: false, writeHead: (s: number) => ((status = s), res), setHeader: () => res, end: () => res };
  const req = Object.assign(Readable.from([Buffer.from('{"message":"made up"}')]), { method: 'POST', url: '/api/client-error', headers: {} });
  await router.handle({ ...LOCAL_CTX, via: 'task-1' }, req as never, res as never, new URL('http://localhost/api/client-error'));
  assert.equal(status, 403);
});
