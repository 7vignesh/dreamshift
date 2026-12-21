// The Inbox's search routes (routes/inbox.ts, docs/inbox.md "Search"): GET /api/inbox/search finds known threads over
// whole threads and asks Gmail's own search (a fake Gmail here); POST /api/inbox/open adds a Gmail thread found outside
// the Inbox to the Archive, without a session, and returns a known one as it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-inboxsearch-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_KIT_HOME = path.join(dir, 'kit');
process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_INBOX_SYNC = 'off';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');
fs.mkdirSync(path.join(dir, 'kit', 'google'), { recursive: true });
fs.writeFileSync(path.join(dir, 'kit', 'connectors.json'), JSON.stringify({ connectors: {
  'slack-acme': { recipe: 'slack', type: 'stdio', env: { SLACK_MCP_XOXP_TOKEN: 'xoxp-test' } },
  'google-demo': { recipe: 'google', type: 'stdio', email: 'me@example.com', env: { USER_GOOGLE_EMAIL: 'me@example.com', WORKSPACE_MCP_CREDENTIALS_DIR: '${TASKDESK_KIT_HOME}/google' } },
} }));
fs.writeFileSync(path.join(dir, 'kit', 'google', 'me@example.com.json'), JSON.stringify({ token: 'ya29.fake', expiry: '2999-01-01T00:00:00Z', refresh_token: 'r', client_id: 'c', token_uri: 'https://oauth2.googleapis.com/token' }));

const enc = (t: string) => Buffer.from(t).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
const head = (from: string) => [{ name: 'From', value: from }, { name: 'Subject', value: 'Old contract' }];
const asked: string[] = [];
let limited = '';
const real = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input instanceof Request ? input.url : input));
  if (u.hostname === 'slack.com' && u.pathname.endsWith('/search.messages')) {
    if (u.searchParams.get('query') === 'scopecheck') {
      return Response.json({ ok: true, messages: { matches: ['100.1', '101.1', '102.1', '103.1'].map((ts) => ({ ts, channel: { id: 'C2', name: 'test' }, text: 'scopecheck' })) } });
    }
    return Response.json({ ok: true, messages: { matches: [{ ts: '123.4', channel: { id: 'C1', name: 'sales' }, text: 'invoice' }] } });
  }
  if (u.hostname !== 'gmail.googleapis.com') return real(input, init);
  asked.push(u.pathname + u.search);
  if (limited && u.pathname.endsWith(limited)) return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
  const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
  if (u.pathname.endsWith('/profile')) return ok({ emailAddress: 'me@example.com', historyId: '1' });
  if (u.pathname.endsWith('/threads')) return ok({ threads: [{ id: 'known1' }, { id: 'far1' }] });
  if (u.pathname.endsWith('/threads/known1')) return ok({ id: 'known1', messages: [{ id: 'k1', labelIds: ['INBOX'], internalDate: '1700000001000', snippet: 'contract', payload: { headers: head('Jane <jane@example.com>') } }] });
  if (u.pathname.endsWith('/threads/far1') && u.searchParams.get('format') === 'metadata') return ok({ id: 'far1', messages: [{ id: 'f1', labelIds: [], internalDate: '1600000000000', snippet: 'the old contract', payload: { headers: head('Bob <bob@example.com>') } }] });
  if (u.pathname.endsWith('/threads/far1')) return ok({ id: 'far1', messages: [{ id: 'f1', labelIds: [], internalDate: '1600000000000', payload: { mimeType: 'text/plain', headers: head('Bob <bob@example.com>'), body: { data: enc('Here is the old contract') } } }] });
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { listTasks } = await import('./store.ts');
const { updateThread } = await import('./inbox.ts');
const api = async (method: 'GET' | 'POST', p: string, body?: Record<string, unknown>, ctx: typeof LOCAL_CTX = LOCAL_CTX) => (await callApi(ctx, method, p, body)) as { status: number; body: any };

