// The phones' chat in pages (mobile.ts events route): the end with `limit`, older pages with `before`, as the person
// scrolls up. The phones once loaded the whole chat at the top of the page and then loaded it whole at every change
// (a Bot's chat: 10k rows, 27 MB of JSON each time); now they poll only the end and add older pages one at a time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('the phone listener answers the page before an event, folded and plain', async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'td-mobile-page-'));
  process.env.TASKDESK_DATA = data;
  const { mobileHandler, mobileToken } = await import('./mobile.ts');
  const { addEvent, createTask, flushTasks } = await import('./store.ts');
  t.after(() => { flushTasks(); fs.rmSync(data, { recursive: true, force: true }); });
  const task = createTask({ prompt: 'p', cwd: data, model: 'opus' });
  for (let i = 0; i < 10; i++) addEvent(task.id, { kind: 'assistant', text: `m${i}` });
  const server = http.createServer(mobileHandler(async () => {}, () => {}));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tasks/${task.id}/events`;
  const get = async (q: string, etag?: string) => {
    const r = await fetch(`${base}?${q}`, { headers: { authorization: `Bearer ${mobileToken()}`, ...(etag ? { 'if-none-match': etag } : {}) } });
    return { status: r.status, etag: r.headers.get('etag') ?? undefined, body: r.status === 200 ? await r.json() as { events: { text?: string }[]; older: number; from?: string } : undefined };
  };
  const texts = (b?: { events: { text?: string }[] }) => b?.events.map((e) => e.text ?? '');
  for (const folded of ['', '&folded=1']) {
    const end = await get(`limit=3${folded}`);
    assert.deepEqual([texts(end.body), end.body?.older], [['m7', 'm8', 'm9'], 7]);
    const before = await get(`limit=3&before=${end.body?.from}${folded}`);
    assert.deepEqual([texts(before.body), before.body?.older], [['m4', 'm5', 'm6'], 4]);
    // The page before has its own ETag: the end's does not answer it with a 304.
    assert.notEqual(before.etag, end.etag);
    assert.equal((await get(`limit=3&before=${end.body?.from}${folded}`, before.etag)).status, 304);
    const first = await get(`limit=5&before=${before.body?.from}${folded}`);
    assert.deepEqual(texts(first.body)?.slice(-4), ['m0', 'm1', 'm2', 'm3']);
    assert.equal(first.body?.older, 0);
  }
  // Without `limit`, `before` changes nothing: the whole chat as before.
  const whole = await get('before=x');
  assert.equal(whole.status, 200);
});
