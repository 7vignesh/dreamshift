import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from './api.ts';
import { until } from '../server/testuntil.ts';

test('api coalesces concurrent identical GET requests and keeps sequential GETs fresh', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  let release!: () => void;
  let gate = new Promise<void>((r) => {
    release = r;
  });

  globalThis.fetch = (async () => {
    const n = ++calls;
    await gate;
    return new Response(JSON.stringify({ name: `run-${n}` }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    const p1 = api.settings();
    const p2 = api.settings();
    const p3 = api.settings();
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(calls, 1, 'three concurrent GET /api/settings share one HTTP request');
    assert.equal(r1.name, 'run-1');
    assert.equal(r2.name, 'run-1');
    assert.equal(r3.name, 'run-1');

    // A sequential GET after the first settles must issue a fresh request.
    gate = Promise.resolve();
    const r4 = await api.settings();
    assert.equal(calls, 2, 'subsequent GET fetches fresh data');
    assert.equal(r4.name, 'run-2');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a failed GET is only its callers\' error: no unhandled rejection from the sharing', async () => {
  const realFetch = globalThis.fetch;
  const unhandled: unknown[] = [];
  const onUnhandled = (r: unknown) => unhandled.push(r);
  process.on('unhandledRejection', onUnhandled);
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })) as typeof fetch;
  try {
    await assert.rejects(api.settings(), /Not found/);
    // allow: checks that nothing else rejects; an unhandled rejection is reported on the next turns of the event loop
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, [], 'the caller handled it; nothing else may reject');
  } finally {
    globalThis.fetch = realFetch;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a GET after a write does not get the answer of a GET started before it', async () => {
  const realFetch = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let saved = 'old';
  let gets = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      saved = 'new';
      return new Response('{}', { status: 200 });
    }
    gets++;
    const seen = saved;
    if (gets === 1) await gate; // the read before the write is slow
    return new Response(JSON.stringify({ name: seen }), { status: 200 });
  }) as typeof fetch;
  try {
    const before = api.settings();
    await api.saveSettings({ name: 'new' } as never);
    const after = api.settings();
    release();
    assert.equal((await before).name, 'old');
    assert.equal((await after).name, 'new', 'the reload after the save asks again');
    assert.equal(gets, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// The request rule for changes (connection.ts, docs/mesh.md "Requests and the connection").
async function withFetch(answers: (() => Response | Promise<Response>)[], fn: (seen: { key: string | null; url: string }[]) => Promise<void>) {
  const realFetch = globalThis.fetch;
  const seen: { key: string | null; url: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ key: new Headers(init?.headers).get('idempotency-key'), url: String(url) });
    const next = answers.shift();
    if (!next) throw new Error('no more answers');
    return next();
  }) as typeof fetch;
  try {
    await fn(seen);
  } finally {
    globalThis.fetch = realFetch;
  }
}
const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });

test("a reply a proxy answered with 502 goes out again with the same key and counts as sent", async () => {
  await withFetch([() => new Response('<html>502 Bad Gateway</html>', { status: 502 }), ok], async (seen) => {
    assert.deepEqual(await api.reply('t1', 'hi', 'continue', undefined, undefined, 'web-k1'), { ok: true });
    assert.equal(seen.length, 2);
    assert.deepEqual(seen.map((s) => s.key), ['web-k1', 'web-k1']);
  });
});

test('a reply whose connection broke goes out again with the same key', async () => {
  await withFetch([() => { throw new TypeError('Failed to fetch'); }, ok], async (seen) => {
    assert.deepEqual(await api.reply('t1', 'hi', 'continue', undefined, undefined, 'web-k2'), { ok: true });
    assert.deepEqual(seen.map((s) => s.key), ['web-k2', 'web-k2']);
  });
});

test("the service's own error answer is final: no second try, its text", async () => {
  await withFetch([() => new Response(JSON.stringify({ error: 'Empty reply' }), { status: 503 })], async (seen) => {
    await assert.rejects(api.reply('t1', ' ', 'continue', undefined, undefined, 'web-k3'), (e: Error) => e.name === 'ApiError' && e.message === 'Empty reply');
    assert.equal(seen.length, 1);
  });
});

test("a change without a key: the Dreamshift network's 'unreachable' goes out again (nothing left), 'broken' does not (it may have run)", async () => {
  const net = (kind: string) => () => new Response('', { status: 502, headers: { 'x-taskdesk-net-error': kind } });
  await withFetch([net('unreachable'), ok], async (seen) => {
    assert.deepEqual(await api.rename('t1', 'x'), { ok: true });
    assert.equal(seen.length, 2);
  });
  await withFetch([net('broken')], async (seen) => {
    await assert.rejects(api.rename('t1', 'x'), (e: Error) => e.name === 'LostError');
    assert.equal(seen.length, 1);
  });
});

test('an answer whose body the network cut off is no answer: a keyed send goes out again', async () => {
  const cut = () => new Response(new ReadableStream({ start(c) { c.error(new TypeError('network error')); } }), { status: 200 });
  await withFetch([cut, ok], async (seen) => {
    assert.deepEqual(await api.reply('t1', 'hi', 'continue', undefined, undefined, 'web-k4'), { ok: true });
    assert.deepEqual(seen.map((s) => s.key), ['web-k4', 'web-k4']);
  });
  // An empty body is an answer, not a failure.
  await withFetch([() => new Response(null, { status: 204 })], async (seen) => {
    assert.deepEqual(await api.rename('t1', 'x'), {});
    assert.equal(seen.length, 1);
  });
});

