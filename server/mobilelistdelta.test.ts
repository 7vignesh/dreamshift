// The phone list with `?delta=1` (mobile.ts, routes/router.ts jsonListBy): through the phone listener, with the
// phone's token, a poll with the ETag of the list the phone has gets only the tasks that changed and the ids that
// left; put together with that list it is the whole list the server sends now.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-mobilelistdelta-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
process.env.TASKDESK_STREAM_LIST_GAP_MS = '50';
after(() => {
  store.flushTasks(); // written before the folder goes
  fs.rmSync(dir, { recursive: true, force: true });
});

const { mobileHandler, mobileToken } = await import('./mobile.ts');
const store = await import('./store.ts');

type Item = { id: string; title: string; status: string };

test('the phone list: only what changed since the ETag the phone sends, the whole list without it', async () => {
  const a = store.createTask({ prompt: 'one', cwd: dir, model: '' });
  const b = store.createTask({ prompt: 'two', cwd: dir, model: '' });
  const c = store.createTask({ prompt: 'three', cwd: dir, model: '' });
  const more = Array.from({ length: 8 }, (_, i) => store.createTask({ prompt: `more ${i}`, cwd: dir, model: '' }));
  for (const t of [a, b, c, ...more]) store.updateTask(t.id, { status: 'input' });
  const server = http.createServer(mobileHandler(async () => {}, () => {}, async (_req, ctx) => ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = async (q: string, etag?: string) => {
    const r = await fetch(`${base}/api/tasks?archived=none${q}`, { headers: { authorization: `Bearer ${mobileToken()}`, ...(etag ? { 'if-none-match': etag } : {}) } });
    return { status: r.status, etag: r.headers.get('etag') ?? '', body: r.status === 304 ? null : ((await r.json()) as Item[] | { changed: Item[]; gone: string[] }) };
  };
  try {
    const first = await get('&delta=1');
    const have = first.body as Item[];
    assert.deepEqual(new Set(have.map((t) => t.id)), new Set([a.id, b.id, c.id, ...more.map((t) => t.id)]));
    assert.equal((await get('&delta=1', first.etag)).status, 304);

    store.updateTask(b.id, { title: 'Renamed' });
    store.updateTask(a.id, { status: 'archived', archivedAt: Date.now() }); // shown a while longer: changed, not gone
    store.deleteTask(c.id);
    const added = store.createTask({ prompt: 'four', cwd: dir, model: '' });
    store.updateTask(added.id, { status: 'input' });
    const d = await get('&delta=1', first.etag);
    assert.equal(d.status, 200);
    const delta = d.body as { changed: Item[]; gone: string[] };
    assert.deepEqual(new Set(delta.changed.map((t) => `${t.id}:${t.title}:${t.status}`)), new Set([`${a.id}:${a.title}:archived`, `${b.id}:Renamed:input`, `${added.id}:${added.title}:input`]));
    assert.deepEqual(delta.gone, [c.id]);

    const whole = await get('');
    assert.equal(d.etag, whole.etag);
    // The apps' rule (iPhone Store.applying, Android TaskListMerge.applying): changed ones in place, new ones first,
    // gone ones out. The screens sort the list, so it is the server's list as a set of tasks.
    const kept = have.filter((t) => !delta.gone.includes(t.id)).map((t) => delta.changed.find((x) => x.id === t.id) ?? t);
    const applied = [...delta.changed.filter((x) => !have.some((t) => t.id === x.id)), ...kept];
    const byId = (l: Item[]) => [...l].sort((x, y) => x.id.localeCompare(y.id));
    assert.deepEqual(byId(applied), byId(whole.body as Item[]), 'the phone list with the changes is the list the server sends now');

    // The iPhone asks the compact list (`for=phone`, tasklist.ts phoneTask): its own ETags, deltas the same way.
    const compact = await get('&for=phone&delta=1');
    assert.ok(Array.isArray(compact.body));
    assert.notEqual(compact.etag, whole.etag);
    assert.equal((await get('&for=phone&delta=1', compact.etag)).status, 304);
    store.updateTask(b.id, { title: 'Renamed again' });
    const cd = await get('&for=phone&delta=1', compact.etag);
    assert.deepEqual((cd.body as { changed: Item[] }).changed.map((t) => `${t.id}:${t.title}`), [`${b.id}:Renamed again`]);
  } finally {
    server.close();
  }
});

test('the push stream with `?list=<ETag>`: a `tasks` event carries what changed since that list, the next one since the list after it', async () => {
  const server = http.createServer(mobileHandler(async () => {}, () => {}, async (_req, ctx) => ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${mobileToken()}` };
  const first = await fetch(`${base}/api/tasks?archived=none&for=phone&delta=1`, { headers: auth });
  const etag = first.headers.get('etag') ?? '';
  const have = (await first.json()) as Item[];
  const events: { event: string; data: string }[] = [];
  const req = http.get(`${base}/api/stream?list=${encodeURIComponent(etag)}`, { headers: auth });
  const res = await new Promise<http.IncomingMessage>((r) => req.on('response', r));
  let buf = '';
  res.setEncoding('utf8');
  res.on('data', (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (event) events.push({ event, data: data ?? '' });
    }
  });
  const lists = () => events.filter((e) => e.event === 'tasks').map((e) => JSON.parse(e.data) as { etag?: string; from?: string; changed?: Item[]; gone?: string[] });
  try {
    await until('hello', () => events.some((e) => e.event === 'hello'), 3000);
    const t = have[0];
    store.updateTask(t.id, { title: 'Changed over the stream' });
    await until('an inline change', () => lists().length > 0, 3000);
    const d1 = lists()[0];
    assert.equal(d1.from, etag);
    assert.deepEqual(d1.changed?.map((x) => `${x.id}:${x.title}`), [`${t.id}:Changed over the stream`]);
    assert.deepEqual(d1.gone, []);
    // The same as the phone's own load now: its ETag and the list.
    const now = await fetch(`${base}/api/tasks?archived=none&for=phone`, { headers: auth });
    assert.equal(d1.etag, now.headers.get('etag'));

    const gone = have[1];
    store.deleteTask(gone.id);
    await until('the next change', () => lists().length > 1, 3000);
    const d2 = lists()[1];
    assert.equal(d2.from, d1.etag, 'the next change starts from the list the last one made');
    assert.deepEqual(d2.gone, [gone.id]);
    assert.deepEqual(d2.changed, []);
  } finally {
    req.destroy();
    server.close();
  }
});

test('the push stream without `?list=`: `tasks` stays the plain signal', async () => {
  const server = http.createServer(mobileHandler(async () => {}, () => {}, async (_req, ctx) => ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const req = http.get(`${base}/api/stream`, { headers: { authorization: `Bearer ${mobileToken()}` } });
  const res = await new Promise<http.IncomingMessage>((r) => req.on('response', r));
  let text = '';
  res.setEncoding('utf8');
  res.on('data', (c: string) => (text += c));
  try {
    await until('hello', () => text.includes('event: hello'), 3000);
    const t = store.createTask({ prompt: 'plain', cwd: dir, model: '' });
    store.updateTask(t.id, { status: 'input' });
    await until('a tasks event', () => text.includes('event: tasks'), 3000);
    assert.match(text, /event: tasks\ndata: \{\}\n\n/);
  } finally {
    req.destroy();
    server.close();
  }
});

test('an inline change bigger than MAX_INLINE bytes goes as the plain signal (titles in other scripts count by bytes)', async () => {
  const { MAX_INLINE } = await import('./mobilestream.ts');
  assert.equal(MAX_INLINE, 48_000);
  const server = http.createServer(mobileHandler(async () => {}, () => {}, async (_req, ctx) => ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${mobileToken()}` };
  const many = Array.from({ length: 30 }, (_, i) => store.createTask({ prompt: `wide ${i}`, cwd: dir, model: '' }));
  for (const t of many) store.updateTask(t.id, { status: 'input' });
  const first = await fetch(`${base}/api/tasks?archived=none&for=phone&delta=1`, { headers: auth });
  const etag = first.headers.get('etag') ?? '';
  await first.arrayBuffer();
  const req = http.get(`${base}/api/stream?list=${encodeURIComponent(etag)}`, { headers: auth });
  const res = await new Promise<http.IncomingMessage>((r) => req.on('response', r));
  let text = '';
  res.setEncoding('utf8');
  res.on('data', (c: string) => (text += c));
  try {
    await until('hello', () => text.includes('event: hello'), 3000);
    // Under half the list changes (a delta), 4,000 CJK characters (12,000 bytes) each: over MAX_INLINE in bytes, far under it in characters.
    for (const t of many.slice(0, 4)) store.updateTask(t.id, { title: '漢'.repeat(4000) });
    await until('a tasks event', () => text.includes('event: tasks'), 3000);
    assert.match(text, /event: tasks\ndata: \{\}\n\n/);
  } finally {
    req.destroy();
    server.close();
  }
});