test('search: known threads over whole threads, Gmail\'s own search with known hits named; open adds a far thread to the Archive', async () => {
  await api('POST', '/api/inbox/auto', { on: false });
  const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'me@example.com', connector: 'google-demo' })).body.source;
  // An older message has the word; the list itself only carries the newest one.
  const k = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 'known1', subject: 'Hello', messages: [{ id: 'a', from: 'Jane', at: 1, text: 'the contract draft' }, { id: 'b', from: 'Jane', at: 2, text: 'any news?' }] })).body;
  const r = await api('GET', '/api/inbox/search?q=contract');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.local, [k.id]);
  assert.deepEqual(r.body.remote.map((h: any) => [h.ext, h.known ?? null]), [['known1', k.id], ['far1', null]]);
  assert.ok(asked.some((a) => decodeURIComponent(a).includes('q=contract')));
  // in:done is Gmail's -in:inbox.
  asked.length = 0;
  await api('GET', '/api/inbox/search?q=' + encodeURIComponent('contract in:done'));
  assert.ok(asked.some((a) => decodeURIComponent(a).includes('q=contract -in:inbox')));
  assert.deepEqual((await api('GET', '/api/inbox/search?q=')).body, { q: '', local: [], remote: [], errors: [] });
  // Agents may search too (read only).
  assert.equal((await api('GET', '/api/inbox/search?q=contract', undefined, { ...LOCAL_CTX, via: 'agent-task' })).status, 200);

  const later = () => api('GET', '/api/inbox/search?q=' + encodeURIComponent('contract in:later'));
  assert.deepEqual((await later()).body.remote, [], 'unsnoozed and unknown hits do not enter Later');
  updateThread(null, k.id, { snoozeUntil: Date.now() + 60_000 }, 'person');
  const snoozed = await later();
  assert.deepEqual(snoozed.body.local, [k.id]);
  assert.deepEqual(snoozed.body.remote.map((h: { known?: string }) => h.known), [k.id]);
  // -in:later: the opposite of in:later (#2273). A known hit still snoozed stays out of remote; a new hit still shows.
  const excluded = await api('GET', '/api/inbox/search?q=' + encodeURIComponent('contract -in:later'));
  assert.deepEqual(excluded.body.errors, []);
  assert.deepEqual(excluded.body.local, []);
  assert.deepEqual(excluded.body.remote.map((h: { ext: string }) => h.ext), ['far1']);
  updateThread(null, k.id, { snoozeUntil: null }, 'person');
  assert.deepEqual((await later()).body.remote, [], 'a thread that is no longer snoozed drops out');

  const tasks = listTasks().length;
  const o = await api('POST', '/api/inbox/open', { source: src.id, ext: 'far1' });
  assert.equal(o.status, 200);
  assert.deepEqual([o.body.ext, o.body.state, o.body.unread, o.body.subject], ['far1', 'done', false, 'Old contract']);
  assert.equal(listTasks().length, tasks, 'no session starts for it');
  const again = await api('POST', '/api/inbox/open', { source: src.id, ext: 'far1' });
  assert.equal(again.body.id, o.body.id, 'opened again: the same thread');
  assert.equal((await api('POST', '/api/inbox/open', { source: src.id, ext: 'known1' })).body.id, k.id);
  assert.equal((await api('POST', '/api/inbox/open', { source: 'nope', ext: 'x' })).status, 404);
  // Now known: the search names it.
  const r2 = await api('GET', '/api/inbox/search?q=' + encodeURIComponent('old contract'));
  assert.ok(r2.body.local.includes(o.body.id));
});

