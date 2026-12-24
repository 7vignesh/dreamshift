import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { blocked, checkPath, fetchable, fetchImage, imageLinks, imagePath, proxyLoad, serveMailImage } from './mailimg.ts';
import { proxyCss } from '../web/mailview.ts';

test('imageLinks: every remote image of a mail, as the DOM reads it, signed for that person only', () => {
  const html = `<img src="https://cdn.example.com/a.png?x=1&amp;y=2"><td background='http://example.com/bg.jpg'>
    <img srcset="https://example.com/s1.png 1x, https://example.com/s2.png 2x"><div style="background:url(&quot;https://example.com/c.png&quot;)"></div>
    <style>.h{background-image:url('https://example.com/d.png')}</style><img src="cid:logo"><img src="data:image/png;base64,AA==">`;
  const links = imageLinks('alice', html);
  assert.deepEqual(Object.keys(links).sort(), ['http://example.com/bg.jpg', 'https://cdn.example.com/a.png?x=1&y=2', 'https://example.com/c.png', 'https://example.com/d.png', 'https://example.com/s1.png', 'https://example.com/s2.png']);
  const p = links['https://cdn.example.com/a.png?x=1&y=2'];
  assert.equal(checkPath('alice', p), 'https://cdn.example.com/a.png?x=1&y=2');
  // Another person, a changed address or a made-up signature: nothing.
  assert.equal(checkPath('bob', p), null);
  assert.equal(checkPath(null, p), null);
  assert.equal(checkPath('alice', p.replace(/\/[^/]+$/, `/${Buffer.from('http://127.0.0.1/').toString('base64url')}`)), null);
  assert.equal(checkPath('alice', '/mailimg/xxxxxxxxxxxxxxxxxxxxxxxxxxx/aHR0cDovL2V4YW1wbGUuY29t'), null);
  assert.equal(imagePath('alice', 'https://example.com/x.png'), imagePath('alice', 'https://example.com/x.png'));
});

test('imageLinks and the page: an address without a scheme (//cdn…) is fetched as https', () => {
  const links = imageLinks('alice', '<img src="//cdn.example.com/a.png"><div style="background:url(//cdn.example.com/b.png)"></div>');
  assert.deepEqual(Object.keys(links), ['//cdn.example.com/a.png', '//cdn.example.com/b.png']);
  assert.equal(checkPath('alice', links['//cdn.example.com/a.png']), 'https://cdn.example.com/a.png');
  assert.equal(proxyCss('background:url(//cdn.example.com/b.png)', (u) => links[u]), `background:url("${links['//cdn.example.com/b.png']}")`);
});

test('imageLinks: srcset keeps commas inside CDN image URLs', () => {
  const html = `<img srcset="https://cdn.example.com/image/upload/w_400,q_80/hero.jpg 400w, https://cdn.example.com/image/upload/w_800,q_80/hero.jpg 800w">
    <img srcset="https://example.com/a,1.png, https://example.com/b,2.png">`;
  assert.deepEqual(Object.keys(imageLinks('alice', html)).sort(), [
    'https://cdn.example.com/image/upload/w_400,q_80/hero.jpg',
    'https://cdn.example.com/image/upload/w_800,q_80/hero.jpg',
    'https://example.com/a,1.png',
    'https://example.com/b,2.png',
  ]);
});

test('imageLinks: decodes HTML-encoded single and numeric double quotes inside CSS url()', () => {
  const html = `<div style="background:url(&#39;https://example.com/a.png&#39;)"></div>
    <div style="background:url(&apos;https://example.com/b.png?x=1&amp;y=2&apos;)"></div>
    <div style="background:url(&#34;https://example.com/c.png&#34;)"></div>`;
  assert.deepEqual(Object.keys(imageLinks('alice', html)).sort(), [
    'https://example.com/a.png',
    'https://example.com/b.png?x=1&y=2',
    'https://example.com/c.png',
  ]);
});

