import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import zlib from 'node:zlib';
import { parseBriefTitle } from './firsttitle.ts';
import { nowOf } from './now.ts';
import { ARCHIVED_TEXT, PHONE_FULL_PROMPT, PHONE_JOB_PROMPT, PHONE_WORK_NOTE, archiveCounts, archivePage, matches, parseCursor, phoneTask, slimTask } from './tasklist.ts';
import { CACHED_BODY_MS, DELTA_VERSIONS, jsonCached, jsonCachedBy, jsonListBy } from './routes/router.ts';

const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Task ${id}`, prompt: 'p', cwd: '/w', status: 'input' as const, updatedAt: 1, createdAt: 1, ...extra });

test('slimTask: leaves out the session details, keeps the rest', () => {
  const t = task('a', { commands: [{ name: 'x' }], mcp: { rule: null }, subagents: [{}], relay: {}, notes: ['n'], workflow: { jobs: [] }, openTodos: [] });
  const s = slimTask(t) as Record<string, unknown>;
  for (const k of ['commands', 'mcp', 'subagents', 'relay', 'notes']) assert.equal(k in s, false, k);
  assert.deepEqual(s.workflow, { jobs: [] });
  assert.equal(s.title, 'Task a');
  assert.ok('commands' in t, 'the stored task is not changed');
});

test('slimTask: an archived task keeps only the start of a long prompt and brief, an open one all of it', () => {
  const long = 'x'.repeat(ARCHIVED_TEXT * 3);
  assert.equal((slimTask(task('a', { status: 'archived', prompt: long, brief: long })).prompt as string).length, ARCHIVED_TEXT);
  assert.equal((slimTask(task('a', { status: 'archived', prompt: long, brief: long })) as unknown as { brief: string }).brief.length, ARCHIVED_TEXT);
  assert.equal(slimTask(task('a', { prompt: long })).prompt.length, long.length);
});

test('a text cut for the list never ends in half an emoji (the iPhone refuses the whole list)', () => {
  const at = (max: number) => `${'a'.repeat(max - 1)}😀 and more`;
  const old = slimTask(task('a', { status: 'archived', prompt: at(600), brief: at(600) })) as { prompt: string; brief?: string };
  const cuts: [string, string | undefined, string][] = [
    ['archived prompt', old.prompt, 'a'.repeat(599)],
    ['archived brief', old.brief, 'a'.repeat(599)],
    ['phone prompt', phoneTask(task('a', { prompt: at(600), createdAt: 0 }), 10 * PHONE_FULL_PROMPT).prompt, 'a'.repeat(599)],
    ['summary', parseBriefTitle(at(300)).brief, 'a'.repeat(299)],
    ['plan step', nowOf([{ id: '1', content: at(120), status: 'in_progress' }], null)?.text, 'a'.repeat(119)],
  ];
  for (const [what, text, want] of cuts) assert.equal(text, want, what);
});

test('phoneTask: leaves out what the phone never reads, keeps what its rows and chat use', () => {
  const t = task('a', { sessionId: 's', lastUuid: 'u', account: 'acc', prs: ['acme/app#12'], commands: [], workflow: { jobs: [] }, now: { text: 'x' }, busy: true });
  const s = phoneTask(t) as Record<string, unknown>;
  for (const k of ['sessionId', 'lastUuid', 'account', 'commands']) assert.equal(k in s, false, k);
  // The phones' chat search finds a chat by its pull request (search.cases.json "pr").
  assert.deepEqual(s.prs, ['acme/app#12']);
  assert.deepEqual(s.workflow, { jobs: [] });
  assert.deepEqual(s.now, { text: 'x' });
  assert.equal(s.busy, true);
  assert.ok('sessionId' in t, 'the stored task is not changed');
});

test('phoneTask: a new task keeps its whole prompt, an older one only its start', () => {
  const long = 'x'.repeat(ARCHIVED_TEXT * 3);
  const now = 10 * PHONE_FULL_PROMPT;
  assert.equal(phoneTask(task('a', { prompt: long, createdAt: now - 60_000 }), now).prompt.length, long.length);
  assert.equal(phoneTask(task('a', { prompt: long, createdAt: now - 2 * PHONE_FULL_PROMPT }), now).prompt.length, ARCHIVED_TEXT);
});

test('phoneTask: cuts long workflow job prompts and Bot work notes, keeps short ones and the stored task', () => {
  const long = 'y'.repeat(PHONE_JOB_PROMPT * 4);
  const note = 'n'.repeat(PHONE_WORK_NOTE * 2);
  const t = task('a', {
    workflow: { jobs: [{ id: 'j1', cron: '0 9 * * *', prompt: long, nextRunAt: 1 }, { id: 'j2', cron: '0 9 * * *', prompt: 'short', nextRunAt: 1 }] },
    work: [{ id: 'w1', title: 'One', status: 'done', note, createdAt: 1, updatedAt: 1 }, { id: 'w2', title: 'Two', status: 'open', note: 'ok', createdAt: 1, updatedAt: 1 }],
  });
  const s = phoneTask(t) as unknown as { workflow: { jobs: { prompt: string }[] }; work: { note: string }[] };
  assert.equal(s.workflow.jobs[0].prompt.length, PHONE_JOB_PROMPT);
  assert.equal(s.workflow.jobs[1].prompt, 'short');
  assert.equal(s.work[0].note.length, PHONE_WORK_NOTE);
  assert.equal(s.work[1].note, 'ok');
  assert.equal(((t as Record<string, unknown>).workflow as { jobs: { prompt: string }[] }).jobs[0].prompt.length, long.length, 'the stored job is not changed');
  assert.equal(((t as Record<string, unknown>).work as { note: string }[])[0].note.length, note.length, 'the stored work item is not changed');
  const plain = task('b', { workflow: { jobs: [{ id: 'j', cron: '* * * * *', prompt: 'p', nextRunAt: 1 }] } });
  assert.equal((phoneTask(plain) as unknown as { workflow: unknown }).workflow, (plain as Record<string, unknown>).workflow, 'nothing to cut: the same object');
});

test('archive totals follow Mine and Everyone across pages and separate ended Bots from chats', () => {
  const archived = (id: string, extra = {}) => task(id, { status: 'archived', ...extra });
  const list = [archived('a', { owner: 'a' }), archived('b', { owner: 'b' }), archived('c'),
    archived('bot', { owner: 'a', bot: {} }), archived('job', { workflow: { jobs: [{}] } }), task('open')];
  const count = (admin: boolean) => archiveCounts(list as unknown as Parameters<typeof archiveCounts>[0], 'a', admin);
  assert.deepEqual(count(false), { total: 4, mine: 2, chats: 3, myChats: 1 });
  assert.deepEqual(count(true), { total: 4, mine: 3, chats: 3, myChats: 2 });
});

test('archivePage: newest archived first, pages by a cursor without gaps or repeats', () => {
  const list = [
    task('a1', { status: 'archived', archivedAt: 100 }),
    task('a2', { status: 'archived', archivedAt: 300 }),
    task('a3', { status: 'archived', archivedAt: 300 }),
    task('a4', { status: 'archived', updatedAt: 200 }),
    task('o1', { archivedAt: 999 }),
  ];
  const p1 = archivePage(list, { limit: 2 });
  assert.deepEqual(p1.tasks.map((t) => t.id), ['a3', 'a2']);
  assert.equal(p1.next, '300_a2');
  const p2 = archivePage(list, { before: p1.next, limit: 2 });
  assert.equal(p2.total, p1.total);
  assert.deepEqual(p2.tasks.map((t) => t.id), ['a4', 'a1']);
  assert.equal(p2.next, null);
  // A task archived after the first page went out does not move the second page.
  const later = [...list, task('a5', { status: 'archived', archivedAt: 500 })];
  assert.deepEqual(archivePage(later, { before: p1.next, limit: 2 }).tasks.map((t) => t.id), ['a4', 'a1']);
});

test('archivePage leaves out what archiveCounts leaves out for the viewer (an archived workflow, a task offered to them)', () => {
  const list = [
    task('job', { status: 'archived', archivedAt: 5, workflow: { jobs: [{}] } }),
    task('offer', { status: 'archived', archivedAt: 4, owner: 'bob', ownerOffer: { to: 'ann', from: 'bob', at: 1 } }),
    task('plain', { status: 'archived', archivedAt: 3 }),
  ];
  const page = archivePage(list, { person: 'ann' });
  assert.deepEqual([page.tasks.map((t) => t.id), page.total], [['plain'], 1]);
});

test('archivePage: limits and search', () => {
  const list = Array.from({ length: 300 }, (_, i) => task(`t${i}`, { status: 'archived', archivedAt: i, title: i === 7 ? 'Fix the Login page' : 'Other' }));
  assert.equal(archivePage(list, {}).tasks.length, 50);
  assert.equal(archivePage(list, { limit: 9999 }).tasks.length, 200);
  assert.equal(archivePage(list, { limit: -3 }).tasks.length, 50);
  assert.deepEqual(archivePage(list, { q: 'login fix' }).tasks.map((t) => t.id), ['t7']);
  assert.equal(archivePage(list, { q: 'login nothing' }).tasks.length, 0);
  assert.equal(matches(task('ab12', { title: 'X' }), 'AB12'), true);
});

test('parseCursor: only its own shape', () => {
  assert.deepEqual(parseCursor('12_ab'), { time: 12, id: 'ab' });
  assert.equal(parseCursor('x_ab'), null);
  assert.equal(parseCursor(null), null);
  assert.equal(parseCursor('1_../x'), null);
});

test('jsonCached: gzip when accepted, an ETag, and 304 for an unchanged body', async () => {
  const body = Array.from({ length: 200 }, (_, i) => task(`t${i}`));
  const srv = http.createServer((req, res) => void jsonCached(req, res, body));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const get = (headers: Record<string, string>) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
  try {
    const first = await get({ 'accept-encoding': 'gzip' });
    assert.equal(first.status, 200);
    assert.equal(first.headers['content-encoding'], 'gzip');
    assert.equal(first.headers['cache-control'], 'private, no-cache');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(first.body).toString()), body);
    const etag = String(first.headers.etag);
    assert.match(etag, /^W\/".+"$/);
    const again = await get({ 'if-none-match': etag });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    const plain = await get({ 'if-none-match': 'W/"other"' });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(JSON.parse(plain.body.toString()).length, 200);
  } finally {
    srv.close();
  }
});

test('jsonCached: a large list survives multiple gzip output buffers', async () => {
  const body = Array.from({ length: 800 }, (_, i) => task(String(i), { prompt: randomBytes(1024).toString('base64') }));
  const srv = http.createServer((req, res) => void jsonCached(req, res, body));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = (srv.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(await res.json(), body);
  } finally {
    srv.close();
  }
});

test('inActiveList: open tasks, and archived ones still shown outside the Archive', async () => {
  const { inActiveList, listOf, RECENT_ARCHIVE } = await import('./tasklist.ts');
  const now = 10 * RECENT_ARCHIVE;
  const old = { status: 'archived' as const, archivedAt: 1, updatedAt: 1 };
  assert.equal(inActiveList({ status: 'input', updatedAt: 1 }, now), true);
  assert.equal(inActiveList(old, now), false);
  assert.equal(inActiveList({ ...old, archivedAt: now - 1000 }, now), true, 'archived in the last day');
  assert.equal(inActiveList({ ...old, workflow: { jobs: [{}] } } as never, now), true, 'a workflow runs on');
  assert.equal(inActiveList({ ...old, workflow: { jobs: [] } } as never, now), false);
  assert.equal(inActiveList({ ...old, openTodos: [{ i: 0, text: 'x' }] } as never, now), true, 'open to-dos');
  assert.equal(inActiveList({ ...old, bot: {} } as never, now), true, 'a Bot');
  assert.equal(inActiveList({ ...old, ownerOffer: { to: 'ben', from: 'ana', at: 1 } } as never, now), true, 'an open handover offer');
  assert.equal(inActiveList({ ...old, ownerOffer: { to: 'ben', from: 'ana', at: 1, taken: true } } as never, now), false, 'a taken handover offer');
  const all = [{ id: 'a', status: 'input' as const, updatedAt: 1 }, { id: 'b', ...old }];
  assert.deepEqual(listOf(all, new URL('http://x/api/tasks?archived=none'), now).map((t) => t.id), ['a']);
  assert.deepEqual(listOf(all, new URL('http://x/api/tasks'), now).map((t) => t.id), ['a', 'b']);
});

test("the phones' list keeps a plain archived chat for an hour (PHONE_RECENT_ARCHIVE); Bots, workflows and open to-dos stay", async () => {
  const { inActiveList, listOf, PHONE_RECENT_ARCHIVE, RECENT_ARCHIVE } = await import('./tasklist.ts');
  const now = 10 * RECENT_ARCHIVE;
  const twoHours = { status: 'archived' as const, archivedAt: now - 2 * 3600_000, updatedAt: 1 };
  assert.equal(inActiveList(twoHours, now), true, 'the web keeps it the whole day');
  assert.equal(inActiveList(twoHours, now, PHONE_RECENT_ARCHIVE), false, 'the phone gets it with the Archive');
  assert.equal(inActiveList({ ...twoHours, archivedAt: now - 60_000 }, now, PHONE_RECENT_ARCHIVE), true, 'archived a minute ago');
  assert.equal(inActiveList({ ...twoHours, bot: {} } as never, now, PHONE_RECENT_ARCHIVE), true);
  assert.equal(inActiveList({ ...twoHours, openTodos: [{ i: 0, text: 'x' }] } as never, now, PHONE_RECENT_ARCHIVE), true);
  const all = [{ id: 'a', status: 'input' as const, updatedAt: 1 }, { id: 'b', ...twoHours }];
  assert.deepEqual(listOf(all, new URL('http://x/api/tasks?archived=none'), now, PHONE_RECENT_ARCHIVE).map((t) => t.id), ['a']);
});

test('jsonCachedBy: builds the body once per version (all phones share it), again after a change or CACHED_BODY_MS', async () => {
  let builds = 0;
  let version = 1;
  let now = 1_000_000;
  const make = () => {
    builds++;
    return Array.from({ length: 100 }, (_, i) => task(`t${i}-${version}`));
  };
  const srv = http.createServer((req, res) => void jsonCachedBy(req, res, 'k', version, make, now));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const get = (headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', headers: { 'accept-encoding': 'gzip', ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
  try {
    const first = await get();
    const second = await get();
    assert.equal(builds, 1);
    assert.deepEqual(second.body, first.body);
    assert.equal((await get({ 'if-none-match': String(first.headers.etag) })).status, 304);
    assert.equal(builds, 1);
    version = 2;
    const changed = await get({ 'if-none-match': String(first.headers.etag) });
    assert.equal(changed.status, 200);
    assert.equal(builds, 2);
    assert.equal(JSON.parse(zlib.gunzipSync(changed.body).toString())[0].id, 't0-2');
    now += CACHED_BODY_MS + 1;
    await get();
    assert.equal(builds, 3, 'built again after the safety time, also without a new version');
  } finally {
    srv.close();
  }
});

test('jsonListBy: with `delta` and the ETag of a recent version, only the changed and new items and the ids that left', async () => {
  let version = 1;
  let list = Array.from({ length: 50 }, (_, i) => task(`t${i}`));
  let builds = 0;
  const make = () => (builds++, list);
  const srv = http.createServer((req, res) => void jsonListBy(req, res, 'k-delta', version, make, new URL(req.url ?? '/', 'http://x').searchParams.get('delta') === '1', 1_000_000));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: unknown }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, headers: { 'accept-encoding': 'gzip', ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw).toString() : raw.toString();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : null });
        });
      }).on('error', reject);
    });
  try {
    const first = await get('/?delta=1');
    assert.equal((first.json as unknown[]).length, 50, 'no ETag yet: the whole list');
    const tag1 = String(first.headers.etag);
    assert.equal((await get('/?delta=1', { 'if-none-match': tag1 })).status, 304);

    version = 2;
    list = [task('new'), ...list.slice(1, 49).map((t) => (t.id === 't7' ? { ...t, title: 'renamed' } : t))];
    const d = await get('/?delta=1', { 'if-none-match': tag1 });
    assert.equal(d.status, 200);
    assert.equal(d.headers['cache-control'], 'private, no-store');
    const old = await get('/', { 'if-none-match': tag1 });
    assert.equal((old.json as unknown[]).length, 49, 'an older app (no `delta`) with an old ETag: the whole list');
    assert.equal(old.headers['cache-control'], 'private, no-cache');
    assert.deepEqual(d.json, { changed: [task('new'), { ...task('t7'), title: 'renamed' }], gone: ['t0', 't49'] });
    const whole = await get('/');
    assert.equal(d.headers.etag, whole.headers.etag, 'the delta carries the ETag of the whole list now');
    assert.equal((whole.json as unknown[]).length, 49, 'without `delta`: the whole list, as before');
    assert.equal((await get('/?delta=1', { 'if-none-match': String(whole.headers.etag) })).status, 304);
    assert.equal((await get('/?delta=1', { 'if-none-match': 'W/"unknown"' })).json instanceof Array, true, 'an ETag it does not know: the whole list');

    // Most of the list changed: the whole list is smaller to apply.
    version = 3;
    list = list.map((t) => ({ ...t, title: 'all new' }));
    assert.equal((await get('/?delta=1', { 'if-none-match': String(whole.headers.etag) })).json instanceof Array, true);

    // Too many versions behind: the whole list.
    for (let v = 4; v < 4 + DELTA_VERSIONS + 1; v++) {
      version = v;
      list = [{ ...list[0], title: `v${v}` }, ...list.slice(1)];
      await get('/');
    }
    assert.equal((await get('/?delta=1', { 'if-none-match': tag1 })).json instanceof Array, true);
    assert.equal(builds, 3 + DELTA_VERSIONS + 1, 'one build per version (1, 2, 3 and the loop)');

    // A list nobody asked a delta of keeps no versions: its first delta request builds it once more, then deltas work.
    let plainBuilds = 0;
    let plainList = [task('p1'), task('p2'), task('p3')];
    const plain = http.createServer((req, res) => void jsonListBy(req, res, 'k-plain', plainList.length, () => (plainBuilds++, plainList), new URL(req.url ?? '/', 'http://x').searchParams.get('delta') === '1', 1_000_000));
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
    const pport = (plain.address() as { port: number }).port;
    const pget = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; etag: string; json: unknown }>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: pport, path, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, etag: String(res.headers.etag), json: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null }));
        }).on('error', reject);
      });
    try {
      const old = await pget('/');
      assert.equal(plainBuilds, 1);
      const asked = await pget('/?delta=1', { 'if-none-match': old.etag });
      assert.equal(asked.status, 304, 'the same list, so a 304');
      assert.equal(plainBuilds, 2, 'built once more to keep its versions');
      plainList = [...plainList, task('p4')];
      const d = await pget('/?delta=1', { 'if-none-match': old.etag });
      assert.deepEqual(d.json, { changed: [task('p4')], gone: [] });
    } finally {
      plain.close();
    }
  } finally {
    srv.close();
  }
});