test('a change without a key that was out when the network went away is not sent twice', async () => {
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const state = { onLine: true };
  Object.defineProperty(globalThis, 'navigator', { value: state, configurable: true });
  try {
    // Online when the try started, offline once it failed: it may have reached the service.
    await withFetch([() => { state.onLine = false; throw new TypeError('Failed to fetch'); }, ok], async (seen) => {
      await assert.rejects(api.rename('t1', 'x'), (e: Error) => e.name === 'LostError');
      assert.equal(seen.length, 1);
    });
    // Offline already when it started: nothing left this device, it goes out again.
    state.onLine = false;
    await withFetch([() => { state.onLine = true; throw new TypeError('Failed to fetch'); }, ok], async (seen) => {
      assert.deepEqual(await api.rename('t1', 'x'), { ok: true });
      assert.equal(seen.length, 2);
    });
  } finally {
    if (nav) Object.defineProperty(globalThis, 'navigator', nav);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});

test('a read on a connection found dead goes out again (abortStaleReads), at most twice', async () => {
  const { abortStaleReads } = await import('./api.ts');
  const realFetch = globalThis.fetch;
  let calls = 0;
  // Hangs until aborted, like a request on a dead path; the third try answers.
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls += 1;
    if (calls === 3) return new Response(JSON.stringify({ name: 'back' }), { status: 200 });
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
  }) as typeof fetch;
  try {
    const p = api.settings();
    await until('the read is out', () => calls === 1, 1000, { poll: 1 });
    abortStaleReads();
    await until('the read is out again', () => calls === 2, 1000, { poll: 1 });
    abortStaleReads();
    assert.deepEqual(await p, { name: 'back' });
    assert.equal(calls, 3);
    // A third time on the same read is its caller's error (this time the path never answers).
    calls = 100;
    const q = api.settings();
    for (let i = 1; i <= 3; i++) {
      await until(`try ${i} is out`, () => calls === 100 + i, 1000, { poll: 1 });
      abortStaleReads();
    }
    await assert.rejects(q, (e: Error) => e.name === 'AbortError');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a read whose answer is already coming is not taken back when the live connection drops', async () => {
  const { abortStaleReads } = await import('./api.ts');
  const realFetch = globalThis.fetch;
  let calls = 0;
  let push: ((s: string) => void) | null = null;
  let res: Response | null = null;
  // Headers come at once, the body slowly (a big chat on a slow link).
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls += 1;
    // Like a real fetch: an abort also ends the body that is still coming.
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (s) => { c.enqueue(new TextEncoder().encode(s)); c.close(); };
        init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason));
      },
    });
    return (res = new Response(body, { status: 200 }));
  }) as typeof fetch;
  try {
    const q = api.tasks();
    // The headers are in and the body is being read (after the read left liveReads).
    await until('the body is being read', () => res?.bodyUsed, 1000, { poll: 1 });
    abortStaleReads();
    push!('[]');
    assert.deepEqual(await q, []);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a keyed send without an answer keeps its request for the outbox; any answer of the service drops it', async () => {
  const { keptRequest } = await import('./api.ts');
  await withFetch([() => new Response(JSON.stringify({ error: 'Empty reply' }), { status: 400 })], async () => {
    await assert.rejects(api.reply('t1', 'x', 'continue', undefined, undefined, 'web-kr1'));
  });
  assert.equal(keptRequest('web-kr1'), null);
  await withFetch([ok], async () => {
    await api.reply('t1', 'y', 'continue', undefined, undefined, 'web-kr2');
  });
  assert.equal(keptRequest('web-kr2'), null);
  // A change without a key (rename) never goes in. A keyed one that got no answer stays, as it went out.
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
  const realTimeout = globalThis.setTimeout;
  // The request rule waits between tries: run its waits at once.
  globalThis.setTimeout = ((fn: () => void) => realTimeout(fn, 0)) as typeof setTimeout;
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => (t += 5000);
  try {
    await assert.rejects(api.reply('t1', 'z', 'continue', undefined, undefined, 'web-kr3'), (e: Error) => e.name === 'LostError');
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    Date.now = realNow;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav);
  }
  assert.deepEqual(keptRequest('web-kr3'), { method: 'POST', url: '/api/tasks/t1/reply', body: { text: 'z', mode: 'continue', askId: undefined } });
});

test('exportMarkdown falls back to filename when filename* has a malformed percent escape', async () => {
  const realFetch = globalThis.fetch;
  const realDocument = (globalThis as { document?: unknown }).document;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  const realTimeout = globalThis.setTimeout;
  const anchor = { href: '', download: '', click() {}, remove() {} };
  globalThis.fetch = (async () =>
    new Response('# hi\n', {
      status: 200,
      headers: { 'content-disposition': `attachment; filename="fallback.md"; filename*=UTF-8''%ZZ` },
    })) as typeof fetch;
  (globalThis as { document?: unknown }).document = {
    createElement: () => anchor,
    body: { appendChild() {} },
  };
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};
  globalThis.setTimeout = ((fn: () => void) => (fn(), 0 as unknown as ReturnType<typeof setTimeout>)) as typeof setTimeout;
  try {
    await api.exportMarkdown('t1');
    assert.equal(anchor.download, 'fallback.md');
  } finally {
    globalThis.fetch = realFetch;
    if (realDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = realDocument;
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    globalThis.setTimeout = realTimeout;
  }
});

test('api.connectPrompt keeps emojis whole at the 500-character limit instead of throwing URIError', async () => {
  const realFetch = globalThis.fetch;
  let seen = '';
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    seen = String(url);
    return new Response(JSON.stringify({ prompt: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const r = await api.connectPrompt('linear', 'a'.repeat(499) + '🚀tail');
    assert.deepEqual(r, { prompt: 'ok' });
    assert.equal(seen, `/api/connectors/prompt?id=linear&failed=${'a'.repeat(499)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