test('fetchable / blocked: only public http(s) addresses on usual ports', () => {
  assert.ok(fetchable('https://example.com/a.png'));
  assert.ok(fetchable('http://example.com:8080/a.png'));
  for (const bad of ['http://127.0.0.1/a', 'http://10.1.2.3/', 'http://100.64.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://[::ffff:7f00:1]/', 'http://[fd00::1]/', 'http://localhost/', 'http://box.example.internal/', 'http://printer.local/', 'file:///etc/passwd', 'ftp://example.com/', 'https://user:pw@example.com/', 'https://example.com:22/', 'javascript:alert(1)']) {
    assert.equal(fetchable(bad), null, bad);
  }
  assert.ok(blocked('64:ff9b::7f00:1'));
  assert.ok(blocked('2002:7f00:1::1'));
  assert.ok(blocked('192.168.1.1'));
  assert.ok(!blocked('1.1.1.1')); // private-scan: allow a well-known public resolver as the public example
  for (const ip of ['203.0.113.10', '198.18.0.1', '192.0.0.8', 'fec0::1', '::ffff:1.1.1.1', '2001:0:4136::1', '100::1']) assert.ok(blocked(ip), ip); // private-scan: allow mapped public example
  // This machine's own addresses, public ones too.
  for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) assert.ok(blocked(i.address.replace(/%.*$/, '')), i.address);
  assert.ok(!blocked('2606:2800:220:1:248:1893:25c8:1946'));
});

test('fetchImage refuses internal addresses before any connection', async () => {
  assert.deepEqual(await fetchImage('http://127.0.0.1:8080/x.png'), { status: 403, error: 'not a public address' });
  // A name that resolves to this machine is refused at the DNS answer.
  const r = await fetchImage('http://localhost.example.invalid.localhost/x.png');
  assert.equal(r.status, 403);
});

function fakeRes() {
  const out: { status?: number; headers?: Record<string, unknown>; body?: unknown } = {};
  const res = Object.assign(new EventEmitter(), {
    headersSent: false,
    writableFinished: false,
    writeHead(status: number, headers?: Record<string, unknown>) {
      out.status = status;
      out.headers = headers;
      return res;
    },
    end(body?: unknown) {
      out.body = body;
      res.writableFinished = true;
      return res;
    },
  });
  return { res: res as unknown as ServerResponse, out, emitter: res };
}

test('serveMailImage: a valid signature gets the image with safe headers; anything else 403, fetch errors as status only', async () => {
  const p = imagePath('alice', 'https://example.com/a.png');
  const asked: string[] = [];
  const ok = async (a: string) => (asked.push(a), { status: 200, type: 'image/png', body: Buffer.from('PNG') });
  const get = { method: 'GET' } as IncomingMessage;
  const a = fakeRes();
  await serveMailImage('alice', get, a.res, p, ok);
  assert.equal(a.out.status, 200);
  assert.deepEqual(asked, ['https://example.com/a.png']);
  assert.equal(a.out.headers?.['content-type'], 'image/png');
  assert.equal(a.out.headers?.['x-content-type-options'], 'nosniff');
  assert.match(String(a.out.headers?.['content-security-policy']), /sandbox/);
  const b = fakeRes();
  await serveMailImage('bob', get, b.res, p, ok);
  assert.equal(b.out.status, 403);
  assert.equal(asked.length, 1);
  const c = fakeRes();
  await serveMailImage('alice', get, c.res, p, async () => ({ status: 415, error: 'not an image' }));
  assert.deepEqual([c.out.status, c.out.body], [415, undefined]);
  const d = fakeRes();
  await serveMailImage('alice', { method: 'POST' } as IncomingMessage, d.res, p, ok);
  assert.equal(d.out.status, 405);
});

test('serveMailImage: at most 6 fetches per person at once; a browser that goes away stops its fetch', async () => {
  const get = { method: 'GET' } as IncomingMessage;
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  const slow = async (_a: string, signal?: AbortSignal) => {
    signals.push(signal!);
    await Promise.race([hold, new Promise((r) => signal?.addEventListener('abort', r))]);
    return { status: 200, type: 'image/png', body: Buffer.from('x') };
  };
  const runs = Array.from({ length: 8 }, (_, i) => {
    const r = fakeRes();
    return { r, done: serveMailImage('carol', get, r.res, imagePath('carol', `https://example.com/${i}.png`), slow) };
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(signals.length, 6);
  assert.equal(proxyLoad().active, 6);
  // The first browser goes away: its fetch is aborted and one waiting fetch takes its slot.
  runs[0].r.emitter.emit('close');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(signals[0].aborted, true);
  assert.equal(signals.length, 7);
  release();
  await Promise.all(runs.map((x) => x.done));
  assert.equal(runs[0].r.out.status, undefined);
  assert.deepEqual(runs.slice(1).map((x) => x.r.out.status), [200, 200, 200, 200, 200, 200, 200]);
  assert.equal(proxyLoad().active, 0);
});

