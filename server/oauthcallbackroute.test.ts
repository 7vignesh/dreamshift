// POST /api/oauth-callback (routes/connectors.ts -> oauthcallback.ts finishCallback): the person pastes the localhost
// address a sign-in came back to, and the service opens it here. Only the person, and only an address with the
// sign-in's code (or error): never an agent, never any other local path.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Ctx } from './ctx.ts';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-zz4-'));
const homes = path.join(data, 'homes');
fs.mkdirSync(path.join(homes, 'td-bob'), { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.TASKDESK_PEOPLE_HOME = homes;
const person = (id: string) => ({ id, name: id, logins: [`${id}@example.com`], linuxUser: `td-${id}`, admin: id === 'ann', git: { name: id, email: `${id}@example.com` }, gateway: { port: 7400 }, accountOrder: [], allowAgentWake: 'no' });
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person('ann'), person('bob')] }));

let victim: http.Server;
let victimPort = 0;
const hits: string[] = [];
let api: http.Server;
let base = '';
let ctx: Ctx = { person: 'bob', actor: { kind: 'person', person: 'bob' } };

before(async () => {
  // Some local-only service of the server (another person's helper, an admin panel, a debug port): not a sign-in.
  victim = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    res.writeHead(req.url?.startsWith('/admin/secret-exists') ? 204 : 404).end();
  });
  await new Promise<void>((r) => victim.listen(0, '127.0.0.1', r));
  victimPort = (victim.address() as { port: number }).port;
  const { Router } = await import('./routes/router.ts');
  const connectors = await import('./routes/connectors.ts');
  const router = new Router();
  connectors.register(router);
  api = http.createServer((req, res) => void router.handle(ctx, req, res, new URL(req.url ?? '/', 'http://localhost')));
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});
after(() => {
  victim?.close();
  api?.close();
  fs.rmSync(data, { recursive: true, force: true });
});

async function post(url: string) {
  const r = await fetch(`${base}/api/oauth-callback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
  return (await r.json()) as { ok: boolean; message: string };
}

test('an agent cannot make the service open a local address', async () => {
  ctx = { person: 'bob', actor: { kind: 'agent', taskId: 'abcd1234', person: 'bob' } };
  const a = await post(`http://127.0.0.1:${victimPort}/admin/secret-exists?id=1&code=x`);
  const b = await post(`http://127.0.0.1:${victimPort}/admin/other`);
  const c = await post(`http://127.0.0.1:1/nothing`.replace(':1/', ':1029/'));
  // The answers tell the three apart: an oracle for what runs on the server and what it answers.
  assert.deepEqual(hits, [], `the service fetched ${hits.join(', ')} for the caller (answers: ${a.ok}/${b.message}/${c.message})`);
});


test('the person opens only a sign-in\'s address (with its code), never another local path', async () => {
  ctx = { person: 'bob', actor: { kind: 'person', person: 'bob' } };
  const other = await post(`http://127.0.0.1:${victimPort}/admin/secret-exists?id=1`);
  assert.equal(other.ok, false);
  assert.deepEqual(hits, []);
  await post(`http://127.0.0.1:${victimPort}/callback?code=abc&state=s`);
  assert.deepEqual(hits, ['/callback?code=abc&state=s']);
});

test('in multiplayer mode, a person cannot probe or hit ports they do not own or internal service ports', async () => {
  hits.length = 0;
  ctx = { person: 'ann', actor: { kind: 'person', person: 'ann' } };
  const blocked = await post(`http://127.0.0.1:7400/callback?code=abc&state=s`);
  assert.equal(blocked.ok, false);
  if (process.platform === 'linux') {
    const foreign = await post(`http://127.0.0.1:${victimPort}/callback?code=abc&state=s`);
    assert.equal(foreign.ok, false);
    assert.match(foreign.message, /Nothing waits/);
    assert.deepEqual(hits, []);
  }
});

test('signinResultPage keeps a long error whole at 200 characters', async () => {
  const { signinResultPage } = await import('./routes/connectors.ts');
  const error = `${'e'.repeat(199)}\u{1F600}tail`;
  const html = signinResultPage('github', false, error);
  assert.ok(html.includes(`${'e'.repeat(199)} Start the sign-in again in Dreamshift.`));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(html));
});