test('search: list rows and whole threads agree on earlier senders, recipients and attachments', async () => {
  const { searchThreads } = await import('../web/inboxsearch.ts');
  const source = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'history@example.com' })).body.source;
  const now = Date.now();
  const messages = [
    { id: 'a', from: 'Build Robot', addr: 'bot@mail.example.org', to: 'team@example.org', text: 'first message', files: ['invoice.pdf'], at: now - 2 },
    { id: 'b', from: 'Me', fromMe: true, text: 'my reply', at: now - 1 },
    { id: 'c', from: 'Buyer', text: 'last reply', at: now },
  ];
  const { id } = (await api('POST', '/api/inbox/threads', { source: source.id, ext: 'history', messages })).body;
  const list = (await api('GET', '/api/inbox')).body;
  const brief = list.threads.find((t: { id: string }) => t.id === id);
  assert.equal(brief.count, 3);
  assert.deepEqual(brief.messages.map((m: { id: string }) => m.id), ['c']);
  assert.ok(!JSON.stringify(brief).includes('first message'));
  assert.ok(!JSON.stringify(brief).includes('invoice.pdf'));
  for (const [q, expected] of [
    ['-has:attachment', false], ['has:attachment', true],
    ['-from:me', false], ['-to:team@example.org', false], ['from:buyer', true], ['to:example.org', true],
  ] as const) {
    const result = await api('GET', '/api/inbox/search?q=' + encodeURIComponent(q));
    assert.equal(result.body.local.includes(id), expected, q);
    assert.equal(searchThreads([brief], q, now).length > 0, expected, q);
  }
});

test('search: a Gmail quota error leaves Slack available and a recovered search is cached', async () => {
  const gmail = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'me@example.com', connector: 'google-demo' })).body.source;
  const slack = (await api('POST', '/api/inbox/sources', { channel: 'slack', account: 'Acme', connector: 'slack-acme' })).body.source;
  const search = async () => (await api('GET', '/api/inbox/search?q=invoice')).body;
  const gmailHits = (r: { remote: { source: string; ext: string }[] }) => r.remote.filter((h) => h.source === gmail.id).map((h) => h.ext);
  limited = '/threads';
  const failed = await search();
  assert.deepEqual(failed.remote.map((h: { source: string }) => h.source), [slack.id]);
  assert.equal(failed.errors[0].source, gmail.id);

  limited = '/threads/known1';
  const interrupted = await search();
  limited = '';
  const recovered = await search();
  assert.deepEqual(gmailHits(interrupted), ['far1']);
  assert.deepEqual(gmailHits(recovered), ['known1', 'far1']);
  const calls = asked.length;
  assert.deepEqual(await search(), recovered);
  assert.equal(asked.length, calls, 'a complete search is cached');
  assert.equal(interrupted.errors[0]?.source, gmail.id);
  assert.deepEqual(recovered.errors, []);
});

test('remote Slack matches respect the Inbox, Archive and Later scopes', async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'slack', account: 'Scope', connector: 'slack-acme' })).body.source;
  const add = async (ts: string) => (await api('POST', '/api/inbox/threads', {
    source: src.id, ext: `C2:${ts}`, subject: 'Discussion', messages: [{ id: ts, from: 'Taylor', at: 100, text: 'Recent update' }],
  })).body.id;
  const inbox = await add('100.1');
  const archived = await add('101.1');
  const later = await add('102.1');
  updateThread(null, archived, { state: 'done' }, 'person');
  updateThread(null, later, { snoozeUntil: Date.now() + 60_000 }, 'person');
  for (const [scope, expected] of [
    ['in:inbox', [inbox]], ['in:archive', [archived]], ['in:later', [later]],
    ['-in:later', [null, archived, inbox]], ['', [null, later, archived, inbox]],
    ['-in:inbox', [null, later, archived]], ['-in:archive', [null, later, inbox]],
  ] as const) {
    const { body } = await api('GET', '/api/inbox/search?q=' + encodeURIComponent(`scopecheck ${scope}`));
    assert.deepEqual(body.local, [], 'only Slack knows about the message matching scopecheck');
    assert.deepEqual(body.remote.filter((h: { source: string }) => h.source === src.id).map((h: { known?: string }) => h.known ?? null), expected, scope);
  }
});
